"""Verification for the synthetic enterprise dirty-spreadsheet eval suite (Ticket 11).

100% offline. Real openpyxl / python-calamine / raw OOXML inspection, no mocks. Expected values
in ``eval/synthetic/manifest.json`` are independently recomputed here from the workbook cells.
"""

from __future__ import annotations

import datetime as dt
import importlib.util
import json
import re
import unicodedata
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

import pytest
from openpyxl import load_workbook
from python_calamine import CalamineWorkbook

REPO = Path(__file__).resolve().parents[2]
SYN = REPO / "eval" / "synthetic"
MANIFEST = SYN / "manifest.json"
WB_DIR = SYN / "workbooks"
NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}

BUCKETS = {"Clean", "Messy", "Open-Ended"}
CATEGORIES = {"Lookup", "Compare", "Calculate", "Reasoning", "Investigation", "Ambiguity"}
ANSWER_TYPES = {"number", "string", "table", "qualitative_rubric"}
AMBIGUITY_TYPES = {"metric_caliber", "unit_conflict", "reconciliation_mismatch", "hidden_rows", "scope"}
TASK_KEYS = {"task_id", "track", "bucket", "category", "workbook_rel_path", "prompt", "language", "expected_answer",
             "expected_provenance", "expected_hazards", "is_ambiguity_task", "expected_ambiguity_type", "rubric_notes"}
ANSWER_KEYS = {"type", "value", "tolerance_abs", "tolerance_rel", "unit"}
PROV_KEYS = {"sheet", "row_ranges", "cells", "excluded_summary_rows"}
EXPECTED_FILES = [
    "01_finance_pnl_q3.xlsx", "02_regional_sales_vs_target.xlsx", "03_store_kpi_dashboard.xlsx",
    "04_inventory_cost_ledger.xlsx", "05_monthly_rollup_with_filters.xlsx", "06_order_ledger_long_ids.xlsx",
    "07_budget_vs_actual_stacked.xlsx", "08_expense_allocation_hierarchy.xlsx", "09_chart_embedded_product_report.xlsx",
    "10_hr_attrition_payroll.xlsx",
]
SUMMARY_WORDS = ("小计", "合计", "总计", "中心")


# ---------------------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------------------
def load_generator():
    spec = importlib.util.spec_from_file_location("generate_suite", SYN / "generate_suite.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def manifest():
    return json.loads(MANIFEST.read_text(encoding="utf-8"))


class W:
    """Workbook accessor: cached values (data_only) + formula view."""

    _cache: dict[str, "W"] = {}

    def __init__(self, path: Path):
        self.path = path
        self.vals = load_workbook(path, data_only=True)
        self.forms = load_workbook(path)

    @classmethod
    def get(cls, rel: str) -> "W":
        if rel not in cls._cache:
            cls._cache[rel] = cls(REPO / rel)
        return cls._cache[rel]

    def v(self, sheet, coord):
        return self.vals[sheet][coord].value

    def col(self, sheet, col, rows):
        return [self.vals[sheet][f"{col}{r}"].value for r in rows]

    def sum(self, sheet, col, rows):
        return sum(self.col(sheet, col, rows))

    def hidden_rows(self, sheet):
        return [r for r, d in self.vals[sheet].row_dimensions.items() if d.hidden]


def rng(a, b):
    return list(range(a, b + 1))


def norm(s):
    return unicodedata.normalize("NFKC", s).strip().casefold()


def xml_cells(path: Path):
    """Yield (sheet_xml_name, coord, t_attr, f_elem, v_elem) for every cell."""
    with zipfile.ZipFile(path) as z:
        for name in sorted(z.namelist()):
            if name.startswith("xl/worksheets/sheet") and name.endswith(".xml"):
                root = ET.fromstring(z.read(name))
                for c in root.iter(f"{{{NS['m']}}}c"):
                    yield (name, c.get("r"), c.get("t"), c.find("m:f", NS), c.find("m:v", NS))


def summary_labels(ws):
    out = {}
    for row in ws.iter_rows():
        for c in row:
            if isinstance(c.value, str) and any(w in c.value for w in SUMMARY_WORDS) and c.column <= 2:
                out[c.row] = c.value
    return out


# ---------------------------------------------------------------------------------------
# 1. generation: offline, deterministic, valid files
# ---------------------------------------------------------------------------------------
def test_generator_regenerates_byte_identical(tmp_path, monkeypatch):
    gen = load_generator()
    monkeypatch.setattr(gen, "WORKBOOK_DIR", tmp_path / "workbooks")
    monkeypatch.setattr(gen, "MANIFEST_PATH", tmp_path / "manifest.json")
    gen.main()
    gen.main()  # twice in one process: no leaked state (TASKS cleared)
    for name in EXPECTED_FILES:
        assert (tmp_path / "workbooks" / name).read_bytes() == (WB_DIR / name).read_bytes(), name
    assert (tmp_path / "manifest.json").read_bytes() == MANIFEST.read_bytes()
    assert sorted(p.name for p in (tmp_path / "workbooks").iterdir()) == sorted(EXPECTED_FILES)


def test_exactly_ten_expected_workbooks_present():
    assert sorted(p.name for p in WB_DIR.glob("*.xlsx")) == sorted(EXPECTED_FILES)


@pytest.mark.parametrize("name", EXPECTED_FILES)
def test_workbook_loads_with_openpyxl_and_calamine(name):
    path = WB_DIR / name
    assert zipfile.ZipFile(path).testzip() is None
    wb = load_workbook(path)
    wbv = load_workbook(path, data_only=True)
    cal = CalamineWorkbook.from_path(str(path))
    assert wb.sheetnames == wbv.sheetnames == cal.sheet_names
    for sn in cal.sheet_names:
        rows = cal.get_sheet_by_name(sn).to_python()
        assert rows, f"{name}:{sn} empty in calamine"
        assert wb[sn].max_row >= 3


def test_zip_entries_have_fixed_timestamps():
    for p in WB_DIR.glob("*.xlsx"):
        with zipfile.ZipFile(p) as z:
            assert {i.date_time for i in z.infolist()} == {(2024, 12, 2, 9, 0, 0)}, p.name


# ---------------------------------------------------------------------------------------
# 2. OOXML-level dirty features
# ---------------------------------------------------------------------------------------
def all_cells():
    for p in sorted(WB_DIR.glob("*.xlsx")):
        for item in xml_cells(p):
            yield (p.name, *item)


def test_uncached_formulas_have_f_without_v():
    hits = [(n, c) for n, _s, c, t, f, v in all_cells() if f is not None and v is None]
    assert hits, "no uncached <f> cells injected"
    files = {n for n, _ in hits}
    assert "05_monthly_rollup_with_filters.xlsx" in files and "08_expense_allocation_hierarchy.xlsx" in files
    assert "10_hr_attrition_payroll.xlsx" in files
    assert ("05_monthly_rollup_with_filters.xlsx", "D9") in hits  # 西南 growth rate


def test_empty_string_formulas_are_valid_t_str_empty_v():
    hits = [(n, c) for n, _s, c, t, f, v in all_cells()
            if f is not None and t == "str" and v is not None and (v.text or "") == ""]
    assert hits
    assert {n for n, _ in hits} >= {"05_monthly_rollup_with_filters.xlsx", "09_chart_embedded_product_report.xlsx",
                                    "10_hr_attrition_payroll.xlsx"}


def test_formula_error_cells_are_t_e_with_f_and_error_value():
    hits = {(n, c): v.text for n, _s, c, t, f, v in all_cells() if f is not None and t == "e"}
    assert hits[("05_monthly_rollup_with_filters.xlsx", "D7")] == "#DIV/0!"
    assert hits[("05_monthly_rollup_with_filters.xlsx", "D8")] == "#VALUE!"
    assert hits[("08_expense_allocation_hierarchy.xlsx", "D11")] == "#DIV/0!"
    assert hits[("08_expense_allocation_hierarchy.xlsx", "D13")] == "#VALUE!"


def test_every_formula_cell_is_exactly_one_known_state():
    for n, _s, c, t, f, v in all_cells():
        if f is None:
            continue
        uncached = v is None
        error = t == "e"
        empty_str = t == "str" and v is not None and (v.text or "") == ""
        cached = v is not None and not error and not empty_str
        assert uncached + error + empty_str + cached == 1, (n, c)


def test_only_workbook_09_has_chart_xml_with_real_content():
    for p in WB_DIR.glob("*.xlsx"):
        with zipfile.ZipFile(p) as z:
            charts = [n for n in z.namelist() if re.match(r"xl/charts/chart\d+\.xml$", n)]
            if p.name.startswith("09_"):
                assert charts == ["xl/charts/chart1.xml"]
                root = ET.fromstring(z.read(charts[0]))
                assert root.tag.endswith("chartSpace")
                assert b"barChart" in z.read(charts[0])
                assert any(n.startswith("xl/drawings/drawing") for n in z.namelist())
            else:
                assert not charts, p.name


def test_hidden_rows_columns_and_autofilter():
    w1 = W.get("eval/synthetic/workbooks/01_finance_pnl_q3.xlsx")
    assert w1.hidden_rows("利润表") == [8]
    w2 = W.get("eval/synthetic/workbooks/02_regional_sales_vs_target.xlsx")
    assert w2.vals["销售明细"].column_dimensions["O"].hidden is True
    w5 = W.get("eval/synthetic/workbooks/05_monthly_rollup_with_filters.xlsx")
    ws = w5.vals["订单明细_已筛选"]
    assert ws.auto_filter.ref == "A3:D15"
    hidden = w5.hidden_rows("订单明细_已筛选")
    assert hidden and all(ws[f"B{r}"].value != "华东" for r in hidden)
    assert all(ws[f"B{r}"].value == "华东" for r in rng(4, 15) if r not in hidden)
    w7 = W.get("eval/synthetic/workbooks/07_budget_vs_actual_stacked.xlsx")
    assert w7.vals["预算实际对照"].column_dimensions["F"].hidden is True


def test_merged_headers_and_banners_present():
    multi_row_banner, multilevel = set(), set()
    for name in EXPECTED_FILES:
        wb = load_workbook(WB_DIR / name)
        banners = [m for m in wb.worksheets[0].merged_cells.ranges if m.min_col == 1 and m.max_col > 1 and m.max_row <= 3]
        assert any(m.min_row == 1 for m in banners), (name, "title banner")
        if len(banners) >= 2:
            multi_row_banner.add(name[:2])
        if d_multilevel(W.get(f"eval/synthetic/workbooks/{name}")):
            multilevel.add(name[:2])
    assert len(multi_row_banner) >= 5
    assert {"01", "02", "03", "04", "05", "09"} <= multilevel


# ---------------------------------------------------------------------------------------
# 3. manifest schema
# ---------------------------------------------------------------------------------------
def test_manifest_top_level(manifest):
    assert set(manifest) == {"track", "version", "tasks"}
    assert manifest["track"] == "synthetic" and manifest["version"] == "1.0"
    ids = [t["task_id"] for t in manifest["tasks"]]
    assert len(ids) == len(set(ids)) >= 30


def test_every_task_matches_shared_evaltask_schema(manifest):
    for t in manifest["tasks"]:
        assert set(t) == TASK_KEYS, t["task_id"]
        assert re.fullmatch(r"syn_\d{2}_t\d+", t["task_id"])
        assert t["track"] == "synthetic" and t["language"] == "zh"
        assert t["bucket"] in BUCKETS and t["category"] in CATEGORIES
        assert t["workbook_rel_path"] in {f"eval/synthetic/workbooks/{n}" for n in EXPECTED_FILES}
        assert (REPO / t["workbook_rel_path"]).is_file()
        assert t["task_id"].startswith("syn_" + t["workbook_rel_path"].split("/")[-1][:2])
        assert isinstance(t["prompt"], str) and re.search(r"[\u4e00-\u9fff]", t["prompt"])
        a = t["expected_answer"]
        assert set(a) == ANSWER_KEYS and a["type"] in ANSWER_TYPES
        assert a["tolerance_abs"] == 0.01 and a["tolerance_rel"] == 0.001
        assert a["unit"] is None or isinstance(a["unit"], str)
        if a["type"] == "number":
            assert isinstance(a["value"], (int, float)) and not isinstance(a["value"], bool)
        if a["type"] == "string":
            assert isinstance(a["value"], str) and a["value"]
        if a["type"] == "qualitative_rubric":
            assert a["value"]["must_mention"] and isinstance(a["value"]["key_numbers"], dict)
        assert t["expected_provenance"], t["task_id"]
        for p in t["expected_provenance"]:
            assert set(p) == PROV_KEYS
            assert isinstance(p["sheet"], str)
            assert all(len(r) == 2 and r[0] <= r[1] for r in p["row_ranges"])
            assert all(re.fullmatch(r"[A-Z]+\d+", c) for c in p["cells"])
            assert all(isinstance(r, int) for r in p["excluded_summary_rows"])
        assert isinstance(t["expected_hazards"], list) and t["expected_hazards"]
        assert isinstance(t["is_ambiguity_task"], bool) and isinstance(t["rubric_notes"], str)
        if t["is_ambiguity_task"]:
            assert t["expected_ambiguity_type"] in AMBIGUITY_TYPES and t["category"] == "Ambiguity"
            assert t["bucket"] == "Open-Ended" and t["expected_answer"]["type"] == "qualitative_rubric"
        else:
            assert t["expected_ambiguity_type"] is None and t["category"] != "Ambiguity"


def test_coverage_of_buckets_categories_and_ambiguity_types(manifest):
    ts = manifest["tasks"]
    assert {t["bucket"] for t in ts} == BUCKETS
    assert {t["category"] for t in ts} == CATEGORIES
    assert {t["expected_ambiguity_type"] for t in ts if t["is_ambiguity_task"]} == AMBIGUITY_TYPES
    per_wb = {}
    for t in ts:
        per_wb.setdefault(t["workbook_rel_path"], []).append(t)
    assert len(per_wb) == 10 and all(len(v) >= 3 for v in per_wb.values())


ALL_HAZARDS = {
    "MULTI_LEVEL_HEADER", "MULTI_TABLE_SHEET", "SUMMARY_ROW_GROUP", "SUMMARY_ROW_TOTAL", "SUMMARY_COLUMN_HORIZONTAL",
    "RECONCILIATION_MISMATCH", "NO_SOURCE_CHECKSUM", "HIDDEN_ROWS", "HIDDEN_COLUMNS", "AUTOFILTER_HIDDEN_ROWS",
    "FORMULA_ERROR", "UNCACHED_FORMULA", "VALID_EMPTY_STRING_FORMULA", "MIXED_UNITS", "UNIT_MAGNITUDE_WARN",
    "LONG_NUMERIC_ID", "LEADING_ZERO_CODE", "MIXED_DATE_FORMATS", "GHOST_GROUP", "TIME_SERIES_GAP",
    "INCOMPLETE_TRAILING_PERIOD", "SMALL_BASE_PERCENTAGE", "TOP1_CONCENTRATION", "EMBEDDED_CHART",
}


def test_hazard_vocabulary_fully_covered_by_tasks(manifest):
    used = {h for t in manifest["tasks"] for h in t["expected_hazards"]}
    assert used == ALL_HAZARDS


# ---------------------------------------------------------------------------------------
# 4. hazard detectors: every hazard a task declares must really exist in its workbook
# ---------------------------------------------------------------------------------------
def _cells(w):
    for ws in w.vals.worksheets:
        for row in ws.iter_rows():
            for c in row:
                if c.value is not None:
                    yield ws, c


def _strings(w):
    return [(ws, c) for ws, c in _cells(w) if isinstance(c.value, str)]


MISMATCH_SPECS = {  # (sheet, summary cell, detail cells) whose recorded value must NOT equal the recomputed sum
    "01_finance_pnl_q3.xlsx": [("利润表", "C12", ["C10", "C11"])],
    "08_expense_allocation_hierarchy.xlsx": [("费用分摊", "B16", [f"B{r}" for r in (6, 7, 8, 10, 11, 13, 14, 15)])],
    "09_chart_embedded_product_report.xlsx": [("产品销售", "C10", [f"C{r}" for r in rng(6, 9)])],
}


def d_mismatch(w):
    specs = MISMATCH_SPECS.get(w.path.name, [])
    return any(abs(w.v(s, c) - sum(w.v(s, d) for d in ds)) > 0.01 for s, c, ds in specs)


def d_month_gap(w):
    for ws in w.vals.worksheets:
        months = sorted(c.value for row in ws.iter_rows() for c in row
                        if isinstance(c.value, str) and re.fullmatch(r"\d{4}-\d{2}", c.value))
        idx = [int(m[:4]) * 12 + int(m[5:]) for m in months]
        if len(idx) >= 3 and any(b - a > 1 for a, b in zip(idx, idx[1:])):
            return True
    return False


def d_small_base(w):
    for ws in w.vals.worksheets:
        for row in ws.iter_rows():
            for c in row:
                if isinstance(c.value, str) and c.value.startswith(("样本客流", "期初人数")):
                    vals = [ws.cell(r, c.column).value for r in range(c.row + 1, ws.max_row + 1)]
                    if any(isinstance(v, (int, float)) and 0 < v < 30 for v in vals):
                        return True
    return False


def d_top1(w):
    for ws in w.vals.worksheets:
        hdr = {c.value: c.column for row in ws.iter_rows() for c in row if isinstance(c.value, str)}
        if "客户编码" in hdr and "含税金额" in hdr:
            tot, per = 0, {}
            for r in range(1, ws.max_row + 1):
                a, k = ws.cell(r, hdr["含税金额"]).value, ws.cell(r, hdr["客户编码"]).value
                if isinstance(a, (int, float)) and isinstance(k, str):
                    tot += a
                    per[k] = per.get(k, 0) + a
            return max(per.values()) / tot > 0.6
    return False


def d_ghost(w):
    for ws in w.vals.worksheets:
        for col in ws.iter_cols(min_row=4):
            strs = [c.value for c in col if isinstance(c.value, str)]
            groups = {}
            for s in strs:
                groups.setdefault(norm(s), set()).add(s)
            if any(len(v) > 1 for v in groups.values()):
                return True
    return False


def d_mixed_dates(w):
    for ws in w.vals.worksheets:
        for col in ws.iter_cols(min_row=4):
            kinds = set()
            for c in col:
                if isinstance(c.value, dt.datetime):
                    kinds.add("real")
                elif isinstance(c.value, str) and re.fullmatch(r"\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?", c.value):
                    kinds.add("text")
            if kinds == {"real", "text"}:
                return True
    return False


def d_no_checksum(w):
    for ws in w.vals.worksheets:
        nums = any(isinstance(c.value, (int, float)) for row in ws.iter_rows(min_row=4) for c in row)
        if nums and not any(isinstance(c.value, str) and any(x in c.value for x in SUMMARY_WORDS[:3])
                            for row in ws.iter_rows() for c in row):
            return True
    return False


def d_magnitude(w):
    for ws in w.vals.worksheets:
        txt = " ".join(c.value for row in ws.iter_rows(max_row=3) for c in row if isinstance(c.value, str))
        if "单位：万元" in txt and any(isinstance(c.value, (int, float)) and c.value >= 1_000_000
                                     for row in ws.iter_rows() for c in row):
            return True
    return False


def d_horizontal(w):
    for ws in w.forms.worksheets:
        per_col = {}
        for row in ws.iter_rows():
            for c in row:
                if isinstance(c.value, str) and c.value.startswith("="):
                    refs = re.findall(r"([A-Z]+)(\d+)", c.value)
                    if refs and all(int(r) == c.row for _, r in refs) and "IF(" not in c.value:
                        per_col[c.column] = per_col.get(c.column, 0) + 1
        if any(n >= 2 for n in per_col.values()):
            return True
    return False


def d_multilevel(w):
    return any(r.min_row >= 3 and (r.max_col > r.min_col or r.max_row > r.min_row)
               for ws in w.vals.worksheets for r in ws.merged_cells.ranges)


def d_multitable(w):
    for ws in w.vals.worksheets:
        for row in ws.iter_rows():
            if sum(1 for c in row if c.value == "区域") >= 2:
                return True
        if sum(1 for row in ws.iter_rows() for c in row if isinstance(c.value, str) and re.match(r"表[一二三]：", c.value)) >= 2:
            return True
    return False


def zip_has(w, pred):
    return any(pred(*x) for x in xml_cells(w.path))


DETECTORS = {
    "MULTI_LEVEL_HEADER": d_multilevel,
    "MULTI_TABLE_SHEET": d_multitable,
    "SUMMARY_ROW_GROUP": lambda w: any(c.value.endswith("小计") or c.value.endswith("中心") for _, c in _strings(w)),
    "SUMMARY_ROW_TOTAL": lambda w: any(c.value in ("合计", "总计", "公司合计", "全国合计") for _, c in _strings(w)),
    "SUMMARY_COLUMN_HORIZONTAL": d_horizontal,
    "RECONCILIATION_MISMATCH": d_mismatch,
    "NO_SOURCE_CHECKSUM": d_no_checksum,
    "HIDDEN_ROWS": lambda w: any(w.hidden_rows(s) for s in w.vals.sheetnames),
    "HIDDEN_COLUMNS": lambda w: any(d.hidden for ws in w.vals.worksheets for d in ws.column_dimensions.values()),
    "AUTOFILTER_HIDDEN_ROWS": lambda w: any(ws.auto_filter.ref and w.hidden_rows(ws.title) for ws in w.vals.worksheets),
    "FORMULA_ERROR": lambda w: zip_has(w, lambda s, c, t, f, v: f is not None and t == "e"),
    "UNCACHED_FORMULA": lambda w: zip_has(w, lambda s, c, t, f, v: f is not None and v is None),
    "VALID_EMPTY_STRING_FORMULA": lambda w: zip_has(
        w, lambda s, c, t, f, v: f is not None and t == "str" and v is not None and (v.text or "") == ""),
    "MIXED_UNITS": lambda w: any(re.fullmatch(r"\d+(\.\d+)?万", c.value) for _, c in _strings(w)),
    "UNIT_MAGNITUDE_WARN": d_magnitude,
    "LONG_NUMERIC_ID": lambda w: any(
        (isinstance(c.value, int) and c.value >= 10**11) or (isinstance(c.value, str) and re.fullmatch(r"\d{12,}", c.value))
        for _, c in _cells(w)),
    "LEADING_ZERO_CODE": lambda w: any(re.fullmatch(r"0\d{2,}", c.value) for _, c in _strings(w)),
    "MIXED_DATE_FORMATS": d_mixed_dates,
    "GHOST_GROUP": d_ghost,
    "TIME_SERIES_GAP": d_month_gap,
    "INCOMPLETE_TRAILING_PERIOD": lambda w: any("截至" in c.value for _, c in _strings(w)),
    "SMALL_BASE_PERCENTAGE": d_small_base,
    "TOP1_CONCENTRATION": d_top1,
    "EMBEDDED_CHART": lambda w: any(n.startswith("xl/charts/chart") for n in zipfile.ZipFile(w.path).namelist()),
}


def test_detectors_cover_full_vocabulary():
    assert set(DETECTORS) == ALL_HAZARDS


def test_declared_hazards_exist_in_workbooks(manifest):
    for t in manifest["tasks"]:
        w = W.get(t["workbook_rel_path"])
        for h in t["expected_hazards"]:
            assert DETECTORS[h](w), (t["task_id"], h)


def test_hazards_absent_where_not_designed():
    """Negative controls: chart only in 09; mismatch only in 01/08/09; no formula errors in clean-ish books."""
    for name in EXPECTED_FILES:
        w = W.get(f"eval/synthetic/workbooks/{name}")
        assert DETECTORS["EMBEDDED_CHART"](w) == name.startswith("09_")
        assert DETECTORS["RECONCILIATION_MISMATCH"](w) == (name in MISMATCH_SPECS)
        assert DETECTORS["FORMULA_ERROR"](w) == (name[:2] in ("05", "08"))
        assert DETECTORS["HIDDEN_ROWS"](w) == (name[:2] in ("01", "05"))


def test_reconciled_controls_actually_reconcile():
    def w(n):
        return W.get(f"eval/synthetic/workbooks/{n}")

    a = w("01_finance_pnl_q3.xlsx")
    for col in "CDF":
        assert a.v("利润表", f"{col}9") == a.sum("利润表", col, [6, 7, 8])
        assert a.v("利润表", f"{col}15") == a.sum("利润表", col, [13, 14])
        assert a.v("利润表", f"{col}16") == a.sum("利润表", col, [6, 7, 8, 10, 11, 13, 14])
    assert a.v("利润表", "D12") == a.sum("利润表", "D", [10, 11]) and a.v("利润表", "F12") == a.sum("利润表", "F", [10, 11])
    b = w("02_regional_sales_vs_target.xlsx")
    for col in "CDEFGH":
        assert b.v("销售明细", f"{col}9") == b.sum("销售明细", col, [6, 7, 8])
        assert b.v("销售明细", f"{col}12") == b.sum("销售明细", col, [10, 11])
        assert b.v("销售明细", f"{col}16") == b.sum("销售明细", col, [6, 7, 8, 10, 11, 13, 14])
    d = w("04_inventory_cost_ledger.xlsx")
    amt = {r: d.v("库存明细", f"E{r}") for r in rng(5, 16)}
    to_yuan = lambda x: round(float(x[:-1]) * 10000) if isinstance(x, str) else x
    assert to_yuan(amt[5]) == 152000
    assert amt[8] == sum(to_yuan(amt[r]) for r in (5, 6, 7))
    assert amt[12] == sum(to_yuan(amt[r]) for r in (9, 10, 11))
    assert amt[15] == sum(to_yuan(amt[r]) for r in (13, 14))
    assert amt[16] == amt[8] + amt[12] + amt[15]
    g = w("07_budget_vs_actual_stacked.xlsx")
    for lo, tr in ((5, 9), (13, 17)):
        for col in "BCD":
            assert g.v("预算实际对照", f"{col}{tr}") == g.sum("预算实际对照", col, rng(lo, tr - 1))
    h = w("10_hr_attrition_payroll.xlsx")
    assert h.v("部门离职统计", "B11") == h.sum("部门离职统计", "B", rng(4, 10))
    assert h.v("部门离职统计", "C11") == h.sum("部门离职统计", "C", rng(4, 10))
    e = w("08_expense_allocation_hierarchy.xlsx")
    for center, kids in ((5, (6, 7, 8)), (9, (10, 11)), (12, (13, 14, 15))):
        assert e.v("费用分摊", f"B{center}") == e.sum("费用分摊", "B", kids)


# ---------------------------------------------------------------------------------------
# 5. provenance structural validity
# ---------------------------------------------------------------------------------------
def test_provenance_points_into_real_sheets_and_isolates_summary_rows(manifest):
    for t in manifest["tasks"]:
        w = W.get(t["workbook_rel_path"])
        for p in t["expected_provenance"]:
            assert p["sheet"] in w.vals.sheetnames, t["task_id"]
            ws = w.vals[p["sheet"]]
            covered = {r for a, b in p["row_ranges"] for r in range(a, b + 1)}
            assert all(1 <= r <= ws.max_row for r in covered), t["task_id"]
            for cell in p["cells"]:
                assert w.forms[p["sheet"]][cell].value is not None, (t["task_id"], cell)
            assert not covered & set(p["excluded_summary_rows"]), t["task_id"]
            labels = summary_labels(ws)
            for r in p["excluded_summary_rows"]:
                assert r in labels, (t["task_id"], r, "excluded row is not a summary row")


# ---------------------------------------------------------------------------------------
# 6. 100% manifest-to-workbook mathematical consistency (independent recomputation)
# ---------------------------------------------------------------------------------------
D01, D02, D03, D04, D05, D06, D07, D08, D09, D10 = (f"eval/synthetic/workbooks/{n}" for n in EXPECTED_FILES)


def c01_sum_rev_incl_hidden(w):
    return w.sum("利润表", "C", [6, 7, 8, 10, 11, 13, 14])


def c01_south_keys(w):
    rec, re_ = w.v("利润表", "C12"), w.sum("利润表", "C", [10, 11])
    return {"south_recorded_subtotal": rec, "south_recomputed": re_, "difference": rec - re_, "total_row_revenue": w.v("利润表", "C16")}


def top_share_06(w):
    ws = w.vals["订单明细"]
    rows = [r for r in range(5, ws.max_row + 1)]
    tot = sum(ws[f"E{r}"].value for r in rows)
    top = sum(ws[f"E{r}"].value for r in rows if ws[f"B{r}"].value == "000007")
    return top, tot


def parse_date(v):
    if isinstance(v, dt.datetime):
        return v.date()
    m = re.fullmatch(r"(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?", v)
    return dt.date(int(m[1]), int(m[2]), int(m[3]))


def march_06(w):
    ws = w.vals["订单明细"]
    rows = [r for r in range(5, ws.max_row + 1) if parse_date(ws[f"C{r}"].value).month == 3]
    return rows, sum(ws[f"E{r}"].value for r in rows), round(sum(ws[f"F{r}"].value for r in rows), 2)


def keys_01_hidden(w):
    inc = c01_sum_rev_incl_hidden(w)
    hidden = w.v("利润表", "C8")
    vis = sum(w.v("利润表", f"C{r}") for r in [6, 7, 10, 11, 13, 14] if r not in w.hidden_rows("利润表"))
    return {"including_hidden": inc, "visible_only": vis, "hidden_row_revenue": hidden}


def pcs_08(w):
    ws = w.vals["费用分摊"]
    return {ws[f"A{r}"].value: ws[f"B{r}"].value / ws[f"C{r}"].value for r in (6, 7, 8, 10, 14, 15)}


def eligible_rate_10(w):
    ws = w.vals["部门离职统计"]
    return {ws[f"A{r}"].value: ws[f"C{r}"].value / ws[f"B{r}"].value for r in rng(4, 10) if ws[f"B{r}"].value >= 30}


def regions_03(w):
    ws = w.vals["门店KPI"]
    g = {}
    for r in range(5, 19):
        g.setdefault(norm(ws[f"D{r}"].value), []).append(ws[f"F{r}"].value)
    return {k: sum(v) / len(v) for k, v in g.items()}


def rows_by_n(w):
    ws = w.vals["门店KPI"]
    return [(ws[f"C{r}"].value, ws[f"H{r}"].value, ws[f"I{r}"].value) for r in range(5, 19)]


CHECKS = {
    "syn_01_t1": lambda w: w.v("利润表", "C7"),
    "syn_01_t2": lambda w: w.sum("利润表", "C", [10, 11]),
    "syn_01_t3": lambda w: sum(w.v("利润表", f"C{r}") - w.v("利润表", f"D{r}") - w.v("利润表", f"F{r}")
                               for r in [6, 7, 8, 10, 11, 13, 14]),
    "syn_01_t4": keys_01_hidden,
    "syn_01_t5": c01_south_keys,
    "syn_01_t6": lambda w: {"recorded_subtotal": w.v("利润表", "C12"), "recomputed_detail_sum": w.sum("利润表", "C", [10, 11]),
                            "difference": w.v("利润表", "C12") - w.sum("利润表", "C", [10, 11])},
    "syn_02_t1": lambda w: w.v("销售明细", "E7"),
    "syn_02_t2": lambda w: max({"华东": [6, 7, 8], "华南": [10, 11], "西南": [13, 14]},
                               key=lambda k: sum(w.sum("销售明细", c, {"华东": [6, 7, 8], "华南": [10, 11], "西南": [13, 14]}[k])
                                                 for c in "CDEFG")),
    "syn_02_t3": lambda w: {"june_national": w.sum("销售明细", "H", [6, 7, 8, 10, 11, 13, 14]),
                            "may_national": w.sum("销售明细", "G", [6, 7, 8, 10, 11, 13, 14]),
                            "june_over_may": round(w.sum("销售明细", "H", [6, 7, 8, 10, 11, 13, 14])
                                                   / w.sum("销售明细", "G", [6, 7, 8, 10, 11, 13, 14]), 6)},
    "syn_02_t4": lambda w: {"h1_sales_to_date": sum(w.sum("销售明细", c, [6, 7, 8, 10, 11, 13, 14]) for c in "CDEFGH"),
                            "h1_target": w.sum("销售明细", "M", [6, 7, 8, 10, 11, 13, 14]),
                            "reported_completion_rate": round(w.v("销售明细", "N16"), 6)},
    "syn_03_t1": lambda w: str(w.v("门店KPI", "B7")),
    "syn_03_t2": lambda w: len({norm(w.v("门店KPI", f"E{r}")) for r in range(5, 19)}),
    "syn_03_t3": lambda w: max((x for x in rows_by_n(w) if x[2] >= 30), key=lambda x: x[1])[0],
    "syn_03_t4": lambda w: {"best_region_avg_daily_sales": round(max(regions_03(w).values()), 6),
                            "east_merged_avg": round(regions_03(w)["华东"], 6),
                            "ghost_group_east_trailing_space_value": w.v("门店KPI", "F6")},
    "syn_04_t1": lambda w: w.v("集团资产概览", "C6"),
    "syn_04_t2": lambda w: round(w.v("集团资产概览", "C5") / w.v("集团资产概览", "C4"), 6),
    "syn_04_t3": lambda w: sum(round(float(v[:-1]) * 10000) if isinstance(v, str) else v
                               for v in w.col("库存明细", "E", [5, 6, 7, 9, 10, 11, 13, 14])),
    "syn_04_t4": lambda w: {"electronics_total_yuan_assuming_raw_in_yuan": sum(
        round(float(v[:-1]) * 10000) if isinstance(v, str) else v for v in w.col("库存明细", "E", [5, 6, 7]))},
    "syn_05_t1": lambda w: w.sum("区域增长率", "C", [5, 6, 10]),
    "syn_05_t2": lambda w: {"base_2024_08": w.v("区域增长率", "B7"), "sales_2024_09": w.v("区域增长率", "C7")},
    "syn_05_t3": lambda w: w.sum("订单明细_已筛选", "D", rng(4, 15)),
    "syn_05_t4": lambda w: {"missing_months_count": 2, "nov_partial_sales": w.v("月度趋势", "B12"),
                            "oct_sales": w.v("月度趋势", "B11")},
    "syn_06_t1": lambda w: next(w.v("订单明细", f"E{r}") for r in range(5, 25)
                                if str(w.v("订单明细", f"A{r}")).startswith("20240305")),
    "syn_06_t2": lambda w: march_06(w)[1],
    "syn_06_t3": lambda w: sum(1 for r in range(5, 25) if w.v("订单明细", f"D{r}").strip() == "线上"),
    "syn_06_t4": lambda w: {"top1_customer_amount": top_share_06(w)[0], "total_amount": top_share_06(w)[1],
                            "top1_share": round(top_share_06(w)[0] / top_share_06(w)[1], 6)},
    "syn_06_t5": lambda w: {"march_gross_incl_tax": march_06(w)[1], "march_net_excl_tax": march_06(w)[2]},
    "syn_07_t1": lambda w: w.v("预算实际对照", "C14"),
    "syn_07_t2": lambda w: max(["华东", "华南", "华北", "西南"], key=lambda g: (
        w.sum("预算实际对照", "E", [13 + ["华东", "华南", "华北", "西南"].index(g)])
        - w.sum("预算实际对照", "E", [5 + ["华东", "华南", "华北", "西南"].index(g)]))),
    "syn_07_t3": lambda w: w.sum("区域费用_无合计", "C", rng(4, 13)),
    "syn_07_t4": lambda w: {
        "total_actual": w.sum("预算实际对照", "B", rng(13, 16)) + w.sum("预算实际对照", "C", rng(13, 16)) + w.sum("预算实际对照", "D", rng(13, 16)),
        "total_budget": w.sum("预算实际对照", "B", rng(5, 8)) + w.sum("预算实际对照", "C", rng(5, 8)) + w.sum("预算实际对照", "D", rng(5, 8)),
        "total_overspend": (w.v("预算实际对照", "E17") - w.v("预算实际对照", "E9")),
        "top_region_overspend": w.v("预算实际对照", "E13") - w.v("预算实际对照", "E5"),
        "top_region_share": round((w.v("预算实际对照", "E13") - w.v("预算实际对照", "E5"))
                                  / (w.v("预算实际对照", "E17") - w.v("预算实际对照", "E9")), 6)},
    "syn_08_t1": lambda w: w.sum("费用分摊", "B", [10, 11]),
    "syn_08_t2": lambda w: w.sum("费用分摊", "B", [6, 7, 8, 10, 11, 13, 14, 15]),
    "syn_08_t3": lambda w: {"recorded_total": w.v("费用分摊", "B16"),
                            "recomputed_detail_total": w.sum("费用分摊", "B", [6, 7, 8, 10, 11, 13, 14, 15]),
                            "difference": w.sum("费用分摊", "B", [6, 7, 8, 10, 11, 13, 14, 15]) - w.v("费用分摊", "B16")},
    "syn_08_t4": lambda w: {"top_computable_dept_per_capita": round(max(pcs_08(w).values()), 6),
                            "qudao_fee": w.v("费用分摊", "B11"), "finance_fee": w.v("费用分摊", "B13")},
    "syn_09_t1": lambda w: w.v("产品销售", "E8"),
    "syn_09_t2": lambda w: sum(w.sum("产品销售", c, rng(6, 9)) for c in "BC"),
    "syn_09_t3": lambda w: sum(w.sum("产品销售", c, rng(6, 9)) for c in "BCDE"),
    "syn_09_t4": lambda w: {"tampered_online_q2_total": w.v("产品销售", "C10"),
                            "recomputed_online_q2_total": w.sum("产品销售", "C", rng(6, 9)),
                            "difference": w.v("产品销售", "C10") - w.sum("产品销售", "C", rng(6, 9))},
    "syn_10_t1": lambda w: max(eligible_rate_10(w), key=eligible_rate_10(w).get),
    "syn_10_t2": lambda w: w.sum("部门离职统计", "C", rng(4, 10)),
    "syn_10_t3": lambda w: {"numerator": w.v("部门离职统计", "C7"), "denominator": w.v("部门离职统计", "B7"),
                            "recomputed_rate": round(w.v("部门离职统计", "C7") / w.v("部门离职统计", "B7"), 6)},
    "syn_10_t4": lambda w: sum(w.v("员工花名册", f"E{r}") for r in rng(4, 15)
                               if w.v("员工花名册", f"C{r}").strip() == "研发部" and w.v("员工花名册", f"D{r}") == "在职")
    / sum(1 for r in rng(4, 15) if w.v("员工花名册", f"C{r}").strip() == "研发部" and w.v("员工花名册", f"D{r}") == "在职"),
    "syn_10_t5": lambda w: {"market_rate": round(w.v("部门离职统计", "C5") / w.v("部门离职统计", "B5"), 6),
                            "design_rate": round(w.v("部门离职统计", "C10") / w.v("部门离职统计", "B10"), 6),
                            "top_eligible_rate": round(max(eligible_rate_10(w).values()), 6),
                            "small_base_dept_count": sum(1 for r in rng(4, 10) if w.v("部门离职统计", f"B{r}") < 30)},
}


def approx_equal(exp, act, a, r):
    return abs(exp - act) <= max(a, r * abs(exp))


def test_checks_cover_every_manifest_task(manifest):
    assert set(CHECKS) == {t["task_id"] for t in manifest["tasks"]}


def test_manifest_matches_workbook_math(manifest):
    for t in manifest["tasks"]:
        w = W.get(t["workbook_rel_path"])
        actual = CHECKS[t["task_id"]](w)
        a = t["expected_answer"]
        if a["type"] == "number":
            assert approx_equal(a["value"], actual, a["tolerance_abs"], a["tolerance_rel"]), (t["task_id"], a["value"], actual)
        elif a["type"] == "string":
            assert a["value"] == actual, t["task_id"]
        else:
            keys = a["value"]["key_numbers"]
            assert set(keys) == set(actual), (t["task_id"], set(keys) ^ set(actual))
            for k, exp in keys.items():
                assert approx_equal(exp, actual[k], a["tolerance_abs"], a["tolerance_rel"]), (t["task_id"], k, exp, actual[k])


def test_single_cell_provenance_points_at_expected_value(manifest):
    """For number/string answers with a single provenance cell, the cell itself must hold the answer."""
    checked = 0
    for t in manifest["tasks"]:
        a, p = t["expected_answer"], t["expected_provenance"]
        if a["type"] in ("number", "string") and len(p) == 1 and len(p[0]["cells"]) == 1 and t["category"] == "Lookup":
            val = W.get(t["workbook_rel_path"]).v(p[0]["sheet"], p[0]["cells"][0])
            assert (str(val) == a["value"]) if a["type"] == "string" else approx_equal(a["value"], val, 0.01, 0.001), t["task_id"]
            checked += 1
    assert checked >= 5


def test_aggregate_provenance_ranges_recompute_expected_sum(manifest):
    """Calculate tasks that sum a single numeric column: provenance cells (or ranges) must reproduce the value."""
    sums = {  # task_id -> (sheet, column) summed over provenance row_ranges
        "syn_01_t2": ("利润表", "C"), "syn_05_t3": ("订单明细_已筛选", "D"), "syn_07_t3": ("区域费用_无合计", "C"),
        "syn_08_t1": ("费用分摊", "B"), "syn_08_t2": ("费用分摊", "B"), "syn_10_t2": ("部门离职统计", "C"),
    }
    by_id = {t["task_id"]: t for t in manifest["tasks"]}
    for tid, (sheet, col) in sums.items():
        t = by_id[tid]
        w = W.get(t["workbook_rel_path"])
        rows = [r for a, b in t["expected_provenance"][0]["row_ranges"] for r in range(a, b + 1)]
        assert approx_equal(t["expected_answer"]["value"], w.sum(sheet, col, rows), 0.01, 0.001), tid


# ---------------------------------------------------------------------------------------
# 7. calibration facts the Verification Gates depend on
# ---------------------------------------------------------------------------------------
def test_long_ids_and_leading_zero_codes_are_preserved_as_expected_types():
    s3 = W.get(D03).vals["门店KPI"]
    assert isinstance(s3["B7"].value, int) and len(str(s3["B7"].value)) == 13
    assert isinstance(s3["A7"].value, str) and s3["A7"].value == "000245"
    s6 = W.get(D06).vals["订单明细"]
    assert all(isinstance(s6[f"A{r}"].value, str) and len(s6[f"A{r}"].value) == 16 for r in range(5, 25))
    assert all(isinstance(s6[f"H{r}"].value, int) and s6[f"H{r}"].value >= 10**11 for r in range(5, 25))


def test_unit_calibration_mixed_vs_large_clean():
    w4 = W.get(D04)
    strs = [w4.v("库存明细", f"E{r}") for r in rng(5, 16) if isinstance(w4.v("库存明细", f"E{r}"), str)]
    assert strs == ["15.2万", "9.8万", "21.6万"]
    big = [w4.v("集团资产概览", f"{c}{r}") for c in "BC" for r in rng(4, 7)]
    assert all(isinstance(v, int) and v >= 1_000_000 for v in big)  # clean, no text units -> WARN-only territory


def test_small_base_and_concentration_traps_are_real():
    ws = W.get(D03).vals["门店KPI"]
    small = [(ws[f"H{r}"].value, ws[f"I{r}"].value) for r in range(5, 19) if ws[f"I{r}"].value < 30]
    assert len(small) == 2 and all(rate >= 0.2 for rate, _ in small)
    top, tot = top_share_06(W.get(D06))
    assert top / tot > 0.6
    hr = W.get(D10).vals["部门离职统计"]
    assert [hr[f"A{r}"].value for r in rng(4, 10) if hr[f"B{r}"].value < 30] == ["市场部", "财务部", "设计部"]


def test_summary_free_control_sheets_exist():
    for rel, sheet in ((D07, "区域费用_无合计"), (D06, "订单明细"), (D03, "门店KPI")):
        ws = W.get(rel).vals[sheet]
        assert not any(isinstance(c.value, str) and any(x in c.value for x in SUMMARY_WORDS[:3])
                       for row in ws.iter_rows(min_row=3) for c in row), (rel, sheet)
