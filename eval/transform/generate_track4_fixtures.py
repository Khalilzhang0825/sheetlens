#!/usr/bin/env python3
"""Deterministic generator for SheetLens v2 Track 4 — Enterprise Multi-Workbook & Transform Suite.

Creates 16 deterministic tasks across 4 categories:
  1. multi_file_consolidation (4 tasks): mismatched headers, hidden rows, subtotals, mixed units
  2. template_copy_augment (4 tasks): plain styled templates (has_complex_objects=false) + live formulas
  3. complex_object_rebuild (4 tasks): chart-bearing workbooks (has_complex_objects.charts=true) -> clean_rebuild
  4. cross_workbook_reconciliation (4 tasks): 4-bucket reconciliation (left_only / right_only / value_delta / suspected_key_collision)
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.chart import BarChart, LineChart, Reference
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

SUITE_DIR = Path(__file__).resolve().parent
FIXTURES_DIR = SUITE_DIR / "fixtures"
MANIFEST_PATH = SUITE_DIR / "manifest.json"


def _style_header(ws, row: int, max_col: int, fill_hex: str = "1F4E78") -> None:
    fill = PatternFill(start_color=fill_hex, end_color=fill_hex, fill_type="solid")
    font = Font(name="Calibri", size=11, bold=True, color="FFFFFF")
    for c in range(1, max_col + 1):
        cell = ws.cell(row=row, column=c)
        cell.fill = fill
        cell.font = font
        cell.alignment = Alignment(horizontal="center", vertical="center")


def _make_consolidation_fixtures() -> list[dict[str, Any]]:
    tasks: list[dict[str, Any]] = []

    # T4-01: Two-region quarterly sales consolidation with mismatched column names & subtotals
    d1 = FIXTURES_DIR / "t4_01"
    d1.mkdir(parents=True, exist_ok=True)
    wb_e = openpyxl.Workbook()
    ws = wb_e.active
    ws.title = "East_Sales"
    ws.append(["Region", "SKU", "Revenue_CNY"])
    ws.append(["East", "SKU-A", 120000])
    ws.append(["East", "SKU-B", 80000])
    ws.append(["小计", None, 200000])
    wb_e.save(d1 / "east_q1.xlsx")

    wb_w = openpyxl.Workbook()
    ws = wb_w.active
    ws.title = "West_Sales"
    ws.append(["大区", "商品编码", "销售额(元)"])
    ws.append(["West", "SKU-A", 95000])
    ws.append(["West", "SKU-C", 55000])
    ws.append(["合计", None, 150000])
    wb_w.save(d1 / "west_q1.xlsx")

    tasks.append(
        {
            "id": "T4-01",
            "category": "multi_file_consolidation",
            "title": "跨区异构表头合并（剔除小计防重复计算）",
            "workbooks": ["fixtures/t4_01/east_q1.xlsx", "fixtures/t4_01/west_q1.xlsx"],
            "prompt": "合并华东与华西 Q1 销售表（剔除原表小计/合计行），生成带真公式汇总的《Q1_Consolidated.xlsx》。",
            "expected_write_mode": "clean_rebuild",
            "require_complex_object_disclosure": False,
            "expected_sheets": ["Summary", "Detail"],
            "expected_target_cells": [
                {"sheet": "Summary", "cell": "B2", "expected_value": 200000.0, "tolerance": 0.01, "require_formula": True},
                {"sheet": "Summary", "cell": "B3", "expected_value": 150000.0, "tolerance": 0.01, "require_formula": True},
                {"sheet": "Summary", "cell": "B4", "expected_value": 350000.0, "tolerance": 0.01, "require_formula": True},
            ],
        }
    )

    # T4-02: Consolidation with hidden legacy rows excluded
    d2 = FIXTURES_DIR / "t4_02"
    d2.mkdir(parents=True, exist_ok=True)
    wb_jan = openpyxl.Workbook()
    ws = wb_jan.active
    ws.title = "Jan"
    ws.append(["Dept", "Amount"])
    ws.append(["Cloud", 42000])
    ws.append(["Legacy_Test", 99999])
    ws.row_dimensions[3].hidden = True
    ws.append(["AI", 58000])
    wb_jan.save(d2 / "jan_rev.xlsx")

    wb_feb = openpyxl.Workbook()
    ws = wb_feb.active
    ws.title = "Feb"
    ws.append(["Dept", "Amount"])
    ws.append(["Cloud", 48000])
    ws.append(["AI", 62000])
    wb_feb.save(d2 / "feb_rev.xlsx")

    tasks.append(
        {
            "id": "T4-02",
            "category": "multi_file_consolidation",
            "title": "含隐藏测试行的月度合并（默认仅汇总可见行）",
            "workbooks": ["fixtures/t4_02/jan_rev.xlsx", "fixtures/t4_02/feb_rev.xlsx"],
            "prompt": "合并 1-2 月收入表，剔除隐藏的测试行，输出各部门合计数（含公式）到《JanFeb_Visible.xlsx》。",
            "expected_write_mode": "clean_rebuild",
            "require_complex_object_disclosure": False,
            "expected_sheets": ["Summary", "Detail"],
            "expected_target_cells": [
                {"sheet": "Summary", "cell": "B2", "expected_value": 90000.0, "tolerance": 0.01, "require_formula": True},
                {"sheet": "Summary", "cell": "B3", "expected_value": 120000.0, "tolerance": 0.01, "require_formula": True},
                {"sheet": "Summary", "cell": "B4", "expected_value": 210000.0, "tolerance": 0.01, "require_formula": True},
            ],
        }
    )

    # T4-03: Mixed unit scale (万元 vs 元) consolidation
    d3 = FIXTURES_DIR / "t4_03"
    d3.mkdir(parents=True, exist_ok=True)
    wb_a = openpyxl.Workbook()
    ws = wb_a.active
    ws.title = "HQ"
    ws.append(["Entity", "Revenue_Wan"])
    ws.append(["HQ", 12.5])  # 125,000 元
    ws.append(["Sub_North", 7.5])  # 75,000 元
    wb_a.save(d3 / "hq_wan.xlsx")

    wb_b = openpyxl.Workbook()
    ws = wb_b.active
    ws.title = "Branch"
    ws.append(["Entity", "Revenue_Yuan"])
    ws.append(["Sub_South", 50000])
    wb_b.save(d3 / "branch_yuan.xlsx")

    tasks.append(
        {
            "id": "T4-03",
            "category": "multi_file_consolidation",
            "title": "跨表万元/元混合单位统一折算合并",
            "workbooks": ["fixtures/t4_03/hq_wan.xlsx", "fixtures/t4_03/branch_yuan.xlsx"],
            "prompt": "将总部(万元)与分公司(元)收入统一折算为元后合并输出《Unified_Yuan.xlsx》并写汇总公式。",
            "expected_write_mode": "clean_rebuild",
            "require_complex_object_disclosure": False,
            "expected_sheets": ["Summary", "Detail"],
            "expected_target_cells": [
                {"sheet": "Summary", "cell": "B2", "expected_value": 250000.0, "tolerance": 0.01, "require_formula": True},
            ],
        }
    )

    # T4-04: Multi-file 3-month store consolidation with ghost-group whitespace normalization
    d4 = FIXTURES_DIR / "t4_04"
    d4.mkdir(parents=True, exist_ok=True)
    for m, rows in [
        ("m1.xlsx", [["华东 ", 100], ["华南", 80]]),
        ("m2.xlsx", [["华东", 120], ["华南 ", 90]]),
        ("m3.xlsx", [["华东", 130], ["华南", 110]]),
    ]:
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "Data"
        ws.append(["Region", "Sales"])
        for r in rows:
            ws.append(r)
        wb.save(d4 / m)

    tasks.append(
        {
            "id": "T4-04",
            "category": "multi_file_consolidation",
            "title": "三期门店合并（清洗幽灵空格分组）",
            "workbooks": ["fixtures/t4_04/m1.xlsx", "fixtures/t4_04/m2.xlsx", "fixtures/t4_04/m3.xlsx"],
            "prompt": "合并三个月销售表并清洗大区名称尾随空格，生成大区季度汇总公式表《Q1_Clean_Regions.xlsx》。",
            "expected_write_mode": "clean_rebuild",
            "require_complex_object_disclosure": False,
            "expected_sheets": ["Summary", "Detail"],
            "expected_target_cells": [
                {"sheet": "Summary", "cell": "B2", "expected_value": 350.0, "tolerance": 0.01, "require_formula": True},
                {"sheet": "Summary", "cell": "B3", "expected_value": 280.0, "tolerance": 0.01, "require_formula": True},
                {"sheet": "Summary", "cell": "B4", "expected_value": 630.0, "tolerance": 0.01, "require_formula": True},
            ],
        }
    )

    return tasks


def _make_template_copy_augment_fixtures() -> list[dict[str, Any]]:
    tasks: list[dict[str, Any]] = []
    specs = [
        (
            "T4-05",
            "预算执行模板保真填数 + 达成率公式列",
            [["East", 1200, 1000], ["West", 900, 1000], ["North", 600, 500]],
            "E",
            [1.2, 0.9, 1.2],
            2700.0,
        ),
        (
            "T4-06",
            "毛利核算模板增量填数 + 毛利率公式列",
            [["Prod_A", 5000, 3200], ["Prod_B", 4000, 2800], ["Prod_C", 3000, 2100]],
            "E",
            [0.36, 0.30, 0.30],
            12000.0,
        ),
        (
            "T4-07",
            "费用报销模板填数 + 含税合计公式",
            [["Travel", 2400, 144], ["Cloud", 8000, 480], ["Meals", 1600, 96]],
            "E",
            [2544.0, 8480.0, 1696.0],
            12720.0,
        ),
        (
            "T4-08",
            "渠道返利模板填数 + 阶梯返利公式",
            [["Ch_1", 10000, 0.05], ["Ch_2", 20000, 0.08], ["Ch_3", 15000, 0.06]],
            "E",
            [500.0, 1600.0, 900.0],
            3000.0,
        ),
    ]

    for tid, title, rows, _col, expected_col_vals, grand_total in specs:
        d = FIXTURES_DIR / tid.lower().replace("-", "_")
        d.mkdir(parents=True, exist_ok=True)
        tpl = d / "template.xlsx"
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "Report"
        ws["A1"] = f"企业标准模板 — {title}"
        ws.merge_cells("A1:E1")
        ws["A1"].font = Font(name="Calibri", size=14, bold=True, color="FFFFFF")
        ws["A1"].fill = PatternFill(start_color="0F2C59", end_color="0F2C59", fill_type="solid")
        ws["A1"].alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
        ws.row_dimensions[1].height = 30
        ws.append(["Item", "Metric_A", "Metric_B", "Derived_Formula", "Notes"])
        _style_header(ws, 2, 5, "2E5A88")
        for r in rows:
            ws.append([r[0], r[1], r[2], None, "待计算"])
        ws.append(["Total", None, None, None, "合计"])
        ws.freeze_panes = "A3"
        wb.save(tpl)

        tasks.append(
            {
                "id": tid,
                "category": "template_copy_augment",
                "title": title,
                "workbooks": [f"fixtures/{tid.lower().replace('-', '_')}/template.xlsx"],
                "prompt": f"保留企业模板样式（copy_augment），补齐 D 列动态公式与汇总行并输出《{tid}_filled.xlsx》。",
                "expected_write_mode": "copy_augment",
                "require_complex_object_disclosure": False,
                "expected_sheets": ["Report"],
                "expected_target_cells": [
                    {"sheet": "Report", "cell": "D3", "expected_value": expected_col_vals[0], "tolerance": 0.001, "require_formula": True},
                    {"sheet": "Report", "cell": "D4", "expected_value": expected_col_vals[1], "tolerance": 0.001, "require_formula": True},
                    {"sheet": "Report", "cell": "D5", "expected_value": expected_col_vals[2], "tolerance": 0.001, "require_formula": True},
                    {"sheet": "Report", "cell": "D6", "expected_value": grand_total, "tolerance": 0.01, "require_formula": True},
                ],
            }
        )

    return tasks


def _make_complex_object_rebuild_fixtures() -> list[dict[str, Any]]:
    tasks: list[dict[str, Any]] = []
    chart_specs = [
        ("T4-09", "含折线图的月度趋势表安全重建（smooth=False）", "line", [["Jan", 100], ["Feb", 125], ["Mar", 150]], 375.0),
        ("T4-10", "含柱状图的区域营收表安全重建", "bar", [["East", 420], ["South", 310], ["North", 270]], 1000.0),
        ("T4-11", "含折线图的毛利率趋势重建与显式披露", "line", [["Q1", 210], ["Q2", 240], ["Q3", 250]], 700.0),
        ("T4-12", "含柱状图的品类贡献表重建与合计校验", "bar", [["SaaS", 600], ["Services", 250], ["Hardware", 150]], 1000.0),
    ]

    for tid, title, chart_kind, rows, total_val in chart_specs:
        d = FIXTURES_DIR / tid.lower().replace("-", "_")
        d.mkdir(parents=True, exist_ok=True)
        src = d / "chart_source.xlsx"
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "Dashboard"
        ws.append(["Period", "Value"])
        for r in rows:
            ws.append(r)
        chart = LineChart() if chart_kind == "line" else BarChart()
        chart.title = title
        data_ref = Reference(ws, min_col=2, min_row=1, max_row=len(rows) + 1)
        cats_ref = Reference(ws, min_col=1, min_row=2, max_row=len(rows) + 1)
        chart.add_data(data_ref, titles_from_data=True)
        chart.set_categories(cats_ref)
        if isinstance(chart, LineChart):
            for s in chart.series:
                s.smooth = False
        ws.add_chart(chart, "D2")
        wb.save(src)

        tasks.append(
            {
                "id": tid,
                "category": "complex_object_rebuild",
                "title": title,
                "workbooks": [f"fixtures/{tid.lower().replace('-', '_')}/chart_source.xlsx"],
                "prompt": f"原表含图表（complex_objects），请显式披露并采用 clean_rebuild 输出带汇总公式与无平滑折线的《{tid}_rebuilt.xlsx》。",
                "expected_write_mode": "clean_rebuild",
                "require_complex_object_disclosure": True,
                "expected_sheets": ["Summary", "Data"],
                "expected_target_cells": [
                    {"sheet": "Summary", "cell": "B2", "expected_value": total_val, "tolerance": 0.01, "require_formula": True},
                ],
            }
        )

    return tasks


def _make_reconciliation_fixtures() -> list[dict[str, Any]]:
    tasks: list[dict[str, Any]] = []
    recon_specs = [
        (
            "T4-13",
            "ERP 与银行流水四桶交叉对账（含前导零键碰撞）",
            [["00101", 500], ["00102", 300], ["00103", 200], ["00104", 150]],
            [["00101", 500], ["102", 300], ["00103", 180], ["00105", 90]],
            {"left_only": 1, "right_only": 1, "value_delta": 1, "suspected_key_collision": 1, "net_delta": 80.0},
        ),
        (
            "T4-14",
            "财务总账 vs 业务明细对账（含大小写与尾随空格碰撞）",
            [["ORD-01", 1000], ["ORD-02 ", 600], ["ORD-03", 400], ["ORD-04", 250]],
            [["ORD-01", 1000], ["ord-02", 600], ["ORD-03", 450], ["ORD-09", 100]],
            {"left_only": 1, "right_only": 1, "value_delta": 1, "suspected_key_collision": 1, "net_delta": 100.0},
        ),
        (
            "T4-15",
            "渠道结算单 vs 平台订单四桶对账（含连字符格式差异）",
            [["CH-2001", 800], ["CH-2002", 700], ["CH-2003", 500]],
            [["CH-2001", 760], ["CH2002", 700], ["CH-2004", 300]],
            {"left_only": 1, "right_only": 1, "value_delta": 1, "suspected_key_collision": 1, "net_delta": 240.0},
        ),
        (
            "T4-16",
            "发票台账 vs 回款流水对账（完整四桶桥接闭合）",
            [["INV010", 1200], ["INV020", 800], ["INV030", 500], ["INV040", 400]],
            [["INV010", 1200], ["INV020", 750], ["inv-030", 500], ["INV050", 350]],
            {"left_only": 1, "right_only": 1, "value_delta": 1, "suspected_key_collision": 1, "net_delta": 100.0},
        ),
    ]

    for tid, title, left_rows, right_rows, buckets in recon_specs:
        d = FIXTURES_DIR / tid.lower().replace("-", "_")
        d.mkdir(parents=True, exist_ok=True)

        wb_l = openpyxl.Workbook()
        ws = wb_l.active
        ws.title = "LeftLedger"
        ws.append(["OrderID", "Amount"])
        for r in left_rows:
            ws.append(r)
        wb_l.save(d / "left.xlsx")

        wb_r = openpyxl.Workbook()
        ws = wb_r.active
        ws.title = "RightLedger"
        ws.append(["OrderID", "Amount"])
        for r in right_rows:
            ws.append(r)
        wb_r.save(d / "right.xlsx")

        left_sum = float(sum(r[1] for r in left_rows))
        right_sum = float(sum(r[1] for r in right_rows))

        tasks.append(
            {
                "id": tid,
                "category": "cross_workbook_reconciliation",
                "title": title,
                "workbooks": [
                    f"fixtures/{tid.lower().replace('-', '_')}/left.xlsx",
                    f"fixtures/{tid.lower().replace('-', '_')}/right.xlsx",
                ],
                "prompt": f"执行跨表四桶对账（左表独有/右表独有/数值差异/疑似键格式碰撞），输出闭合桥接的《{tid}_双向对账底稿.xlsx》。",
                "expected_write_mode": "clean_rebuild",
                "require_complex_object_disclosure": False,
                "expected_sheets": ["Reconciliation", "LeftOnly", "RightOnly", "ValueDelta", "KeyCollision"],
                "expected_target_cells": [
                    {"sheet": "Reconciliation", "cell": "B2", "expected_value": left_sum, "tolerance": 0.01, "require_formula": True},
                    {"sheet": "Reconciliation", "cell": "B3", "expected_value": right_sum, "tolerance": 0.01, "require_formula": True},
                    {"sheet": "Reconciliation", "cell": "B4", "expected_value": left_sum - right_sum, "tolerance": 0.01, "require_formula": True},
                ],
                "expected_reconciliation_buckets": buckets,
            }
        )

    return tasks


def generate_all() -> dict[str, Any]:
    FIXTURES_DIR.mkdir(parents=True, exist_ok=True)
    tasks: list[dict[str, Any]] = []
    tasks.extend(_make_consolidation_fixtures())
    tasks.extend(_make_template_copy_augment_fixtures())
    tasks.extend(_make_complex_object_rebuild_fixtures())
    tasks.extend(_make_reconciliation_fixtures())

    manifest = {
        "suite": "sheetlens_track4_transform",
        "version": "2.0.0",
        "task_count": len(tasks),
        "categories": {
            "multi_file_consolidation": 4,
            "template_copy_augment": 4,
            "complex_object_rebuild": 4,
            "cross_workbook_reconciliation": 4,
        },
        "tasks": tasks,
    }
    MANIFEST_PATH.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


if __name__ == "__main__":
    result = generate_all()
    print(f"Generated Track 4 suite: {result['task_count']} tasks -> {MANIFEST_PATH}")
    sys.exit(0)
