"""Session-scoped persistent stdio NDJSON worker.

Launch (one process per session)::

    PYTHONPATH=python python -m sheetlens_engine.worker \
        --session-dir <dir> [--workbook <file.xlsx|file.csv>] [--plugin <module>]...

Protocol: one JSON object per line on stdin (request) and on the reserved
protocol fd (response); see ``contracts.py`` for the frame shapes. At startup
the worker duplicates fd 1 for exclusive protocol use, then points both fd 1
and ``sys.stdout`` at stderr, so ``print()`` calls, library warnings and even
C-level writes to stdout can never corrupt NDJSON framing. stdin EOF or
SIGTERM shuts the worker down cleanly (closing DuckDB).

The in-process seam :func:`handle_request` returns exactly the frame the wire
protocol would carry.

Heavy imports are deferred until after stdio hardening.
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import sys
import threading
from typing import Any, BinaryIO

_WRITE_LOCK = threading.Lock()


def _error_frame(req_id: Any, error_code: str, message: str, data: dict[str, Any] | None = None) -> dict[str, Any]:
    from .envelope import error

    return {"id": req_id, "result": error(error_code, message, data=data).model_dump(mode="json")}


def handle_request(req: Any, session_ctx: Any) -> dict[str, Any]:
    """In-process dispatcher seam: request dict -> response frame dict (never raises)."""
    from pydantic import ValidationError

    from . import registry
    from .contracts import ErrorCode, WorkerRequest

    req_id = req.get("id") if isinstance(req, dict) else None
    if not isinstance(req_id, (str, int)) or isinstance(req_id, bool):
        req_id = None
    try:
        wr = WorkerRequest.model_validate(req)
    except ValidationError as exc:
        return _error_frame(req_id, ErrorCode.INVALID_REQUEST, "malformed request frame", {"errors": json.loads(exc.json(include_url=False))})
    envelope = registry.dispatch(wr.method, wr.params, session_ctx, wr.runtime)
    return {"id": wr.id, "result": envelope.model_dump(mode="json")}


def handle_line(line: bytes | str, session_ctx: Any) -> dict[str, Any]:
    """Parse one NDJSON line and dispatch it."""
    from .contracts import ErrorCode

    try:
        req = json.loads(line)
    except (ValueError, UnicodeDecodeError) as exc:
        return _error_frame(None, ErrorCode.INVALID_JSON, f"request is not valid JSON: {exc}")
    return handle_request(req, session_ctx)


def encode_frame(frame: dict[str, Any]) -> bytes:
    """Serialize a frame to one NDJSON line (strict JSON: no NaN/Infinity)."""
    from .contracts import ErrorCode

    try:
        text = json.dumps(frame, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    except (TypeError, ValueError) as exc:
        text = json.dumps(
            _error_frame(frame.get("id"), ErrorCode.INTERNAL_ERROR, f"response not JSON-serializable: {exc}"),
            ensure_ascii=False,
        )
    return text.encode("utf-8") + b"\n"


def write_frame(out: BinaryIO, frame: dict[str, Any]) -> None:
    payload = memoryview(encode_frame(frame))
    with _WRITE_LOCK:
        while payload:
            n = out.write(payload)
            if n is None:  # pragma: no cover - non-blocking fd
                continue
            payload = payload[n:]
        out.flush()


def harden_stdio() -> BinaryIO:
    """Reserve the original stdout fd for protocol frames; send everything else to stderr."""
    try:
        sys.stdout.flush()
    except Exception:  # pragma: no cover
        pass
    proto_fd = os.dup(1)
    os.dup2(2, 1)  # fd 1 -> stderr: C extensions / subprocesses can't touch the protocol stream
    sys.stdout = sys.stderr  # Python-level print() -> stderr
    return os.fdopen(proto_fd, "wb", buffering=0)


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(prog="sheetlens_engine.worker", description="SheetLens session worker (stdio NDJSON)")
    ap.add_argument("--session-dir", required=True, help="Session working directory (holds session.duckdb)")
    ap.add_argument("--workbook", default=None, help="Source .xlsx/.xlsm/.csv workbook for this session")
    ap.add_argument("--plugin", action="append", default=[], help="Extra tool module to import (repeatable)")
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    proto = harden_stdio()
    args = _parse_args(argv)

    def _on_term(signum: int, frame: Any) -> None:
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _on_term)

    from . import registry
    from .session import SessionContext

    registry.load_builtin_tools()
    plugins = list(args.plugin) + [p for p in os.environ.get("SHEETLENS_PLUGINS", "").split(",") if p.strip()]
    registry.load_plugins([p.strip() for p in plugins])
    ctx = SessionContext(args.session_dir, args.workbook)
    stdin = sys.stdin.buffer
    try:
        while True:
            line = stdin.readline()
            if not line:
                break
            if not line.strip():
                continue
            write_frame(proto, handle_line(line, ctx))
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    finally:
        ctx.close()
        try:
            proto.close()
        except Exception:  # pragma: no cover
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
