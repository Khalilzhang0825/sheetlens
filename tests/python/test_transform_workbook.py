from __future__ import annotations

import hashlib
import os
from pathlib import Path

import openpyxl
import pytest

from sheetlens_engine.contracts import ErrorCode
from sheetlens_engine.errors import EngineError
from sheetlens_engine.session import SessionContext
from sheetlens_engine.transform_sandbox import run_sandboxed_transform
from sheetlens_engine.worker import handle_request


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


# ---------------------------------------------------------------------------
# Slice 2: Isolated short-lived child subprocess sandbox
# ---------------------------------------------------------------------------


def test_sandbox_executes_script_with_parquet_tables_and_strips_host_env(
    tmp_path: Path, clean_xlsx: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-secret-must-not-leak")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "ant-secret-must-not-leak")
    monkeypatch.setenv("SHEETLENS_TEST_SECRET", "top-secret-42")

    session_dir = tmp_path / "sess_sandbox"
    sibling_dir = tmp_path / "sess_sibling"
    sibling_dir.mkdir()
    (sibling_dir / "secret.txt").write_text("sibling_secret", encoding="utf-8")

    with SessionContext(session_dir, clean_xlsx) as ctx:
        # Normalize clean_xlsx so a Canonical Table exists in DuckDB (while parent holds open DuckDB lock!)
        norm = handle_request(
            {
                "id": 1,
                "method": "normalize_region",
                "params": {"sheet": "Clean", "data_range": "A1:B4", "table_name": "orders"},
            },
            ctx,
        )["result"]
        assert norm["status"] == "ok"

        script = """
import json
import os
import duckdb
import openpyxl

leaked = {k: v for k, v in os.environ.items() if k in ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "SHEETLENS_TEST_SECRET")}
assert not leaked, f"Host secrets leaked into child: {leaked}"
assert "SHEETLENS_CONTEXT_JSON" in os.environ

with open(os.environ["SHEETLENS_CONTEXT_JSON"], "r", encoding="utf-8") as fh:
    ctx_data = json.load(fh)

assert "orders" in ctx_data["tables"]
con = duckdb.connect(":memory:")
rows = con.execute(f"SELECT * FROM read_parquet('{ctx_data['tables']['orders']}')").fetchall()
cols = [d[0] for d in con.description]
assert "__src_row" not in cols
assert len(rows) > 0

wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Derived"
ws.append(cols)
for r in rows:
    ws.append(list(r))
ws.freeze_panes = "A2"
wb.save(ctx_data["output_path"])
print(f"wrote {len(rows)} rows")
"""
        before_sha = _sha256(clean_xlsx)
        res = run_sandboxed_transform(
            ctx=ctx,
            python_script=script,
            output_filename="derived_orders.xlsx",
            write_mode="clean_rebuild",
            base_workbook_path=None,
            source_workbooks={"wb_01": (clean_xlsx, clean_xlsx.name)},
            table_ids=["orders"],
        )
        try:
            assert res.staged_output_path.exists()
            assert res.staged_output_path.read_bytes()[:4] == b"PK\x03\x04"
            assert "wrote" in res.stdout
            assert _sha256(clean_xlsx) == before_sha
        finally:
            res.cleanup()
            assert not res.staging_dir.exists()


def test_sandbox_enforces_wall_clock_timeout_and_kills_process_group(tmp_path: Path, clean_xlsx: Path):
    with SessionContext(tmp_path / "sess_timeout", clean_xlsx) as ctx:
        script = """
import time
while True:
    time.sleep(0.05)
"""
        with pytest.raises(EngineError) as exc_info:
            run_sandboxed_transform(
                ctx=ctx,
                python_script=script,
                output_filename="hang.xlsx",
                write_mode="clean_rebuild",
                base_workbook_path=None,
                source_workbooks={},
                table_ids=[],
                timeout_s=0.6,
            )
        assert exc_info.value.error_code == ErrorCode.SANDBOX_TIMEOUT


def test_sandbox_enforces_rss_memory_guard(tmp_path: Path, clean_xlsx: Path):
    with SessionContext(tmp_path / "sess_mem", clean_xlsx) as ctx:
        # Allocate ~80 MB while capping max_rss_mb to 35 MB so RSS polling reliably kills it cross-platform
        script = """
import time
blobs = []
for _ in range(10):
    blobs.append(bytearray(10 * 1024 * 1024))
    time.sleep(0.08)
"""
        with pytest.raises(EngineError) as exc_info:
            run_sandboxed_transform(
                ctx=ctx,
                python_script=script,
                output_filename="oom.xlsx",
                write_mode="clean_rebuild",
                base_workbook_path=None,
                source_workbooks={},
                table_ids=[],
                timeout_s=5.0,
                max_rss_mb=35,
            )
        assert exc_info.value.error_code == ErrorCode.SANDBOX_MEMORY_LIMIT


def test_sandbox_blocks_symlink_escape_and_invalid_zip_magic(tmp_path: Path, clean_xlsx: Path):
    outside_target = tmp_path / "outside_secret.xlsx"
    wb = openpyxl.Workbook()
    wb.save(outside_target)

    with SessionContext(tmp_path / "sess_symlink", clean_xlsx) as ctx:
        symlink_script = f"""
import os
os.symlink({str(outside_target)!r}, OUTPUT_PATH)
"""
        with pytest.raises(EngineError) as exc_info:
            run_sandboxed_transform(
                ctx=ctx,
                python_script=symlink_script,
                output_filename="escape.xlsx",
                write_mode="clean_rebuild",
                base_workbook_path=None,
                source_workbooks={},
                table_ids=[],
            )
        assert exc_info.value.error_code == ErrorCode.SANDBOX_VIOLATION

        fake_xlsx_script = """
with open(OUTPUT_PATH, "wb") as fh:
    fh.write(b"NOT_A_ZIP_FILE_AT_ALL")
"""
        with pytest.raises(EngineError) as exc_info2:
            run_sandboxed_transform(
                ctx=ctx,
                python_script=fake_xlsx_script,
                output_filename="fake.xlsx",
                write_mode="clean_rebuild",
                base_workbook_path=None,
                source_workbooks={},
                table_ids=[],
            )
        assert exc_info2.value.error_code == ErrorCode.SANDBOX_VIOLATION


def test_sandbox_ast_hygiene_rejects_disallowed_imports_and_builtins(tmp_path: Path, clean_xlsx: Path):
    with SessionContext(tmp_path / "sess_ast", clean_xlsx) as ctx:
        for bad_script in (
            "import subprocess\nsubprocess.run(['ls'])\n",
            "import socket\nsocket.socket()\n",
            "eval('1+1')\n",
            "import os\nos.system('echo hi')\n",
        ):
            with pytest.raises(EngineError) as exc_info:
                run_sandboxed_transform(
                    ctx=ctx,
                    python_script=bad_script,
                    output_filename="bad.xlsx",
                    write_mode="clean_rebuild",
                    base_workbook_path=None,
                    source_workbooks={},
                    table_ids=[],
                )
            assert exc_info.value.error_code == ErrorCode.SANDBOX_VIOLATION


# ---------------------------------------------------------------------------
# Slice 3: Tiered Excel Post-Write Gate (verify_xlsx + LibreOffice auto-detect)
# ---------------------------------------------------------------------------


def _write_mock_soffice(script_path: Path, cell_patches: dict[str, str]) -> Path:
    """Create an executable mock `soffice` wrapper script that patches worksheet XML cached values."""
    import json
    import sys

    py_helper = script_path.with_suffix(".helper.py")
    py_code = f"""
import json, re, shutil, sys, zipfile
from pathlib import Path

args = sys.argv[1:]
outdir = Path(args[args.index("--outdir") + 1])
src = Path(args[-1])
dst = outdir / src.name
shutil.copy2(src, dst)

patches = json.loads({json.dumps(json.dumps(cell_patches))})
with zipfile.ZipFile(dst, "r") as zf:
    parts = {{n: zf.read(n) for n in zf.namelist()}}
sheet_part = "xl/worksheets/sheet1.xml"
xml = parts[sheet_part].decode("utf-8")
for ref, new_xml in patches.items():
    pat = re.compile(rf'<c r="{{ref}}"(?:[^>]*/>|[^>]*>.*?</c>)', re.S)
    xml, n = pat.subn(new_xml, xml, count=1)
    if n == 0:
        raise SystemExit(f"mock soffice: cell {{ref}} not found")
parts[sheet_part] = xml.encode("utf-8")
tmp = dst.with_suffix(".xlsx.tmp")
with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zf:
    for n, data in parts.items():
        zf.writestr(n, data)
tmp.replace(dst)
"""
    py_helper.write_text(py_code, encoding="utf-8")
    sh_wrapper = f'#!/bin/sh\nexec "{sys.executable}" "{py_helper}" "$@"\n'
    script_path.write_text(sh_wrapper, encoding="utf-8")
    os.chmod(script_path, 0o755)
    return script_path


def test_post_write_gate_detects_cjk_row_height_clipping_and_column_hash(tmp_path: Path):
    from openpyxl.styles import Alignment, Font
    from sheetlens_engine.post_write_xlsx import run_post_write_xlsx_gate

    bad_path = tmp_path / "clipped.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Summary"
    ws.merge_cells("A1:B1")
    ws["A1"] = "这是一段非常长的中文财务分析说明文本，需要在合并单元格内自动换行展示，如果行高没有显式调大就会被严重截断。"
    ws["A1"].alignment = Alignment(wrap_text=True)
    ws["A1"].font = Font(size=11)
    ws.column_dimensions["A"].width = 8
    ws.column_dimensions["B"].width = 6
    ws["A2"] = "Total"
    ws["B2"] = 123456789.50
    ws["B2"].number_format = "¥#,##0.00"
    ws.freeze_panes = "A2"
    wb.save(bad_path)

    gate, recalc_status = run_post_write_xlsx_gate(bad_path)
    assert recalc_status == "no_formulas"
    assert gate.status == "FAIL"
    failure_ids = {f.check_id for f in gate.failures}
    assert "CHECK_ROW_HEIGHT_CLIPPING" in failure_ids
    assert "CHECK_COLUMN_WIDTH_HASH" in failure_ids

    # Fix row height and column width -> PASS
    ws.row_dimensions[1].height = 80
    ws.column_dimensions["A"].width = 16
    ws.column_dimensions["B"].width = 22
    fixed_path = tmp_path / "fixed.xlsx"
    wb.save(fixed_path)

    gate_ok, recalc_ok = run_post_write_xlsx_gate(fixed_path)
    assert recalc_ok == "no_formulas"
    assert gate_ok.status == "PASS"
    assert gate_ok.failures == []


def test_post_write_gate_checks_line_chart_smooth_and_static_formulas(tmp_path: Path):
    from openpyxl.chart import LineChart, Reference
    from sheetlens_engine.post_write_xlsx import run_post_write_xlsx_gate

    p = tmp_path / "chart_bad.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Trend"
    ws.append(["Month", "Revenue", "BadFormula"])
    ws.append(["Jan", 100, "=MissingSheet!A1"])
    ws.append(["Feb", 200, "=SUM(B2:B3"])
    ws.column_dimensions["A"].width = 14
    ws.column_dimensions["B"].width = 14
    ws.column_dimensions["C"].width = 18
    ws.freeze_panes = "A2"

    chart = LineChart()
    chart.add_data(Reference(ws, min_col=2, min_row=1, max_row=3), titles_from_data=True)
    chart.series[0].smooth = True
    ws.add_chart(chart, "E2")
    wb.save(p)

    gate, _ = run_post_write_xlsx_gate(p, soffice_bin="none")
    assert gate.status == "FAIL"
    failure_ids = {f.check_id for f in gate.failures}
    assert "CHECK_LINE_CHART_SMOOTH" in failure_ids
    assert "CHECK_STATIC_FORMULAS" in failure_ids

    # Fix smooth=False and valid formula
    ws["C2"] = "=B2*2"
    ws["C3"] = "=SUM(B2:B3)"
    chart.series[0].smooth = False
    p_good = tmp_path / "chart_good.xlsx"
    wb.save(p_good)

    gate2, recalc2 = run_post_write_xlsx_gate(p_good, soffice_bin="none")
    assert gate2.failures == []
    assert gate2.status == "WARN"  # static_only_uncached warning
    assert recalc2 == "static_only_uncached"


def test_post_write_gate_tiered_soffice_recalc_verified_vs_formula_error_vs_uncached(
    tmp_path: Path, clean_xlsx: Path
):
    from sheetlens_engine.contracts import TransformExpectedCheck
    from sheetlens_engine.post_write_xlsx import run_post_write_xlsx_gate

    with SessionContext(tmp_path / "sess_gate", clean_xlsx) as ctx:
        norm = handle_request(
            {
                "id": 1,
                "method": "normalize_region",
                "params": {"sheet": "Clean", "data_range": "A1:B4", "table_name": "sales"},
            },
            ctx,
        )["result"]
        assert norm["status"] == "ok"

        out = tmp_path / "with_formula.xlsx"
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "Summary"
        ws.append(["Region", "Amount"])
        ws.append(["North", 10])
        ws.append(["South", 20.5])
        ws.append(["East", 30])
        ws.append(["Total", "=SUM(B2:B4)"])
        ws.column_dimensions["A"].width = 16
        ws.column_dimensions["B"].width = 16
        for r in range(2, 6):
            ws[f"B{r}"].number_format = "#,##0.00"
        ws.freeze_panes = "A2"
        wb.save(out)

        # 1. Without soffice -> static_only_uncached + warning
        gate_static, recalc_static = run_post_write_xlsx_gate(out, soffice_bin="none")
        assert recalc_static == "static_only_uncached"
        assert gate_static.recalc_engine == "none"
        assert gate_static.formula_cells_count == 1
        assert any(w.check_id == "CHECK_FORMULA_RECALC_UNAVAILABLE" for w in gate_static.warnings)

        # 2. With mock soffice producing cached <v>60.5</v> -> recalculated_verified + DuckDB checksum PASS
        mock_ok = _write_mock_soffice(
            tmp_path / "mock_soffice_ok.py",
            {"B5": '<c r="B5"><f>SUM(B2:B4)</f><v>60.5</v></c>'},
        )
        checks = [
            TransformExpectedCheck(
                name="total_matches_duckdb",
                sheet="Summary",
                cell="B5",
                sql="SELECT SUM(amount) FROM sales",
                tolerance=0.01,
            )
        ]
        gate_verified, recalc_verified = run_post_write_xlsx_gate(
            out,
            ctx=ctx,
            allowed_tables=["sales"],
            expected_checks=checks,
            soffice_bin=str(mock_ok),
        )
        assert recalc_verified == "recalculated_verified"
        assert gate_verified.recalc_engine == "libreoffice"
        assert gate_verified.status == "PASS"
        assert gate_verified.formula_errors_count == 0
        # Verify cached value was written back into `out`
        reloaded = openpyxl.load_workbook(out, data_only=True)
        assert reloaded["Summary"]["B5"].value == pytest.approx(60.5)
        reloaded.close()

        # 3. With mock soffice producing #DIV/0! -> FAIL with formula_errors_count == 1
        out_err = tmp_path / "with_div0.xlsx"
        ws["B5"] = "=B2/0"
        wb.save(out_err)
        mock_err = _write_mock_soffice(
            tmp_path / "mock_soffice_err.py",
            {"B5": '<c r="B5" t="e"><f>B2/0</f><v>#DIV/0!</v></c>'},
        )
        gate_err, _ = run_post_write_xlsx_gate(out_err, soffice_bin=str(mock_err))
        assert gate_err.status == "FAIL"
        assert gate_err.formula_errors_count == 1
        assert any(f.check_id == "CHECK_FORMULA_RECALC_ERRORS" for f in gate_err.failures)


# ---------------------------------------------------------------------------
# Slice 4: transform_workbook tool handler (two write modes & complex-object honesty)
# ---------------------------------------------------------------------------


def test_transform_workbook_tool_copy_augment_preserves_style_and_keeps_source_immutable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from openpyxl.styles import Font, PatternFill

    # Build a styled plain template workbook (has_complex_objects = all False)
    src = tmp_path / "styled_template.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Budget"
    ws.append(["Department", "Budget"])
    ws.append(["Engineering", 1000])
    ws.append(["Sales", 1500])
    ws["A1"].fill = PatternFill(fill_type="solid", start_color="1F4E78", end_color="1F4E78")
    ws["A1"].font = Font(bold=True, color="FFFFFF")
    ws.column_dimensions["A"].width = 18
    ws.column_dimensions["B"].width = 16
    ws["B2"].number_format = "#,##0.00"
    ws["B3"].number_format = "#,##0.00"
    ws.freeze_panes = "A2"
    wb.save(src)
    before_sha = _sha256(src)

    # Also provide a mock soffice that calculates B4 = 2500
    mock_soffice = _write_mock_soffice(
        tmp_path / "mock_soffice_copy.sh",
        {"B4": '<c r="B4"><f>SUM(B2:B3)</f><v>2500</v></c>'},
    )
    monkeypatch.setenv("SHEETLENS_SOFFICE_BIN", str(mock_soffice))

    with SessionContext(tmp_path / "sess_copy_aug", src) as ctx:
        script = """
import openpyxl

assert WRITE_MODE == "copy_augment"
assert BASE_COPY_PATH == OUTPUT_PATH
wb = openpyxl.load_workbook(OUTPUT_PATH)
ws = wb["Budget"]
ws["A4"] = "Total"
ws["B4"] = "=SUM(B2:B3)"
ws["B4"].number_format = "#,##0.00"
wb.save(OUTPUT_PATH)
"""
        resp = handle_request(
            {
                "id": 10,
                "method": "transform_workbook",
                "params": {
                    "output_filename": "budget_with_total.xlsx",
                    "write_mode": "copy_augment",
                    "base_workbook_id": "wb_01",
                    "python_script": script,
                    "expected_checks": [
                        {"name": "total_2500", "sheet": "Budget", "cell": "B4", "expected_value": 2500}
                    ],
                    "description": "Augment corporate budget template with Total formula",
                },
            },
            ctx,
        )["result"]

        assert resp["status"] == "ok", resp
        data = resp["data"]
        assert data["write_mode_requested"] == "copy_augment"
        assert data["write_mode_applied"] == "copy_augment"
        assert data["complex_object_disclosure"] is None
        assert data["recalc_status"] == "recalculated_verified"
        assert data["post_write_gate"]["status"] == "PASS"
        assert data["source_unmodified"] is True
        assert _sha256(src) == before_sha

        out_path = Path(data["deliverable_path"])
        assert out_path.exists()
        assert out_path.parent == (ctx.session_dir / "deliverables").resolve()
        # Verify original corporate header fill was preserved by copy_augment!
        out_wb = openpyxl.load_workbook(out_path, data_only=False)
        assert out_wb["Budget"]["A1"].fill.start_color.rgb in ("001F4E78", "FF1F4E78")
        assert out_wb["Budget"]["B4"].value == "=SUM(B2:B3)"
        out_wb.close()
        out_wb_vals = openpyxl.load_workbook(out_path, data_only=True)
        assert out_wb_vals["Budget"]["B4"].value == 2500
        out_wb_vals.close()


def test_transform_workbook_tool_forces_clean_rebuild_on_complex_objects_with_disclosure(
    tmp_path: Path, complex_xlsm: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("SHEETLENS_SOFFICE_BIN", "none")
    before_sha = _sha256(complex_xlsm)

    with SessionContext(tmp_path / "sess_complex", complex_xlsm) as ctx:
        script = """
import openpyxl

assert WRITE_MODE == "clean_rebuild"
assert BASE_COPY_PATH is None
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Rebuilt"
ws.append(["month", "sales"])
ws.append(["Jan", 100])
ws.append(["Total", "=SUM(B2:B2)"])
ws.column_dimensions["A"].width = 14
ws.column_dimensions["B"].width = 14
ws["B2"].number_format = "#,##0"
ws["B3"].number_format = "#,##0"
ws.freeze_panes = "A2"
wb.save(OUTPUT_PATH)
"""
        resp = handle_request(
            {
                "id": 11,
                "method": "transform_workbook",
                "params": {
                    "output_filename": "rebuilt_from_complex.xlsx",
                    "write_mode": "copy_augment",
                    "base_workbook_id": "wb_01",
                    "python_script": script,
                    "description": "Rebuild complex xlsm safely",
                },
            },
            ctx,
        )["result"]

        assert resp["status"] == "ok", resp
        data = resp["data"]
        assert data["write_mode_requested"] == "copy_augment"
        assert data["write_mode_applied"] == "clean_rebuild"
        assert data["complex_object_disclosure"] is not None
        assert "charts" in data["complex_object_disclosure"]
        assert "vba" in data["complex_object_disclosure"]
        assert data["recalc_status"] == "static_only_uncached"
        assert data["post_write_gate"]["status"] == "WARN"
        assert data["source_unmodified"] is True
        assert _sha256(complex_xlsm) == before_sha


def test_transform_workbook_tool_returns_soft_blocked_and_withholds_deliverable_on_gate_fail(
    tmp_path: Path, clean_xlsx: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setenv("SHEETLENS_SOFFICE_BIN", "none")

    with SessionContext(tmp_path / "sess_fail", clean_xlsx) as ctx:
        bad_script = """
import openpyxl
from openpyxl.styles import Alignment

wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Broken"
ws.merge_cells("A1:B1")
ws["A1"] = "这是一段非常长且没有调高行高的中文合并表头说明，必然触发行高截断门禁失败，确保不会交付截断表格。"
ws["A1"].alignment = Alignment(wrap_text=True)
ws.column_dimensions["A"].width = 8
ws.column_dimensions["B"].width = 8
ws["A2"] = "BadFormula"
ws["B2"] = "=NoSuchSheet!A1"
ws.freeze_panes = "A2"
wb.save(OUTPUT_PATH)
"""
        resp = handle_request(
            {
                "id": 12,
                "method": "transform_workbook",
                "params": {
                    "output_filename": "broken_report.xlsx",
                    "write_mode": "clean_rebuild",
                    "python_script": bad_script,
                    "description": "Intentionally failing report",
                },
            },
            ctx,
        )["result"]

        assert resp["status"] == "soft_blocked"
        assert resp["error_code"] == ErrorCode.POST_WRITE_GATE_FAILED
        assert resp["data"]["deliverable_path"] is None
        assert resp["data"]["post_write_gate"]["status"] == "FAIL"
        assert not (ctx.session_dir / "deliverables" / "broken_report.xlsx").exists()
        assert any(a["tool"] == "transform_workbook" for a in resp["next_actions"])


