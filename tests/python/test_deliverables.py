"""Tests for Ticket 07: copy-on-write deliverables (``clean_csv``, ``clean_xlsx``, ``annotated_copy``)."""

from __future__ import annotations

import csv
import hashlib
import json
from pathlib import Path

import openpyxl
import pytest
from openpyxl.comments import Comment

import fixture_builder as fb
from sheetlens_engine import deliverables as deliv_mod
from sheetlens_engine.contracts import (
    ErrorCode,
    ExportDeliverableData,
    ExportDeliverableParams,
    LedgerRef,
    RuntimeContext,
    ToolEnvelope,
)
from sheetlens_engine.envelope import ok
from sheetlens_engine.session import SessionContext
from sheetlens_engine.worker import handle_request

REPO_ROOT = Path(__file__).resolve().parents[2]
SYNTH_DIR = REPO_ROOT / "eval" / "synthetic" / "workbooks"


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _call(
    ctx: SessionContext,
    method: str,
    params: dict | None = None,
    runtime: dict | None = None,
) -> dict:
    req: dict = {"id": 1, "method": method, "params": params or {}}
    if runtime is not None:
        req["runtime"] = runtime
    frame = handle_request(req, ctx)
    ToolEnvelope.model_validate(frame["result"])
    return frame["result"]


def _build_deliverable_xlsx(path: Path) -> Path:
    """Real `.xlsx` workbook with cached formulas, existing cell comments, summary rows, and tampered subtotal."""
    wb = openpyxl.Workbook()

    ws = wb.active
    ws.title = "Sales"
    ws.append(["区域", "门店", "1月", "2月", "合计"])
    ws.append(["华东", "上海店", 100, 200, "=SUM(C2:D2)"])
    ws.append(["华东", "杭州店", 150, 250, "=SUM(C3:D3)"])
    ws.append(["华东小计", None, 250, 450, "=SUM(C4:D4)"])
    ws.append(["华南", "广州店", 80, 120, "=SUM(C5:D5)"])
    ws.append(["总计", None, 330, 570, "=SUM(C6:D6)"])
    ws["B2"].comment = Comment("原始批注：重点门店", "analyst")

    ws2 = wb.create_sheet("Tampered")
    ws2.append(["部门", "预算", "实际"])
    ws2.append(["研发", 500, 520])
    ws2.append(["市场", 300, 280])
    ws2.append(["合计", 800, 999])  # mismatch on C4: recorded 999 vs recomputed 800

    wb.save(path)
    fb.patch_cells(
        path,
        fb.SHEET1,
        {
            "E2": '<c r="E2"><f>SUM(C2:D2)</f><v>300</v></c>',
            "E3": '<c r="E3"><f>SUM(C3:D3)</f><v>400</v></c>',
            "E4": '<c r="E4"><f>SUM(C4:D4)</f><v>700</v></c>',
            "E5": '<c r="E5"><f>SUM(C5:D5)</f><v>200</v></c>',
            "E6": '<c r="E6"><f>SUM(C6:D6)</f><v>900</v></c>',
        },
    )
    return path


@pytest.fixture
def deliv_xlsx(tmp_path: Path) -> Path:
    return _build_deliverable_xlsx(tmp_path / "source_sales.xlsx")


# ---------------------------------------------------------------------------
# 1. clean_csv: no __src_* columns, companion audit artifact, source untouched
# ---------------------------------------------------------------------------


def test_clean_csv_exports_canonical_table_without_src_cols_and_writes_audit_companion(
    tmp_path: Path,
    deliv_xlsx: Path,
):
    before_hash = _sha256(deliv_xlsx)
    with SessionContext(tmp_path / "sess_csv", deliv_xlsx) as ctx:
        norm = _call(ctx, "normalize_region", {"sheet": "Sales", "region_id": "Sales!R1", "table_name": "sales_clean"})
        assert norm["status"] == "ok"

        res = _call(
            ctx,
            "export_deliverable",
            {"format": "clean_csv", "output_name": "regional_sales.csv", "table_ids": ["sales_clean"]},
        )
        assert res["status"] == "ok", res
        d = res["data"]
        assert d["format"] == "clean_csv"
        assert d["source_unmodified"] is True
        assert d["degraded_reason"] is None
        assert d["table_ids"] == ["sales_clean"]

        csv_path = Path(d["artifact_path"])
        assert csv_path.exists()
        assert csv_path.parent == (ctx.session_dir / "deliverables").resolve()
        assert res["ledger_ref"]["artifact_path"] == str(csv_path)

        with csv_path.open("r", encoding="utf-8", newline="") as fh:
            rows = list(csv.reader(fh))
        assert rows[0] == ["区域", "门店", "1月", "2月", "合计"]
        assert all(not col.startswith("__src_") for col in rows[0])
        # Only the 3 detail rows are exported (summary rows 4 and 6 excluded)
        assert len(rows) == 4
        assert rows[1] == ["华东", "上海店", "100", "200", "300"]
        assert rows[2] == ["华东", "杭州店", "150", "250", "400"]
        assert rows[3] == ["华南", "广州店", "80", "120", "200"]

        # Companion normalization audit summary artifact is present
        assert len(d["artifacts"]) == 2
        companion_path = Path(d["artifacts"][1])
        assert companion_path.exists()
        assert companion_path.name.endswith("_audit_summary.json")
        companion = json.loads(companion_path.read_text(encoding="utf-8"))
        assert companion["exported_table_ids"] == ["sales_clean"]
        snap_tables = companion["audit_ledger_snapshot"]["tables"]
        assert snap_tables[0]["table_id"] == "sales_clean"
        assert snap_tables[0]["verification_basis"] == "reconciled"

    assert _sha256(deliv_xlsx) == before_hash


def test_clean_csv_rejects_unknown_or_soft_blocked_tables(tmp_path: Path, deliv_xlsx: Path):
    with SessionContext(tmp_path / "sess_block", deliv_xlsx) as ctx:
        # No tables normalized yet -> UNKNOWN_TABLE
        res_empty = _call(ctx, "export_deliverable", {"format": "clean_csv"})
        assert res_empty["status"] == "error"
        assert res_empty["error_code"] == ErrorCode.UNKNOWN_TABLE

        # Soft-blocked table (Tampered has reconciliation mismatch without override)
        soft = _call(ctx, "normalize_region", {"sheet": "Tampered", "region_id": "Tampered!R1", "table_name": "tampered_t"})
        assert soft["status"] == "soft_blocked"

        res_soft = _call(ctx, "export_deliverable", {"format": "clean_csv", "table_ids": ["tampered_t"]})
        assert res_soft["status"] == "error"
        assert res_soft["error_code"] == ErrorCode.TABLE_NOT_ALLOWED


# ---------------------------------------------------------------------------
# 2. clean_xlsx: clean table sheets + mechanical Audit Summary from snapshot
# ---------------------------------------------------------------------------


def test_clean_xlsx_renders_clean_tables_and_mechanical_audit_summary_from_snapshot(
    tmp_path: Path,
    deliv_xlsx: Path,
):
    before_hash = _sha256(deliv_xlsx)
    with SessionContext(tmp_path / "sess_xlsx", deliv_xlsx) as ctx:
        assert _call(ctx, "normalize_region", {"sheet": "Sales", "region_id": "Sales!R1", "table_name": "sales_clean"})["status"] == "ok"
        assert (
            _call(
                ctx,
                "normalize_region",
                {
                    "sheet": "Tampered",
                    "region_id": "Tampered!R1",
                    "table_name": "budget_override",
                    "override_gates": [
                        {
                            "gate_id": "G2_SUMMARY_RECONCILIATION",
                            "reason": "Confirmed row 4 manual adjustment with finance controller",
                        }
                    ],
                },
            )["status"]
            == "ok"
        )

        runtime_payload = {
            "allowed_tables": ["sales_clean", "budget_override"],
            "audit_ledger_snapshot": {
                "session_id": "sess-audit-99",
                "generated_at": "2026-11-29T12:00:00Z",
                "tables": [
                    {
                        "table_id": "sales_clean",
                        "table_name": "sales_clean",
                        "version": 1,
                        "active": True,
                        "sheet": "Sales",
                        "source_range": "A1:E6",
                        "status": "query_ready",
                        "verification_basis": "reconciled",
                        "row_count": 3,
                        "excluded_summary_rows": [
                            {"row": 4, "level": "group", "label": "华东小计"},
                            {"row": 6, "level": "total", "label": "总计"},
                        ],
                        "excluded_hidden_rows": [],
                    },
                    {
                        "table_id": "budget_override",
                        "table_name": "budget_override",
                        "version": 1,
                        "active": True,
                        "sheet": "Tampered",
                        "source_range": "A1:C4",
                        "status": "overridden",
                        "verification_basis": "mismatch",
                        "row_count": 2,
                        "gate_overrides": [
                            {
                                "table_id": "budget_override",
                                "gate_id": "G2_SUMMARY_RECONCILIATION",
                                "reason": "Confirmed row 4 manual adjustment with finance controller",
                            }
                        ],
                        "table_traps": [
                            {
                                "kind": "trap",
                                "id": "TRAP_GHOST_GROUP",
                                "severity": "WARN",
                                "message": "Ghost group detected on 部门",
                                "cells": ["Tampered!A2", "Tampered!A3"],
                            }
                        ],
                    },
                ],
                "queries": [
                    {
                        "query_id": "q_01",
                        "sql": "SELECT sum(\"1月\") FROM sales_clean",
                        "table_ids": ["sales_clean"],
                        "provenance_granularity": "group_compressed",
                        "query_traps": [],
                    }
                ],
                "gate_overrides": [
                    {
                        "table_id": "budget_override",
                        "gate_id": "G2_SUMMARY_RECONCILIATION",
                        "reason": "Confirmed row 4 manual adjustment with finance controller",
                    }
                ],
                "reconciliation_mismatches": [
                    {
                        "table_id": "budget_override",
                        "summary_row": 4,
                        "level": "total",
                        "column": "实际",
                        "recorded": 999.0,
                        "recomputed": 800.0,
                        "cells": ["Tampered!C4"],
                    }
                ],
                "ambiguity_points": [
                    {
                        "ambiguity_type": "reconciliation_mismatch",
                        "summary_with_findings": "Tampered!C4 recorded 999 vs detail sum 800",
                        "options": [
                            {"id": "detail", "label": "Use detail sum", "impact": "800"},
                            {"id": "recorded", "label": "Use recorded total", "impact": "999"},
                        ],
                        "default_option_id": "detail",
                        "selected_option_id": "detail",
                        "mode": "eval_auto",
                        "assumed": True,
                    }
                ],
                "critic_verdicts": [
                    {
                        "status": "WARN",
                        "attempt": 1,
                        "findings": [
                            {
                                "kind": "sample_overlap",
                                "severity": "low",
                                "detail": "Verify Q1 vs Jan+Feb scope",
                                "evidence_query_id": "q_01",
                            }
                        ],
                    }
                ],
                "critic_unresolved_conflict": False,
                "unverified_by_sql": False,
            },
        }

        res = _call(
            ctx,
            "export_deliverable",
            {"format": "clean_xlsx", "output_name": "clean_bundle.xlsx"},
            runtime=runtime_payload,
        )
        assert res["status"] == "ok", res
        d = res["data"]
        out_path = Path(d["artifact_path"])
        assert out_path.exists()
        assert d["table_ids"] == ["sales_clean", "budget_override"]

        wb = openpyxl.load_workbook(out_path, data_only=True)
        try:
            assert wb.sheetnames == ["sales_clean", "budget_override", "Audit Summary"]

            ws_sales = wb["sales_clean"]
            sales_rows = list(ws_sales.iter_rows(values_only=True))
            assert sales_rows[0] == ("区域", "门店", "1月", "2月", "合计")
            assert len(sales_rows) == 4
            assert sales_rows[1] == ("华东", "上海店", 100, 200, 300)

            ws_audit = wb["Audit Summary"]
            audit_text = "\n".join(
                " | ".join(str(c) for c in row if c is not None)
                for row in ws_audit.iter_rows(values_only=True)
            )
            assert "sess-audit-99" in audit_text
            assert "Confirmed row 4 manual adjustment with finance controller" in audit_text
            assert "reconciled" in audit_text
            assert "mismatch" in audit_text
            assert "TRAP_GHOST_GROUP" in audit_text
            assert "q_01" in audit_text
            assert "Tampered!C4" in audit_text
            assert "sample_overlap" in audit_text
        finally:
            wb.close()

    assert _sha256(deliv_xlsx) == before_hash


# ---------------------------------------------------------------------------
# 3. Normal annotated_copy: values & formulas untouched, yellow fills + comments
# ---------------------------------------------------------------------------


def test_annotated_copy_normal_xlsx_preserves_values_and_formulas_and_applies_highlights(
    tmp_path: Path,
    deliv_xlsx: Path,
):
    before_hash = _sha256(deliv_xlsx)
    with SessionContext(tmp_path / "sess_ann", deliv_xlsx) as ctx:
        assert _call(ctx, "normalize_region", {"sheet": "Sales", "region_id": "Sales!R1", "table_name": "sales_clean"})["status"] == "ok"
        assert (
            _call(
                ctx,
                "normalize_region",
                {
                    "sheet": "Tampered",
                    "region_id": "Tampered!R1",
                    "table_name": "tampered_ok",
                    "override_gates": [
                        {"gate_id": "G2_SUMMARY_RECONCILIATION", "reason": "Detail rows verified via peek_region"}
                    ],
                },
            )["status"]
            == "ok"
        )

        res = _call(
            ctx,
            "export_deliverable",
            {
                "format": "annotated_copy",
                "output_name": "review_copy.xlsx",
                "annotations": [
                    {
                        "sheet": "Sales",
                        "cell": "B2",
                        "message": "核实上海店1月促销返利口径",
                        "severity": "info",
                    },
                    {
                        "sheet": "Tampered",
                        "cell": "C4",
                        "message": "合计行账实不符：表内999 vs 明细800",
                        "severity": "error",
                    },
                ],
            },
        )
        assert res["status"] == "ok", res
        d = res["data"]
        assert d["format"] == "annotated_copy"
        assert d["degraded_reason"] is None
        assert d["source_unmodified"] is True
        assert d["annotations_applied"] >= 2

        out_path = Path(d["artifact_path"])
        assert out_path.exists()

        # Open with data_only=False to verify existing formulas & original values are 100% intact
        wb = openpyxl.load_workbook(out_path, data_only=False)
        try:
            assert "Sales" in wb.sheetnames
            assert "Tampered" in wb.sheetnames
            assert "SL_sales_clean" in wb.sheetnames
            assert "SL_tampered_ok" in wb.sheetnames
            assert "Audit Summary" in wb.sheetnames

            ws_sales = wb["Sales"]
            # Original data values untouched
            assert ws_sales["B2"].value == "上海店"
            assert ws_sales["C2"].value == 100
            assert ws_sales["D2"].value == 200
            # Existing formulas untouched!
            assert ws_sales["E2"].value == "=SUM(C2:D2)"
            assert ws_sales["E3"].value == "=SUM(C3:D3)"
            assert ws_sales["E4"].value == "=SUM(C4:D4)"
            assert ws_sales["E6"].value == "=SUM(C6:D6)"

            # Yellow highlight fill + appended comment on B2 (preserving existing comment!)
            assert ws_sales["B2"].fill.fill_type == "solid"
            assert ws_sales["B2"].fill.start_color.rgb.endswith("FFF59D")
            assert ws_sales["B2"].comment is not None
            assert "原始批注：重点门店" in ws_sales["B2"].comment.text
            assert "核实上海店1月促销返利口径" in ws_sales["B2"].comment.text

            # Tampered!C4 highlighted with yellow fill and comment without mutating 999
            ws_tamp = wb["Tampered"]
            assert ws_tamp["C4"].value == 999
            assert ws_tamp["C4"].fill.fill_type == "solid"
            assert ws_tamp["C4"].fill.start_color.rgb.endswith("FFF59D")
            assert ws_tamp["C4"].comment is not None
            assert "合计行账实不符" in ws_tamp["C4"].comment.text

            # Appended clean sheet has no __src_* columns
            ws_clean = wb["SL_sales_clean"]
            clean_headers = [c.value for c in ws_clean[1]]
            assert clean_headers == ["区域", "门店", "1月", "2月", "合计"]
        finally:
            wb.close()

    # Byte-for-byte immutability of original source .xlsx
    assert _sha256(deliv_xlsx) == before_hash


# ---------------------------------------------------------------------------
# 4. Safe fallback annotated_copy: real chart workbook, pivot/VBA xlsm, and CSV
# ---------------------------------------------------------------------------


def test_annotated_copy_degrades_safely_on_real_chart_embedded_synthetic_workbook(tmp_path: Path):
    chart_wb_path = SYNTH_DIR / "09_chart_embedded_product_report.xlsx"
    if not chart_wb_path.exists():
        pytest.skip("09_chart_embedded_product_report.xlsx not present")

    before_hash = _sha256(chart_wb_path)
    with SessionContext(tmp_path / "sess_chart09", chart_wb_path) as ctx:
        insp = _call(ctx, "inspect_workbook")
        assert insp["status"] == "ok"
        assert insp["data"]["has_complex_objects"]["charts"] is True
        first_sheet = insp["data"]["sheets"][0]["name"]
        first_region = insp["data"]["sheets"][0]["regions"][0]["region_id"]

        norm = _call(
            ctx,
            "normalize_region",
            {
                "sheet": first_sheet,
                "region_id": first_region,
                "table_name": "prod_report",
                "override_gates": [
                    {"gate_id": "G2_SUMMARY_RECONCILIATION", "reason": "Verified detail rows on product report"},
                    {"gate_id": "G5_UNIT_SCALE", "reason": "Verified unit scale on product report"},
                ],
            },
        )
        assert norm["status"] == "ok", norm

        res = _call(
            ctx,
            "export_deliverable",
            {
                "format": "annotated_copy",
                "annotations": [
                    {"sheet": first_sheet, "cell": "B5", "message": "嵌入式图表工作簿异常标记", "severity": "warn"}
                ],
            },
        )
        assert res["status"] == "ok", res
        d = res["data"]
        assert d["source_unmodified"] is True
        assert d["degraded_reason"] is not None
        assert "charts" in d["degraded_reason"].lower()

        out_path = Path(d["artifact_path"])
        assert out_path.exists()
        wb = openpyxl.load_workbook(out_path, data_only=True)
        try:
            assert "Anomaly Findings" in wb.sheetnames
            assert "prod_report" in wb.sheetnames
            assert "Audit Summary" in wb.sheetnames

            findings_text = "\n".join(
                " | ".join(str(c) for c in row if c is not None)
                for row in wb["Anomaly Findings"].iter_rows(values_only=True)
            )
            assert "嵌入式图表工作簿异常标记" in findings_text
            assert "charts" in findings_text.lower()
        finally:
            wb.close()

    assert _sha256(chart_wb_path) == before_hash


def test_annotated_copy_degrades_safely_on_pivot_and_vba_xlsm_and_csv(
    tmp_path: Path,
    complex_xlsm: Path,
    utf8_csv: Path,
):
    xlsm_hash = _sha256(complex_xlsm)
    csv_hash = _sha256(utf8_csv)

    # 1. Pivot + VBA + Chart .xlsm
    with SessionContext(tmp_path / "sess_xlsm", complex_xlsm) as ctx:
        assert _call(ctx, "normalize_region", {"sheet": "Data", "region_id": "Data!R1", "table_name": "monthly_data"})["status"] == "ok"
        res = _call(
            ctx,
            "export_deliverable",
            {
                "format": "annotated_copy",
                "annotations": [{"sheet": "Data", "cell": "B2", "message": "Check Jan sales", "severity": "info"}],
            },
        )
        assert res["status"] == "ok", res
        reason = res["data"]["degraded_reason"]
        assert reason is not None
        assert "charts" in reason and "pivot_tables" in reason and "vba" in reason

    # 2. CSV source workbook
    with SessionContext(tmp_path / "sess_csv_src", utf8_csv) as ctx:
        assert (
            _call(
                ctx,
                "normalize_region",
                {
                    "sheet": utf8_csv.stem,
                    "data_range": "A1:D5",
                    "table_name": "csv_stores",
                    "unit_map": {"收入": "元"},
                    "override_gates": [
                        {"gate_id": "G2_SUMMARY_RECONCILIATION", "reason": "CSV total row excluded after unit conversion"}
                    ],
                },
            )["status"]
            == "ok"
        )
        res_csv = _call(
            ctx,
            "export_deliverable",
            {
                "format": "annotated_copy",
                "output_name": "csv_review.csv",
                "annotations": [{"sheet": utf8_csv.stem, "cell": "C4", "message": "15.2万单位混用", "severity": "warn"}],
            },
        )
        assert res_csv["status"] == "ok", res_csv
        d_csv = res_csv["data"]
        assert d_csv["degraded_reason"] is not None
        assert "csv" in d_csv["degraded_reason"].lower()
        out_xlsx = Path(d_csv["artifact_path"])
        assert out_xlsx.suffix == ".xlsx" and out_xlsx.exists()

        wb = openpyxl.load_workbook(out_xlsx, data_only=True)
        try:
            assert set(wb.sheetnames) >= {"Anomaly Findings", "csv_stores", "Audit Summary"}
        finally:
            wb.close()

    assert _sha256(complex_xlsm) == xlsm_hash
    assert _sha256(utf8_csv) == csv_hash


# ---------------------------------------------------------------------------
# 5. Path traversal protection & Ticket 08 html_report pluggable hook
# ---------------------------------------------------------------------------


def test_output_name_path_traversal_is_confined_to_session_deliverables_dir(
    tmp_path: Path,
    deliv_xlsx: Path,
):
    with SessionContext(tmp_path / "sess_trav", deliv_xlsx) as ctx:
        assert _call(ctx, "normalize_region", {"sheet": "Sales", "region_id": "Sales!R1", "table_name": "sales_t"})["status"] == "ok"
        deliverables_dir = (ctx.session_dir / "deliverables").resolve()

        for malicious_name, fmt in [
            ("../../escaped_root.csv", "clean_csv"),
            ("../outside_session.xlsx", "clean_xlsx"),
            ("/tmp/absolute_hijack.xlsx", "annotated_copy"),
            ("..\\..\\win_traversal.xlsx", "clean_xlsx"),
        ]:
            res = _call(ctx, "export_deliverable", {"format": fmt, "output_name": malicious_name})
            assert res["status"] == "ok", res
            art_path = Path(res["data"]["artifact_path"]).resolve()
            assert art_path.parent == deliverables_dir
            assert art_path.exists()
            for a in res["data"]["artifacts"]:
                ap = Path(a).resolve()
                assert ap.parent == deliverables_dir

        assert not (tmp_path / "escaped_root.csv").exists()
        assert not (tmp_path / "outside_session.xlsx").exists()


def test_html_report_hook_returns_not_implemented_until_registered(tmp_path: Path, deliv_xlsx: Path):
    spec_payload = {
        "title": "Sales Evidence Report",
        "executive_summary_template": "Total={{q_01[0].total}}",
        "kpi_cards": [],
        "sections": [],
    }
    with SessionContext(tmp_path / "sess_hook", deliv_xlsx) as ctx:
        # Before Ticket 08 registers html_report, returns NOT_IMPLEMENTED cleanly
        if "html_report" not in deliv_mod._EXPORTERS:
            res = _call(ctx, "export_deliverable", {"format": "html_report", "report_spec": spec_payload})
            assert res["status"] == "error"
            assert res["error_code"] == ErrorCode.NOT_IMPLEMENTED

        # Registering a custom html_report exporter via register_deliverable_exporter works seamlessly
        prev = deliv_mod._EXPORTERS.get("html_report")

        def _fake_html_exporter(params: ExportDeliverableParams, c: SessionContext, rt: RuntimeContext):
            out = deliv_mod.resolve_deliverable_path(c, params.output_name, "evidence_report", ".html")
            out.write_text("<html><body>ok</body></html>", encoding="utf-8")
            return ok(
                ExportDeliverableData(
                    format="html_report",
                    artifact_path=str(out),
                    artifacts=[str(out)],
                    table_ids=[],
                ),
                ledger_ref=LedgerRef(artifact_path=str(out)),
            )

        deliv_mod.register_deliverable_exporter("html_report", _fake_html_exporter)
        try:
            res_ok = _call(
                ctx,
                "export_deliverable",
                {"format": "html_report", "output_name": "report.html", "report_spec": spec_payload},
            )
            assert res_ok["status"] == "ok", res_ok
            assert Path(res_ok["data"]["artifact_path"]).read_text(encoding="utf-8") == "<html><body>ok</body></html>"
        finally:
            if prev is None:
                deliv_mod._EXPORTERS.pop("html_report", None)
            else:
                deliv_mod.register_deliverable_exporter("html_report", prev)


def test_annotated_copy_succeeds_on_readonly_source_workbook(tmp_path: Path):
    import shutil

    src = Path(__file__).resolve().parents[2] / "eval" / "synthetic" / "workbooks" / "01_finance_pnl_q3.xlsx"
    ro_copy = tmp_path / "readonly_pnl.xlsx"
    shutil.copyfile(src, ro_copy)
    ro_copy.chmod(0o444)
    try:
        with SessionContext(tmp_path / "s_ro", ro_copy) as ctx:
            res = _call(
                ctx,
                "export_deliverable",
                {
                    "format": "annotated_copy",
                    "output_name": "ro_annotated.xlsx",
                    "annotations": [{"sheet": "利润表", "cell": "C12", "message": "Mismatch +120", "severity": "error"}],
                },
            )
            assert res["status"] == "ok", res
            out_path = Path(res["data"]["artifact_path"])
            assert out_path.exists()
            assert res["data"]["annotations_applied"] == 1
    finally:
        ro_copy.chmod(0o644)
