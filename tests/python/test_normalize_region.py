"""Tests for Ticket 04: core ``normalize_region`` & Verification Gates #1, #3, #4."""

from __future__ import annotations

import datetime as dt
from pathlib import Path

import openpyxl
import pytest
from openpyxl.styles import Alignment

import fixture_builder as fb
from sheetlens_engine.contracts import (
    GATE_FORMULA_FIDELITY,
    GATE_HIDDEN_FILTER,
    GATE_STRUCTURE,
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


def _build_norm_fixture(path: Path) -> Path:
    """Real multi-feature workbook testing:
    - MultiLevelMerges: 2-row merged header + vertical grouping merges + hidden/AutoFilter row + hidden col + summary rows + empty-string formula
    - Hierarchy: OOXML indent=0/1/2 + prefix indent
    - RowHeaderFill: unmerged row_header_cols forward-fill
    - Transposed: metrics in rows, periods in cols
    - WideMonths: wide monthly columns for unpivot
    - DupHeaders: duplicate & unnamed headers for Gate #1 SOFT_BLOCK + override
    - DatesAndIDs: mixed date formats (Excel date, YYYY/M/D, YYYY年M月D日, ISO) + 14-digit int IDs + leading-zero codes
    """
    wb = openpyxl.Workbook()

    # 1. MultiLevelMerges (with empty-string formula t="str" <v></v>!)
    ws1 = wb.active
    ws1.title = "MultiLevel"
    ws1["A1"] = "2024 Q1 Sales"
    ws1.merge_cells("A1:E1")
    ws1["A2"], ws1["B2"], ws1["C2"], ws1["E2"] = "区域", "门店", "Q1", "备注"
    ws1.merge_cells("A2:A3")
    ws1.merge_cells("B2:B3")
    ws1.merge_cells("C2:D2")
    ws1.merge_cells("E2:E3")
    ws1["C3"], ws1["D3"] = "收入", "成本"
    ws1["A4"], ws1["B4"], ws1["C4"], ws1["D4"], ws1["E4"] = "华东", "上海店", 1000, 600, "ok"
    ws1["B5"], ws1["C5"], ws1["D5"], ws1["E5"] = "杭州店", 500, 300, "PLACEHOLDER"
    ws1.merge_cells("A4:A5")
    ws1["A6"], ws1["B6"], ws1["C6"], ws1["D6"] = "华东", "关停店", 999, 500
    ws1.row_dimensions[6].hidden = True
    ws1.auto_filter.ref = "A3:E7"
    ws1["A7"], ws1["C7"], ws1["D7"] = "合计", 1500, 900
    ws1.column_dimensions["E"].hidden = True

    # 2. Hierarchy (OOXML indent=0/1)
    ws2 = wb.create_sheet("Hierarchy")
    ws2["A1"], ws2["B1"], ws2["C1"] = "组织", "费用", "人数"
    ws2["A2"], ws2["B2"], ws2["C2"] = "研发中心", 1910, 95
    ws2["A3"], ws2["B3"], ws2["C3"] = "平台部", 860, 42
    ws2["A3"].alignment = Alignment(indent=1)
    ws2["A4"], ws2["B4"], ws2["C4"] = "应用部", 740, 38
    ws2["A4"].alignment = Alignment(indent=1)
    ws2["A5"], ws2["B5"], ws2["C5"] = "测试部", 310, 15
    ws2["A5"].alignment = Alignment(indent=1)
    ws2["A6"], ws2["B6"], ws2["C6"] = "营销中心", 950, 12
    ws2["A7"], ws2["B7"], ws2["C7"] = "品牌部", 420, 5
    ws2["A7"].alignment = Alignment(indent=1)
    ws2["A8"], ws2["B8"], ws2["C8"] = "渠道部", 530, 7
    ws2["A8"].alignment = Alignment(indent=1)

    # 3. RowHeaderFill (unmerged blank grouping cells)
    ws3 = wb.create_sheet("RowHeaderFill")
    ws3.append(["大区", "城市", "销量"])
    ws3.append(["华南", "广州", 100])
    ws3.append([None, "深圳", 120])
    ws3.append(["华北", "北京", 90])
    ws3.append([None, "天津", 40])

    # 4. Transposed
    ws4 = wb.create_sheet("Transposed")
    ws4.append(["指标", "2023", "2024"])
    ws4.append(["营业收入(万元)", 1200, 1500])
    ws4.append(["营业成本(万元)", 800, 950])

    # 5. WideMonths (for unpivot)
    ws5 = wb.create_sheet("WideMonths")
    ws5.append(["区域", "7月", "8月", "9月"])
    ws5.append(["华东", 320, 330, 340])
    ws5.append(["华南", 280, 290, 300])

    # 6. DupHeaders (duplicate + blank header)
    ws6 = wb.create_sheet("DupHeaders")
    ws6.append(["区域", "金额", "金额", None])
    ws6.append(["华东", 100, 110, "a"])
    ws6.append(["华南", 200, 220, "b"])

    # 7. DatesAndIDs
    ws7 = wb.create_sheet("DatesAndIDs")
    ws7.append(["订单号", "门店编码", "物流单号", "下单日期", "金额"])
    ws7.append(["2024020600010001", "000007", 31000000000001, dt.date(2024, 2, 6), 1200.5])
    ws7.append(["2024020800010002", "000012", 31000000000002, "2024/2/8", 450])
    ws7.append(["2024021500010003", "000015", 31000000000003, "2024年2月15日", 380])
    ws7.append(["2024022000010004", "000021", 31000000000004, "2024-02-20", 980])

    wb.save(path)

    # Patch E5 on MultiLevel to an Excel empty-string formula: t="str" + <v></v>
    fb.patch_cells(
        path,
        "xl/worksheets/sheet1.xml",
        {"E5": '<c r="E5" t="str"><f>IF(1&gt;2,"x","")</f><v></v></c>'},
    )
    return path


@pytest.fixture(scope="module")
def norm_xlsx(tmp_path_factory) -> Path:
    return _build_norm_fixture(tmp_path_factory.mktemp("norm") / "norm_cases.xlsx")


# ---------------------------------------------------------------------------
# Gate #4: Formula Fidelity HARD_BLOCK (unbypassable) & empty-string pass
# ---------------------------------------------------------------------------


def test_gate4_hard_block_materializes_no_duckdb_table_and_ignores_overrides(tmp_path, dirty_xlsx):
    with SessionContext(tmp_path / "s", dirty_xlsx) as ctx:
        res = _call(
            ctx,
            "normalize_region",
            {
                "sheet": fb.MAIN_SHEET,
                "region_id": f"{fb.MAIN_SHEET}!R1",
                "table_name": "dirty_sales",
                "override_gates": [
                    {"gate_id": GATE_FORMULA_FIDELITY, "reason": "Try to bypass formula errors and uncached cells"}
                ],
            },
        )
        assert res["status"] == "hard_blocked"
        assert res["error_code"] in ("FORMULA_ERROR", "UNCACHED_FORMULA")
        assert res["data"]["query_ready"] is False
        assert any(g["id"] == GATE_FORMULA_FIDELITY and g["severity"] == "HARD_BLOCK" and not g["overridable"] for g in res["gates_and_traps"])
        assert f"{fb.MAIN_SHEET}!E8" in res["data"]["formula_errors"]
        assert f"{fb.MAIN_SHEET}!E7" in res["data"]["uncached_formulas"]
        # Critical invariant: NO physical DuckDB table and NO metadata entry were created!
        assert not ctx.db.table_exists("dirty_sales")
        assert ctx.db.get_canonical_table("dirty_sales") is None


def test_gate4_empty_string_formula_passes_cleanly_with_multilevel_merge_and_hidden_disclosure(tmp_path, norm_xlsx):
    with SessionContext(tmp_path / "s", norm_xlsx) as ctx:
        res = _call(
            ctx,
            "normalize_region",
            {"sheet": "MultiLevel", "region_id": "MultiLevel!R1", "table_name": "ml_sales"},
        )
        assert res["status"] == "ok", res
        d = res["data"]
        assert d["query_ready"] is True
        assert d["row_count"] == 2
        assert [c["name"] for c in d["columns"]] == ["区域", "门店", "Q1_收入", "Q1_成本", "备注"]
        assert d["excluded_hidden_rows"] == [6]
        assert d["excluded_summary_rows"] == [{"row": 7, "level": "total", "label": "合计"}]

        # Gate #3 discloses excluded hidden row 6 (AutoFilter) and hidden column E
        g3 = [g for g in res["gates_and_traps"] if g["id"] == GATE_HIDDEN_FILTER]
        assert len(g3) == 1 and g3[0]["severity"] == "WARN"
        assert g3[0]["details"]["excluded_hidden_rows"] == [6]
        assert g3[0]["details"]["filtered_rows"] == [6]
        assert g3[0]["details"]["hidden_cols"] == ["E"]

        # Verify vertical merge A4:A5 propagated "华东" onto row 5 and __src_sheet/__src_row exist
        rows = ctx.db.fetchall('SELECT 区域, 门店, Q1_收入, 备注, __src_sheet, __src_row FROM ml_sales ORDER BY __src_row')
        assert rows == [
            ("华东", "上海店", 1000, "ok", "MultiLevel", 4),
            ("华东", "杭州店", 500, None, "MultiLevel", 5),
        ]
        # include_hidden_rows=True includes row 6 (which causes 合计=1500 to mismatch 1500+999) unless overridden
        res2 = _call(
            ctx,
            "normalize_region",
            {
                "sheet": "MultiLevel",
                "region_id": "MultiLevel!R1",
                "table_name": "ml_sales",
                "include_hidden_rows": True,
                "override_gates": [
                    {"gate_id": "G2_SUMMARY_RECONCILIATION", "reason": "Source total excludes hidden closed store row 6"}
                ],
            },
        )
        assert res2["status"] == "ok" and res2["data"]["version"] == 2
        assert res2["data"]["row_count"] == 3 and res2["data"]["excluded_hidden_rows"] == []
        assert ctx.db.fetchall("SELECT count(*) FROM ml_sales")[0][0] == 3


# ---------------------------------------------------------------------------
# Hierarchy, row_header_cols, transpose, unpivot
# ---------------------------------------------------------------------------


def test_hierarchy_col_indentation_preserves_parents_without_double_counting(tmp_path, norm_xlsx):
    with SessionContext(tmp_path / "s", norm_xlsx) as ctx:
        res = _call(
            ctx,
            "normalize_region",
            {"sheet": "Hierarchy", "region_id": "Hierarchy!R1", "table_name": "org_cost", "hierarchy_col": 1},
        )
        assert res["status"] == "ok"
        d = res["data"]
        assert [c["name"] for c in d["columns"]] == ["组织_level_0", "组织", "费用", "人数"]
        assert d["row_count"] == 5
        assert [s["label"] for s in d["excluded_summary_rows"]] == ["研发中心", "营销中心"]
        rows = ctx.db.fetchall("SELECT 组织_level_0, sum(费用) FROM org_cost GROUP BY 1 ORDER BY 1")
        assert rows == [("研发中心", 1910), ("营销中心", 950)]


def test_row_header_cols_forward_fill(tmp_path, norm_xlsx):
    with SessionContext(tmp_path / "s", norm_xlsx) as ctx:
        res = _call(
            ctx,
            "normalize_region",
            {"sheet": "RowHeaderFill", "data_range": "A1:C5", "table_name": "fills", "row_header_cols": [1]},
        )
        assert res["status"] == "ok"
        rows = ctx.db.fetchall("SELECT 大区, 城市, 销量, __src_row FROM fills ORDER BY __src_row")
        assert rows == [
            ("华南", "广州", 100, 2),
            ("华南", "深圳", 120, 3),
            ("华北", "北京", 90, 4),
            ("华北", "天津", 40, 5),
        ]


def test_transpose_and_unpivot_preserve_src_sheet_row_col(tmp_path, norm_xlsx):
    with SessionContext(tmp_path / "s", norm_xlsx) as ctx:
        t_res = _call(
            ctx,
            "normalize_region",
            {
                "sheet": "Transposed",
                "data_range": "A1:C3",
                "table_name": "pnl_t",
                "header_rows": [1],
                "row_header_cols": [1],
                "transpose": True,
            },
        )
        assert t_res["status"] == "ok"
        assert [c["name"] for c in t_res["data"]["columns"]] == ["指标", "营业收入_万元", "营业成本_万元"]
        assert [c["declared_unit"] for c in t_res["data"]["columns"]] == [None, "万元", "万元"]
        t_rows = ctx.db.fetchall("SELECT 指标, 营业收入_万元, 营业成本_万元, __src_sheet, __src_row, __src_col FROM pnl_t ORDER BY 指标")
        assert t_rows == [
            ("2023", 1200, 800, "Transposed", 1, "B"),
            ("2024", 1500, 950, "Transposed", 1, "C"),
        ]

        u_res = _call(
            ctx,
            "normalize_region",
            {
                "sheet": "WideMonths",
                "data_range": "A1:D3",
                "table_name": "wide_long",
                "unpivot": {"id_cols": ["区域"], "value_cols": ["7月", "8月", "9月"], "var_name": "月份", "val_name": "费用"},
            },
        )
        assert u_res["status"] == "ok"
        assert [c["name"] for c in u_res["data"]["columns"]] == ["区域", "月份", "费用"]
        u_rows = ctx.db.fetchall("SELECT 区域, 月份, 费用, __src_sheet, __src_row, __src_col FROM wide_long ORDER BY __src_row, __src_col")
        assert len(u_rows) == 6
        assert u_rows[0] == ("华东", "7月", 320, "WideMonths", 2, "B")
        assert u_rows[-1] == ("华南", "9月", 300, "WideMonths", 3, "D")


# ---------------------------------------------------------------------------
# Gate #1 SOFT_BLOCK + reasoned Gate Override persistence
# ---------------------------------------------------------------------------


def test_gate1_soft_block_and_reasoned_override_persists_to_duckdb(tmp_path, norm_xlsx):
    with SessionContext(tmp_path / "s", norm_xlsx) as ctx:
        blocked = _call(
            ctx,
            "normalize_region",
            {"sheet": "DupHeaders", "data_range": "A1:D3", "table_name": "dup_tbl"},
        )
        assert blocked["status"] == "soft_blocked"
        assert blocked["error_code"] == GATE_STRUCTURE
        assert blocked["data"]["query_ready"] is False
        assert blocked["data"]["version"] == 1
        assert not ctx.db.table_exists("dup_tbl")
        meta_v1 = ctx.db.get_canonical_table("dup_tbl")
        assert meta_v1 is not None and meta_v1.status == "soft_blocked"

        overridden = _call(
            ctx,
            "normalize_region",
            {
                "sheet": "DupHeaders",
                "data_range": "A1:D3",
                "table_name": "dup_tbl",
                "override_gates": [
                    {"gate_id": GATE_STRUCTURE, "reason": "Verified column 2 is budget, column 3 is actual, column 4 is note"}
                ],
            },
        )
        assert overridden["status"] == "ok"
        d = overridden["data"]
        assert d["query_ready"] is True and d["version"] == 2
        assert d["gate_overrides"] == [
            {
                "table_id": "dup_tbl",
                "gate_id": GATE_STRUCTURE,
                "reason": "Verified column 2 is budget, column 3 is actual, column 4 is note",
            }
        ]
        assert any(v["gate_id"] == GATE_STRUCTURE and v["overridden"] for v in d["gate_verdicts"])
        assert ctx.db.table_exists("dup_tbl")
        active = ctx.db.get_canonical_table("dup_tbl")
        assert active is not None and active.version == 2 and active.status == "overridden"
        assert len(active.gate_overrides) == 1
        assert not ctx.db.get_canonical_table("dup_tbl", version=1).active


# ---------------------------------------------------------------------------
# Gate #4 Date normalization & Long ID protection
# ---------------------------------------------------------------------------


def test_gate4_mixed_date_normalization_and_long_id_preservation(tmp_path, norm_xlsx):
    with SessionContext(tmp_path / "s", norm_xlsx) as ctx:
        res = _call(
            ctx,
            "normalize_region",
            {"sheet": "DatesAndIDs", "data_range": "A1:E5", "table_name": "orders"},
        )
        assert res["status"] == "ok"
        types = {c["name"]: c["inferred_type"] for c in res["data"]["columns"]}
        assert types == {
            "订单号": "id_code",
            "门店编码": "id_code",
            "物流单号": "id_code",
            "下单日期": "date",
            "金额": "float",
        }
        rows = ctx.db.fetchall("SELECT 订单号, 门店编码, 物流单号, strftime(下单日期, '%Y-%m-%d') FROM orders ORDER BY __src_row")
        assert rows == [
            ("2024020600010001", "000007", "31000000000001", "2024-02-06"),
            ("2024020800010002", "000012", "31000000000002", "2024-02-08"),
            ("2024021500010003", "000015", "31000000000003", "2024-02-15"),
            ("2024022000010004", "000021", "31000000000004", "2024-02-20"),
        ]


# ---------------------------------------------------------------------------
# Real eval/synthetic/workbooks smoke verification
# ---------------------------------------------------------------------------


def test_real_synthetic_workbooks_normalize_and_hard_block(tmp_path):
    if not SYNTH_DIR.exists():
        pytest.skip("synthetic workbooks not present")

    # 01_finance_pnl_q3: multi-level header + vertical merges + hidden row 8 + group/total summary rows (华南小计 mismatch overridden)
    with SessionContext(tmp_path / "s1", SYNTH_DIR / "01_finance_pnl_q3.xlsx") as ctx:
        res = _call(
            ctx,
            "normalize_region",
            {
                "sheet": "利润表",
                "region_id": "利润表!R1",
                "table_name": "pnl",
                "override_gates": [
                    {"gate_id": "G2_SUMMARY_RECONCILIATION", "reason": "Proceeding with detail rows while investigating 华南小计 manual adjustment"}
                ],
            },
        )
        assert res["status"] == "ok"
        d = res["data"]
        assert d["excluded_hidden_rows"] == [8]
        assert len(d["excluded_summary_rows"]) == 4
        assert d["row_count"] == 6
        # Verify merged 事业部 propagated onto 云服务 rows (e.g. row 7)
        rows = ctx.db.fetchall("SELECT 事业部, 产品线, 经营指标_万元_营业收入 FROM pnl ORDER BY __src_row")
        assert ("华东事业部", "云服务", 4100) in rows

    # 05_monthly_rollup_with_filters (区域增长率): HARD_BLOCK on #DIV/0!, #VALUE!, uncached formula
    with SessionContext(tmp_path / "s5", SYNTH_DIR / "05_monthly_rollup_with_filters.xlsx") as ctx:
        blk = _call(ctx, "normalize_region", {"sheet": "区域增长率", "region_id": "区域增长率!R1", "table_name": "growth"})
        assert blk["status"] == "hard_blocked"
        assert not ctx.db.table_exists("growth")

        # 订单明细_已筛选: AutoFilter excludes 7 hidden rows -> 5 visible 华东 rows
        flt = _call(ctx, "normalize_region", {"sheet": "订单明细_已筛选", "region_id": "订单明细_已筛选!R1", "table_name": "orders_vis"})
        assert flt["status"] == "ok"
        assert flt["data"]["row_count"] == 5
        assert len(flt["data"]["excluded_hidden_rows"]) == 7

    # 06_order_ledger_long_ids: mixed dates + 12-digit 物流单号 + 16-digit 订单号 + leading-zero 客户编码
    with SessionContext(tmp_path / "s6", SYNTH_DIR / "06_order_ledger_long_ids.xlsx") as ctx:
        res = _call(ctx, "normalize_region", {"sheet": "订单明细", "region_id": "订单明细!R1", "table_name": "orders"})
        assert res["status"] == "ok"
        types = {c["name"]: c["inferred_type"] for c in res["data"]["columns"]}
        assert (types["订单号"], types["客户编码"], types["物流单号"], types["下单日期"]) == (
            "id_code", "id_code", "id_code", "date"
        )
        sample = ctx.db.fetchall("SELECT 订单号, 客户编码, 物流单号, strftime(下单日期, '%Y-%m-%d') FROM orders ORDER BY __src_row LIMIT 4")
        assert sample[0] == ("2024020600010001", "000007", "310000000001", "2024-02-06")
        assert sample[3] == ("2024022000010004", "000007", "310000023758", "2024-02-20")

    # 08_expense_allocation_hierarchy: HARD_BLOCK on col D, clean hierarchy when scoped to A4:C16
    with SessionContext(tmp_path / "s8", SYNTH_DIR / "08_expense_allocation_hierarchy.xlsx") as ctx:
        blk = _call(ctx, "normalize_region", {"sheet": "费用分摊", "region_id": "费用分摊!R1", "table_name": "exp_all"})
        assert blk["status"] == "hard_blocked"
        norm_actions = [a for a in blk["next_actions"] if a["tool"] == "normalize_region"]
        assert norm_actions and norm_actions[0]["suggested_params"]["data_range"] == "A4:C16"
        assert "HARD_BLOCK" in norm_actions[0]["reason"]
        ok_sub = _call(
            ctx,
            "normalize_region",
            {
                "sheet": "费用分摊",
                "data_range": "A4:C16",
                "table_name": "exp_sub",
                "hierarchy_col": 1,
                "override_gates": [
                    {"gate_id": "G2_SUMMARY_RECONCILIATION", "reason": "Investigating 公司合计 -95 mismatch using leaf rows"}
                ],
            },
        )
        assert ok_sub["status"] == "ok"
        assert ok_sub["data"]["row_count"] == 8
        grp_sums = ctx.db.fetchall("SELECT 组织_level_0, sum(总费用) FROM exp_sub GROUP BY 1 ORDER BY 1")
        assert grp_sums == [("研发中心", 1910), ("职能中心", 485), ("营销中心", 950)]
