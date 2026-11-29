"""Tests for Ticket 02: ``inspect_workbook``, ``search_workbook``, ``peek_region``, and ``_viewport_slice``."""

from __future__ import annotations

from pathlib import Path

import openpyxl
import pytest

import fixture_builder as fb
from sheetlens_engine import registry
from sheetlens_engine.contracts import (
    NOTICE_CAP_CLAMPED,
    PEEK_MAX_ROWS_CAP,
    PRIMITIVE_TOOLS,
    SEARCH_MAX_LIMIT,
    ToolEnvelope,
)
from sheetlens_engine.session import SessionContext
from sheetlens_engine.worker import handle_request

REPO_ROOT = Path(__file__).resolve().parents[2]
SYNTH_DIR = REPO_ROOT / "eval" / "synthetic" / "workbooks"


def _call(ctx: SessionContext, method: str, params: dict | None = None) -> dict:
    frame = handle_request({"id": 1, "method": method, "params": params or {}}, ctx)
    ToolEnvelope.model_validate(frame["result"])
    return frame["result"]


def _build_multi_table_xlsx(path: Path) -> Path:
    """Real multi-table workbook: side-by-side + stacked + tall 65-row sheet + empty sheet."""
    wb = openpyxl.Workbook()

    # Sheet 1: wide banner + two side-by-side tables (separated by blank col E) + footnote
    ws1 = wb.active
    ws1.title = "SideBySide"
    ws1["A1"] = "2024 Q1 Dual Table Report"
    ws1.merge_cells("A1:H1")
    # Left table A3:D8
    ws1["A3"], ws1["B3"], ws1["C3"], ws1["D3"] = "Region", "Jan", "Feb", "Total"
    for r, (reg, a, b) in enumerate([("East", 10, 20), ("West", 15, 25)], start=4):
        ws1.cell(r, 1, reg)
        ws1.cell(r, 2, a)
        ws1.cell(r, 3, b)
        ws1.cell(r, 4, a + b)
    ws1["A6"], ws1["B6"], ws1["C6"], ws1["D6"] = "Subtotal", 25, 45, 70
    ws1["A7"], ws1["B7"], ws1["C7"], ws1["D7"] = "North", 5, 5, 10
    ws1["A8"], ws1["B8"], ws1["C8"], ws1["D8"] = "Grand Total", 30, 50, 80
    # Right table F3:H6 (blank col E)
    ws1["F3"], ws1["G3"], ws1["H3"] = "Region", "Target", "Rate"
    ws1["F4"], ws1["G4"], ws1["H4"] = "East", 28, 1.07
    ws1["F5"], ws1["G5"], ws1["H5"] = "West", 42, 0.95
    ws1["F6"], ws1["G6"], ws1["H6"] = "Total", 70, 1.0
    ws1["A10"] = "Note: Left is actuals, right is target."

    # Sheet 2: vertically stacked tables with sub-banners directly above headers + footnote
    ws2 = wb.create_sheet("Stacked")
    ws2["A1"] = "表一：收入"
    ws2["A2"], ws2["B2"], ws2["C2"] = "部门", "Q1", "Q2"
    ws2["A3"], ws2["B3"], ws2["C3"] = "软件", 100, 120
    ws2["A4"], ws2["B4"], ws2["C4"] = "合计", 100, 120
    ws2["A6"] = "表二：成本"
    ws2["A7"], ws2["B7"], ws2["C7"] = "部门", "Q1", "Q2"
    ws2["A8"], ws2["B8"], ws2["C8"] = "软件", 60, 70
    ws2["A9"], ws2["B9"], ws2["C9"] = "合计", 60, 70
    ws2["A11"] = "注：成本含折旧。"

    # Sheet 3: 65 rows + hidden rows + 150 searchable matches for cap/truncation tests
    ws3 = wb.create_sheet("Tall")
    ws3["A1"], ws3["B1"], ws3["C1"] = "id", "tag", "val"
    for idx in range(1, 65):
        r = idx + 1
        ws3.cell(r, 1, f"ID-{idx:03d}")
        ws3.cell(r, 2, f"match_token_{idx:03d}")
        ws3.cell(r, 3, idx * 10)
        if idx in (3, 10):
            ws3.row_dimensions[r].hidden = True

    # Sheet 4: completely empty
    wb.create_sheet("Empty")
    wb.save(path)
    return path


@pytest.fixture(scope="module")
def multi_xlsx(tmp_path_factory) -> Path:
    return _build_multi_table_xlsx(tmp_path_factory.mktemp("disc") / "multi.xlsx")


# ---------------------------------------------------------------------------
# inspect_workbook
# ---------------------------------------------------------------------------


def test_inspect_dirty_workbook_sheet_map(tmp_path, dirty_xlsx):
    with SessionContext(tmp_path / "s", dirty_xlsx) as ctx:
        res = _call(ctx, "inspect_workbook")
        assert res["status"] == "ok"
        d = res["data"]
        assert d["format"] == "xlsx"
        assert d["workbook_name"] == "dirty_sales.xlsx"
        assert d["has_complex_objects"] == {"charts": False, "pivot_tables": False, "vba": False}
        assert [s["name"] for s in d["sheets"]] == [fb.MAIN_SHEET, "隐藏页", "Dates"]

        main = d["sheets"][0]
        assert main["state"] == "visible" and main["dimensions"] == "A1:F12"
        assert (main["hidden_rows"], main["hidden_cols"], main["filtered_rows"]) == (2, 1, 1)
        assert (main["formula_errors"], main["uncached_formulas"], main["comments"]) == (2, 2, 1)
        assert main["merged_ranges"] == 5

        assert len(main["regions"]) == 1
        reg = main["regions"][0]
        assert reg["region_id"] == f"{fb.MAIN_SHEET}!R1"
        assert reg["range"] == "A2:E11"
        assert reg["title_rows"] == [1]
        assert reg["header_rows"] == [2, 3]
        assert reg["summary_rows"] == [
            {"row": 8, "level": "group", "label": "小计"},
            {"row": 9, "level": "total", "label": "总计"},
        ]
        assert reg["footnote_rows"] == [12]

        # sheets filter & unknown sheet error
        filtered = _call(ctx, "inspect_workbook", {"sheets": ["Dates"]})
        assert [s["name"] for s in filtered["data"]["sheets"]] == ["Dates"]
        err = _call(ctx, "inspect_workbook", {"sheets": ["NoSuch"]})
        assert err["status"] == "error" and err["error_code"] == "SHEET_NOT_FOUND"


def test_inspect_multi_table_side_by_side_stacked_and_empty(tmp_path, multi_xlsx):
    with SessionContext(tmp_path / "s", multi_xlsx) as ctx:
        d = _call(ctx, "inspect_workbook")["data"]
        by_name = {s["name"]: s for s in d["sheets"]}

        # Side-by-side tables do not merge across blank column E, and share top title row 1
        sbs = by_name["SideBySide"]["regions"]
        assert len(sbs) == 2
        assert sbs[0]["range"] == "A3:D8" and sbs[0]["title_rows"] == [1] and sbs[0]["header_rows"] == [3]
        assert sbs[0]["summary_rows"] == [
            {"row": 6, "level": "group", "label": "Subtotal"},
            {"row": 8, "level": "total", "label": "Grand Total"},
        ]
        assert sbs[1]["range"] == "F3:H6" and sbs[1]["title_rows"] == [1] and sbs[1]["header_rows"] == [3]
        assert sbs[1]["summary_rows"] == [{"row": 6, "level": "total", "label": "Total"}]
        assert sbs[0]["footnote_rows"] == [10]

        # Stacked tables keep separate sub-banners and footnote without swallowing
        stk = by_name["Stacked"]["regions"]
        assert len(stk) == 2
        assert stk[0]["range"] == "A2:C4" and stk[0]["title_rows"] == [1] and stk[0]["header_rows"] == [2]
        assert stk[1]["range"] == "A7:C9" and stk[1]["title_rows"] == [6] and stk[1]["header_rows"] == [7]
        assert stk[1]["footnote_rows"] == [11]

        # Empty sheet
        emp = by_name["Empty"]
        assert emp["dimensions"] is None and emp["max_row"] == 0 and emp["regions"] == []


def test_inspect_complex_objects_and_csv(tmp_path, complex_xlsm, utf8_csv):
    with SessionContext(tmp_path / "s1", complex_xlsm) as ctx:
        d = _call(ctx, "inspect_workbook")["data"]
        assert d["has_complex_objects"] == {"charts": True, "pivot_tables": True, "vba": True}
    with SessionContext(tmp_path / "s2", utf8_csv) as ctx:
        d = _call(ctx, "inspect_workbook")["data"]
        assert d["format"] == "csv" and d["has_complex_objects"] == {"charts": False, "pivot_tables": False, "vba": False}
        (sh,) = d["sheets"]
        assert sh["hidden_rows"] == 0 and sh["formula_errors"] == 0 and len(sh["regions"]) == 1
        assert sh["regions"][0]["summary_rows"] == [{"row": 5, "level": "total", "label": "合计"}]


def test_inspect_real_synthetic_workbooks(tmp_path):
    if not SYNTH_DIR.exists():
        pytest.skip("synthetic workbooks not present")

    with SessionContext(tmp_path / "s1", SYNTH_DIR / "01_finance_pnl_q3.xlsx") as ctx:
        pnl = _call(ctx, "inspect_workbook")["data"]["sheets"][0]
        reg = pnl["regions"][0]
        assert reg["range"] == "A4:H16" and reg["header_rows"] == [4, 5] and reg["title_rows"] == [1, 2, 3]
        assert reg["footnote_rows"] == [18]
        assert [(x["row"], x["level"]) for x in reg["summary_rows"]] == [
            (9, "group"), (12, "group"), (15, "group"), (16, "total")
        ]

    with SessionContext(tmp_path / "s2", SYNTH_DIR / "02_regional_sales_vs_target.xlsx") as ctx:
        regs = _call(ctx, "inspect_workbook")["data"]["sheets"][0]["regions"]
        assert len(regs) == 2
        assert regs[0]["range"] == "A4:I16" and regs[1]["range"] == "K4:O16"
        assert len(regs[0]["summary_rows"]) == 4 and regs[0]["summary_rows"][-1]["label"] == "全国合计"

    with SessionContext(tmp_path / "s7", SYNTH_DIR / "07_budget_vs_actual_stacked.xlsx") as ctx:
        regs = _call(ctx, "inspect_workbook", {"sheets": ["预算实际对照"]})["data"]["sheets"][0]["regions"]
        assert len(regs) == 2
        assert regs[0]["range"] == "A4:F9" and regs[1]["range"] == "A12:F17"
        assert regs[1]["footnote_rows"] == [19]

    with SessionContext(tmp_path / "s9", SYNTH_DIR / "09_chart_embedded_product_report.xlsx") as ctx:
        d = _call(ctx, "inspect_workbook")["data"]
        assert d["has_complex_objects"]["charts"] is True


# ---------------------------------------------------------------------------
# search_workbook
# ---------------------------------------------------------------------------


def test_search_workbook_scopes_regex_and_region_id(tmp_path, dirty_xlsx):
    with SessionContext(tmp_path / "s", dirty_xlsx) as ctx:
        # Substring (case-insensitive) across values
        r1 = _call(ctx, "search_workbook", {"query": "天河", "scope": "values"})["data"]
        assert r1["total_matches"] == 1 and not r1["truncated"]
        assert r1["matches"][0]["cell"] == "B4"
        assert r1["matches"][0]["match_in"] == "values"
        assert r1["matches"][0]["region_id"] == f"{fb.MAIN_SHEET}!R1"
        assert "广州天河店" in r1["matches"][0]["row_preview"]

        # Formula search
        r2 = _call(ctx, "search_workbook", {"query": r"^=SUM\(", "mode": "regex", "scope": "formulas"})["data"]
        assert r2["total_matches"] == 2
        assert [(m["cell"], m["formula"]) for m in r2["matches"]] == [
            ("C8", "=SUM(C4:C7)"),
            ("D8", "=SUM(D4:D7)"),
        ]

        # Comment search (A12 sits in footnote row outside reg.range -> region_id is None)
        r3 = _call(ctx, "search_workbook", {"query": "未审计", "scope": "comments"})["data"]
        assert r3["total_matches"] == 1
        assert r3["matches"][0]["cell"] == "A12"
        assert r3["matches"][0]["match_in"] == "comments"
        assert r3["matches"][0]["comment"] == "备注：未审计"
        assert r3["matches"][0]["region_id"] is None

        # Invalid regex
        bad = _call(ctx, "search_workbook", {"query": "[unclosed", "mode": "regex"})
        assert bad["status"] == "error" and bad["error_code"] == "INVALID_PARAMS"


def test_search_workbook_truncation_and_hard_cap(tmp_path, multi_xlsx):
    with SessionContext(tmp_path / "s", multi_xlsx) as ctx:
        # Default limit=30 truncates 64 matches
        res = _call(ctx, "search_workbook", {"query": "match_token_", "sheets": ["Tall"]})
        d = res["data"]
        assert d["total_matches"] == 64 and d["truncated"] is True and len(d["matches"]) == 30
        assert res["gates_and_traps"] == []

        # Requesting limit > 100 clamps to 100 with WARN notice
        over = _call(ctx, "search_workbook", {"query": "ID-", "sheets": ["Tall"], "limit": 250})
        assert len(over["data"]["matches"]) == 64 and over["data"]["truncated"] is False
        assert over["gates_and_traps"][0]["id"] == NOTICE_CAP_CLAMPED
        assert over["gates_and_traps"][0]["severity"] == "WARN"
        assert over["gates_and_traps"][0]["details"]["clamped"] == SEARCH_MAX_LIMIT


# ---------------------------------------------------------------------------
# peek_region
# ---------------------------------------------------------------------------


def test_peek_region_cells_hazards_and_include_hidden(tmp_path, dirty_xlsx):
    with SessionContext(tmp_path / "s", dirty_xlsx) as ctx:
        res = _call(ctx, "peek_region", {"sheet": fb.MAIN_SHEET, "range": "A1:F12"})
        d = res["data"]
        assert d["rows_returned"] == 12 and d["truncated"] is False
        assert d["hazards"] == {"hidden_rows": 2, "formula_errors": 2, "uncached_formulas": 2}

        by_coord = {c["coord"]: c for row in d["rows"] for c in row["cells"]}
        assert by_coord["E4"]["formula"] == "=C4-D4" and by_coord["E4"]["value"] == 400.5
        assert by_coord["E7"]["hazard_tag"] == "uncached_formula" and by_coord["E7"]["formula"] == "=C7-D7"
        assert by_coord["E8"]["hazard_tag"] == "formula_error" and by_coord["E8"]["value"] == "#DIV/0!"
        assert by_coord["A10"]["number_format"] == "yyyy-mm-dd" and by_coord["A10"]["data_type"] == "date"
        assert by_coord["E10"]["number_format"] == "0.00%"
        assert by_coord["D2"]["merge_anchor"] == "C2" and by_coord["D2"]["hazard_tag"] == "merged"
        assert by_coord["B6"]["is_hidden_row"] is True and by_coord["B6"]["hazard_tag"] == "hidden"
        assert by_coord["F4"]["is_hidden_col"] is True and by_coord["F4"]["hazard_tag"] == "hidden"
        assert by_coord["A12"]["comment"] == "备注：未审计"

        # include_hidden=False omits hidden rows 6 and 11, while hazards still reports hidden_rows=2
        vis = _call(ctx, "peek_region", {"sheet": fb.MAIN_SHEET, "range": "A1:F12", "include_hidden": False})["data"]
        assert [r["row"] for r in vis["rows"]] == [1, 2, 3, 4, 5, 7, 8, 9, 10, 12]
        assert vis["hazards"]["hidden_rows"] == 2


def test_peek_region_hard_cap_40_rows(tmp_path, multi_xlsx):
    with SessionContext(tmp_path / "s", multi_xlsx) as ctx:
        # Request 60 rows -> clamped to 40 with WARN notice + truncated=True
        res = _call(ctx, "peek_region", {"sheet": "Tall", "range": "A1:C65", "max_rows": 60})
        d = res["data"]
        assert d["rows_returned"] == PEEK_MAX_ROWS_CAP == 40
        assert d["range"] == "A1:C40"
        assert d["truncated"] is True
        # Whole requested region A1:C65 has 2 hidden rows (rows 4 and 11)
        assert d["hazards"]["hidden_rows"] == 2
        assert res["gates_and_traps"][0]["id"] == NOTICE_CAP_CLAMPED
        assert res["gates_and_traps"][0]["severity"] == "WARN"


# ---------------------------------------------------------------------------
# _viewport_slice (internal non-LLM RPC)
# ---------------------------------------------------------------------------


def test_viewport_slice_is_internal_and_paginates_with_summary_and_hidden_tags(tmp_path, dirty_xlsx):
    assert "_viewport_slice" not in PRIMITIVE_TOOLS
    assert registry.get_tool("_viewport_slice").internal is True

    with SessionContext(tmp_path / "s", dirty_xlsx) as ctx:
        p1 = _call(ctx, "_viewport_slice", {"sheet": fb.MAIN_SHEET, "start_row": 1, "end_row": 8})["data"]
        assert (p1["start_row"], p1["end_row"], p1["total_rows"], p1["has_more"]) == (1, 8, 12, True)
        by_row = {r["row"]: r for r in p1["rows"]}
        assert by_row[6]["is_hidden"] is True
        assert by_row[8]["summary_tag"] == "group"
        assert by_row[4]["summary_tag"] is None

        p2 = _call(ctx, "_viewport_slice", {"sheet": fb.MAIN_SHEET, "start_row": 9, "end_row": 20})["data"]
        assert (p2["start_row"], p2["end_row"], p2["total_rows"], p2["has_more"]) == (9, 12, 12, False)
        assert p2["rows"][0]["row"] == 9 and p2["rows"][0]["summary_tag"] == "total"

        past = _call(ctx, "_viewport_slice", {"sheet": fb.MAIN_SHEET, "start_row": 50, "end_row": 60})["data"]
        assert past["rows"] == [] and past["has_more"] is False
