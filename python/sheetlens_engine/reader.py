"""Hybrid OOXML + CSV reader producing one unified workbook representation.

Strategy (ADR-0002, never hand-parsing ``sharedStrings.xml`` / ``styles.xml``):

* **Cached values & Excel dates** come from ``python-calamine``; if calamine
  fails on a sheet, ``openpyxl(read_only=True, data_only=True)`` supplies them.
* **Structure & formula state** come from a sparse streaming ``iterparse`` of
  each ``xl/worksheets/sheetN.xml``: merged ranges, hidden rows/columns,
  AutoFilter range, cell ``s`` style ids and exact ``<f>`` / ``<v>`` nodes.
* **Number formats & indentation** are resolved from the cell's style id via
  openpyxl's own style tables (``ReadOnlyCell``), so styles.xml parsing stays
  in openpyxl.
* **Comments** come from each sheet's comments part (located via sheet rels).
* **Complex objects** (charts, pivot tables, VBA) are detected from ZIP names.

Formula classification (``CellRecord.formula_state``):

* ``"error"``        – ``<f>`` present and ``t="e"`` (``#REF!``, ``#DIV/0!``...).
* ``"uncached"``     – ``<f>`` present (incl. shared-formula dependents) and no
  ``<v>`` element, or an empty ``<v/>`` on a non-string cell type (which is what
  openpyxl/xlsxwriter emit for never-calculated formulas).
* ``"empty_string"`` – ``<f>`` present, ``t="str"`` and ``<v></v>``: a valid
  formula whose cached result is ``""``. Never flagged.
* ``"cached"``       – any other formula with a cached ``<v>``.
* ``"none"``         – not a formula.

A cell with ``t="e"`` but no ``<f>`` is an error *literal*: ``data_type="error"``
and ``formula_state="none"``.

``.csv`` files load into the same :class:`WorkbookData` with one sheet named
after the file stem and metadata defaults (no merges / hidden / formulas).
"""

from __future__ import annotations

import csv
import io
import math
import posixpath
import re
import zipfile
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from pathlib import Path
from typing import Any, Iterator, Literal
from xml.etree.ElementTree import iterparse, parse as xml_parse

from .contracts import CellDataType, ComplexObjects, ErrorCode, FormulaState
from .coords import col_index, coord, parse_range, range_ref
from .errors import EngineError

XLSX_SUFFIXES = {".xlsx", ".xlsm"}
CSV_SUFFIXES = {".csv"}

_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
_CELL_REF_RE = re.compile(r"^([A-Z]{1,3})(\d+)$")
_CSV_NUMBER_RE = re.compile(r"^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$")
_MAX_SAFE_INT = 2**53
ValueEngine = Literal["auto", "calamine", "openpyxl"]


# ---------------------------------------------------------------------------
# Unified representation
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class CellRecord:
    row: int
    col: int
    value: Any = None
    data_type: CellDataType = "empty"
    formula: str | None = None  # with leading "="; translated text for shared dependents
    formula_state: FormulaState = "none"
    formula_type: str | None = None  # normal | shared | array | dataTable
    shared_index: str | None = None
    t_attr: str | None = None
    has_v_tag: bool = False
    number_format: str = "General"
    indent: int = 0
    comment: str | None = None

    @property
    def coord(self) -> str:
        return coord(self.row, self.col)

    @property
    def is_formula(self) -> bool:
        return self.formula_state != "none"

    @property
    def is_formula_error(self) -> bool:
        return self.formula_state == "error"

    @property
    def is_uncached_formula(self) -> bool:
        return self.formula_state == "uncached"

    @property
    def is_error(self) -> bool:
        return self.data_type == "error"


@dataclass(frozen=True, slots=True)
class MergedRange:
    ref: str
    min_row: int
    min_col: int
    max_row: int
    max_col: int

    @property
    def anchor(self) -> str:
        return coord(self.min_row, self.min_col)

    def contains(self, row: int, col: int) -> bool:
        return self.min_row <= row <= self.max_row and self.min_col <= col <= self.max_col


@dataclass(slots=True)
class SheetData:
    name: str
    index: int
    state: str = "visible"  # visible | hidden | veryHidden
    cells: dict[tuple[int, int], CellRecord] = field(default_factory=dict)
    merged_ranges: list[MergedRange] = field(default_factory=list)
    hidden_rows: set[int] = field(default_factory=set)
    hidden_cols: set[int] = field(default_factory=set)
    autofilter_ref: str | None = None
    declared_dimension: str | None = None
    _merge_index: dict[int, list[MergedRange]] | None = field(default=None, repr=False)

    # -- geometry ---------------------------------------------------------
    @property
    def bounds(self) -> tuple[int, int, int, int] | None:
        """(min_row, min_col, max_row, max_col) over content cells and merges."""
        rows = [r for r, _ in self.cells] + [m.min_row for m in self.merged_ranges]
        if not rows:
            return None
        cols = [c for _, c in self.cells] + [m.min_col for m in self.merged_ranges]
        max_rows = [r for r, _ in self.cells] + [m.max_row for m in self.merged_ranges]
        max_cols = [c for _, c in self.cells] + [m.max_col for m in self.merged_ranges]
        return min(rows), min(cols), max(max_rows), max(max_cols)

    @property
    def max_row(self) -> int:
        b = self.bounds
        return b[2] if b else 0

    @property
    def max_col(self) -> int:
        b = self.bounds
        return b[3] if b else 0

    @property
    def dimensions(self) -> str | None:
        b = self.bounds
        return range_ref(*b) if b else None

    # -- lookups ------------------------------------------------------------
    def cell(self, row: int, col: int) -> CellRecord | None:
        return self.cells.get((row, col))

    def value(self, row: int, col: int) -> Any:
        c = self.cells.get((row, col))
        return c.value if c else None

    def merge_at(self, row: int, col: int) -> MergedRange | None:
        if self._merge_index is None:
            idx: dict[int, list[MergedRange]] = {}
            for m in self.merged_ranges:
                for r in range(m.min_row, m.max_row + 1):
                    idx.setdefault(r, []).append(m)
            self._merge_index = idx
        for m in self._merge_index.get(row, ()):
            if m.contains(row, col):
                return m
        return None

    def merge_anchor(self, row: int, col: int) -> str | None:
        """Anchor coordinate of the merged range covering (row, col), if any."""
        m = self.merge_at(row, col)
        return m.anchor if m else None

    def is_row_hidden(self, row: int) -> bool:
        return row in self.hidden_rows

    def is_col_hidden(self, col: int) -> bool:
        return col in self.hidden_cols

    @property
    def filtered_rows(self) -> set[int]:
        """Hidden rows that fall inside the AutoFilter data range (below its header row)."""
        if not self.autofilter_ref:
            return set()
        r1, _, r2, _ = parse_range(self.autofilter_ref)
        return {r for r in self.hidden_rows if r1 < r <= r2}

    @property
    def comments(self) -> dict[tuple[int, int], str]:
        return {k: c.comment for k, c in self.cells.items() if c.comment is not None}

    def iter_cells(self) -> Iterator[CellRecord]:
        for key in sorted(self.cells):
            yield self.cells[key]

    def iter_row(self, row: int, min_col: int = 1, max_col: int | None = None) -> Iterator[CellRecord]:
        hi = self.max_col if max_col is None else max_col
        for c in range(min_col, hi + 1):
            rec = self.cells.get((row, c))
            if rec is not None:
                yield rec

    @property
    def formula_error_cells(self) -> list[CellRecord]:
        return [c for c in self.iter_cells() if c.formula_state == "error"]

    @property
    def uncached_formula_cells(self) -> list[CellRecord]:
        return [c for c in self.iter_cells() if c.formula_state == "uncached"]


@dataclass(slots=True)
class WorkbookData:
    path: Path
    format: str  # "xlsx" | "csv"
    sheets: list[SheetData]
    complex_objects: ComplexObjects = field(default_factory=ComplexObjects)
    value_engine: str = "calamine"  # calamine | openpyxl | csv

    @property
    def name(self) -> str:
        return self.path.name

    @property
    def sheet_names(self) -> list[str]:
        return [s.name for s in self.sheets]

    def sheet(self, name: str) -> SheetData:
        for s in self.sheets:
            if s.name == name:
                return s
        raise EngineError(
            ErrorCode.SHEET_NOT_FOUND,
            f"sheet {name!r} not found; available: {self.sheet_names}",
        )


# ---------------------------------------------------------------------------
# Value helpers
# ---------------------------------------------------------------------------


def classify_value(value: Any) -> CellDataType:
    if value is None or value == "":
        return "empty"
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, datetime):
        return "datetime"
    if isinstance(value, date):
        return "date"
    if isinstance(value, time):
        return "time"
    if isinstance(value, timedelta):
        return "duration"
    return "string"


def to_jsonable(value: Any) -> str | int | float | bool | None:
    """Cell value -> JSON scalar (ISO strings for temporal values, None for NaN/inf)."""
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    if isinstance(value, timedelta):
        return f"PT{value.total_seconds():g}S"
    return str(value)


def _normalize_number(value: Any) -> Any:
    if isinstance(value, float) and not isinstance(value, bool) and value.is_integer() and abs(value) < _MAX_SAFE_INT:
        return int(value)
    return value


# ---------------------------------------------------------------------------
# Public entry point
# ---------------------------------------------------------------------------


def load_workbook(path: str | Path, *, value_engine: ValueEngine = "auto") -> WorkbookData:
    """Load ``.xlsx``/``.xlsm``/``.csv`` into a :class:`WorkbookData`.

    ``value_engine``: ``"auto"`` (calamine, openpyxl fallback per sheet),
    ``"calamine"`` (no fallback) or ``"openpyxl"`` (force the fallback engine).
    """
    p = Path(path)
    if not p.exists():
        raise EngineError(ErrorCode.WORKBOOK_NOT_FOUND, f"workbook not found: {p}")
    suffix = p.suffix.lower()
    if suffix in CSV_SUFFIXES:
        return _load_csv(p)
    if suffix in XLSX_SUFFIXES:
        return _load_xlsx(p, value_engine)
    raise EngineError(
        ErrorCode.UNSUPPORTED_FORMAT,
        f"unsupported workbook format {suffix!r}; v1 supports .xlsx/.xlsm and .csv",
    )


# ---------------------------------------------------------------------------
# CSV
# ---------------------------------------------------------------------------


def _decode_csv(raw: bytes) -> str:
    for enc in ("utf-8-sig", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1")


def _csv_value(text: str) -> Any:
    s = text.strip()
    if s and _CSV_NUMBER_RE.match(s):
        digits = sum(ch.isdigit() for ch in s)
        if digits <= 15:  # longer numerics are kept as text (ID protection)
            if "." in s:
                return _normalize_number(float(s))
            return int(s)
    return text


def _load_csv(p: Path) -> WorkbookData:
    text = _decode_csv(p.read_bytes())
    try:
        dialect = csv.Sniffer().sniff(text[:8192], delimiters=",;\t|")
    except csv.Error:
        dialect = csv.excel
    sheet = SheetData(name=p.stem, index=0)
    for r, row in enumerate(csv.reader(io.StringIO(text), dialect), start=1):
        for c, raw in enumerate(row, start=1):
            if raw == "":
                continue
            v = _csv_value(raw)
            sheet.cells[(r, c)] = CellRecord(row=r, col=c, value=v, data_type=classify_value(v))
    return WorkbookData(path=p, format="csv", sheets=[sheet], value_engine="csv")


# ---------------------------------------------------------------------------
# XLSX
# ---------------------------------------------------------------------------


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _attr(elem: Any, name: str) -> str | None:
    """Attribute lookup ignoring namespaces (r:id etc.)."""
    v = elem.get(name)
    if v is not None:
        return v
    for k, val in elem.attrib.items():
        if _local(k) == name:
            return val
    return None


def _truthy(v: str | None) -> bool:
    return v is not None and v.strip().lower() in ("1", "true")


def _resolve_target(base_dir: str, target: str) -> str:
    if target.startswith("/"):
        return target.lstrip("/")
    return posixpath.normpath(posixpath.join(base_dir, target))


def _read_rels(zf: zipfile.ZipFile, rels_path: str, base_dir: str) -> dict[str, tuple[str, str]]:
    """rId -> (type suffix, resolved part path)."""
    if rels_path not in zf.namelist():
        return {}
    root = xml_parse(zf.open(rels_path)).getroot()
    out: dict[str, tuple[str, str]] = {}
    for rel in root:
        if _local(rel.tag) != "Relationship" or rel.get("TargetMode") == "External":
            continue
        rtype = (rel.get("Type") or "").rsplit("/", 1)[-1]
        out[rel.get("Id", "")] = (rtype, _resolve_target(base_dir, rel.get("Target", "")))
    return out


def _complex_objects(names: list[str]) -> ComplexObjects:
    return ComplexObjects(
        charts=any(n.startswith("xl/charts/") for n in names),
        pivot_tables=any(n.startswith("xl/pivotTables/") for n in names),
        vba=any(posixpath.basename(n).lower() == "vbaproject.bin" for n in names),
    )


@dataclass(slots=True)
class _SheetEntry:
    name: str
    state: str
    part: str


def _workbook_sheets(zf: zipfile.ZipFile) -> list[_SheetEntry]:
    rels = _read_rels(zf, "xl/_rels/workbook.xml.rels", "xl")
    root = xml_parse(zf.open("xl/workbook.xml")).getroot()
    out: list[_SheetEntry] = []
    for el in root.iter():
        if _local(el.tag) != "sheet":
            continue
        rid = _attr(el, "id") or ""
        rtype, part = rels.get(rid, ("", ""))
        if rtype != "worksheet":  # chartsheets / dialogsheets carry no cell grid
            continue
        out.append(_SheetEntry(name=el.get("name", ""), state=el.get("state", "visible"), part=part))
    return out


def _comments_for_sheet(zf: zipfile.ZipFile, sheet_part: str) -> dict[tuple[int, int], str]:
    base_dir = posixpath.dirname(sheet_part)
    rels_path = posixpath.join(base_dir, "_rels", posixpath.basename(sheet_part) + ".rels")
    out: dict[tuple[int, int], str] = {}
    for rtype, part in _read_rels(zf, rels_path, base_dir).values():
        if rtype != "comments" or part not in zf.namelist():
            continue
        for _, el in iterparse(zf.open(part), events=("end",)):
            if _local(el.tag) != "comment":
                continue
            ref = el.get("ref") or ""
            text = "".join(t.text or "" for t in el.iter() if _local(t.tag) == "t")
            m = _CELL_REF_RE.match(ref.replace("$", "").upper())
            if m:
                out[(int(m.group(2)), col_index(m.group(1)))] = text
            el.clear()
    return out


@dataclass(slots=True)
class _RawCell:
    row: int
    col: int
    t: str | None
    s: int
    has_f: bool
    f_text: str | None
    f_type: str | None
    f_si: str | None
    has_v: bool
    v_text: str | None
    has_is: bool


def _scan_sheet_xml(zf: zipfile.ZipFile, part: str, sheet: SheetData) -> list[_RawCell]:
    """Sparse streaming scan of one worksheet part."""
    raw: list[_RawCell] = []
    cur_row = 0
    cur_col = 0
    with zf.open(part) as fh:
        for event, el in iterparse(fh, events=("start", "end")):
            tag = _local(el.tag)
            if event == "start":
                if tag == "row":
                    r = el.get("r")
                    cur_row = int(r) if r else cur_row + 1
                    cur_col = 0
                    if _truthy(el.get("hidden")):
                        sheet.hidden_rows.add(cur_row)
                continue
            # --- end events ---
            if tag == "c":
                ref = el.get("r")
                if ref:
                    m = _CELL_REF_RE.match(ref.upper())
                    if m:
                        cur_row, cur_col = int(m.group(2)), col_index(m.group(1))
                    else:
                        cur_col += 1
                else:
                    cur_col += 1
                f_el = v_el = None
                has_is = False
                for child in el:
                    ct = _local(child.tag)
                    if ct == "f":
                        f_el = child
                    elif ct == "v":
                        v_el = child
                    elif ct == "is":
                        has_is = True
                if f_el is not None or v_el is not None or has_is:
                    s_attr = el.get("s")
                    raw.append(
                        _RawCell(
                            row=cur_row,
                            col=cur_col,
                            t=el.get("t"),
                            s=int(s_attr) if s_attr and s_attr.isdigit() else 0,
                            has_f=f_el is not None,
                            f_text=(f_el.text or None) if f_el is not None else None,
                            f_type=(f_el.get("t") or "normal") if f_el is not None else None,
                            f_si=f_el.get("si") if f_el is not None else None,
                            has_v=v_el is not None,
                            v_text=v_el.text if v_el is not None else None,
                            has_is=has_is,
                        )
                    )
                el.clear()
            elif tag == "row":
                el.clear()
            elif tag == "col":
                if _truthy(el.get("hidden")):
                    lo = int(el.get("min", "1"))
                    hi = min(int(el.get("max", str(lo))), 16384)
                    sheet.hidden_cols.update(range(lo, hi + 1))
            elif tag == "mergeCell":
                ref = el.get("ref")
                if ref:
                    r1, c1, r2, c2 = parse_range(ref)
                    sheet.merged_ranges.append(MergedRange(range_ref(r1, c1, r2, c2), r1, c1, r2, c2))
            elif tag == "autoFilter":
                sheet.autofilter_ref = el.get("ref")
            elif tag == "dimension":
                sheet.declared_dimension = el.get("ref")
    return raw


class _StyleResolver:
    """number_format / indent from a cell style id via openpyxl's style tables."""

    def __init__(self, ws: Any) -> None:
        self._ws = ws
        self._cache: dict[int, tuple[str, int]] = {}

    def resolve(self, style_id: int) -> tuple[str, int]:
        hit = self._cache.get(style_id)
        if hit is not None:
            return hit
        fmt, indent = "General", 0
        if self._ws is not None:
            try:
                from openpyxl.cell.read_only import ReadOnlyCell

                cell = ReadOnlyCell(self._ws, 1, 1, None, style_id=style_id)
                fmt = cell.number_format or "General"
                indent = int(cell.alignment.indent or 0)
            except Exception:  # pragma: no cover - malformed style table
                pass
        self._cache[style_id] = (fmt, indent)
        return fmt, indent


def _calamine_grid(cal_wb: Any, sheet_name: str) -> list[list[Any]]:
    return cal_wb.get_sheet_by_name(sheet_name).to_python(skip_empty_area=False)


def _openpyxl_grid(op_ws: Any) -> list[list[Any]]:
    """A1-anchored value grid from openpyxl read-only cells (placed by their own coordinates)."""
    op_ws.reset_dimensions()
    grid: list[list[Any]] = []
    for row in op_ws.iter_rows(min_row=1, min_col=1):
        for cell in row:
            r, c = getattr(cell, "row", None), getattr(cell, "column", None)
            if r is None or c is None or cell.value is None:
                continue
            while len(grid) < r:
                grid.append([])
            line = grid[r - 1]
            while len(line) < c:
                line.append(None)
            value = cell.value
            # openpyxl yields datetime for date-only formats; align with calamine's `date`.
            if isinstance(value, datetime) and value.time() == time(0) and not _has_time_tokens(cell.number_format):
                value = value.date()
            line[c - 1] = value
    return grid


_TIME_TOKEN_RE = re.compile(r"(?<![A-Za-z])(h|hh|s|ss|AM/PM)(?![A-Za-z])", re.I)


def _has_time_tokens(fmt: str | None) -> bool:
    if not fmt:
        return False
    stripped = re.sub(r'"[^"]*"|\[[^\]]*\]', "", fmt)
    return bool(_TIME_TOKEN_RE.search(stripped))


def _translate_shared(master_formula: str, origin: str, dest: str) -> str | None:
    try:
        from openpyxl.formula.translate import Translator

        return Translator(master_formula, origin=origin).translate_formula(dest)
    except Exception:
        return None


def _load_xlsx(p: Path, value_engine: ValueEngine = "auto") -> WorkbookData:
    try:
        zf = zipfile.ZipFile(p)
    except zipfile.BadZipFile as exc:
        raise EngineError(
            ErrorCode.UNSUPPORTED_FORMAT,
            f"{p.name} is not an OOXML zip package (encrypted, legacy .xls, or corrupt): {exc}",
        ) from exc

    with zf:
        names = zf.namelist()
        if "xl/workbook.xml" not in names:
            raise EngineError(ErrorCode.WORKBOOK_CORRUPT, f"{p.name} has no xl/workbook.xml part")
        entries = _workbook_sheets(zf)

        # Value engines.
        cal_wb = None
        if value_engine in ("auto", "calamine"):
            try:
                from python_calamine import CalamineWorkbook

                cal_wb = CalamineWorkbook.from_path(str(p))
            except Exception:
                cal_wb = None
        op_wb = None
        try:
            import openpyxl

            op_wb = openpyxl.load_workbook(p, read_only=True, data_only=True, keep_links=False)
        except Exception:
            op_wb = None

        engines_used: set[str] = set()
        sheets: list[SheetData] = []
        for idx, entry in enumerate(entries):
            sheet = SheetData(name=entry.name, index=idx, state=entry.state)
            if entry.part not in names:
                sheets.append(sheet)
                continue
            raw_cells = _scan_sheet_xml(zf, entry.part, sheet)
            comments = _comments_for_sheet(zf, entry.part)

            op_ws = None
            if op_wb is not None and entry.name in op_wb.sheetnames:
                op_ws = op_wb[entry.name]
            grid: list[list[Any]] | None = None
            if cal_wb is not None:
                try:
                    grid = _calamine_grid(cal_wb, entry.name)
                    engines_used.add("calamine")
                except Exception:
                    grid = None
            if grid is None and op_ws is not None and value_engine != "calamine":
                try:
                    grid = _openpyxl_grid(op_ws)
                    engines_used.add("openpyxl")
                except Exception:
                    grid = None
            if grid is None:
                raise EngineError(ErrorCode.WORKBOOK_CORRUPT, f"could not read cell values of sheet {entry.name!r}")

            styles = _StyleResolver(op_ws)
            shared_masters: dict[str, tuple[str, str]] = {}  # si -> (formula, origin coord)
            for rc in raw_cells:
                sheet.cells[(rc.row, rc.col)] = _build_cell(rc, grid, styles, shared_masters)
            # Comments on otherwise-empty cells still need a record.
            for (r, c), text in comments.items():
                rec = sheet.cells.get((r, c))
                if rec is None:
                    rec = CellRecord(row=r, col=c)
                    sheet.cells[(r, c)] = rec
                rec.comment = text
            sheets.append(sheet)

        if op_wb is not None:
            try:
                op_wb.close()
            except Exception:  # pragma: no cover
                pass
        if cal_wb is not None:
            try:
                cal_wb.close()
            except Exception:  # pragma: no cover
                pass

        engine = "calamine" if engines_used <= {"calamine"} else ("openpyxl" if engines_used == {"openpyxl"} else "mixed")
        return WorkbookData(path=p, format="xlsx", sheets=sheets, complex_objects=_complex_objects(names), value_engine=engine)


def _build_cell(
    rc: _RawCell,
    grid: list[list[Any]],
    styles: _StyleResolver,
    shared_masters: dict[str, tuple[str, str]],
) -> CellRecord:
    rec = CellRecord(row=rc.row, col=rc.col, t_attr=rc.t, has_v_tag=rc.has_v)
    rec.number_format, rec.indent = styles.resolve(rc.s)

    # Formula text (shared dependents are translated from their master).
    if rc.has_f:
        rec.formula_type = rc.f_type
        rec.shared_index = rc.f_si
        if rc.f_text:
            rec.formula = "=" + rc.f_text
            if rc.f_type == "shared" and rc.f_si is not None:
                shared_masters.setdefault(rc.f_si, (rec.formula, rec.coord))
        elif rc.f_type == "shared" and rc.f_si in shared_masters:
            master, origin = shared_masters[rc.f_si]
            rec.formula = _translate_shared(master, origin, rec.coord)

    # Exact formula/error classification from <f>/<v>/t.
    v_empty = not (rc.v_text or "")
    if rc.t == "e":
        rec.value = rc.v_text or "#N/A"
        rec.data_type = "error"
        rec.formula_state = "error" if rc.has_f else "none"
        return rec
    if rc.has_f:
        if not rc.has_v:
            rec.formula_state = "uncached"
        elif v_empty and rc.t == "str":
            rec.formula_state = "empty_string"
            rec.value = ""
            rec.data_type = "string"
            return rec
        elif v_empty and rc.t not in ("inlineStr",):
            rec.formula_state = "uncached"
        else:
            rec.formula_state = "cached"
        if rec.formula_state == "uncached":
            rec.value = None
            rec.data_type = "empty"
            return rec

    # Cached value via the value engine grid.
    value: Any = None
    if rc.row - 1 < len(grid):
        row = grid[rc.row - 1]
        if rc.col - 1 < len(row):
            value = row[rc.col - 1]
    if isinstance(value, str) and value == "":
        value = None
    if rc.t in ("s", "str", "inlineStr") and value is not None and not isinstance(value, str):
        value = str(value)
    value = _normalize_number(value)
    rec.value = value
    rec.data_type = classify_value(value)
    return rec
