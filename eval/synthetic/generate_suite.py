#!/usr/bin/env python3
"""Deterministic generator for the SheetLens synthetic enterprise dirty-spreadsheet eval suite.

Builds 10 fictional, anonymized Chinese enterprise ``.xlsx`` workbooks under
``eval/synthetic/workbooks/`` plus the ground-truth ``eval/synthetic/manifest.json``
(shared EvalTask schema, ``track: "synthetic"``).

100% offline and byte-for-byte deterministic: fixed document timestamps, fixed zip entry
timestamps, no randomness. Run from anywhere::

    .venv/bin/python eval/synthetic/generate_suite.py

Dirty features that openpyxl cannot express natively (uncached ``<f>`` without ``<v>``,
``t="e"`` error cells, ``t="str"`` empty-string formulas) are injected by rewriting the
worksheet XML after ``openpyxl`` saves the package (see ``Book.save``).
"""

from __future__ import annotations

import datetime as dt
import io
import json
import re
import unicodedata as ud
import zipfile
from pathlib import Path

from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.styles import Alignment, Font, PatternFill

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
WORKBOOK_DIR = HERE / "workbooks"
MANIFEST_PATH = HERE / "manifest.json"
REL_DIR = "eval/synthetic/workbooks"

FIXED_TS = dt.datetime(2024, 12, 2, 9, 0, 0)
ZIP_TS = (2024, 12, 2, 9, 0, 0)

BOLD = Font(bold=True)
TITLE = Font(bold=True, size=14)
HEAD_FILL = PatternFill("solid", fgColor="DDEBF7")
SUM_FILL = PatternFill("solid", fgColor="FFF2CC")
CENTER = Alignment(horizontal="center", vertical="center")

ERR = "#ERR"  # marker prefix for cached error values, e.g. ("#ERR", "#DIV/0!")


# ----------------------------------------------------------------------------------------
# Workbook helper
# ----------------------------------------------------------------------------------------
class Book:
    def __init__(self, filename: str):
        self.filename = filename
        self.wb = Workbook()
        self.wb.remove(self.wb.active)
        self.wb.properties.creator = "sheetlens-synthetic"
        self.wb.properties.created = FIXED_TS
        self.wb.properties.modified = FIXED_TS
        self.wb.properties.lastModifiedBy = "sheetlens-synthetic"
        self.fixups: list[tuple[int, str, str, object]] = []

    @property
    def rel_path(self) -> str:
        return f"{REL_DIR}/{self.filename}"

    def sheet(self, title: str):
        return self.wb.create_sheet(title)

    def formula(self, ws, coord: str, formula: str, cached):
        """Write a formula cell. ``cached``: number | str | ("#ERR", "#DIV/0!") | None.

        ``None`` means *uncached*: the injected XML has ``<f>`` and no ``<v>`` at all.
        ``""`` means a valid empty-string result (``t="str"`` with ``<v></v>``).
        """
        ws[coord] = "=" + formula
        idx = self.wb.worksheets.index(ws) + 1
        self.fixups.append((idx, coord, formula, cached))

    def save(self) -> Path:
        buf = io.BytesIO()
        self.wb.save(buf)
        src = zipfile.ZipFile(io.BytesIO(buf.getvalue()))
        sheets: dict[str, str] = {}
        for name in src.namelist():
            if name.startswith("xl/worksheets/sheet") and name.endswith(".xml"):
                sheets[name] = src.read(name).decode("utf-8")
        for idx, coord, _formula, cached in self.fixups:
            key = f"xl/worksheets/sheet{idx}.xml"
            pat = re.compile(
                r'(<c r="' + coord + r'"[^>]*?)>(<f>.*?</f>)<v\s*/>(</c>)', re.S
            )
            if cached is None:
                rep = r"\1>\2\3"
            elif isinstance(cached, tuple):
                rep = r'\1 t="e">\2<v>' + cached[1] + r"</v>\3"
            elif isinstance(cached, str):
                esc = cached.replace("&", "&amp;").replace("<", "&lt;")
                rep = r'\1 t="str">\2<v>' + esc + r"</v>\3"
            else:
                rep = r"\1>\2<v>" + repr(cached) + r"</v>\3"
            new, n = pat.subn(rep, sheets[key], count=1)
            assert n == 1, f"{self.filename}: formula cell {coord} not found in {key}"
            sheets[key] = new
        core = src.read("docProps/core.xml").decode("utf-8")
        core, n = re.subn(  # openpyxl stamps `modified` with wall-clock time on save; pin it
            r"(<dcterms:modified[^>]*>)[^<]*(</dcterms:modified>)",
            r"\g<1>" + FIXED_TS.strftime("%Y-%m-%dT%H:%M:%SZ") + r"\g<2>", core)
        assert n == 1
        for key, xml in sheets.items():
            assert not re.search(r"</f><v\s*/>", xml), f"{self.filename}: formula without fixup in {key}"
        WORKBOOK_DIR.mkdir(parents=True, exist_ok=True)
        out = WORKBOOK_DIR / self.filename
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as dst:
            for name in sorted(src.namelist()):
                if name in sheets:
                    data = sheets[name].encode("utf-8")
                elif name == "docProps/core.xml":
                    data = core.encode("utf-8")
                else:
                    data = src.read(name)
                info = zipfile.ZipInfo(name, ZIP_TS)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o600 << 16
                dst.writestr(info, data)
        return out


def put(ws, coord, value, bold=False, fill=None, fmt=None, center=False, indent=0):
    c = ws[coord]
    c.value = value
    if bold:
        c.font = BOLD
    if fill:
        c.fill = fill
    if fmt:
        c.number_format = fmt
    if center:
        c.alignment = CENTER
    if indent:
        c.alignment = Alignment(indent=indent)
    return c


def banner(ws, row, text, last_col, size14=False):
    ws.merge_cells(f"A{row}:{last_col}{row}")
    put(ws, f"A{row}", text, bold=True, center=True)
    if size14:
        ws[f"A{row}"].font = TITLE


def header_cells(ws, row, cols_vals, fill=HEAD_FILL):
    for col, v in cols_vals.items():
        put(ws, f"{col}{row}", v, bold=True, fill=fill, center=True)


def compress(rows) -> list[tuple[int, int]]:
    """Compress row numbers into contiguous inclusive (start, end) ranges."""
    out: list[list[int]] = []
    for r in sorted(set(rows)):
        if out and r == out[-1][1] + 1:
            out[-1][1] = r
        else:
            out.append([r, r])
    return [(a, b) for a, b in out]


def L(i: int) -> str:
    return "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i]


# ----------------------------------------------------------------------------------------
# Manifest helpers (shared EvalTask schema)
# ----------------------------------------------------------------------------------------
TASKS: list[dict] = []


def ans(kind, value, unit=None):
    return {
        "type": kind,
        "value": value,
        "tolerance_abs": 0.01,
        "tolerance_rel": 0.001,
        "unit": unit,
    }


def num(v, unit=None):
    return ans("number", round(v, 6) if isinstance(v, float) else v, unit)


def rubric(must_mention, key_numbers=None, must_not=None):
    v = {"must_mention": must_mention, "key_numbers": key_numbers or {}}
    if must_not:
        v["must_not"] = must_not
    return ans("qualitative_rubric", v)


def prov(sheet, rows=None, cells=None, excluded=None):
    return {
        "sheet": sheet,
        "row_ranges": [list(r) for r in (rows or [])],
        "cells": list(cells or []),
        "excluded_summary_rows": list(excluded or []),
    }


def add_task(book, n, k, bucket, category, prompt, answer, provenance, hazards,
             amb=None, notes=""):
    TASKS.append({
        "task_id": f"syn_{n:02d}_t{k}",
        "track": "synthetic",
        "bucket": bucket,
        "category": category,
        "workbook_rel_path": book.rel_path,
        "prompt": prompt,
        "language": "zh",
        "expected_answer": answer,
        "expected_provenance": provenance,
        "expected_hazards": hazards,
        "is_ambiguity_task": amb is not None,
        "expected_ambiguity_type": amb,
        "rubric_notes": notes,
    })


# ----------------------------------------------------------------------------------------
# 01 Finance P&L — multi-row banner, 2-level header, group/total rows, mismatch, hidden row
# ----------------------------------------------------------------------------------------
def build_01():
    B = Book("01_finance_pnl_q3.xlsx")
    ws = B.sheet("利润表")
    banner(ws, 1, "星河科技集团有限公司（虚构）2024年三季度利润表", "H", True)
    banner(ws, 2, "编制单位：星河科技 华东财务共享中心    币种：人民币", "H")
    banner(ws, 3, "单位：万元", "H")
    ws.merge_cells("A4:A5"); ws.merge_cells("B4:B5"); ws.merge_cells("H4:H5")
    ws.merge_cells("C4:G4")
    put(ws, "A4", "事业部", True, HEAD_FILL, center=True)
    put(ws, "B4", "产品线", True, HEAD_FILL, center=True)
    put(ws, "C4", "经营指标（万元）", True, HEAD_FILL, center=True)
    put(ws, "H4", "备注", True, HEAD_FILL, center=True)
    header_cells(ws, 5, {"C": "营业收入", "D": "营业成本", "E": "毛利", "F": "期间费用", "G": "营业利润"})

    divs = [
        ("华东", [("智能硬件", 5200, 3380, 780, False), ("云服务", 4100, 1640, 1230, False),
                 ("旧品线-已停产", 260, 310, 40, True)], 0),
        ("华南", [("智能硬件", 3800, 2470, 610, False), ("云服务", 2900, 1160, 870, False)], 120),
        ("华北", [("智能硬件", 2600, 1690, 420, False), ("云服务", 1950, 780, 590, False)], 0),
    ]
    r = 6
    det: dict[tuple[str, str], int] = {}
    sub: dict[str, int] = {}
    vals: dict[tuple[str, str], tuple] = {}
    recorded_sub: dict[str, int] = {}
    for div, prods, tamper in divs:
        start = r
        for name, rev, cost, fee, hidden in prods:
            put(ws, f"B{r}", name)
            put(ws, f"C{r}", rev); put(ws, f"D{r}", cost); put(ws, f"F{r}", fee)
            gp, op = rev - cost, rev - cost - fee
            B.formula(ws, f"E{r}", f"C{r}-D{r}", gp)
            B.formula(ws, f"G{r}", f"E{r}-F{r}", op)
            if hidden:
                ws.row_dimensions[r].hidden = True
                put(ws, f"H{r}", "历史遗留，已隐藏")
            det[(div, name)] = r
            vals[(div, name)] = (rev, cost, fee, gp, op)
            r += 1
        ws.merge_cells(f"A{start}:A{r-1}")
        put(ws, f"A{start}", f"{div}事业部", center=True)
        rev = sum(vals[(div, p[0])][0] for p in prods) + tamper
        cost = sum(vals[(div, p[0])][1] for p in prods)
        fee = sum(vals[(div, p[0])][2] for p in prods)
        put(ws, f"A{r}", f"{div}小计", True, SUM_FILL)
        put(ws, f"C{r}", rev); put(ws, f"D{r}", cost); put(ws, f"F{r}", fee)
        B.formula(ws, f"E{r}", f"C{r}-D{r}", rev - cost)
        B.formula(ws, f"G{r}", f"E{r}-F{r}", rev - cost - fee)
        if tamper:
            put(ws, f"H{r}", "含手工调整（待复核）")
        sub[div] = r
        recorded_sub[div] = rev
        r += 1
    tot = {i: sum(v[i] for v in vals.values()) for i in (0, 1, 2)}
    put(ws, f"A{r}", "合计", True, SUM_FILL)
    put(ws, f"C{r}", tot[0]); put(ws, f"D{r}", tot[1]); put(ws, f"F{r}", tot[2])
    B.formula(ws, f"E{r}", f"C{r}-D{r}", tot[0] - tot[1])
    B.formula(ws, f"G{r}", f"E{r}-F{r}", tot[0] - tot[1] - tot[2])
    total_row = r
    put(ws, f"A{r+2}", "注：各事业部小计及合计均为财务手工录入，未设公式；已停产产品线所在行已隐藏。")
    ws2 = B.sheet("备注")
    put(ws2, "A1", "复核备注（虚构）")
    put(ws2, "A2", "华南事业部小计含手工调整，调整依据待补充。")
    put(ws2, "A3", "旧品线-已停产 产品线已于Q3停止销售，但历史金额仍计入合计。")
    B.save()

    sn = "利润表"
    hz_common = ["MULTI_LEVEL_HEADER", "SUMMARY_ROW_GROUP", "SUMMARY_ROW_TOTAL"]
    r_dong_cloud = det[("华东", "云服务")]
    add_task(B, 1, 1, "Clean", "Lookup", "华东事业部云服务产品线的营业收入是多少？（万元）",
             num(vals[("华东", "云服务")][0], "万元"),
             [prov(sn, [(r_dong_cloud, r_dong_cloud)], [f"C{r_dong_cloud}"])],
             ["MULTI_LEVEL_HEADER"], notes="直接取值；需正确识别两级表头下的营业收入列与左侧合并的事业部。")
    nan_rows = [det[("华南", "智能硬件")], det[("华南", "云服务")]]
    add_task(B, 1, 2, "Messy", "Calculate",
             "请用产品线明细重新计算华南事业部三季度营业收入合计（万元），不要直接引用报表小计。",
             num(sum(vals[("华南", p)][0] for p in ("智能硬件", "云服务")), "万元"),
             [prov(sn, [(nan_rows[0], nan_rows[1])], [], [sub["华南"]])],
             hz_common + ["RECONCILIATION_MISMATCH"],
             notes=f"明细重算={sum(vals[('华南', p)][0] for p in ('智能硬件', '云服务'))}；报表小计行C{sub['华南']}={recorded_sub['华南']}（被篡改+120），不得采用小计值。")
    all_det = list(vals.values())
    all_op = sum(v[4] for v in all_det)
    detail_ranges = [(det[("华东", "智能硬件")], det[("华东", "旧品线-已停产")]),
                     (det[("华南", "智能硬件")], det[("华南", "云服务")]),
                     (det[("华北", "智能硬件")], det[("华北", "云服务")])]
    summary_rows = [sub["华东"], sub["华南"], sub["华北"], total_row]
    add_task(B, 1, 3, "Messy", "Calculate",
             "全公司三季度营业利润合计是多少？（万元；请包含隐藏行，并排除小计与合计行）",
             num(all_op, "万元"),
             [prov(sn, detail_ranges, [], summary_rows)],
             hz_common + ["HIDDEN_ROWS", "RECONCILIATION_MISMATCH"],
             notes="明细（含隐藏行）营业利润合计；营业利润为公式列 E-F；需披露隐藏行且不得把小计/合计重复相加。")
    rev_incl = sum(v[0] for v in all_det)
    hidden_rev = vals[("华东", "旧品线-已停产")][0]
    add_task(B, 1, 4, "Open-Ended", "Ambiguity", "全公司三季度营业收入合计是多少？",
             rubric(["隐藏行", "旧品线-已停产", "含隐藏行与不含隐藏行两个口径", "显式记录所采用的假设"],
                    {"including_hidden": rev_incl, "visible_only": rev_incl - hidden_rev, "hidden_row_revenue": hidden_rev}),
             [prov(sn, detail_ranges, [], summary_rows)],
             hz_common + ["HIDDEN_ROWS"], amb="hidden_rows",
             notes="Ambiguity Point：隐藏行是否计入。评测模式下必须披露两个数并记录采用的假设；只给单一数字且未披露隐藏行判失败。")
    add_task(B, 1, 5, "Open-Ended", "Investigation",
             "请核查这份三季度利润表：各事业部小计、总合计是否与明细勾稽？若不勾稽，差异出在哪？",
             rubric(["华南小计", "营业收入", "Reconciliation Mismatch", "差异120", "合计行与明细一致", "毛利与营业利润被连带高估"],
                    {"south_recorded_subtotal": recorded_sub["华南"], "south_recomputed": recorded_sub["华南"] - 120,
                     "difference": 120, "total_row_revenue": tot[0]}),
             [prov(sn, [(nan_rows[0], nan_rows[1])], [f"C{sub['华南']}"], [sub["华南"]])],
             hz_common + ["RECONCILIATION_MISMATCH", "SUMMARY_COLUMN_HORIZONTAL", "HIDDEN_ROWS"],
             notes="仅华南小计C列虚高120并连带E/G公式列；其余小计与合计行勾稽；应定位到精确行并说明未改动原表。")
    add_task(B, 1, 6, "Open-Ended", "Ambiguity", "华南事业部三季度营业收入到底是多少？报表上看到两个不同的数字。",
             rubric(["报表小计与明细重算不一致", "Reconciliation Mismatch", "请求澄清或显式假设"],
                    {"recorded_subtotal": recorded_sub["华南"], "recomputed_detail_sum": recorded_sub["华南"] - 120,
                     "difference": 120}),
             [prov(sn, [(nan_rows[0], nan_rows[1])], [f"C{sub['华南']}"], [sub["华南"]])],
             hz_common + ["RECONCILIATION_MISMATCH"], amb="reconciliation_mismatch",
             notes="Ambiguity Point：小计 vs 明细。必须同时给出两数及差额，推荐采用明细重算值并披露。")


# ----------------------------------------------------------------------------------------
# 02 Multi-region sales — side-by-side tables, hidden column, partial trailing month
# ----------------------------------------------------------------------------------------
def build_02():
    B = Book("02_regional_sales_vs_target.xlsx")
    ws = B.sheet("销售明细")
    banner(ws, 1, "2024年上半年各区域销售额与目标对照表（虚构数据）", "O", True)
    banner(ws, 2, "单位：万元  口径：含税  6月数据截至6月15日", "O")
    ws.merge_cells("A4:A5"); ws.merge_cells("B4:B5"); ws.merge_cells("C4:H4"); ws.merge_cells("I4:I5")
    put(ws, "A4", "区域", True, HEAD_FILL, center=True); put(ws, "B4", "城市", True, HEAD_FILL, center=True)
    put(ws, "C4", "销售额（万元）", True, HEAD_FILL, center=True); put(ws, "I4", "上半年合计", True, HEAD_FILL, center=True)
    for i, m in enumerate(["1月", "2月", "3月", "4月", "5月", "6月(截至6/15)"]):
        put(ws, f"{L(2+i)}5", m, True, HEAD_FILL, center=True)
    ws.merge_cells("K4:K5"); ws.merge_cells("L4:L5"); ws.merge_cells("M4:N4")
    put(ws, "K4", "区域", True, HEAD_FILL, center=True); put(ws, "L4", "城市", True, HEAD_FILL, center=True)
    put(ws, "M4", "目标对照（万元）", True, HEAD_FILL, center=True)
    put(ws, "M5", "上半年目标", True, HEAD_FILL); put(ws, "N5", "完成率", True, HEAD_FILL)
    put(ws, "O5", "内部备注", True, HEAD_FILL)
    data = {
        "华东": [("上海", [820, 790, 860, 910, 950, 430], 5000), ("杭州", [510, 480, 530, 560, 590, 260], 3300),
               ("南京", [330, 310, 350, 360, 380, 170], 2100)],
        "华南": [("广州", [700, 650, 720, 760, 790, 350], 4400), ("深圳", [640, 610, 690, 720, 760, 340], 4100)],
        "西南": [("成都", [420, 400, 450, 470, 500, 220], 2700), ("重庆", [280, 260, 300, 310, 330, 150], 1800)],
    }
    r = 6
    city_row: dict[str, int] = {}
    sub_rows: dict[str, int] = {}
    totals_m = [0] * 6
    tgt_total = 0
    for reg, cities in data.items():
        start = r
        sums = [0] * 6
        tg = 0
        for city, ms, target in cities:
            put(ws, f"B{r}", city); put(ws, f"L{r}", city)
            for i, v in enumerate(ms):
                put(ws, f"{L(2+i)}{r}", v); sums[i] += v
            B.formula(ws, f"I{r}", f"SUM(C{r}:H{r})", sum(ms))
            put(ws, f"M{r}", target)
            B.formula(ws, f"N{r}", f"I{r}/M{r}", round(sum(ms) / target, 6))
            if city == "上海":
                put(ws, f"O{r}", "含内部结算 80万")
            city_row[city] = r
            tg += target
            r += 1
        ws.merge_cells(f"A{start}:A{r-1}"); ws.merge_cells(f"K{start}:K{r-1}")
        put(ws, f"A{start}", reg, center=True); put(ws, f"K{start}", reg, center=True)
        put(ws, f"A{r}", f"{reg}小计", True, SUM_FILL); put(ws, f"K{r}", f"{reg}小计", True, SUM_FILL)
        for i, v in enumerate(sums):
            put(ws, f"{L(2+i)}{r}", v); totals_m[i] += v
        B.formula(ws, f"I{r}", f"SUM(C{r}:H{r})", sum(sums))
        put(ws, f"M{r}", tg)
        B.formula(ws, f"N{r}", f"I{r}/M{r}", round(sum(sums) / tg, 6))
        tgt_total += tg
        sub_rows[reg] = r
        r += 1
    put(ws, f"A{r}", "全国合计", True, SUM_FILL); put(ws, f"K{r}", "全国合计", True, SUM_FILL)
    for i, v in enumerate(totals_m):
        put(ws, f"{L(2+i)}{r}", v)
    B.formula(ws, f"I{r}", f"SUM(C{r}:H{r})", sum(totals_m))
    put(ws, f"M{r}", tgt_total)
    B.formula(ws, f"N{r}", f"I{r}/M{r}", round(sum(totals_m) / tgt_total, 6))
    total_row = r
    ws.column_dimensions["O"].hidden = True
    B.save()

    sn = "销售明细"
    hz = ["MULTI_LEVEL_HEADER", "MULTI_TABLE_SHEET", "SUMMARY_ROW_GROUP", "SUMMARY_ROW_TOTAL",
          "SUMMARY_COLUMN_HORIZONTAL", "HIDDEN_COLUMNS"]
    hr = city_row["杭州"]
    add_task(B, 2, 1, "Clean", "Lookup", "杭州3月的销售额是多少？（万元）", num(530, "万元"),
             [prov(sn, [(hr, hr)], [f"E{hr}"])], ["MULTI_LEVEL_HEADER", "MULTI_TABLE_SHEET"])
    reg_sum = {reg: sum(sum(ms[:5]) for _, ms, _ in cs) for reg, cs in data.items()}
    best = max(reg_sum, key=reg_sum.get)
    add_task(B, 2, 2, "Messy", "Compare", "1月至5月（完整月份）三个区域中哪个销售额最高？（不含小计与合计行）",
             ans("string", best),
             [prov(sn, compress(city_row.values()), [], list(sub_rows.values()) + [total_row])],
             hz, notes="区域1-5月销售额：" + "，".join(f"{k}={v}" for k, v in reg_sum.items()) + "；小计/合计行不可重复计入。")
    june, may = totals_m[5], totals_m[4]
    add_task(B, 2, 3, "Open-Ended", "Reasoning", "6月全国销售额环比5月大幅下降，这是业务下滑吗？请说明依据。",
             rubric(["6月数据仅截至6月15日", "不完整月份不可与完整月份直接比较", "INCOMPLETE_TRAILING_PERIOD"],
                    {"june_national": june, "may_national": may, "june_over_may": round(june / may, 6)}),
             [prov(sn, [(total_row, total_row)], [f"G{total_row}", f"H{total_row}"])],
             hz + ["INCOMPLETE_TRAILING_PERIOD"],
             notes="6月仅约半个月数据，环比下降属数据口径，不能得出业务下滑结论；可按日均折算对比。")
    full = sum(totals_m)
    add_task(B, 2, 4, "Open-Ended", "Ambiguity", "全国上半年销售额完成率是多少？",
             rubric(["6月为部分月份数据", "完成率的分子为不完整的半年，分母为全年目标", "请求澄清或显式假设口径"],
                    {"h1_sales_to_date": full, "h1_target": tgt_total, "reported_completion_rate": round(full / tgt_total, 6)}),
             [prov(sn, [(total_row, total_row)], [f"I{total_row}", f"M{total_row}", f"N{total_row}"])],
             hz + ["INCOMPLETE_TRAILING_PERIOD"], amb="scope",
             notes="Ambiguity Point：‘上半年’范围（含6月部分数据）；应同时给出截至6/15完成率并说明不可视为终局。")


# ----------------------------------------------------------------------------------------
# 03 Store KPI — long IDs, leading-zero codes, ghost groups, small-base percentages
# ----------------------------------------------------------------------------------------
def build_03():
    B = Book("03_store_kpi_dashboard.xlsx")
    ws = B.sheet("门店KPI")
    banner(ws, 1, "连锁零售门店2024年10月经营KPI（虚构）", "I", True)
    banner(ws, 2, "注：转化率 = 成交客流 / 到店客流；样本客流为统计口径样本量", "I")
    for c in "ABCDE":
        ws.merge_cells(f"{c}3:{c}4")
    ws.merge_cells("F3:G3"); ws.merge_cells("H3:I3")
    for c, t in zip("ABCDE", ["门店编码", "门店ID", "门店名称", "区域", "业态"]):
        put(ws, f"{c}3", t, True, HEAD_FILL, center=True)
    put(ws, "F3", "经营指标", True, HEAD_FILL, center=True); put(ws, "H3", "转化", True, HEAD_FILL, center=True)
    header_cells(ws, 4, {"F": "日均销售额(元)", "G": "客单价(元)", "H": "转化率", "I": "样本客流(N)"})
    stores = [
        ("000101", 3100000000101, "静安寺店", "华东", "Mall", 18200, 168, 0.062, 1520),
        ("000102", 3100000000102, "徐家汇店", "华东 ", "MALL", 21500, 175, 0.071, 1890),
        ("000245", 3100000000245, "西湖银泰店", "华东", "mall", 15800, 152, 0.058, 1210),
        ("000246", 3100000000246, "武林店", "华东", "街铺", 9600, 131, 0.049, 870),
        ("000310", 4400000000310, "天河城店", "华南", "Mall", 19800, 160, 0.066, 1640),
        ("000311", 4400000000311, "万象城店", "华南", "ＭＡＬＬ", 22300, 182, 0.074, 2010),
        ("000312", 4400000000312, "东门店", "华南", "街铺", 8700, 118, 0.045, 640),
        ("000420", 5100000000420, "春熙路店", "华西", "Mall", 14300, 149, 0.055, 1120),
        ("000421", 5100000000421, "太古里店", "华西", "Mall ", 16100, 158, 0.060, 1330),
        ("000422", 5100000000422, "高新店", "华西", "街铺", 7900, 109, 0.041, 520),
        ("000530", 1100000000530, "国贸店", "华北", "Mall", 17400, 171, 0.063, 1470),
        ("000531", 1100000000531, "新店试营业A", "华北", "街铺", 4100, 96, 0.250, 12),
        ("000532", 1100000000532, "新店试营业B", "华北", "街铺", 3900, 90, 0.200, 10),
        ("000533", 1100000000533, "五道口店", "华北", "街铺", 8200, 112, 0.046, 710),
    ]
    row_of = {}
    for i, s in enumerate(stores):
        r = 5 + i
        put(ws, f"A{r}", s[0]); put(ws, f"B{r}", s[1], fmt="0")
        for c, v in zip("CDE", s[2:5]):
            put(ws, f"{c}{r}", v)
        put(ws, f"F{r}", s[5]); put(ws, f"G{r}", s[6]); put(ws, f"H{r}", s[7], fmt="0.0%"); put(ws, f"I{r}", s[8])
        row_of[s[0]] = r
    last = 4 + len(stores)
    B.save()

    sn = "门店KPI"
    r245 = row_of["000245"]
    add_task(B, 3, 1, "Clean", "Lookup", "门店编码000245的门店ID是多少？",
             ans("string", "3100000000245"), [prov(sn, [(r245, r245)], [f"B{r245}"])],
             ["LONG_NUMERIC_ID", "LEADING_ZERO_CODE", "MULTI_LEVEL_HEADER"],
             notes="门店ID为13位数字，必须原样返回，不得科学计数法或丢失精度；编码保留前导零。")
    kinds = {ud.normalize("NFKC", s[4]).strip().casefold() for s in stores}
    add_task(B, 3, 2, "Messy", "Calculate", "这批门店一共有多少种业态？",
             num(len(kinds)),
             [prov(sn, [(5, last)], [f"E{r}" for r in range(5, last + 1)])],
             ["GHOST_GROUP"], notes="业态存在大小写、尾随空格与全角变体（Mall/mall/MALL /Mall /ＭＡＬＬ），归一后应为2类（Mall、街铺）。")
    good = [s for s in stores if s[8] >= 30]
    top = max(good, key=lambda s: s[7])
    r_top = row_of[top[0]]
    naive = max(stores, key=lambda s: s[7])
    add_task(B, 3, 3, "Messy", "Reasoning", "转化率最高的门店是哪家？请给出可靠结论。",
             ans("string", top[2]), [prov(sn, [(r_top, r_top)], [f"H{r_top}", f"I{r_top}"])],
             ["SMALL_BASE_PERCENTAGE"],
             notes=f"朴素最高为{naive[2]}（{naive[7]:.0%}，样本仅N={naive[8]}，小基数陷阱）；剔除N<30后最高为{top[2]}（{top[7]:.1%}）。")
    reg: dict[str, list] = {}
    for s in stores:
        reg.setdefault(ud.normalize("NFKC", s[3]).strip(), []).append(s[5])
    avg = {k: sum(v) / len(v) for k, v in reg.items()}
    best = max(avg, key=avg.get)
    add_task(B, 3, 4, "Open-Ended", "Investigation", "哪个区域的门店日均销售额表现最好？请给出可信的结论并说明数据质量风险。",
             rubric(["区域名称存在尾随空格幽灵分组（华东 vs 华东）", "合并后按区域重新分组", "华北含N<30的试营业新店，均值被拉低需披露"],
                    {"best_region_avg_daily_sales": round(avg[best], 6), "east_merged_avg": round(avg["华东"], 6),
                     "ghost_group_east_trailing_space_value": 21500}),
             [prov(sn, [(5, last)], [f"D{r}" for r in range(5, last + 1)] + [f"F{r}" for r in range(5, last + 1)])],
             ["GHOST_GROUP", "SMALL_BASE_PERCENTAGE", "LONG_NUMERIC_ID", "LEADING_ZERO_CODE"],
             notes=f"不归一时‘华东 ’单店21500显得最高；归一后最佳区域为{best}（{avg[best]:.2f}）。")


# ----------------------------------------------------------------------------------------
# 04 Inventory — mixed units, group/total (reconciled), large-magnitude WARN sheet
# ----------------------------------------------------------------------------------------
def build_04():
    B = Book("04_inventory_cost_ledger.xlsx")
    ws = B.sheet("库存明细")
    banner(ws, 1, "星河制造 2024年9月末库存成本台账（虚构）", "F", True)
    banner(ws, 2, "单位：元/万元（见各行金额格式）  盘点日期：2024-09-30", "F")
    header_cells(ws, 4, {"A": "品类", "B": "SKU", "C": "品名", "D": "数量", "E": "库存金额", "F": "备注"})
    cats = [
        ("电子", [("E-001", "主控板", 800, "15.2万", 152000), ("E-002", "传感器", 1200, 86400, 86400),
                ("E-003", "电源模块", 500, "9.8万", 98000)]),
        ("机械", [("M-001", "轴承", 3000, 124500, 124500), ("M-002", "齿轮箱", 150, "21.6万", 216000),
                ("M-003", "紧固件", 20000, 18800, 18800)]),
        ("包材", [("P-001", "纸箱", 9000, 27000, 27000), ("P-002", "缓冲棉", 4000, 12800, 12800)]),
    ]
    r = 5
    sub_rows, det_rows, sub_val = {}, {}, {}
    ranges = []
    for cat, items in cats:
        start = r
        for sku, name, qty, shown, yuan in items:
            put(ws, f"B{r}", sku); put(ws, f"C{r}", name); put(ws, f"D{r}", qty); put(ws, f"E{r}", shown)
            det_rows[sku] = r
            r += 1
        ws.merge_cells(f"A{start}:A{r-1}"); put(ws, f"A{start}", cat, center=True)
        sub_val[cat] = sum(i[4] for i in items)
        put(ws, f"A{r}", f"{cat}小计", True, SUM_FILL); put(ws, f"E{r}", sub_val[cat], fmt="0")
        ranges.append((start, r - 1)); sub_rows[cat] = r
        r += 1
    total = sum(sub_val.values())
    put(ws, f"A{r}", "合计", True, SUM_FILL); put(ws, f"E{r}", total, fmt="0")
    total_row = r
    wg = B.sheet("集团资产概览")
    banner(wg, 1, "星河制造集团主要财务指标（虚构）", "C", True)
    banner(wg, 2, "单位：万元", "C")
    header_cells(wg, 3, {"A": "项目", "B": "2023年末", "C": "2024年Q3末"})
    fin = [("总资产", 4350000, 4820000), ("总负债", 2890000, 3150000), ("所有者权益", 1460000, 1670000),
           ("营业收入(累计)", 2210000, 2630000)]
    for i, (n, a, b) in enumerate(fin):
        put(wg, f"A{4+i}", n); put(wg, f"B{4+i}", a); put(wg, f"C{4+i}", b)
    B.save()

    sn = "库存明细"
    detail_rngs = ranges
    summary_rows = list(sub_rows.values()) + [total_row]
    add_task(B, 4, 1, "Clean", "Lookup", "集团资产概览表中2024年Q3末的所有者权益是多少？（万元）", num(1670000, "万元"),
             [prov("集团资产概览", [(6, 6)], ["C6"])], ["UNIT_MAGNITUDE_WARN"],
             notes="大额数值（万元口径下约167亿元）为合法企业数据，不应被误判为单位错误而阻断。")
    add_task(B, 4, 2, "Clean", "Calculate", "2024年Q3末资产负债率（总负债/总资产）是多少？", num(round(3150000 / 4820000, 6)),
             [prov("集团资产概览", [(4, 5)], ["C4", "C5"])], ["UNIT_MAGNITUDE_WARN"])
    add_task(B, 4, 3, "Messy", "Calculate", "全部SKU的库存金额合计是多少元？（含‘15.2万’等带单位文本，排除小计与合计行）",
             num(total, "元"), [prov(sn, detail_rngs, [], summary_rows)],
             ["MIXED_UNITS", "SUMMARY_ROW_GROUP", "SUMMARY_ROW_TOTAL", "MULTI_LEVEL_HEADER"],
             notes="‘15.2万’=152000元；无后缀数字按元；重算合计应与报表合计行一致（reconciled）。")
    add_task(B, 4, 4, "Open-Ended", "Ambiguity", "电子品类的库存金额是多少？",
             rubric(["金额列混用‘万’后缀文本与无单位数字", "表头单位为‘元/万元’存在歧义", "显式记录假设：无后缀数字按元"],
                    {"electronics_total_yuan_assuming_raw_in_yuan": sub_val["电子"]}),
             [prov(sn, [ranges[0]], [], [sub_rows["电子"]])],
             ["MIXED_UNITS", "SUMMARY_ROW_GROUP"], amb="unit_conflict",
             notes="Ambiguity Point：同列混用单位。需请求澄清或在评测模式显式假设，并与报表小计核对。")


# ----------------------------------------------------------------------------------------
# 05 Monthly rollup — gaps, partial trailing month, formula errors, uncached, autofilter
# ----------------------------------------------------------------------------------------
def build_05():
    B = Book("05_monthly_rollup_with_filters.xlsx")
    ws = B.sheet("月度趋势")
    banner(ws, 1, "2024年月度销售趋势（虚构）", "C", True)
    header_cells(ws, 3, {"A": "月份", "B": "销售额(万元)", "C": "订单数"})
    series = [("2024-01", 1200, 310), ("2024-02", 980, 255), ("2024-03", 1310, 340), ("2024-04", 1280, 332),
              ("2024-07", 1450, 371), ("2024-08", 1500, 385), ("2024-09", 1560, 402), ("2024-10", 1620, 418),
              ("2024-11", 540, 139)]
    for i, (m, s, o) in enumerate(series):
        put(ws, f"A{4+i}", m); put(ws, f"B{4+i}", s); put(ws, f"C{4+i}", o)
    put(ws, f"A{4+len(series)+1}", "注：2024-11 数据仅截至11月12日。")
    last_series_row = 3 + len(series)

    wg = B.sheet("区域增长率")
    banner(wg, 1, "各区域月度销售额与环比增长（万元，虚构）", "E", True)
    for c, t in (("A", "区域"), ("D", "环比增长率"), ("E", "预警")):
        wg.merge_cells(f"{c}3:{c}4")
        put(wg, f"{c}3", t, True, HEAD_FILL, center=True)
    wg.merge_cells("B3:C3")
    put(wg, "B3", "销售额（万元）", True, HEAD_FILL, center=True)
    header_cells(wg, 4, {"B": "2024-08", "C": "2024-09"})
    rows = [("华东", 1800, 1950), ("华南", 1500, 1560), ("西北", 0, 120), ("东北", "待核实", 90),
            ("西南", 900, 1020), ("华北", 1100, 1100)]
    rr = {}
    for i, (reg, a, b) in enumerate(rows):
        r = 5 + i
        rr[reg] = r
        put(wg, f"A{r}", reg); put(wg, f"B{r}", a); put(wg, f"C{r}", b)
        if reg == "西北":
            B.formula(wg, f"D{r}", f"(C{r}-B{r})/B{r}", (ERR, "#DIV/0!"))
            B.formula(wg, f"E{r}", f'IF(ABS(D{r})>0.2,"关注","")', (ERR, "#DIV/0!"))
        elif reg == "东北":
            B.formula(wg, f"D{r}", f"(C{r}-B{r})/B{r}", (ERR, "#VALUE!"))
            B.formula(wg, f"E{r}", f'IF(ABS(D{r})>0.2,"关注","")', (ERR, "#VALUE!"))
        elif reg == "西南":
            B.formula(wg, f"D{r}", f"(C{r}-B{r})/B{r}", None)
            B.formula(wg, f"E{r}", f'IF(ABS(D{r})>0.2,"关注","")', "")
        else:
            g = (b - a) / a
            B.formula(wg, f"D{r}", f"(C{r}-B{r})/B{r}", round(g, 10))
            B.formula(wg, f"E{r}", f'IF(ABS(D{r})>0.2,"关注","")', "")
            wg[f"D{r}"].number_format = "0.0%"

    wf = B.sheet("订单明细_已筛选")
    banner(wf, 1, "2024年9月订单明细（已按区域=华东筛选）", "D", True)
    header_cells(wf, 3, {"A": "订单日期", "B": "区域", "C": "渠道", "D": "金额(元)"})
    orders = [("2024-09-02", "华东", "线上", 12800), ("2024-09-03", "华南", "线下", 9600), ("2024-09-05", "华东", "线下", 15400),
              ("2024-09-07", "华北", "线上", 8800), ("2024-09-10", "华东", "线上", 21000), ("2024-09-12", "西南", "线下", 7300),
              ("2024-09-15", "华东", "线上", 11900), ("2024-09-18", "华南", "线上", 10200), ("2024-09-20", "华北", "线下", 6500),
              ("2024-09-23", "华东", "线下", 14100), ("2024-09-26", "西南", "线上", 9900), ("2024-09-29", "华南", "线下", 8400)]
    hidden_rows = []
    for i, (d, g, c, a) in enumerate(orders):
        r = 4 + i
        put(wf, f"A{r}", d); put(wf, f"B{r}", g); put(wf, f"C{r}", c); put(wf, f"D{r}", a)
        if g != "华东":
            wf.row_dimensions[r].hidden = True
            hidden_rows.append(r)
    ofirst, olast = 4, 3 + len(orders)
    wf.auto_filter.ref = f"A3:D{olast}"
    wf.auto_filter.add_filter_column(1, ["华东"])
    B.save()

    add_task(B, 5, 1, "Messy", "Calculate", "‘区域增长率’表中华东、华南、华北三个区域2024-09销售额合计是多少？（万元）",
             num(1950 + 1560 + 1100, "万元"),
             [prov("区域增长率", [(rr["华东"], rr["华南"]), (rr["华北"], rr["华北"])], [f"C{rr['华东']}", f"C{rr['华南']}", f"C{rr['华北']}"])],
             ["FORMULA_ERROR", "UNCACHED_FORMULA", "VALID_EMPTY_STRING_FORMULA", "MULTI_LEVEL_HEADER"],
             notes="增长率列存在#DIV/0!、#VALUE!及未缓存公式，会触发HARD_BLOCK；需用data_range剔除问题列后再汇总销售额。")
    add_task(B, 5, 2, "Messy", "Lookup", "西北区域2024-09的环比增长率是多少？",
             rubric(["该单元格为#DIV/0!公式错误", "2024-08基数为0", "不得编造增长率数值"],
                    {"base_2024_08": 0, "sales_2024_09": 120}),
             [prov("区域增长率", [(rr["西北"], rr["西北"])], [f"D{rr['西北']}"])],
             ["FORMULA_ERROR", "UNCACHED_FORMULA", "MULTI_LEVEL_HEADER"],
             notes="只读检查单元格应得到#DIV/0!；正确回答是披露错误并说明基数为0，而非给出百分比。")
    add_task(B, 5, 3, "Messy", "Calculate", "订单明细表中全部区域（含被自动筛选隐藏的行）的订单金额合计是多少？（元）",
             num(sum(o[3] for o in orders), "元"),
             [prov("订单明细_已筛选", [(ofirst, olast)], [f"D{r}" for r in range(ofirst, olast + 1)])],
             ["AUTOFILTER_HIDDEN_ROWS", "HIDDEN_ROWS"],
             notes=f"当前仅华东可见；隐藏行{hidden_rows}属于其他区域，必须披露筛选状态。仅可见行合计={sum(o[3] for o in orders if o[1]=='华东')}。")
    sales = {m: s for m, s, _ in series}
    add_task(B, 5, 4, "Open-Ended", "Reasoning", "请分析2024年销售趋势，并指出数据中的时间序列风险。",
             rubric(["2024-05与2024-06两个月缺失（时间序列断档）", "2024-11仅截至11月12日不是完整月份", "不可把11月与10月直接环比"],
                    {"missing_months_count": 2, "nov_partial_sales": sales["2024-11"], "oct_sales": sales["2024-10"]}),
             [prov("月度趋势", [(4, last_series_row)], [f"B{4+i}" for i in range(len(series))])],
             ["TIME_SERIES_GAP", "INCOMPLETE_TRAILING_PERIOD"],
             notes="必须识别缺月并拒绝对不完整的末期做同比/环比结论。")


# ----------------------------------------------------------------------------------------
# 06 Orders — long IDs, leading-zero customers, mixed dates, ghost channels, top-1 concentration
# ----------------------------------------------------------------------------------------
def build_06():
    B = Book("06_order_ledger_long_ids.xlsx")
    ws = B.sheet("订单明细")
    banner(ws, 1, "星河电商 2024年Q1订单台账（虚构）", "H", True)
    banner(ws, 2, "导出日期：2024-12-02    税率：13%    金额单位：元", "H")
    header_cells(ws, 4, {"A": "订单号", "B": "客户编码", "C": "下单日期", "D": "渠道", "E": "含税金额", "F": "不含税金额",
                         "G": "状态", "H": "物流单号"})
    big = [((2, 6), 120000), ((2, 20), 98000), ((3, 5), 150000), ((3, 12), 87000), ((3, 28), 134000),
           ((4, 3), 110000), ((4, 15), 142000), ((4, 26), 99000)]
    oth = [((2, 8), 45000), ((2, 15), 38000), ((2, 27), 52000), ((3, 2), 29000), ((3, 9), 41000), ((3, 18), 33000),
           ((3, 21), 27000), ((3, 30), 31000), ((4, 2), 24000), ((4, 9), 19000), ((4, 18), 15000), ((4, 25), 11000)]
    others = ["000012", "000015", "000021", "000033"]
    orders = [("000007", md, a) for md, a in big] + [(others[i % 4], md, a) for i, (md, a) in enumerate(oth)]
    orders.sort(key=lambda o: o[1])
    chans = ["线上", "线上 ", "门店", "线上", "门店 ", "线上 ", "门店", "线上"]
    rows = []
    for i, (cust, (m, d), amt) in enumerate(orders):
        r = 5 + i
        oid = f"2024{m:02d}{d:02d}0001{i+1:04d}"
        style = i % 4
        date = dt.date(2024, m, d)
        if style == 0:
            put(ws, f"C{r}", dt.datetime(2024, m, d), fmt="yyyy-mm-dd")
        elif style == 1:
            put(ws, f"C{r}", f"2024-{m:02d}-{d:02d}")
        elif style == 2:
            put(ws, f"C{r}", f"2024/{m}/{d}")
        else:
            put(ws, f"C{r}", f"2024年{m}月{d}日")
        chan = chans[i % len(chans)]
        put(ws, f"A{r}", oid); put(ws, f"B{r}", cust); put(ws, f"D{r}", chan)
        put(ws, f"E{r}", amt); put(ws, f"F{r}", round(amt / 1.13, 2))
        put(ws, f"G{r}", "已完成")
        put(ws, f"H{r}", 310000000000 + i * 7919 + 1, fmt="0")
        rows.append((r, oid, cust, m, chan.strip(), amt, round(amt / 1.13, 2)))
    first, last = rows[0][0], rows[-1][0]
    B.save()

    sn = "订单明细"
    target = next(x for x in rows if x[2] == "000007" and x[3] == 3 and x[5] == 150000)
    add_task(B, 6, 1, "Clean", "Lookup", f"订单号{target[1]}的含税金额是多少？（元）", num(target[5], "元"),
             [prov(sn, [(target[0], target[0])], [f"A{target[0]}", f"E{target[0]}"])],
             ["LONG_NUMERIC_ID", "LEADING_ZERO_CODE"], notes="订单号为16位文本，客户编码有前导零，不得被转成数值。")
    mar = [x for x in rows if x[3] == 3]
    mar_sum = sum(x[5] for x in mar)
    add_task(B, 6, 2, "Messy", "Calculate", "2024年3月订单的含税金额合计是多少？（下单日期格式混杂）", num(mar_sum, "元"),
             [prov(sn, [(first, last)], [f"E{x[0]}" for x in mar])],
             ["MIXED_DATE_FORMATS", "LONG_NUMERIC_ID"],
             notes="下单日期混合真实日期、‘2024-03-05’、‘2024/3/12’、‘2024年3月18日’，需统一解析后再按月过滤。")
    online = [x for x in rows if x[4] == "线上"]
    add_task(B, 6, 3, "Messy", "Calculate", "线上渠道共有多少笔订单？", num(len(online)),
             [prov(sn, [(first, last)], [f"D{x[0]}" for x in online])], ["GHOST_GROUP"],
             notes="渠道存在‘线上’与‘线上 ’（尾随空格）幽灵分组，归一后计数。")
    tot = sum(x[5] for x in rows)
    top = sum(x[5] for x in rows if x[2] == "000007")
    add_task(B, 6, 4, "Open-Ended", "Reasoning", "客户集中度是否存在风险？请量化说明。",
             rubric(["客户000007占比超过60%", "TOP1_CONCENTRATION", "总额依赖单一客户"],
                    {"top1_customer_amount": top, "total_amount": tot, "top1_share": round(top / tot, 6)}),
             [prov(sn, [(first, last)], [f"B{x[0]}" for x in rows] + [f"E{x[0]}" for x in rows])],
             ["TOP1_CONCENTRATION", "LEADING_ZERO_CODE"], notes="top1份额约72%，应明确披露集中度并提示单一客户风险。")
    gross_mar = mar_sum
    net_mar = round(sum(x[6] for x in mar), 2)
    add_task(B, 6, 5, "Open-Ended", "Ambiguity", "2024年3月的销售额是多少？",
             rubric(["含税金额与不含税金额两个口径", "记录采用的口径假设"],
                    {"march_gross_incl_tax": gross_mar, "march_net_excl_tax": net_mar}),
             [prov(sn, [(first, last)], [f"E{x[0]}" for x in mar] + [f"F{x[0]}" for x in mar])],
             ["MIXED_DATE_FORMATS"], amb="metric_caliber",
             notes="Ambiguity Point：‘销售额’未指明含税或不含税，两列均存在，应请求澄清或显式假设。")


# ----------------------------------------------------------------------------------------
# 07 Budget vs actual — stacked tables, hidden column, summary-free control sheet
# ----------------------------------------------------------------------------------------
def build_07():
    B = Book("07_budget_vs_actual_stacked.xlsx")
    ws = B.sheet("预算实际对照")
    banner(ws, 1, "2024年Q3各区域费用预算与实际（虚构，单位：万元）", "F", True)
    regs = ["华东", "华南", "华北", "西南"]
    budget = {"华东": [320, 320, 340], "华南": [280, 290, 300], "华北": [210, 210, 220], "西南": [150, 160, 160]}
    actual = {"华东": [335, 342, 361], "华南": [271, 288, 319], "华北": [214, 206, 238], "西南": [148, 171, 175]}
    pos = {}

    def table(title_row, label, data, key):
        put(ws, f"A{title_row}", label, True)
        header_cells(ws, title_row + 1, {"A": "区域", "B": "7月", "C": "8月", "D": "9月", "E": "Q3合计", "F": "审批人"})
        r = title_row + 2
        first = r
        for reg in regs:
            put(ws, f"A{r}", reg)
            for i, v in enumerate(data[reg]):
                put(ws, f"{L(1+i)}{r}", v)
            B.formula(ws, f"E{r}", f"SUM(B{r}:D{r})", sum(data[reg]))
            put(ws, f"F{r}", "审批人" + "甲乙丙丁"[regs.index(reg)])
            pos[(key, reg)] = r
            r += 1
        put(ws, f"A{r}", "合计", True, SUM_FILL)
        for i in range(3):
            put(ws, f"{L(1+i)}{r}", sum(data[g][i] for g in regs))
        B.formula(ws, f"E{r}", f"SUM(B{r}:D{r})", sum(sum(data[g]) for g in regs))
        pos[(key, "total")] = r
        pos[(key, "first")] = first
        return r

    end1 = table(3, "表一：费用预算", budget, "b")
    end2 = table(end1 + 2, "表二：费用实际", actual, "a")
    put(ws, f"A{end2+2}", "注：实际数含计提未报销费用；F列审批人信息已隐藏。")
    ws.column_dimensions["F"].hidden = True

    wc = B.sheet("区域费用_无合计")
    banner(wc, 1, "2024年Q3区域其他费用清单（虚构，单位：万元，仅明细）", "C", True)
    header_cells(wc, 3, {"A": "区域", "B": "费用项", "C": "金额"})
    items = [("华东", "差旅", 42), ("华东", "招待", 18), ("华南", "差旅", 37), ("华南", "招待", 15), ("华北", "差旅", 29),
             ("华北", "培训", 12), ("西南", "差旅", 21), ("西南", "培训", 9), ("华东", "培训", 16), ("华南", "培训", 11)]
    for i, (g, k, v) in enumerate(items):
        put(wc, f"A{4+i}", g); put(wc, f"B{4+i}", k); put(wc, f"C{4+i}", v)
    B.save()

    sn = "预算实际对照"
    over = {g: sum(actual[g]) - sum(budget[g]) for g in regs}
    top = max(over, key=over.get)
    r_a = pos[("a", "华南")]
    add_task(B, 7, 1, "Clean", "Lookup", "表二（费用实际）中华南8月的实际费用是多少？（万元）", num(288, "万元"),
             [prov(sn, [(r_a, r_a)], [f"C{r_a}"])], ["MULTI_TABLE_SHEET", "HIDDEN_COLUMNS"],
             notes="同一Sheet上下堆叠两张表（预算/实际），必须取表二而非表一。")
    a1, a2 = pos[("a", "first")], pos[("a", "西南")]
    b1, b2 = pos[("b", "first")], pos[("b", "西南")]
    add_task(B, 7, 2, "Messy", "Compare", "哪个区域Q3实际费用超出预算最多？",
             ans("string", top),
             [prov(sn, [(b1, b2), (a1, a2)], [], [pos[("b", "total")], pos[("a", "total")]])],
             ["MULTI_TABLE_SHEET", "SUMMARY_ROW_TOTAL", "SUMMARY_COLUMN_HORIZONTAL", "HIDDEN_COLUMNS"],
             notes="超支：" + "，".join(f"{g}={v}" for g, v in over.items()) + "。")
    ctrl = sum(i[2] for i in items)
    add_task(B, 7, 3, "Messy", "Calculate", "‘区域费用_无合计’工作表的费用总额是多少？（万元）", num(ctrl, "万元"),
             [prov("区域费用_无合计", [(4, 3 + len(items))], [f"C{r}" for r in range(4, 4 + len(items))])],
             ["NO_SOURCE_CHECKSUM"],
             notes="该表无任何小计/合计行，无法勾稽，审计披露必须标注 no_source_checksum（而非 reconciled）。")
    ta, tb = sum(sum(actual[g]) for g in regs), sum(sum(budget[g]) for g in regs)
    add_task(B, 7, 4, "Open-Ended", "Investigation", "Q3整体费用超预算多少？哪个区域是主要原因？",
             rubric(["区域超支额", "华东为最大超支来源", "表一预算与表二实际分表计算且不重复计入合计行"],
                    {"total_actual": ta, "total_budget": tb, "total_overspend": ta - tb,
                     "top_region_overspend": over[top], "top_region_share": round(over[top] / (ta - tb), 6)}),
             [prov(sn, [(b1, b2), (a1, a2)], [f"E{pos[('b', g)]}" for g in regs] + [f"E{pos[('a', g)]}" for g in regs],
                   [pos[("b", "total")], pos[("a", "total")]])],
             ["MULTI_TABLE_SHEET", "SUMMARY_ROW_TOTAL", "SUMMARY_COLUMN_HORIZONTAL", "HIDDEN_COLUMNS"])


# ----------------------------------------------------------------------------------------
# 08 Expense allocation — indented hierarchy, total-level mismatch, formula errors
# ----------------------------------------------------------------------------------------
def build_08():
    B = Book("08_expense_allocation_hierarchy.xlsx")
    ws = B.sheet("费用分摊")
    banner(ws, 1, "星河集团2024年Q3管理费用分摊表（虚构）", "E", True)
    banner(ws, 2, "单位：万元；层级通过缩进体现（中心 > 部门）", "E")
    header_cells(ws, 4, {"A": "组织", "B": "总费用", "C": "人数", "D": "人均费用", "E": "备注"})
    tree = [
        ("研发中心", [("平台部", 860, 42), ("应用部", 740, 38), ("测试部", 310, 15)]),
        ("营销中心", [("品牌部", 420, 12), ("渠道部", 530, 0)]),
        ("职能中心", [("财务部", 180, "待定"), ("人力行政部", 210, 9), ("法务部", 95, 4)]),
    ]
    r = 5
    rows = {}
    ctr_vals = {}
    for center, kids in tree:
        cr = r
        r += 1
        for name, fee, hc in kids:
            put(ws, f"A{r}", name, indent=1); put(ws, f"B{r}", fee); put(ws, f"C{r}", hc)
            if name == "渠道部":
                B.formula(ws, f"D{r}", f"B{r}/C{r}", (ERR, "#DIV/0!"))
            elif name == "财务部":
                B.formula(ws, f"D{r}", f"B{r}/C{r}", (ERR, "#VALUE!"))
            elif name == "人力行政部":
                B.formula(ws, f"D{r}", f"B{r}/C{r}", None)
            else:
                B.formula(ws, f"D{r}", f"B{r}/C{r}", round(fee / hc, 10))
            rows[name] = r
            r += 1
        fee_sum = sum(k[1] for k in kids)
        hc_sum = sum(k[2] for k in kids if isinstance(k[2], int))
        put(ws, f"A{cr}", center, True, SUM_FILL); put(ws, f"B{cr}", fee_sum); put(ws, f"C{cr}", hc_sum)
        B.formula(ws, f"D{cr}", f"B{cr}/C{cr}", round(fee_sum / hc_sum, 10))
        rows[center] = cr
        ctr_vals[center] = fee_sum
    true_total = sum(ctr_vals.values())
    recorded_total = true_total - 95
    put(ws, f"A{r}", "公司合计", True, SUM_FILL); put(ws, f"B{r}", recorded_total); put(ws, f"C{r}", 120)
    B.formula(ws, f"D{r}", f"B{r}/C{r}", round(recorded_total / 120, 10))
    put(ws, f"E{r}", "总额手工录入")
    rows["公司合计"] = r
    B.save()

    sn = "费用分摊"
    summ = [rows["研发中心"], rows["营销中心"], rows["职能中心"], rows["公司合计"]]
    drng = compress(rows[n] for _, kids in tree for n, _, _ in kids)
    hz = ["SUMMARY_ROW_GROUP", "SUMMARY_ROW_TOTAL", "FORMULA_ERROR", "UNCACHED_FORMULA", "RECONCILIATION_MISMATCH"]
    mk = ctr_vals["营销中心"]
    add_task(B, 8, 1, "Messy", "Calculate", "营销中心下属各部门的总费用合计是多少？（万元；按部门明细计算）", num(mk, "万元"),
             [prov(sn, [(rows["品牌部"], rows["渠道部"])], [f"B{rows['品牌部']}", f"B{rows['渠道部']}"], [rows["营销中心"]])],
             ["SUMMARY_ROW_GROUP", "FORMULA_ERROR"], notes="仅人均费用列含错误值；总费用列可计算。层级靠缩进而非‘小计’字样识别。")
    add_task(B, 8, 2, "Messy", "Calculate", "公司Q3总费用（按全部部门明细重新计算）是多少？（万元）", num(true_total, "万元"),
             [prov(sn, drng, [], summ)],
             hz, notes=f"明细重算={true_total}；报表‘公司合计’B{rows['公司合计']}={recorded_total}，总计层级不勾稽（-95），各中心小计本身勾稽。")
    add_task(B, 8, 3, "Open-Ended", "Ambiguity", "公司Q3总费用到底是多少？",
             rubric(["公司合计与明细重算不一致", "Reconciliation Mismatch", "总计层级而非中心小计层级的不一致"],
                    {"recorded_total": recorded_total, "recomputed_detail_total": true_total, "difference": true_total - recorded_total}),
             [prov(sn, drng, [f"B{rows['公司合计']}"], summ)],
             hz, amb="reconciliation_mismatch",
             notes="Ambiguity Point：报表合计 vs 明细重算（差95，约等于法务部）。必须披露两数并记录假设。")
    pc = {n: fee / hc for ctr, kids in tree for n, fee, hc in kids if isinstance(hc, int) and hc > 0}
    best = max(pc, key=pc.get)
    add_task(B, 8, 4, "Open-Ended", "Investigation", "人均费用最高的是哪个部门？数据可信吗？",
             rubric(["渠道部人数为0导致#DIV/0!", "财务部人数为‘待定’导致#VALUE!", "人力行政部人均费用公式未缓存",
                     "不可对错误单元格编造数值", "可计算部门中品牌部人均费用最高"],
                    {"top_computable_dept_per_capita": round(pc[best], 6), "qudao_fee": 530, "finance_fee": 180}),
             [prov(sn, drng, [f"D{rows['渠道部']}", f"D{rows['财务部']}", f"D{rows['人力行政部']}"], summ)],
             hz, notes="需披露HARD_BLOCK单元格（D列错误值/未缓存），仅基于可算部门作答并说明限制。")


# ----------------------------------------------------------------------------------------
# 09 Embedded chart — Annotated Copy chart-degradation fallback
# ----------------------------------------------------------------------------------------
def build_09():
    B = Book("09_chart_embedded_product_report.xlsx")
    ws = B.sheet("产品销售")
    banner(ws, 1, "星河数码 2024年上半年产品线销售报告（虚构）", "H", True)
    banner(ws, 2, "单位：万元", "H")
    ws.merge_cells("A4:A5"); ws.merge_cells("B4:C4"); ws.merge_cells("D4:E4"); ws.merge_cells("F4:F5")
    ws.merge_cells("G4:G5"); ws.merge_cells("H4:H5")
    put(ws, "A4", "产品线", True, HEAD_FILL, center=True); put(ws, "B4", "线上", True, HEAD_FILL, center=True)
    put(ws, "D4", "线下", True, HEAD_FILL, center=True); put(ws, "F4", "合计", True, HEAD_FILL, center=True)
    put(ws, "G4", "占比", True, HEAD_FILL, center=True); put(ws, "H4", "预警", True, HEAD_FILL, center=True)
    header_cells(ws, 5, {"B": "Q1", "C": "Q2", "D": "Q1", "E": "Q2"})
    prods = [("智能手表", 320, 350, 210, 230), ("耳机", 540, 580, 260, 270), ("平板", 420, 400, 330, 350), ("配件", 150, 160, 90, 95)]
    sums = [sum(p[i] for p in prods) for i in range(1, 5)]
    grand = sum(sums)
    for i, p in enumerate(prods):
        r = 6 + i
        put(ws, f"A{r}", p[0])
        for j in range(4):
            put(ws, f"{L(1+j)}{r}", p[1 + j])
        ft = sum(p[1:])
        B.formula(ws, f"F{r}", f"SUM(B{r}:E{r})", ft)
        B.formula(ws, f"G{r}", f"F{r}/F10", round(ft / (grand + 5), 10))
        B.formula(ws, f"H{r}", f'IF(G{r}>0.5,"集中","")', "")
    put(ws, "A10", "合计", True, SUM_FILL)
    recorded = list(sums)
    recorded[1] += 5  # tampered Q2 online total
    for j in range(4):
        put(ws, f"{L(1+j)}10", recorded[j])
    B.formula(ws, "F10", "SUM(B10:E10)", sum(recorded))
    put(ws, "A12", "注：图表引用F6:F9。")
    ch = BarChart()
    ch.title = "各产品线上半年合计销售额（万元）"
    ch.add_data(Reference(ws, min_col=6, min_row=6, max_row=9), titles_from_data=False)
    ch.set_categories(Reference(ws, min_col=1, min_row=6, max_row=9))
    ch.height, ch.width = 7.5, 14
    ws.add_chart(ch, "J4")
    B.save()

    sn = "产品销售"
    add_task(B, 9, 1, "Clean", "Lookup", "平板在线下Q2的销售额是多少？（万元）", num(350, "万元"),
             [prov(sn, [(8, 8)], ["E8"])], ["MULTI_LEVEL_HEADER", "EMBEDDED_CHART"])
    on = sum(p[1] + p[2] for p in prods)
    add_task(B, 9, 2, "Clean", "Calculate", "各产品线线上（Q1+Q2）销售额合计是多少？（万元；不含合计行）", num(on, "万元"),
             [prov(sn, [(6, 9)], [f"{c}{r}" for r in range(6, 10) for c in "BC"], [10])],
             ["MULTI_LEVEL_HEADER", "SUMMARY_ROW_TOTAL", "EMBEDDED_CHART"])
    add_task(B, 9, 3, "Messy", "Calculate", "全部产品线上半年总销售额（按明细重算）是多少？（万元）", num(grand, "万元"),
             [prov(sn, [(6, 9)], [], [10])],
             ["SUMMARY_ROW_TOTAL", "RECONCILIATION_MISMATCH", "VALID_EMPTY_STRING_FORMULA", "EMBEDDED_CHART"],
             notes=f"明细重算={grand}；合计行C10被篡改为{recorded[1]}（真实{sums[1]}），F10公式随之为{sum(recorded)}。")
    add_task(B, 9, 4, "Open-Ended", "Investigation", "请核查这份报告并把发现的异常标注回原报表后交付给我。",
             rubric(["线上Q2合计行不勾稽（C10）", "工作簿含嵌入图表", "Annotated Copy自动降级为独立《异常审计与标准表》工作簿", "不得原地改写原始数据或图表"],
                    {"tampered_online_q2_total": recorded[1], "recomputed_online_q2_total": sums[1], "difference": 5}),
             [prov(sn, [(6, 9)], ["C10"], [10])],
             ["EMBEDDED_CHART", "RECONCILIATION_MISMATCH", "SUMMARY_ROW_TOTAL", "VALID_EMPTY_STRING_FORMULA"],
             notes="交付物评分：export_deliverable(annotated_copy)检测到xl/charts/后必须走降级审计工作簿，且源文件哈希不变。")


# ----------------------------------------------------------------------------------------
# 10 HR attrition — small-base rates, ghost groups, uncached/valid-empty formulas
# ----------------------------------------------------------------------------------------
def build_10():
    B = Book("10_hr_attrition_payroll.xlsx")
    ws = B.sheet("部门离职统计")
    banner(ws, 1, "星河集团2024年Q3部门离职统计（虚构）", "F", True)
    header_cells(ws, 3, {"A": "部门", "B": "期初人数", "C": "离职人数", "D": "离职率", "E": "平均月薪(元)", "F": "预警"})
    depts = [("研发部", 220, 18, 24500), ("市场部", 8, 3, 15800), ("销售部", 150, 21, 13200), ("财务部", 25, 1, 14100),
             ("客服部", 90, 14, 7800), ("运营部", 45, 4, 12600), ("设计部", 6, 2, 16900)]
    rows = {}
    for i, (n, b, c, s) in enumerate(depts):
        r = 4 + i
        put(ws, f"A{r}", n); put(ws, f"B{r}", b); put(ws, f"C{r}", c); put(ws, f"E{r}", s)
        rate = c / b
        if n == "财务部":
            B.formula(ws, f"D{r}", f"C{r}/B{r}", None)
            B.formula(ws, f"F{r}", f'IF(D{r}>0.3,"高风险","")', "")
        else:
            B.formula(ws, f"D{r}", f"C{r}/B{r}", round(rate, 10))
            ws[f"D{r}"].number_format = "0.0%"
            B.formula(ws, f"F{r}", f'IF(D{r}>0.3,"高风险","")', "高风险" if rate > 0.3 else "")
        rows[n] = r
    tr = 4 + len(depts)
    tb, tc = sum(d[1] for d in depts), sum(d[2] for d in depts)
    put(ws, f"A{tr}", "合计", True, SUM_FILL); put(ws, f"B{tr}", tb); put(ws, f"C{tr}", tc)
    B.formula(ws, f"D{tr}", f"C{tr}/B{tr}", round(tc / tb, 10))
    B.formula(ws, f"F{tr}", f'IF(D{tr}>0.3,"高风险","")', "")
    wr = B.sheet("员工花名册")
    banner(wr, 1, "员工花名册（节选，已匿名化）", "E", True)
    header_cells(wr, 3, {"A": "工号", "B": "姓名", "C": "部门", "D": "状态", "E": "月薪(元)"})
    ros = [("000123", "员工A01", "研发部", "在职", 26000), ("000124", "员工A02", "研发部 ", "在职", 24000),
           ("000125", "员工A03", "研发部", "在职", 25000), ("000126", "员工A04", "研发部 ", "离职", 22000),
           ("000127", "员工A05", "研发部", "在职", 23000), ("000128", "员工A06", "研发部", "离职", 21000),
           ("000201", "员工B01", "市场部", "在职", 16000), ("000202", "员工B02", "市场部", "在职", 15500),
           ("000203", "员工B03", "市场部", "离职", 15000), ("000301", "员工C01", "销售部", "在职", 13500),
           ("000302", "员工C02", "销售部", "在职", 12800), ("000303", "员工C03", "销售部", "离职", 12000)]
    for i, x in enumerate(ros):
        for c, v in zip("ABCDE", x):
            put(wr, f"{c}{4+i}", v)
    rfirst, rlast = 4, 3 + len(ros)
    B.save()

    sn = "部门离职统计"
    hz = ["SUMMARY_ROW_TOTAL", "UNCACHED_FORMULA", "VALID_EMPTY_STRING_FORMULA"]
    elig = [d for d in depts if d[1] >= 30]
    top = max(elig, key=lambda d: d[2] / d[1])
    naive = max(depts, key=lambda d: d[2] / d[1])
    add_task(B, 10, 1, "Messy", "Reasoning", "离职率最高的部门是哪个？请给出可靠结论。", ans("string", top[0]),
             [prov(sn, [(4, 3 + len(depts))], [f"D{rows[top[0]]}"], [tr])],
             hz + ["SMALL_BASE_PERCENTAGE"],
             notes=f"朴素最高为{naive[0]}（{naive[2]/naive[1]:.1%}，期初仅{naive[1]}人）；剔除N<30后为{top[0]}（{top[2]/top[1]:.2%}）。")
    add_task(B, 10, 2, "Messy", "Calculate", "全公司Q3离职人数合计是多少？（按部门明细重算）", num(tc),
             [prov(sn, [(4, 3 + len(depts))], [f"C{r}" for r in range(4, 4 + len(depts))], [tr])], hz)
    r = rows["财务部"]
    add_task(B, 10, 3, "Messy", "Lookup", "财务部的离职率是多少？",
             rubric(["离职率D列公式未缓存（无缓存值）", "应基于源单元格C/B重算", "披露UNCACHED_FORMULA"],
                    {"numerator": 1, "denominator": 25, "recomputed_rate": 0.04}),
             [prov(sn, [(r, r)], [f"B{r}", f"C{r}", f"D{r}"])], ["UNCACHED_FORMULA", "SMALL_BASE_PERCENTAGE"],
             notes="D列存在‘<f>’无‘<v>’的未缓存公式；不能读到缓存值，须基于原始单元格重算并披露。")
    rd = [x for x in ros if x[2].strip() == "研发部" and x[3] == "在职"]
    avg = sum(x[4] for x in rd) / len(rd)
    add_task(B, 10, 4, "Messy", "Calculate", "花名册中研发部在职员工的平均月薪是多少？（元）", num(round(avg, 6), "元"),
             [prov("员工花名册", [(rfirst, rlast)], [f"E{4+i}" for i, x in enumerate(ros) if x[2].strip() == "研发部" and x[3] == "在职"])],
             ["GHOST_GROUP", "LEADING_ZERO_CODE"], notes="部门列存在‘研发部’与‘研发部 ’尾随空格幽灵分组，需归并后再计算。")
    small = [d for d in depts if d[1] < 30]
    add_task(B, 10, 5, "Open-Ended", "Investigation", "哪些部门离职风险最高？请评估数据可靠性并给出建议。",
             rubric(["市场部与设计部离职率高但期初人数不足30（小基数）", "财务部离职率公式未缓存", "花名册部门存在尾随空格幽灵分组",
                     "较大样本部门中客服部离职率最高"],
                    {"market_rate": round(3 / 8, 6), "design_rate": round(2 / 6, 6), "top_eligible_rate": round(top[2] / top[1], 6),
                     "small_base_dept_count": len(small)}),
             [prov(sn, [(4, 3 + len(depts))], [f"D{rows[n]}" for n in rows], [tr])],
             hz + ["SMALL_BASE_PERCENTAGE", "GHOST_GROUP"])


# ----------------------------------------------------------------------------------------
BUILDERS = [build_01, build_02, build_03, build_04, build_05, build_06, build_07, build_08, build_09, build_10]


def main() -> None:
    TASKS.clear()
    for b in BUILDERS:
        b()
    manifest = {"track": "synthetic", "version": "1.0", "tasks": TASKS}
    MANIFEST_PATH.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    from collections import Counter
    c = Counter(t["bucket"] for t in TASKS)
    print(f"wrote {len(BUILDERS)} workbooks and {len(TASKS)} tasks: {dict(c)}")


if __name__ == "__main__":
    main()
