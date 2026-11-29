"""Real subprocess worker over stdio NDJSON framing."""

from __future__ import annotations

import json
import os
import select
import signal
import subprocess
import time
from pathlib import Path

import pytest

from sheetlens_engine.contracts import ToolEnvelope

READ_TIMEOUT = 30.0


class Worker:
    def __init__(self, python_exe: str, env: dict[str, str], session_dir: Path, workbook: Path | None, plugins=("sl_test_plugin",)):
        cmd = [python_exe, "-m", "sheetlens_engine.worker", "--session-dir", str(session_dir)]
        if workbook is not None:
            cmd += ["--workbook", str(workbook)]
        for p in plugins:
            cmd += ["--plugin", p]
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        self._buf = b""

    def send_raw(self, data: bytes) -> None:
        assert self.proc.stdin is not None
        self.proc.stdin.write(data)
        self.proc.stdin.flush()

    def send(self, req: dict) -> None:
        self.send_raw(json.dumps(req, ensure_ascii=False).encode("utf-8") + b"\n")

    def read_frame(self) -> dict:
        assert self.proc.stdout is not None
        fd = self.proc.stdout.fileno()
        deadline = time.monotonic() + READ_TIMEOUT
        while b"\n" not in self._buf:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("no frame from worker within timeout")
            ready, _, _ = select.select([fd], [], [], remaining)
            if ready:
                chunk = os.read(fd, 65536)
                if not chunk:
                    raise EOFError(f"worker closed stdout (rc={self.proc.poll()})")
                self._buf += chunk
        line, self._buf = self._buf.split(b"\n", 1)
        frame = json.loads(line)  # every stdout line must be a valid JSON frame
        ToolEnvelope.model_validate(frame["result"])
        return frame

    def call(self, req: dict) -> dict:
        self.send(req)
        frame = self.read_frame()
        assert frame["id"] == req.get("id")
        return frame["result"]

    def close(self, timeout: float = 15.0) -> tuple[int, bytes, bytes]:
        assert self.proc.stdin is not None
        if not self.proc.stdin.closed:
            self.proc.stdin.close()
        rc = self.proc.wait(timeout=timeout)
        rest_out = self._buf + (self.proc.stdout.read() if self.proc.stdout else b"")
        err = self.proc.stderr.read() if self.proc.stderr else b""
        return rc, rest_out, err

    def kill(self) -> None:
        self.proc.send_signal(signal.SIGKILL)
        self.proc.wait(timeout=15)
        for s in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            if s:
                try:
                    s.close()
                except Exception:
                    pass


@pytest.fixture
def spawn(python_exe, worker_env):
    workers: list[Worker] = []

    def _spawn(session_dir: Path, workbook: Path | None = None, **kw) -> Worker:
        w = Worker(python_exe, worker_env, session_dir, workbook, **kw)
        workers.append(w)
        return w

    yield _spawn
    for w in workers:
        if w.proc.poll() is None:
            w.kill()


def test_ping_over_real_stdio(spawn, tmp_path, dirty_xlsx):
    w = spawn(tmp_path / "sess", dirty_xlsx)
    res = w.call({"id": "ping-1", "method": "_ping"})
    assert res["status"] == "ok"
    d = res["data"]
    assert d["worker_pid"] == w.proc.pid
    assert d["protocol_version"] == "1"
    assert d["duckdb"]["attached"] is True and d["duckdb"]["reattached"] is False
    assert d["duckdb"]["memory_limit"] in {"953.6 MiB", "1.0 GB", "1GB", "1000.0 MB"}
    assert {"_ping", "_test_noisy", "_test_workbook_digest"} <= set(d["registered_tools"])
    rc, rest, err = w.close()
    assert rc == 0 and rest == b""
    assert b"sl_test_plugin imported" in err  # import-time print() went to stderr


def test_noisy_stdout_writes_never_corrupt_framing(spawn, tmp_path, dirty_xlsx):
    w = spawn(tmp_path / "sess", dirty_xlsx)
    res = w.call({"id": 1, "method": "_test_noisy", "params": {"lines": 5}})
    assert res == {**res, "status": "ok", "data": {"lines": 5}}
    # protocol remains usable after the noise
    assert w.call({"id": 2, "method": "_ping"})["status"] == "ok"
    rc, rest, err = w.close()
    assert rc == 0
    assert rest == b""  # nothing but our two frames ever reached the protocol stream
    text = err.decode("utf-8")
    for marker in ("noise via print 4", "noise via sys.__stdout__ 4", "noise via os.write(1) 4", '"forged"'):
        assert marker in text, marker


def test_pipelined_requests_answered_in_order(spawn, tmp_path, dirty_xlsx):
    w = spawn(tmp_path / "sess", dirty_xlsx)
    batch = b"".join(
        json.dumps(r, ensure_ascii=False).encode() + b"\n"
        for r in [
            {"id": "a", "method": "_ping"},
            {"id": "b", "method": "_test_workbook_digest", "params": {"sheet": "华南销售"}},
            {"id": "c", "method": "no_such_tool"},
        ]
    )
    w.send_raw(batch + b"\n")  # trailing blank line is ignored
    frames = [w.read_frame() for _ in range(3)]
    assert [f["id"] for f in frames] == ["a", "b", "c"]
    cells = frames[1]["result"]["data"]["sheets"][0]["cells"]
    assert cells["E7"]["formula_state"] == "uncached" and cells["E9"]["formula_state"] == "empty_string"
    assert cells["D9"]["value"] == "#REF!"
    assert frames[2]["result"]["error_code"] == "UNKNOWN_METHOD"


def test_invalid_json_and_tool_crash_do_not_kill_worker(spawn, tmp_path, dirty_xlsx):
    w = spawn(tmp_path / "sess", dirty_xlsx)
    w.send_raw(b"{this is not json\n")
    frame = w.read_frame()
    assert frame["id"] is None and frame["result"]["error_code"] == "INVALID_JSON"
    assert w.call({"id": 1, "method": "_test_raise"})["error_code"] == "INTERNAL_ERROR"
    assert w.call({"id": 2, "method": "_ping"})["status"] == "ok"
    rc, _, err = w.close()
    assert rc == 0 and b"simulated tool bug" in err  # traceback logged to stderr


def test_csv_workbook_over_stdio(spawn, tmp_path, gbk_csv):
    w = spawn(tmp_path / "sess", gbk_csv)
    res = w.call({"id": 1, "method": "_test_workbook_digest"})
    assert res["data"]["format"] == "csv"
    cells = res["data"]["sheets"][0]["cells"]
    assert cells["B2"]["value"] == "广州天河店" and cells["C4"]["value"] == "15.2万"


def test_duckdb_state_survives_worker_crash_and_restart(spawn, tmp_path, dirty_xlsx):
    session = tmp_path / "sess"
    w1 = spawn(session, dirty_xlsx)
    res = w1.call({"id": 1, "method": "_test_write_table"})
    assert res["data"] == {"version": 1, "query_id": "q_01", "total_rows": 3}
    w1.kill()  # SIGKILL: no clean shutdown, DuckDB must recover from its WAL

    w2 = spawn(session, dirty_xlsx)
    ping = w2.call({"id": 2, "method": "_ping"})["data"]
    assert ping["worker_pid"] != w1.proc.pid
    assert ping["duckdb"]["reattached"] is True
    assert ping["duckdb"]["canonical_table_count"] == 1 and ping["duckdb"]["cached_query_count"] == 1
    state = w2.call({"id": 3, "method": "_test_read_state"})["data"]
    assert state["tables"] == [
        {"table_id": "sales", "version": 1, "excluded_summary_rows": [{"row": 7, "level": "total", "label": "合计"}]}
    ]
    assert state["queries"][0]["query_id"] == "q_01"
    assert state["queries"][0]["rows"][0] == {"region": "East", "amount": 30.0}
    assert state["sales_rows"] == [["North", 10.0], ["South", 20.5], ["East", 30.0]]
    # re-normalizing after restart supersedes the old version and mints the next query id
    res = w2.call({"id": 4, "method": "_test_write_table"})
    assert res["data"]["version"] == 2 and res["data"]["query_id"] == "q_02"
    rc, _, _ = w2.close()
    assert rc == 0

    w3 = spawn(session, dirty_xlsx)  # clean restart after graceful exit
    ping = w3.call({"id": 5, "method": "_ping"})["data"]
    assert ping["duckdb"]["canonical_table_count"] == 1 and ping["duckdb"]["cached_query_count"] == 2


def test_sigterm_shuts_down_cleanly(spawn, tmp_path, dirty_xlsx):
    w = spawn(tmp_path / "sess", dirty_xlsx)
    assert w.call({"id": 1, "method": "_ping"})["status"] == "ok"
    w.proc.send_signal(signal.SIGTERM)
    assert w.proc.wait(timeout=15) == 0


def test_plugins_via_environment_variable(python_exe, worker_env, tmp_path, dirty_xlsx):
    env = dict(worker_env, SHEETLENS_PLUGINS="sl_test_plugin")
    w = Worker(python_exe, env, tmp_path / "sess", dirty_xlsx, plugins=())
    try:
        assert "_test_noisy" in w.call({"id": 1, "method": "_ping"})["data"]["registered_tools"]
    finally:
        w.close()
