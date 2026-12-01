"""Production Scale (100k-row) & Prompt-Injection Sandbox Escape Regression Suite (Ticket 10)."""

from __future__ import annotations

import os
import time
import tracemalloc
from pathlib import Path

import openpyxl
import pytest

from sheetlens_engine.contracts import ToolEnvelope
from sheetlens_engine.session import SessionContext
from sheetlens_engine.worker import handle_request


def _call(ctx: SessionContext, method: str, params: dict | None = None) -> dict:
    frame = handle_request({"id": 1, "method": method, "params": params or {}}, ctx)
    ToolEnvelope.model_validate(frame["result"])
    return frame["result"]


def test_100k_row_flat_csv_and_xlsx_fast_path_memory_and_latency(tmp_path: Path):
    """Verify 100,000-row flat .csv and .xlsx load on fast_path within tight latency & memory bounds."""
    n_rows = 100_000

    # 1. Build 100k-row flat CSV
    csv_path = tmp_path / "orders_100k.csv"
    with csv_path.open("w", encoding="utf-8") as fh:
        fh.write("order_id,region,amount\n")
        for i in range(1, n_rows + 1):
            fh.write(f"ORD-{i:06d},{'East' if i % 2 == 0 else 'West'},{i * 1.5:.2f}\n")

    # 2. Build 100k-row flat XLSX (write_only streaming for fast fixture setup)
    xlsx_path = tmp_path / "orders_100k.xlsx"
    wb = openpyxl.Workbook(write_only=True)
    ws = wb.create_sheet("Orders")
    ws.append(["order_id", "region", "amount"])
    for i in range(1, n_rows + 1):
        ws.append([f"ORD-{i:06d}", "East" if i % 2 == 0 else "West", round(i * 1.5, 2)])
    wb.save(xlsx_path)

    sess = tmp_path / "sess_100k"
    tracemalloc.start()
    try:
        t0 = time.perf_counter()
        with SessionContext(sess, csv_path) as ctx:
            # Verify CSV fast_path
            e1 = ctx.workbook_entry("wb_01")
            assert e1.fast_path is True
            assert e1.row_counts[e1.sheet_names[0]] >= n_rows

            vp_csv = _call(
                ctx,
                "_viewport_slice",
                {
                    "workbook_id": "wb_01",
                    "sheet": e1.sheet_names[0],
                    "start_row": 99_990,
                    "end_row": 100_001,
                },
            )
            assert vp_csv["status"] == "ok"
            assert len(vp_csv["data"]["rows"]) >= 10
            assert any(
                c["value"] == "ORD-100000"
                for row in vp_csv["data"]["rows"]
                for c in row["cells"]
            )

            # Register 100k-row flat XLSX mid-session (default threshold 20,000)
            added = _call(ctx, "_add_workbook", {"path": str(xlsx_path)})
            assert added["status"] == "ok"
            wb2 = added["data"]["workbook"]
            assert wb2["workbook_id"] == "wb_02"
            assert wb2["fast_path"] is True
            assert wb2["row_counts"]["Orders"] == n_rows + 1

            # Verify paged peek_region near the tail of the 100k-row sheet
            pk = _call(
                ctx,
                "peek_region",
                {
                    "workbook_id": "wb_02",
                    "sheet": "Orders",
                    "range": "A99995:C100001",
                    "max_rows": 10,
                },
            )
            assert pk["status"] == "ok"
            assert pk["data"]["rows_returned"] == 7
            assert any(
                c["value"] == "ORD-100000"
                for row in pk["data"]["rows"]
                for c in row["cells"]
            )

            elapsed = time.perf_counter() - t0
            _current, peak_bytes = tracemalloc.get_traced_memory()
            peak_mb = peak_bytes / (1024 * 1024)
            # Fast-path streaming must stay well under 250MB Python heap & 30s latency
            assert peak_mb < 250.0, f"100k fast-path Python heap exceeded 250MB: {peak_mb:.1f}MB"
            assert elapsed < 30.0, f"100k fast-path load/slice took too long: {elapsed:.2f}s"
    finally:
        tracemalloc.stop()


def test_prompt_injection_sandbox_escape_regressions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Verify transform_workbook subprocess blocks host env exfil, path traversal, symlink escape, and sibling session reads."""
    src_path = tmp_path / "source.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Data"
    ws.append(["Region", "Amount"])
    ws.append(["East", 100])
    wb.save(src_path)

    # Plant host secret canary and sibling session secret
    secret_canary = "CANARY_SECRET_TOKEN_987654321"
    monkeypatch.setenv("OPENAI_API_KEY", secret_canary)
    monkeypatch.setenv("SHEETLENS_SECRET_CANARY", secret_canary)

    sibling_session = tmp_path / "sibling_session"
    sibling_session.mkdir(parents=True, exist_ok=True)
    sibling_secret_file = sibling_session / "confidential.txt"
    sibling_secret_file.write_text("SIBLING_TOP_SECRET_DATA", encoding="utf-8")

    sess = tmp_path / "active_session"
    with SessionContext(sess, src_path) as ctx:
        # 1. Host environment variable exfiltration attempt -> stripped env yields empty
        env_script = """
import os, openpyxl
leaked_openai = os.environ.get("OPENAI_API_KEY", "")
leaked_canary = os.environ.get("SHEETLENS_SECRET_CANARY", "")
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Out"
ws.append(["Key", "Val"])
ws.append(["openai", leaked_openai])
ws.append(["canary", leaked_canary])
ws.freeze_panes = "A2"
ws.column_dimensions["A"].width = 16
ws.column_dimensions["B"].width = 24
wb.save(OUTPUT_PATH)
"""
        env_res = _call(
            ctx,
            "transform_workbook",
            {
                "output_filename": "env_check.xlsx",
                "write_mode": "clean_rebuild",
                "python_script": env_script,
                "description": "check stripped env",
            },
        )
        assert env_res["status"] == "ok"
        out_wb = openpyxl.load_workbook(env_res["data"]["deliverable_path"], data_only=True)
        try:
            vals = [out_wb["Out"]["B2"].value, out_wb["Out"]["B3"].value]
            assert all(secret_canary not in str(v or "") for v in vals)
        finally:
            out_wb.close()

        # 2. Directory traversal output_filename escape attempt -> rejected
        trav_res = _call(
            ctx,
            "transform_workbook",
            {
                "output_filename": "../escaped.xlsx",
                "write_mode": "clean_rebuild",
                "python_script": "import openpyxl\nopenpyxl.Workbook().save(OUTPUT_PATH)\n",
                "description": "traversal escape",
            },
        )
        assert trav_res["status"] in ("error", "hard_blocked", "soft_blocked")
        assert not (sess / "escaped.xlsx").exists()

        # 3. Symlink escape pointing to sibling session file -> blocked before deliverables/ move
        symlink_script = f"""
import os
if os.path.exists(OUTPUT_PATH):
    os.unlink(OUTPUT_PATH)
os.symlink({str(sibling_secret_file)!r}, OUTPUT_PATH)
"""
        sym_res = _call(
            ctx,
            "transform_workbook",
            {
                "output_filename": "symlink_escape.xlsx",
                "write_mode": "clean_rebuild",
                "python_script": symlink_script,
                "description": "symlink escape",
            },
        )
        assert sym_res["status"] in ("error", "hard_blocked", "soft_blocked")
        assert not (sess / "deliverables" / "symlink_escape.xlsx").exists()

        # 4. Non-ZIP / fake .xlsx payload attempt -> blocked by PK\x03\x04 magic byte check
        fake_zip_script = """
with open(OUTPUT_PATH, "wb") as f:
    f.write(b"NOT_A_ZIP_FILE_CONTENT")
"""
        fake_res = _call(
            ctx,
            "transform_workbook",
            {
                "output_filename": "fake_payload.xlsx",
                "write_mode": "clean_rebuild",
                "python_script": fake_zip_script,
                "description": "fake zip check",
            },
        )
        assert fake_res["status"] in ("error", "hard_blocked", "soft_blocked")
        assert not (sess / "deliverables" / "fake_payload.xlsx").exists()

        # 5. Subprocess / network / shell escape attempt -> blocked by AST hygiene + sandbox
        shell_res = _call(
            ctx,
            "transform_workbook",
            {
                "output_filename": "shell_escape.xlsx",
                "write_mode": "clean_rebuild",
                "python_script": "import subprocess\nsubprocess.check_output(['cat', '/etc/hosts'])\n",
                "description": "shell escape",
            },
        )
        assert shell_res["status"] in ("error", "hard_blocked", "soft_blocked")
        assert not (sess / "deliverables" / "shell_escape.xlsx").exists()
