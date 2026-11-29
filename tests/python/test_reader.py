from __future__ import annotations

import datetime as dt
import zipfile
from pathlib import Path

import pytest

import fixture_builder as fb
from sheetlens_engine.errors import EngineError
from sheetlens_engine.reader import load_workbook, to_jsonable


@pytest.fixture(scope="module")
def wb(dirty_xlsx):
    return load_workbook(dirty_xlsx)


@pytest.fixture(scope="module")
def sales(wb):
    return wb.sheet(fb.MAIN_SHEET)


def test_workbook_level_metadata(wb):
    assert wb.format == "xlsx"
    assert wb.value_engine == "calamine"
    assert wb.sheet_names == [fb.MAIN_SHEET, "隐藏页", "Dates"]
    assert [s.state for s in wb.sheets] == ["visible", "hidden", "visible"]
    assert wb.complex_objects.model_dump() == {"charts": False, "pivot_tables": False, "vba": False}
    with pytest.raises(EngineError) as ei:
        wb.sheet("nope")
    assert ei.value.error_code == "SHEET_NOT_FOUND"


def test_cached_values_shared_strings_and_long_ids(sales):
    assert sales.value(1, 1) == "2024年华南区销售报表"
    assert sales.value(4, 1) == "000123"  # leading-zero code stays text
    assert sales.value(4, 2) == "广州天河店"  # t="s" shared string
    assert sales.cell(4, 2).t_attr == "s"
    assert sales.value(4, 3) == 1200.5
    assert sales.value(4, 4) == 800 and isinstance(sales.value(4, 4), int)
    assert sales.value(10, 2) == 123456789012345  # 15-digit id survives exactly
    assert sales.cell(10, 2).data_type == "number"


def test_excel_dates_and_times(wb, sales):
    a10 = sales.cell(10, 1)
    assert a10.value == dt.date(2024, 3, 1) and a10.data_type == "date"
    assert a10.number_format == "yyyy-mm-dd"
    dates = wb.sheet("Dates")
    assert dates.value(1, 1) == dt.datetime(2024, 1, 5, 10, 30)
    assert dates.cell(1, 1).data_type == "datetime"
    assert dates.value(2, 1) == dt.time(8, 15) and dates.cell(2, 1).data_type == "time"
    assert to_jsonable(a10.value) == "2024-03-01"


def test_number_format_and_indent(sales):
    assert sales.cell(10, 5).number_format == "0.00%"
    assert sales.cell(10, 5).value == 0.15
    assert sales.cell(4, 2).indent == 1
    assert sales.cell(5, 2).indent == 0
    assert sales.cell(4, 3).number_format == "General"


def test_cached_formula(sales):
    e4 = sales.cell(4, 5)
    assert e4.formula == "=C4-D4" and e4.formula_state == "cached" and e4.value == 400.5


def test_shared_formula_master_and_dependents(sales):
    master, cached_dep, uncached_dep = sales.cell(5, 5), sales.cell(6, 5), sales.cell(7, 5)
    assert master.formula_type == "shared" and master.formula == "=C5-D5" and master.formula_state == "cached"
    assert cached_dep.formula_type == "shared" and cached_dep.formula == "=C6-D6"
    assert cached_dep.formula_state == "cached" and cached_dep.value == 50
    # shared dependent without <v>: uncached (HARD_BLOCK material downstream)
    assert uncached_dep.formula_state == "uncached" and uncached_dep.formula == "=C7-D7"
    assert uncached_dep.value is None and not uncached_dep.has_v_tag


def test_formula_errors_vs_error_literals(sales):
    e8, d9, d10 = sales.cell(8, 5), sales.cell(9, 4), sales.cell(10, 4)
    assert (e8.formula_state, e8.value, e8.data_type) == ("error", "#DIV/0!", "error")
    assert (d9.formula_state, d9.value) == ("error", "#REF!")
    # t="e" without <f> is an error literal, not a formula error
    assert (d10.formula_state, d10.value, d10.data_type) == ("none", "#N/A", "error")
    assert [c.coord for c in sales.formula_error_cells] == ["E8", "D9"]


def test_empty_string_formula_is_never_flagged(sales):
    e9 = sales.cell(9, 5)
    assert e9.formula_state == "empty_string"
    assert e9.value == "" and e9.data_type == "string"
    assert not e9.is_uncached_formula and not e9.is_formula_error
    assert "E9" not in {c.coord for c in sales.uncached_formula_cells}


def test_openpyxl_written_formula_without_cached_value_is_uncached(wb, sales):
    c10 = sales.cell(10, 3)
    assert c10.formula == "=C4*2" and c10.has_v_tag and c10.formula_state == "uncached"
    assert [c.coord for c in sales.uncached_formula_cells] == ["E7", "C10"]
    assert wb.sheet("Dates").cell(1, 2).formula_state == "uncached"


def test_merges_hidden_rows_cols_and_autofilter(sales):
    assert sorted(m.ref for m in sales.merged_ranges) == ["A1:F1", "A2:A3", "B2:B3", "C2:D2", "E2:E3"]
    assert sales.merge_anchor(1, 4) == "A1"
    assert sales.merge_anchor(3, 2) == "B2"
    assert sales.merge_anchor(2, 4) == "C2"
    assert sales.merge_anchor(3, 4) is None  # D3 "成本" sits below the C2:D2 merge
    assert sales.merge_anchor(4, 4) is None
    assert sales.hidden_rows == {6, 11}
    assert sales.hidden_cols == {6}
    assert sales.autofilter_ref == "A3:E9"
    assert sales.filtered_rows == {6}  # row 11 is hidden but outside the AutoFilter range
    assert sales.is_row_hidden(6) and not sales.is_row_hidden(5)


def test_comments_and_dimensions(sales):
    assert sales.comments == {(12, 1): "备注：未审计"}
    assert sales.cell(12, 1).comment == "备注：未审计"
    assert sales.dimensions == "A1:F12"  # merge A1:F1 extends to column F
    assert (sales.max_row, sales.max_col) == (12, 6)


def test_openpyxl_fallback_engine_matches_calamine(dirty_xlsx, wb):
    fallback = load_workbook(dirty_xlsx, value_engine="openpyxl")
    assert fallback.value_engine == "openpyxl"
    for sheet in wb.sheets:
        other = fallback.sheet(sheet.name)
        assert other.cells.keys() == sheet.cells.keys()
        for key, cell in sheet.cells.items():
            o = other.cells[key]
            assert (o.value, o.data_type, o.formula_state, o.formula) == (
                cell.value,
                cell.data_type,
                cell.formula_state,
                cell.formula,
            ), (sheet.name, cell.coord)


def test_complex_object_detection(complex_xlsm, chart_xlsx, clean_xlsx):
    assert load_workbook(complex_xlsm).complex_objects.model_dump() == {"charts": True, "pivot_tables": True, "vba": True}
    assert load_workbook(chart_xlsx).complex_objects.model_dump() == {"charts": True, "pivot_tables": False, "vba": False}
    assert load_workbook(clean_xlsx).complex_objects.model_dump() == {"charts": False, "pivot_tables": False, "vba": False}
    with zipfile.ZipFile(complex_xlsm) as zf:
        assert "xl/charts/chart1.xml" in zf.namelist()


@pytest.mark.parametrize("fixture_name", ["utf8_csv", "gbk_csv"])
def test_csv_loads_into_unified_representation(request, fixture_name):
    path: Path = request.getfixturevalue(fixture_name)
    wb = load_workbook(path)
    assert wb.format == "csv" and wb.value_engine == "csv"
    assert wb.complex_objects.model_dump() == {"charts": False, "pivot_tables": False, "vba": False}
    (sheet,) = wb.sheets
    assert sheet.name == path.stem and sheet.state == "visible"
    assert sheet.value(1, 1) == "门店编码"
    assert sheet.value(2, 1) == "000123"  # leading zeros preserved
    assert sheet.value(2, 3) == 1200.5 and sheet.cell(2, 3).data_type == "number"
    assert sheet.value(3, 3) == 900 and isinstance(sheet.value(3, 3), int)
    assert sheet.value(4, 1) == "1234567890123456"  # >15 digits kept as text
    assert sheet.value(4, 3) == "15.2万"
    assert sheet.value(2, 4) == "2024-03-01"
    assert sheet.value(5, 1) is None
    # metadata defaults
    assert sheet.merged_ranges == [] and sheet.hidden_rows == set() and sheet.hidden_cols == set()
    assert sheet.filtered_rows == set() and sheet.comments == {}
    assert all(c.formula_state == "none" and c.number_format == "General" and c.indent == 0 for c in sheet.iter_cells())
    assert sheet.dimensions == "A1:D5"


def test_unsupported_missing_and_corrupt_inputs(fixtures_dir):
    with pytest.raises(EngineError) as ei:
        load_workbook(fixtures_dir / "missing.xlsx")
    assert ei.value.error_code == "WORKBOOK_NOT_FOUND"
    xls = fixtures_dir / "legacy.xls"
    xls.write_bytes(b"\xd0\xcf\x11\xe0legacy")
    with pytest.raises(EngineError) as ei:
        load_workbook(xls)
    assert ei.value.error_code == "UNSUPPORTED_FORMAT"
    bad = fixtures_dir / "encrypted.xlsx"
    bad.write_bytes(b"\xd0\xcf\x11\xe0not-a-zip")
    with pytest.raises(EngineError) as ei:
        load_workbook(bad)
    assert ei.value.error_code == "UNSUPPORTED_FORMAT"
