"""Builds real dirty ``.xlsx`` / ``.csv`` fixtures for the engine test-suite.

Workbooks are authored with openpyxl, then specific ``<c>`` elements are
rewritten at the OOXML level to reproduce exact Excel formula states that
openpyxl cannot emit itself (cached formula values, ``t="e"`` errors, shared
formulas with cached/uncached dependents, ``t="str"`` empty-string results) and
shared strings (``t="s"``) as written by real Excel.
"""

from __future__ import annotations

import datetime as dt
import re
import zipfile
from pathlib import Path

import openpyxl
from openpyxl.chart import BarChart, Reference
from openpyxl.comments import Comment
from openpyxl.styles import Alignment

SHEET1 = "xl/worksheets/sheet1.xml"
MAIN_SHEET = "华南销售"


def _rewrite_zip(path: Path, mutate) -> None:
    with zipfile.ZipFile(path) as zf:
        parts = {n: zf.read(n) for n in zf.namelist()}
    mutate(parts)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, data in parts.items():
            zf.writestr(name, data)
    tmp.replace(path)


def patch_cells(path: Path, sheet_part: str, cells: dict[str, str]) -> None:
    """Replace existing ``<c r="X">`` elements with raw XML (cells must already exist)."""

    def mutate(parts: dict[str, bytes]) -> None:
        xml = parts[sheet_part].decode("utf-8")
        for ref, new in cells.items():
            pat = re.compile(rf'<c r="{ref}"(?:[^>]*/>|[^>]*>.*?</c>)', re.S)
            xml, n = pat.subn(new, xml, count=1)
            assert n == 1, f"cell {ref} not found in {sheet_part}"
        parts[sheet_part] = xml.encode("utf-8")

    _rewrite_zip(path, mutate)


def add_shared_strings(path: Path, strings: list[str]) -> None:
    """Add a real ``xl/sharedStrings.xml`` part (with rels + content type)."""

    def mutate(parts: dict[str, bytes]) -> None:
        sis = "".join(f"<si><t>{s}</t></si>" for s in strings)
        parts["xl/sharedStrings.xml"] = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            f'count="{len(strings)}" uniqueCount="{len(strings)}">{sis}</sst>'
        ).encode("utf-8")
        rels = parts["xl/_rels/workbook.xml.rels"].decode("utf-8")
        rels = rels.replace(
            "</Relationships>",
            '<Relationship Id="rIdSST" Type="http://schemas.openxmlformats.org/officeDocument/2006/'
            'relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
        )
        parts["xl/_rels/workbook.xml.rels"] = rels.encode("utf-8")
        ct = parts["[Content_Types].xml"].decode("utf-8")
        ct = ct.replace(
            "</Types>",
            '<Override PartName="/xl/sharedStrings.xml" ContentType="application/'
            'vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>',
        )
        parts["[Content_Types].xml"] = ct.encode("utf-8")

    _rewrite_zip(path, mutate)


def add_zip_entries(path: Path, entries: dict[str, bytes]) -> None:
    def mutate(parts: dict[str, bytes]) -> None:
        parts.update(entries)

    _rewrite_zip(path, mutate)


def build_dirty_xlsx(path: Path) -> Path:
    """Multi-sheet dirty enterprise workbook exercising every reader feature.

    Sheet ``华南销售`` layout:
      1  title banner merged A1:F1
      2  门店编码(A2:A3) | 门店(B2:B3) | Q1 (C2:D2) | 毛利(E2:E3)
      3                  |             | 收入 | 成本 |
      4  000123 | 广州天河店 (shared string, indent 1) | 1200.5 | 800 | =C4-D4 cached 400.5
      5  000124 | 广州越秀店 | 900 | 600 | shared master =C5-D5 cached 300
      6  000125 | 旧门店(已关) [hidden row, inside AutoFilter] | 100 | 50 | shared dependent cached 50
      7  000126 | 深圳南山店 | 1500 | 1000 | shared dependent WITHOUT <v> (uncached)
      8  | 小计 | =SUM(C4:C7) cached 3700.5 | =SUM(D4:D7) cached 2450 | =C8/0 -> #DIV/0! (t="e")
      9  | 总计 | =C8 cached 3700.5 | =#REF!+1 -> #REF! (t="e") | =IF(1>2,"x","") t="str" <v></v>
     10  2024-03-01 (yyyy-mm-dd) | 123456789012345 | =C4*2 written by openpyxl (<v/>) | #N/A literal (t="e", no <f>) | 15% (0.00%)
     11  hidden row outside AutoFilter: 隐藏备注
     12  注：数据来源财务系统 (comment "备注：未审计")
    Column F hidden; AutoFilter A3:E9.
    """
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = MAIN_SHEET
    ws["A1"] = "2024年华南区销售报表"
    ws.merge_cells("A1:F1")
    ws["A2"], ws["B2"], ws["C2"], ws["E2"] = "门店编码", "门店", "Q1", "毛利"
    ws.merge_cells("A2:A3")
    ws.merge_cells("B2:B3")
    ws.merge_cells("C2:D2")
    ws.merge_cells("E2:E3")
    ws["C3"], ws["D3"] = "收入", "成本"
    rows = [
        ("000123", "PLACEHOLDER", 1200.5, 800),
        ("000124", "广州越秀店", 900, 600),
        ("000125", "旧门店(已关)", 100, 50),
        ("000126", "深圳南山店", 1500, 1000),
    ]
    for i, (code, name, rev, cost) in enumerate(rows, start=4):
        ws.cell(i, 1, code)
        ws.cell(i, 2, name)
        ws.cell(i, 3, rev)
        ws.cell(i, 4, cost)
        ws.cell(i, 5, 0)  # placeholder, patched below
    ws["B4"].alignment = Alignment(indent=1)
    ws["B8"], ws["B9"] = "小计", "总计"
    for ref in ("C8", "D8", "E8", "C9", "D9", "E9"):
        ws[ref] = 0
    ws["A10"] = dt.date(2024, 3, 1)
    ws["A10"].number_format = "yyyy-mm-dd"
    ws["B10"] = 123456789012345
    ws["C10"] = "=C4*2"
    ws["D10"] = 0
    ws["E10"] = 0.15
    ws["E10"].number_format = "0.00%"
    ws["A11"] = "隐藏备注"
    ws["A12"] = "注：数据来源财务系统"
    ws["A12"].comment = Comment("备注：未审计", "auditor")
    ws.row_dimensions[6].hidden = True
    ws.row_dimensions[11].hidden = True
    ws.column_dimensions["F"].hidden = True
    ws.auto_filter.ref = "A3:E9"

    hidden = wb.create_sheet("隐藏页")
    hidden["A1"] = "secret"
    hidden.sheet_state = "hidden"

    times = wb.create_sheet("Dates")
    times["A1"] = dt.datetime(2024, 1, 5, 10, 30)
    times["A2"] = dt.time(8, 15)
    times["A2"].number_format = "hh:mm"
    times["B1"] = "=1/0"  # openpyxl-style uncached
    wb.save(path)

    with zipfile.ZipFile(path) as zf:  # keep the indent style id openpyxl assigned to B4
        s4 = re.search(r'<c r="B4"[^>]*\bs="(\d+)"', zf.read(SHEET1).decode("utf-8")).group(1)
    add_shared_strings(path, ["广州天河店"])
    patch_cells(
        path,
        SHEET1,
        {
            "B4": f'<c r="B4" s="{s4}" t="s"><v>0</v></c>',
            "E4": '<c r="E4"><f>C4-D4</f><v>400.5</v></c>',
            "E5": '<c r="E5"><f t="shared" ref="E5:E7" si="0">C5-D5</f><v>300</v></c>',
            "E6": '<c r="E6"><f t="shared" si="0"/><v>50</v></c>',
            "E7": '<c r="E7"><f t="shared" si="0"/></c>',
            "C8": '<c r="C8"><f>SUM(C4:C7)</f><v>3700.5</v></c>',
            "D8": '<c r="D8"><f>SUM(D4:D7)</f><v>2450</v></c>',
            "E8": '<c r="E8" t="e"><f>C8/0</f><v>#DIV/0!</v></c>',
            "C9": '<c r="C9"><f>C8</f><v>3700.5</v></c>',
            "D9": '<c r="D9" t="e"><f>#REF!+1</f><v>#REF!</v></c>',
            "E9": '<c r="E9" t="str"><f>IF(1&gt;2,"x","")</f><v></v></c>',
            "D10": '<c r="D10" t="e"><v>#N/A</v></c>',
        },
    )
    return path


def build_clean_xlsx(path: Path) -> Path:
    """Small clean workbook with only cached values (no hazards)."""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Clean"
    ws.append(["region", "amount"])
    for region, amount in [("North", 10), ("South", 20.5), ("East", 30)]:
        ws.append([region, amount])
    wb.save(path)
    return path


def build_complex_xlsm(path: Path) -> Path:
    """Workbook with a real chart, plus pivot-table and VBA parts in the ZIP."""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Data"
    ws.append(["month", "sales"])
    for m, s in [("Jan", 1), ("Feb", 2), ("Mar", 3)]:
        ws.append([m, s])
    chart = BarChart()
    chart.add_data(Reference(ws, min_col=2, min_row=1, max_row=4), titles_from_data=True)
    ws.add_chart(chart, "D2")
    wb.save(path)
    add_zip_entries(
        path,
        {
            "xl/pivotTables/pivotTable1.xml": b'<?xml version="1.0"?><pivotTableDefinition/>',
            "xl/vbaProject.bin": b"\x00VBA-PROJECT-STUB",
        },
    )
    return path


def build_chart_only_xlsx(path: Path) -> Path:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["k", "v"])
    ws.append(["a", 1])
    chart = BarChart()
    chart.add_data(Reference(ws, min_col=2, min_row=1, max_row=2), titles_from_data=True)
    ws.add_chart(chart, "D2")
    wb.save(path)
    return path


CSV_ROWS = [
    ["门店编码", "门店", "收入", "日期"],
    ["000123", "广州天河店", "1200.5", "2024-03-01"],
    ["000124", "广州越秀店", "900", "2024-03-02"],
    ["1234567890123456", "长编号店", "15.2万", ""],
    ["", "合计", "2100.5", ""],
]


def write_csv(path: Path, encoding: str = "utf-8-sig") -> Path:
    text = "\n".join(",".join(r) for r in CSV_ROWS) + "\n"
    path.write_bytes(text.encode(encoding))
    return path
