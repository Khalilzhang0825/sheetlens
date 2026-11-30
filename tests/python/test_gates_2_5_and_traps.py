"""Tests for Ticket 05: Gate #2 (reconciliation), Gate #5 (units), Tukey 5-number + IQR, and table-level Analytical Traps."""

from __future__ import annotations

import datetime as dt
from pathlib import Path

import openpyxl
import pytest

import fixture_builder as fb
from sheetlens_engine.contracts import (
    GATE_SUMMARY_RECONCILIATION,
    GATE_UNIT_SCALE,
    TRAP_GHOST_GROUP,
    TRAP_INCOMPLETE_TRAILING_PERIOD,
    TRAP_TABLE_SKEW,
    TRAP_TIME_SERIES_GAP,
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


def _build_t05_fixture(path: Path) -> Path:
    wb = openpyxl.Workbook()

    # 1. Clean hierarchical table with group subtotals + grand total + horizontal sum col + tiny 0.004 rounding
    ws1 = wb.active
    ws1.title = "Reconciled"
    ws1.append(["区域", "门店", "1月", "2月", "合计", "毛利率"])
    ws1.append(["华东", "上海", 100.002, 200.002, "=SUM(C2:D2)", 0.35])
    ws1.append(["华东", "杭州", 50.0, 80.0, "=SUM(C3:D3)", 0.30])
    ws1.append(["华东小计", None, 150.0, 280.0, 430.0, 0.33])  # within 0.01 tol (delta 0.004)
    ws1.append(["华南", "广州", 70.0, 30.0, "=SUM(C5:D5)", 0.25])
    ws1.append(["合计", None, 220.004, 310.002, 530.006, 0.31])  # detail sum, NOT double-counting 华东小计

    # 2. Tampered subtotal (deliberate mismatch)
    ws2 = wb.create_sheet("Tampered")
    ws2.append(["区域", "门店", "销售额"])
    ws2.append(["华东", "上海", 100])
    ws2.append(["华东", "杭州", 200])
    ws2.append(["华东小计", None, 350])  # tampered: expected 300
    ws2.append(["华南", "广州", 150])
    ws2.append(["总计", None, 450])  # grand total matches detail sum 450

    # 3. Summary-free clean table + known Tukey distribution [10, 20, 30, 40, 50]
    ws3 = wb.create_sheet("NoSummary")
    ws3.append(["item", "val"])
    for item, v in [("a", 10), ("b", 20), ("c", 30), ("d", 40), ("e", 50)]:
        ws3.append([item, v])

    # 4. Mixed units (unit-bearing strings + raw numbers)
    ws4 = wb.create_sheet("MixedUnits")
    ws4.append(["SKU", "金额"])
    ws4.append(["S1", "15.2万"])
    ws4.append(["S2", 86400])
    ws4.append(["S3", "1.5万"])
    ws4.append(["合计", 253400])

    # 5. Skew + Ghost Groups + Daily Time-Series Gap + Mid-month trailing date
    ws5 = wb.create_sheet("Traps")
    ws5.append(["日期", "渠道", "金额"])
    ws5.append([dt.date(2024, 1, 31), "Mall", 10])
    ws5.append([dt.date(2024, 2, 29), "MALL", 12])
    ws5.append([dt.date(2024, 3, 31), "ＭＡＬＬ ", 14])
    # missing 2024-04!
    ws5.append([dt.date(2024, 5, 31), "街铺", 16])
    ws5.append([dt.date(2024, 6, 10), "街铺 ", 500])  # extreme skew + mid-month trailing date

    wb.save(path)
    fb.patch_cells(
        path,
        fb.SHEET1,
        {
            "E2": '<c r="E2"><f>SUM(C2:D2)</f><v>300.004</v></c>',
            "E3": '<c r="E3"><f>SUM(C3:D3)</f><v>130</v></c>',
            "E5": '<c r="E5"><f>SUM(C5:D5)</f><v>100</v></c>',
        },
    )
    return path


@pytest.fixture(scope="module")
def t05_xlsx(tmp_path_factory) -> Path:
    return _build_t05_fixture(tmp_path_factory.mktemp("t05") / "gates_traps.xlsx")


# ---------------------------------------------------------------------------
# Gate #2: Hierarchical summary isolation, horizontal summary col & reconciliation
# ---------------------------------------------------------------------------


def test_gate2_hierarchical_reconciliation_and_horizontal_summary_col(tmp_path, t05_xlsx):
    with SessionContext(tmp_path / "s", t05_xlsx) as ctx:
        res = _call(ctx, "normalize_region", {"sheet": "Reconciled", "region_id": "Reconciled!R1", "table_name": "rec_ok"})
        assert res["status"] == "ok", res
        d = res["data"]
        assert d["verification_basis"] == "reconciled"
        assert d["row_count"] == 3
        assert d["excluded_summary_rows"] == [
            {"row": 4, "level": "group", "label": "华东小计"},
            {"row": 6, "level": "total", "label": "合计"},
        ]
        # Only detail rows materialized (sum = 220.002, NOT 370+)
        assert ctx.db.fetchall("SELECT round(sum(\"1月\"), 3) FROM rec_ok")[0][0] == 220.002

        by_col = {c["name"]: c for c in d["columns"]}
        assert by_col["合计"]["is_summary_column"] is True
        assert by_col["1月"]["is_summary_column"] is False
        assert by_col["毛利率"]["is_summary_column"] is False
        # Ratio column 毛利率 must NOT appear in reconciliation_checks
        assert {chk["column"] for chk in d["reconciliation_checks"]} == {"1月", "2月", "合计"}
        assert all(chk["ok"] for chk in d["reconciliation_checks"])


def test_gate2_tampered_subtotal_triggers_mismatch_and_override(tmp_path, t05_xlsx):
    with SessionContext(tmp_path / "s", t05_xlsx) as ctx:
        blk = _call(ctx, "normalize_region", {"sheet": "Tampered", "region_id": "Tampered!R1", "table_name": "tampered"})
        assert blk["status"] == "soft_blocked"
        assert blk["error_code"] == GATE_SUMMARY_RECONCILIATION
        assert blk["data"]["verification_basis"] == "mismatch"
        assert blk["data"]["query_ready"] is False
        assert not ctx.db.table_exists("tampered")

        bad = [c for c in blk["data"]["reconciliation_checks"] if not c["ok"]]
        assert len(bad) == 1
        assert bad[0]["summary_row"] == 4 and bad[0]["level"] == "group"
        assert (bad[0]["recorded"], bad[0]["recomputed"], bad[0]["delta"]) == (350.0, 300.0, 50.0)
        assert bad[0]["cells"] == ["Tampered!C4"]

        ov = _call(
            ctx,
            "normalize_region",
            {
                "sheet": "Tampered",
                "region_id": "Tampered!R1",
                "table_name": "tampered",
                "override_gates": [
                    {"gate_id": GATE_SUMMARY_RECONCILIATION, "reason": "Verified source subtotal C4 was manually inflated; using detail rows"}
                ],
            },
        )
        assert ov["status"] == "ok"
        assert ov["data"]["verification_basis"] == "mismatch"
        assert ov["data"]["gate_overrides"][0]["gate_id"] == GATE_SUMMARY_RECONCILIATION
        assert ctx.db.fetchall("SELECT sum(销售额) FROM tampered")[0][0] == 450


def test_gate2_no_source_checksum_and_tukey_five_number_summary(tmp_path, t05_xlsx):
    with SessionContext(tmp_path / "s", t05_xlsx) as ctx:
        res = _call(ctx, "normalize_region", {"sheet": "NoSummary", "region_id": "NoSummary!R1", "table_name": "nosum"})
        assert res["status"] == "ok"
        d = res["data"]
        assert d["verification_basis"] == "no_source_checksum"
        assert d["reconciliation_checks"] == []
        tukey = d["columns"][1]["numeric_summary"]
        assert tukey == {"count": 5, "min": 10.0, "q1": 20.0, "median": 30.0, "q3": 40.0, "max": 50.0, "iqr": 20.0}
        assert d["columns"][0]["numeric_summary"] is None


# ---------------------------------------------------------------------------
# Gate #5: Unit conflict SOFT_BLOCK + unit_map conversion vs large-scale WARN
# ---------------------------------------------------------------------------


def test_gate5_mixed_units_soft_block_and_unit_map_resolution(tmp_path, t05_xlsx):
    with SessionContext(tmp_path / "s", t05_xlsx) as ctx:
        blk = _call(ctx, "normalize_region", {"sheet": "MixedUnits", "region_id": "MixedUnits!R1", "table_name": "units_tbl"})
        assert blk["status"] == "soft_blocked"
        assert blk["error_code"] == GATE_UNIT_SCALE
        assert not ctx.db.table_exists("units_tbl")

        fixed = _call(
            ctx,
            "normalize_region",
            {
                "sheet": "MixedUnits",
                "region_id": "MixedUnits!R1",
                "table_name": "units_tbl",
                "unit_map": {"金额": "元"},
            },
        )
        assert fixed["status"] == "ok", fixed
        d = fixed["data"]
        assert d["verification_basis"] == "reconciled"
        assert d["columns"][1]["declared_unit"] == "元"
        assert d["columns"][1]["inferred_type"] in ("integer", "float")
        assert ctx.db.fetchall("SELECT sum(金额) FROM units_tbl")[0][0] == 253400


# ---------------------------------------------------------------------------
# Table-level Analytical Traps + DuckDB persistence
# ---------------------------------------------------------------------------


def test_all_four_table_traps_and_duckdb_persistence(tmp_path, t05_xlsx):
    with SessionContext(tmp_path / "s", t05_xlsx) as ctx:
        res = _call(ctx, "normalize_region", {"sheet": "Traps", "region_id": "Traps!R1", "table_name": "traps_tbl"})
        assert res["status"] == "ok"
        trap_ids = {t["id"] for t in res["data"]["table_traps"]}
        assert trap_ids == {
            TRAP_GHOST_GROUP,
            TRAP_TIME_SERIES_GAP,
            TRAP_INCOMPLETE_TRAILING_PERIOD,
            TRAP_TABLE_SKEW,
        }

        by_id = {t["id"]: t for t in res["data"]["table_traps"]}
        assert by_id[TRAP_GHOST_GROUP]["details"]["column"] == "渠道"
        assert len(by_id[TRAP_GHOST_GROUP]["details"]["collisions"]) == 2
        assert "2024-04" in by_id[TRAP_TIME_SERIES_GAP]["details"]["missing_periods"]
        assert by_id[TRAP_INCOMPLETE_TRAILING_PERIOD]["details"]["trailing_date"] == "2024-06-10"
        assert by_id[TRAP_TABLE_SKEW]["details"]["column"] == "金额"

        # Verify persisted in _sl_canonical_tables metadata (for Ticket 06 query_canonical)
        persisted = ctx.db.get_canonical_table("traps_tbl")
        assert persisted is not None
        assert {t["id"] for t in persisted.table_traps} == trap_ids
        assert persisted.columns[2]["numeric_summary"]["median"] == 14.0


# ---------------------------------------------------------------------------
# Real eval/synthetic/workbooks/ verification
# ---------------------------------------------------------------------------


def test_real_synthetic_gates_2_5_and_traps(tmp_path):
    if not SYNTH_DIR.exists():
        pytest.skip("synthetic workbooks not present")

    # 01_finance_pnl_q3: 华南小计 mismatch (6820 vs 6700)
    with SessionContext(tmp_path / "s1", SYNTH_DIR / "01_finance_pnl_q3.xlsx") as ctx:
        blk = _call(ctx, "normalize_region", {"sheet": "利润表", "region_id": "利润表!R1", "table_name": "pnl"})
        assert blk["status"] == "soft_blocked" and blk["error_code"] == GATE_SUMMARY_RECONCILIATION
        assert blk["data"]["verification_basis"] == "mismatch"
        bad = [c for c in blk["data"]["reconciliation_checks"] if not c["ok"]]
        assert len(bad) == 3 and all(c["summary_row"] == 12 and c["delta"] == 120.0 for c in bad)

    # 02_regional_sales_vs_target: both tables reconciled + 上半年合计 is_summary_column=True + incomplete 6月(截至6/15)
    with SessionContext(tmp_path / "s2", SYNTH_DIR / "02_regional_sales_vs_target.xlsx") as ctx:
        r1 = _call(ctx, "normalize_region", {"sheet": "销售明细", "region_id": "销售明细!R1", "table_name": "sales_left"})
        assert r1["status"] == "ok" and r1["data"]["verification_basis"] == "reconciled"
        cols = {c["name"]: c for c in r1["data"]["columns"]}
        assert cols["上半年合计"]["is_summary_column"] is True
        assert any(t["id"] == TRAP_INCOMPLETE_TRAILING_PERIOD for t in r1["data"]["table_traps"])

        r2 = _call(ctx, "normalize_region", {"sheet": "销售明细", "region_id": "销售明细!R2", "table_name": "sales_right"})
        assert r2["status"] == "ok" and r2["data"]["verification_basis"] == "reconciled"

    # 03_store_kpi_dashboard: ghost groups on 业态 (5 Mall variants) and 区域 (华东 vs 华东 )
    with SessionContext(tmp_path / "s3", SYNTH_DIR / "03_store_kpi_dashboard.xlsx") as ctx:
        r3 = _call(ctx, "normalize_region", {"sheet": "门店KPI", "region_id": "门店KPI!R1", "table_name": "kpi"})
        assert r3["status"] == "ok" and r3["data"]["verification_basis"] == "no_source_checksum"
        ghost_cols = {t["details"]["column"] for t in r3["data"]["table_traps"] if t["id"] == TRAP_GHOST_GROUP}
        assert ghost_cols == {"区域", "业态"}

    # 04_inventory_cost_ledger: 库存明细 mixed units SOFT_BLOCK -> unit_map={"库存金额":"元"} reconciles!
    # 集团资产概览 large 万元 values -> non-blocking WARN ONLY!
    with SessionContext(tmp_path / "s4", SYNTH_DIR / "04_inventory_cost_ledger.xlsx") as ctx:
        inv_blk = _call(ctx, "normalize_region", {"sheet": "库存明细", "region_id": "库存明细!R1", "table_name": "inv"})
        assert inv_blk["status"] == "soft_blocked" and inv_blk["error_code"] == GATE_UNIT_SCALE

        inv_ok = _call(
            ctx,
            "normalize_region",
            {"sheet": "库存明细", "region_id": "库存明细!R1", "table_name": "inv", "unit_map": {"库存金额": "元"}},
        )
        assert inv_ok["status"] == "ok" and inv_ok["data"]["verification_basis"] == "reconciled"
        assert ctx.db.fetchall("SELECT sum(库存金额) FROM inv")[0][0] == 735500

        assets = _call(ctx, "normalize_region", {"sheet": "集团资产概览", "region_id": "集团资产概览!R1", "table_name": "assets"})
        assert assets["status"] == "ok" and assets["data"]["query_ready"] is True
        g5 = [g for g in assets["gates_and_traps"] if g["id"] == GATE_UNIT_SCALE]
        assert len(g5) >= 1 and all(g["severity"] == "WARN" for g in g5)

    # 05_monthly_rollup_with_filters (月度趋势): missing 2024-05/2024-06 + incomplete 2024-11
    with SessionContext(tmp_path / "s5", SYNTH_DIR / "05_monthly_rollup_with_filters.xlsx") as ctx:
        m = _call(ctx, "normalize_region", {"sheet": "月度趋势", "region_id": "月度趋势!R1", "table_name": "monthly"})
        assert m["status"] == "ok"
        traps = {t["id"]: t for t in m["data"]["table_traps"]}
        assert TRAP_TIME_SERIES_GAP in traps
        assert traps[TRAP_TIME_SERIES_GAP]["details"]["missing_periods"] == ["2024-05", "2024-06"]
        assert TRAP_INCOMPLETE_TRAILING_PERIOD in traps

    # 06_order_ledger_long_ids: irregular dates must NOT falsely fire time-series gap; 渠道 ghost groups fire
    with SessionContext(tmp_path / "s6", SYNTH_DIR / "06_order_ledger_long_ids.xlsx") as ctx:
        o = _call(ctx, "normalize_region", {"sheet": "订单明细", "region_id": "订单明细!R1", "table_name": "orders"})
        assert o["status"] == "ok" and o["data"]["verification_basis"] == "no_source_checksum"
        trap_ids = {t["id"] for t in o["data"]["table_traps"]}
        assert TRAP_GHOST_GROUP in trap_ids
        assert TRAP_TIME_SERIES_GAP not in trap_ids

    # 08_expense_allocation_hierarchy (A4:C16): 公司合计 mismatch (-95)
    with SessionContext(tmp_path / "s8", SYNTH_DIR / "08_expense_allocation_hierarchy.xlsx") as ctx:
        blk = _call(
            ctx,
            "normalize_region",
            {"sheet": "费用分摊", "data_range": "A4:C16", "table_name": "exp", "hierarchy_col": 1},
        )
        assert blk["status"] == "soft_blocked" and blk["error_code"] == GATE_SUMMARY_RECONCILIATION
        bad = [c for c in blk["data"]["reconciliation_checks"] if not c["ok"]]
        assert len(bad) == 1 and bad[0]["summary_row"] == 16 and bad[0]["delta"] == -95.0

    # 09_chart_embedded_product_report: 合计 row mismatch on 线上_Q2 (+5) and 合计 (+5) + is_summary_column
    with SessionContext(tmp_path / "s9", SYNTH_DIR / "09_chart_embedded_product_report.xlsx") as ctx:
        blk = _call(ctx, "normalize_region", {"sheet": "产品销售", "region_id": "产品销售!R1", "table_name": "prod"})
        assert blk["status"] == "soft_blocked" and blk["error_code"] == GATE_SUMMARY_RECONCILIATION
        bad_cols = {c["column"]: c["delta"] for c in blk["data"]["reconciliation_checks"] if not c["ok"]}
        assert bad_cols == {"线上_Q2": 5.0, "合计": 5.0}
        assert {c["name"]: c["is_summary_column"] for c in blk["data"]["columns"]}["合计"] is True


def test_inspect_context_notes_and_hidden_row_numeric_impact(tmp_path: Path):
    with SessionContext(tmp_path / "s1_notes", SYNTH_DIR / "01_finance_pnl_q3.xlsx") as ctx:
        insp = _call(ctx, "inspect_workbook", {})
        assert insp["status"] == "ok"
        by_name = {s["name"]: s for s in insp["data"]["sheets"]}
        assert any("万元" in line for line in by_name["利润表"]["context_notes"])
        assert any("手工调整" in line for line in by_name["备注"]["context_notes"])

        norm = _call(ctx, "normalize_region", {"sheet": "利润表", "region_id": "利润表!R1", "table_name": "pnl"})
        g3 = [g for g in norm["gates_and_traps"] if g["id"] == "G3_HIDDEN_FILTER"][0]
        assert "visible=20550" in g3["message"]
        assert "incl_hidden=20810" in g3["message"]
        assert "hidden_delta=+260" in g3["message"]
        impacts = {x["column"]: x for x in g3["details"]["hidden_numeric_impact"]}
        rev = [v for k, v in impacts.items() if "营业收入" in k][0]
        assert rev["visible_sum"] == 20550.0 and rev["incl_hidden_sum"] == 20810.0 and rev["hidden_delta"] == 260.0
