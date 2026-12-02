"""
Generate a realistic "Hell-Mode" 3-workbook enterprise dirty-table stress test suite
for SheetLens v2 full-chain evaluation (Audit -> Multi-table Reconcile -> Formula Excel
-> Verified Offline HTML Report -> Recipe & Bundle ZIP), plus exact mathematical Ground Truth.

All 8 classic enterprise dirty-spreadsheet traps are embedded simultaneously:
  1. Multi-level merged headers (3 rows) + mixed units ("单位：万元" vs "单价(元)")
  2. Multi-table on a single sheet (Sales Ledger on top + Rebate Policy table below)
  3. Interleaved Subtotal & Grand Total rows — WITH deliberate manual miscalculation (+18.5 万 in 华东小计)
  4. Hidden voided test order row (G3 trap: ORD-9999 = 500 万元 hidden row)
  5. Formula error (#DIV/0!), dirty text in numeric column ("待核实"), and cell comment noise
  6. Cross-workbook 10,000x unit mismatch (wb_01 in 万元 vs wb_02 ERP ledger in 元)
  7. All 4 reconciliation buckets (left-only, right-only, value delta, key-format collisions: 00102 vs 102 & spaces)
  8. 3rd CSV workbook (regional budget targets) for 3-way achievement rate join
"""

from __future__ import annotations

import csv
import json
from pathlib import Path
import openpyxl
from openpyxl.comments import Comment
from openpyxl.styles import Alignment, Font, PatternFill


def build_fixtures(out_dir: Path) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)

    # ------------------------------------------------------------------
    # Workbook 1: 2026Q1_华东华南销售台账_财务脏表.xlsx
    # ------------------------------------------------------------------
    wb1 = openpyxl.Workbook()
    ws1 = wb1.active
    ws1.title = "Q1销售台账"

    # Row 1: Title banner (merged)
    ws1.merge_cells("A1:H1")
    ws1["A1"] = "2026年Q1 华东/华南大区销售台账（财务初稿-含备注）"
    ws1["A1"].font = Font(bold=True, size=14)
    ws1["A1"].alignment = Alignment(horizontal="center")

    # Row 2: Unit / metadata banner (merged)
    ws1.merge_cells("A2:H2")
    ws1["A2"] = "口径说明：销售额与成本金额单位均为【万元】；单价列为【元/件】；隐藏行为系统作废测试单，严禁计入汇总！"
    ws1["A2"].font = Font(italic=True, size=10, color="666666")

    # Row 3-4: Multi-level merged headers
    ws1.merge_cells("A3:C3")
    ws1["A3"] = "订单基础信息"
    ws1.merge_cells("D3:F3")
    ws1["D3"] = "核心财务指标"
    ws1.merge_cells("G3:H3")
    ws1["G3"] = "核算状态"

    headers_r4 = [
        "订单编号",
        "大区",
        "客户名称",
        "销售额(万元)",
        "成本(万元)",
        "单价(元)",
        "毛利率",
        "备注",
    ]
    for idx, text in enumerate(headers_r4, start=1):
        cell = ws1.cell(row=4, column=idx, value=text)
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="E2E8F0")

    # Data rows (East region)
    # Row 5: ORD-00101 (exact match in ERP: 120万 = 1,200,000元)
    ws1.append(["ORD-00101", "华东", "星辰科技", 120.0, 72.0, 2400, 0.40, "正常已签收"])
    # Row 6: 00102 (key-format collision with ERP "102", exact amount 65万 = 650,000元)
    ws1.append(["00102", "华东", "蓝鲸物流", 65.0, 45.5, 1300, 0.30, "老系统导出的前导零单号"])
    ws1["A6"].comment = Comment("历史ERP导出的单号缺少前缀且带前导零", "财务小李")
    # Row 7: ORD-00103 (value delta: Sales 85万 = 850,000元 vs ERP 780,000元 -> diff +7万 / +70,000元)
    ws1.append(["ORD-00103", "华东", "远景制造", 85.0, 51.0, 1700, 0.40, "客户暂扣7万元质保金"])
    # Row 8: INTERLEAVED SUBTOTAL with deliberate manual error!
    # True 华东 sum = 120 + 65 + 85 = 270.0 万, recorded = 288.5 万 (+18.5 万 error!)
    ws1.append(["华东小计", "华东", "", 288.5, 168.5, "", 0.4159, "手工汇总（含误填）"])
    ws1["D8"].comment = Comment("上周临时手工改过，待复核", "运营王五")
    for c in range(1, 9):
        ws1.cell(row=8, column=c).font = Font(bold=True)
        ws1.cell(row=8, column=c).fill = PatternFill("solid", fgColor="FEF3C7")

    # Row 9: HIDDEN VOIDED TEST ORDER (G3 trap: 500 万元!)
    ws1.append(["ORD-9999", "华东", "内部测试单(已作废)", 500.0, 0.0, 10000, 1.0, "系统联调作废单-已隐藏"])
    ws1.row_dimensions[9].hidden = True

    # Data rows (South region)
    # Row 10: ORD-00104 (exact match in ERP: 90万 = 900,000元, but dirty cost string + #DIV/0!)
    ws1.append(["ORD-00104", "华南", "岭南零售", 90.0, "待核实", 1800, "#DIV/0!", "成本票未到，毛利率公式报错"])
    # Row 11: " ORD-00105 " (leading/trailing spaces collision with ERP "ORD-00105", amount 58万 = 580,000元)
    ws1.append([" ORD-00105 ", "华南", "珠江医药", 58.0, 34.8, 1160, 0.40, "单号前后含多余空格"])
    # Row 12: ORD-00106 (Left-only: not in ERP yet, 42万 = 420,000元)
    ws1.append(["ORD-00106", "华南", "深海新能源", 42.0, 25.2, 2100, 0.40, "3月底开票，客户尚未打款"])

    # Row 13: 华南小计 (true = 90 + 58 + 42 = 190.0 万, recorded = 190.0 万 -> exact)
    ws1.append(["华南小计", "华南", "", 190.0, 60.0, "", "", "华南汇总"])
    for c in range(1, 9):
        ws1.cell(row=13, column=c).font = Font(bold=True)
        ws1.cell(row=13, column=c).fill = PatternFill("solid", fgColor="FEF3C7")

    # Row 14: 总计 (recorded = 288.5 + 190.0 = 478.5 万, vs true = 460.0 万 -> +18.5 万 error inherited!)
    ws1.append(["总计", "全部大区", "", 478.5, 228.5, "", "", "总汇总（承接华东小计错误）"])
    for c in range(1, 9):
        ws1.cell(row=14, column=c).font = Font(bold=True)
        ws1.cell(row=14, column=c).fill = PatternFill("solid", fgColor="FEE2E2")

    # Rows 15-16: Blank separator rows
    ws1.append([])
    ws1.append([])

    # Rows 17-20: SECOND SUB-TABLE on the SAME SHEET (Channel Rebate Policy)
    ws1.merge_cells("A17:D17")
    ws1["A17"] = "附表：2026Q1 渠道返点政策表（勿与上方销售明细合并）"
    ws1["A17"].font = Font(bold=True)
    ws1.append(["大区", "达标线(万元)", "返点比例", "政策备注"])
    ws1.append(["华东", 250, 0.03, "按实收净额核算"])
    ws1.append(["华南", 200, 0.025, "未达标不计提"])

    wb1_path = out_dir / "2026Q1_华东华南销售台账_财务脏表.xlsx"
    wb1.save(wb1_path)

    # ------------------------------------------------------------------
    # Workbook 2: 2026Q1_ERP收款对账单.xlsx  (Unit = 元! 10,000x vs wb_01 万元!)
    # ------------------------------------------------------------------
    wb2 = openpyxl.Workbook()
    ws2 = wb2.active
    ws2.title = "ERP收款明细"
    ws2.merge_cells("A1:E1")
    ws2["A1"] = "ERP 银行回款对账单（2026Q1，金额单位：人民币元）"
    ws2["A1"].font = Font(bold=True, size=13)
    ws2.append(["收款单号", "关联订单号", "回款金额(元)", "回款日期", "银行流水备注"])
    ws2.append(["RCV-01", "ORD-00101", 1200000, "2026-01-18", "全额回款"])
    ws2.append(["RCV-02", "102", 650000, "2026-01-25", "匹配00102(去前导零)"])
    ws2.append(["RCV-03", "ORD-00103", 780000, "2026-02-10", "实收78万，差额7万质保金"])
    ws2.append(["RCV-04", "ORD-00104", 900000, "2026-02-20", "全额回款"])
    ws2.append(["RCV-05", "ORD-00105", 580000, "2026-03-08", "全额回款(无空格)"])
    ws2.append(["RCV-06", "ORD-00108", 150000, "2026-03-29", "银行收到预付款，销售表未登记"])
    # Interleaved total row in wb2 as well (true sum = 4,260,000 元)
    ws2.append(["合计", "", 4260000, "", "ERP汇总行"])
    for c in range(1, 6):
        ws2.cell(row=9, column=c).font = Font(bold=True)

    wb2_path = out_dir / "2026Q1_ERP收款对账单.xlsx"
    wb2.save(wb2_path)

    # ------------------------------------------------------------------
    # Workbook 3: 2026Q1_区域预算目标.csv (Unit = 万元)
    # ------------------------------------------------------------------
    wb3_path = out_dir / "2026Q1_区域预算目标.csv"
    with wb3_path.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.writer(f)
        writer.writerow(["大区", "Q1营收预算(万元)", "回款率考核目标", "负责人"])
        writer.writerow(["华东", "250.0", "0.95", "陈明"])
        writer.writerow(["华南", "200.0", "0.85", "林薇"])

    # ------------------------------------------------------------------
    # Exact Mathematical Ground Truth (for deterministic grading)
    # ------------------------------------------------------------------
    ground_truth = {
        "files": {
            "wb_01": str(wb1_path),
            "wb_02": str(wb2_path),
            "wb_03": str(wb3_path),
        },
        "true_sales_wan": {
            "east_wan": 270.0,       # 120 + 65 + 85 (excludes hidden 500万 & subtotal 288.5万)
            "south_wan": 190.0,      # 90 + 58 + 42
            "total_wan": 460.0,      # 270 + 190 = 460.0 万元 (= 4,600,000 元)
            "total_yuan": 4600000.0,
        },
        "dirty_traps_expected": {
            "hidden_voided_order": {"order_id": "ORD-9999", "row": 9, "amount_wan": 500.0},
            "east_subtotal_mismatch": {"row": 8, "recorded_wan": 288.5, "true_wan": 270.0, "delta_wan": 18.5},
            "grand_total_mismatch": {"row": 14, "recorded_wan": 478.5, "true_wan": 460.0, "delta_wan": 18.5},
            "formula_error_and_dirty_cost": {"order_id": "ORD-00104", "row": 10, "cost": "待核实", "margin": "#DIV/0!"},
            "unit_mismatch_ratio": 10000,
            "second_subtable_rows": [17, 20],
        },
        "reconciliation_in_wan": {
            "left_total_wan": 460.0,
            "right_total_wan": 426.0,   # 4,260,000 元 = 426.0 万元
            "net_diff_wan": 34.0,       # 460.0 - 426.0 = +34.0 万元 (+340,000 元)
            "bucket_left_only": [{"order": "ORD-00106", "amount_wan": 42.0}],
            "bucket_right_only": [{"order": "ORD-00108", "amount_wan": -15.0}],
            "bucket_value_delta": [{"order": "ORD-00103", "left_wan": 85.0, "right_wan": 78.0, "delta_wan": 7.0}],
            "bucket_key_collision": [
                {"left": "00102", "right": "102", "amount_wan": 65.0},
                {"left": " ORD-00105 ", "right": "ORD-00105", "amount_wan": 58.0},
            ],
            "bridge_check": "42.0 - 15.0 + 7.0 + 0.0 = 34.0 (residual = 0.0)",
        },
        "budget_achievement": {
            "east": {"sales_wan": 270.0, "budget_wan": 250.0, "achievement_rate": 1.08, "pct": "108.0%"},
            "south": {"sales_wan": 190.0, "budget_wan": 200.0, "achievement_rate": 0.95, "pct": "95.0%"},
            "total": {"sales_wan": 460.0, "budget_wan": 450.0, "achievement_rate": round(460.0 / 450.0, 6), "pct": "102.2%"},
        },
    }

    gt_path = out_dir / "ground_truth.json"
    gt_path.write_text(json.dumps(ground_truth, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return ground_truth


if __name__ == "__main__":
    target = Path(__file__).resolve().parent / "fixtures"
    gt = build_fixtures(target)
    print(json.dumps(gt, ensure_ascii=False, indent=2))
