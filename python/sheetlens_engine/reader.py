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
import os
import posixpath
import re
import tempfile
import zipfile
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from pathlib import Path
from typing import Any, Callable, Iterator, Literal
from xml.etree.ElementTree import iterparse, parse as xml_parse

import duckdb

from .contracts import CellDataType, ComplexObjects, ErrorCode, FormulaState
from .coords import col_index, coord, parse_range, range_ref
from .errors import EngineError

XLSX_SUFFIXES = {".xlsx", ".xlsm"}
CSV_SUFFIXES = {".csv"}
DEFAULT_MAX_UPLOAD_MB = 30.0
DEFAULT_FAST_PATH_ROW_THRESHOLD = 20_000
DEFAULT_FAST_PATH_BATCH_SIZE = 5_000
EXCEL_ERROR_TOKENS = frozenset({"#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#N/A", "#NUM!", "#NULL!"})

_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
_CELL_REF_RE = re.compile(r"^([A-Z]{1,3})(\d+)$")
_CSV_NUMBER_RE = re.compile(r"^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$")
_MAX_SAFE_INT = 2**53
ValueEngine = Literal["auto", "calamine", "openpyxl"]


def get_max_upload_mb(override: float | None = None) -> float:
    if override is not None:
        return float(override)
    raw = os.environ.get("SHEETLENS_MAX_UPLOAD_MB", "").strip()
    if raw:
        try:
            val = float(raw)
            if val > 0:
                return val
        except ValueError:
            return DEFAULT_MAX_UPLOAD_MB
    return DEFAULT_MAX_UPLOAD_MB


def get_fast_path_row_threshold(override: int | None = None) -> int:
    if override is not None:
        return max(1, int(override))
    raw = os.environ.get("SHEETLENS_FAST_PATH_ROW_THRESHOLD", "").strip()
    if raw:
        try:
            val = int(raw)
            if val >= 1:
                return val
        except ValueError:
            return DEFAULT_FAST_PATH_ROW_THRESHOLD
    return DEFAULT_FAST_PATH_ROW_THRESHOLD


def enforce_file_size_limit(path: Path, max_upload_mb: float | None = None) -> int:
    limit_mb = get_max_upload_mb(max_upload_mb)
    limit_bytes = int(limit_mb * 1024 * 1024)
    size = path.stat().st_size
    if size > limit_bytes:
        size_mb = size / (1024 * 1024)
        raise EngineError(
            ErrorCode.FILE_TOO_LARGE,
            f"file {path.name!r} ({size_mb:.2f} MB) exceeds per-file size limit of {limit_mb:g} MB",
            data={"size_bytes": size, "limit_bytes": limit_bytes, "limit_mb": limit_mb},
        )
    return size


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


def _quote_sql_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


class FastPathBacking:
    """DuckDB-backed storage for large flat sheets so millions of CellRecords are never materialized."""

    def __init__(
        self,
        *,
        db_or_conn: Any,
        staging_table: str,
        col_names: list[str],
        max_row: int,
        max_col: int,
        error_cells: list[CellRecord] | None = None,
    ) -> None:
        self._db_or_conn = db_or_conn
        self.staging_table = staging_table
        self.col_names = list(col_names)
        self.max_row = max_row
        self.max_col = max_col
        self.error_cells: list[CellRecord] = list(error_cells or [])

    def _fetchall(self, sql: str, params: list[Any] | None = None) -> list[tuple]:
        if hasattr(self._db_or_conn, "fetchall"):
            return self._db_or_conn.fetchall(sql, params)
        return (
            self._db_or_conn.execute(sql, params).fetchall()
            if params is not None
            else self._db_or_conn.execute(sql).fetchall()
        )

    @staticmethod
    def parse_raw_cell(row: int, col: int, raw: Any) -> CellRecord | None:
        if raw is None or raw == "":
            return None
        text = str(raw)
        stripped = text.strip()
        if stripped in EXCEL_ERROR_TOKENS:
            return CellRecord(row=row, col=col, value=stripped, data_type="error", formula_state="error")
        val = _csv_value(text)
        return CellRecord(row=row, col=col, value=val, data_type=classify_value(val))

    def fetch_page(
        self,
        start_row: int,
        end_row: int,
        *,
        min_col: int = 1,
        max_col: int | None = None,
        limit: int | None = None,
        exclude_rows: set[int] | frozenset[int] = frozenset(),
    ) -> tuple[list[tuple[int, list[CellRecord]]], bool]:
        if self.max_row == 0 or self.max_col == 0 or start_row > end_row:
            return [], False
        lo_col = max(1, min_col)
        hi_col = min(self.max_col, max_col if max_col is not None else self.max_col)
        if lo_col > hi_col:
            return [], False

        selected_cols = self.col_names[lo_col - 1 : hi_col]
        cols_sql = ", ".join(_quote_sql_ident(c) for c in selected_cols)
        where_parts = ["__row_num BETWEEN ? AND ?"]
        params: list[Any] = [start_row, end_row]
        if exclude_rows:
            in_range = sorted(r for r in exclude_rows if start_row <= r <= end_row)
            if in_range:
                placeholders = ", ".join("?" for _ in in_range)
                where_parts.append(f"__row_num NOT IN ({placeholders})")
                params.extend(in_range)

        sql = f"SELECT __row_num, {cols_sql} FROM {_quote_sql_ident(self.staging_table)} WHERE {' AND '.join(where_parts)} ORDER BY __row_num"
        if limit is not None:
            sql += " LIMIT ?"
            params.append(limit + 1)

        raw_rows = self._fetchall(sql, params)
        truncated = False
        if limit is not None and len(raw_rows) > limit:
            truncated = True
            raw_rows = raw_rows[:limit]

        out: list[tuple[int, list[CellRecord]]] = []
        for rtuple in raw_rows:
            rnum = int(rtuple[0])
            recs: list[CellRecord] = []
            for idx, val in enumerate(rtuple[1:]):
                rec = self.parse_raw_cell(rnum, lo_col + idx, val)
                if rec is not None:
                    recs.append(rec)
            out.append((rnum, recs))
        return out, truncated

    def iter_batches(
        self,
        start_row: int,
        end_row: int,
        *,
        min_col: int = 1,
        max_col: int | None = None,
        batch_size: int = DEFAULT_FAST_PATH_BATCH_SIZE,
        exclude_rows: set[int] | frozenset[int] = frozenset(),
    ) -> Iterator[list[tuple[int, list[Any]]]]:
        if self.max_row == 0 or self.max_col == 0 or start_row > end_row:
            return
        lo_col = max(1, min_col)
        hi_col = min(self.max_col, max_col if max_col is not None else self.max_col)
        if lo_col > hi_col:
            return
        selected_cols = self.col_names[lo_col - 1 : hi_col]
        cols_sql = ", ".join(_quote_sql_ident(c) for c in selected_cols)
        offset = 0
        while True:
            sql = (
                f"SELECT __row_num, {cols_sql} FROM {_quote_sql_ident(self.staging_table)} "
                f"WHERE __row_num BETWEEN ? AND ? ORDER BY __row_num LIMIT ? OFFSET ?"
            )
            raw_rows = self._fetchall(sql, [start_row, end_row, batch_size, offset])
            if not raw_rows:
                break
            batch: list[tuple[int, list[Any]]] = []
            for rtuple in raw_rows:
                rnum = int(rtuple[0])
                if rnum in exclude_rows:
                    continue
                vals = [
                    None if (v is None or v == "") else _csv_value(str(v))
                    for v in rtuple[1:]
                ]
                batch.append((rnum, vals))
            if batch:
                yield batch
            if len(raw_rows) < batch_size:
                break
            offset += batch_size

    def search(
        self,
        *,
        query: str,
        mode: str = "substring",
        limit: int = 30,
    ) -> tuple[int, list[dict[str, Any]]]:
        if self.max_row == 0 or self.max_col == 0:
            return 0, []
        if mode == "regex":
            pattern = re.compile(query)
            predicates = [f"regexp_matches(coalesce({_quote_sql_ident(c)}, ''), ?)" for c in self.col_names]
            params = [query] * len(self.col_names)
            match_fn = lambda text: pattern.search(text) is not None
        else:
            needle = query.lower()
            predicates = [f"contains(lower(coalesce({_quote_sql_ident(c)}, '')), ?)" for c in self.col_names]
            params = [needle] * len(self.col_names)
            match_fn = lambda text: needle in text.lower()

        cols_sql = ", ".join(_quote_sql_ident(c) for c in self.col_names)
        sql = (
            f"SELECT __row_num, {cols_sql} FROM {_quote_sql_ident(self.staging_table)} "
            f"WHERE {' OR '.join(predicates)} ORDER BY __row_num"
        )
        matched_rows = self._fetchall(sql, params)
        total_matches = 0
        hits: list[dict[str, Any]] = []
        for rtuple in matched_rows:
            rnum = int(rtuple[0])
            row_vals = rtuple[1:]
            preview_parts = [str(v) for v in row_vals if v is not None and v != ""]
            preview = " | ".join(preview_parts)
            if len(preview) > 140:
                preview = preview[:137] + "..."
            for col_idx, raw_val in enumerate(row_vals, start=1):
                if raw_val is None or raw_val == "":
                    continue
                text = str(raw_val)
                if match_fn(text):
                    total_matches += 1
                    if len(hits) < limit:
                        rec = self.parse_raw_cell(rnum, col_idx, raw_val)
                        hits.append(
                            {
                                "row": rnum,
                                "col": col_idx,
                                "cell": coord(rnum, col_idx),
                                "value": to_jsonable(rec.value) if rec is not None else None,
                                "row_preview": preview,
                            }
                        )
        return total_matches, hits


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
    fast_path: FastPathBacking | None = None

    @property
    def is_fast_path(self) -> bool:
        return self.fast_path is not None

    # -- geometry ---------------------------------------------------------
    @property
    def bounds(self) -> tuple[int, int, int, int] | None:
        """(min_row, min_col, max_row, max_col) over content cells and merges."""
        if self.fast_path is not None:
            if self.fast_path.max_row <= 0 or self.fast_path.max_col <= 0:
                return None
            return 1, 1, self.fast_path.max_row, self.fast_path.max_col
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
        if self.fast_path is not None:
            return list(self.fast_path.error_cells)
        return [c for c in self.iter_cells() if c.formula_state == "error"]

    @property
    def uncached_formula_cells(self) -> list[CellRecord]:
        if self.fast_path is not None:
            return []
        return [c for c in self.iter_cells() if c.formula_state == "uncached"]


@dataclass(slots=True)
class WorkbookData:
    path: Path
    format: str  # "xlsx" | "csv"
    sheets: list[SheetData]
    complex_objects: ComplexObjects = field(default_factory=ComplexObjects)
    value_engine: str = "calamine"  # calamine | openpyxl | csv
    _owned_conns: list[Any] = field(default_factory=list, repr=False)

    @property
    def name(self) -> str:
        return self.path.name

    @property
    def fast_path(self) -> bool:
        return any(s.is_fast_path for s in self.sheets)

    def close(self) -> None:
        for conn in self._owned_conns:
            conn.close()
        self._owned_conns.clear()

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


def load_workbook(
    path: str | Path,
    *,
    value_engine: ValueEngine = "auto",
    db: Any | None = None,
    db_factory: Callable[[], Any] | None = None,
    workbook_id: str = "wb_01",
    max_upload_mb: float | None = None,
    fast_path_row_threshold: int | None = None,
) -> WorkbookData:
    """Load ``.xlsx``/``.xlsm``/``.csv`` into a :class:`WorkbookData`.

    ``value_engine``: ``"auto"`` (calamine, openpyxl fallback per sheet),
    ``"calamine"`` (no fallback) or ``"openpyxl"`` (force the fallback engine).
    """
    p = Path(path)
    if not p.exists():
        raise EngineError(ErrorCode.WORKBOOK_NOT_FOUND, f"workbook not found: {p}")
    enforce_file_size_limit(p, max_upload_mb=max_upload_mb)
    row_threshold = get_fast_path_row_threshold(fast_path_row_threshold)
    suffix = p.suffix.lower()
    if suffix in CSV_SUFFIXES:
        return _load_csv(
            p,
            db=db,
            db_factory=db_factory,
            workbook_id=workbook_id,
            row_threshold=row_threshold,
        )
    if suffix in XLSX_SUFFIXES:
        return _load_xlsx(
            p,
            value_engine,
            db=db,
            db_factory=db_factory,
            workbook_id=workbook_id,
            row_threshold=row_threshold,
        )
    raise EngineError(
        ErrorCode.UNSUPPORTED_FORMAT,
        f"unsupported workbook format {suffix!r}; v1 supports .xlsx/.xlsm and .csv",
    )


# ---------------------------------------------------------------------------
# Fast-path DuckDB helpers
# ---------------------------------------------------------------------------


def _safe_fp_table_name(workbook_id: str, sheet_idx: int) -> str:
    safe_wb = re.sub(r"[^A-Za-z0-9_]", "_", workbook_id)
    return f"_sl_fp_{safe_wb}_{sheet_idx}"


def _resolve_fast_path_db(
    db: Any | None,
    db_factory: Callable[[], Any] | None,
    owned_conns: list[Any],
) -> Any:
    if db is not None:
        return db
    if db_factory is not None:
        return db_factory()
    if not owned_conns:
        conn = duckdb.connect(":memory:")
        conn.execute("SET memory_limit = '1GB'")
        owned_conns.append(conn)
    return owned_conns[0]


def _db_exec(db_or_conn: Any, sql: str, params: list[Any] | None = None) -> Any:
    if hasattr(db_or_conn, "execute"):
        return db_or_conn.execute(sql, params) if params is not None else db_or_conn.execute(sql)
    raise EngineError(ErrorCode.INTERNAL_ERROR, "invalid DuckDB target for fast-path")


def _db_fetchall(db_or_conn: Any, sql: str, params: list[Any] | None = None) -> list[tuple]:
    if hasattr(db_or_conn, "fetchall"):
        return db_or_conn.fetchall(sql, params)
    return _db_exec(db_or_conn, sql, params).fetchall()


def _scan_staging_error_tokens(db_or_conn: Any, table_name: str, col_names: list[str]) -> list[CellRecord]:
    """Scan a fast-path DuckDB staging table for Excel formula error tokens (#REF!, #DIV/0!, etc.)."""
    if not col_names:
        return []
    tokens_sql = ", ".join(f"'{tok}'" for tok in sorted(EXCEL_ERROR_TOKENS))
    predicates = [f"trim(coalesce({_quote_sql_ident(c)}, '')) IN ({tokens_sql})" for c in col_names]
    cols_sql = ", ".join(_quote_sql_ident(c) for c in col_names)
    sql = (
        f"SELECT __row_num, {cols_sql} FROM {_quote_sql_ident(table_name)} "
        f"WHERE {' OR '.join(predicates)} ORDER BY __row_num"
    )
    rows = _db_fetchall(db_or_conn, sql)
    errors: list[CellRecord] = []
    for rtuple in rows:
        rnum = int(rtuple[0])
        for c_idx, val in enumerate(rtuple[1:], start=1):
            if val is None:
                continue
            tok = str(val).strip()
            if tok in EXCEL_ERROR_TOKENS:
                errors.append(
                    CellRecord(row=rnum, col=c_idx, value=tok, data_type="error", formula_state="error")
                )
    return errors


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


def _count_csv_lines_fast(p: Path) -> int:
    count = 0
    saw_bytes = False
    ends_with_nl = False
    with p.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            saw_bytes = True
            count += chunk.count(b"\n")
            ends_with_nl = chunk.endswith(b"\n")
    if saw_bytes and not ends_with_nl:
        count += 1
    return count


def _probe_csv_utf8(p: Path) -> bool:
    with p.open("rb") as fh:
        sample = fh.read(65536)
    try:
        sample.decode("utf-8-sig")
        return True
    except UnicodeDecodeError:
        return False


def _load_csv_fast_path(
    p: Path,
    *,
    db: Any | None,
    db_factory: Callable[[], Any] | None,
    workbook_id: str,
) -> WorkbookData:
    owned_conns: list[Any] = []
    target_db = _resolve_fast_path_db(db, db_factory, owned_conns)
    staging_table = _safe_fp_table_name(workbook_id, 0)

    tmp_utf8_path: Path | None = None
    src_path = p
    try:
        if not _probe_csv_utf8(p):
            fd, tmp_name = tempfile.mkstemp(prefix="sl_csv_", suffix=".csv")
            os.close(fd)
            tmp_utf8_path = Path(tmp_name)
            with p.open("r", encoding="gb18030", errors="replace") as fin, tmp_utf8_path.open(
                "w", encoding="utf-8", newline=""
            ) as fout:
                for line in fin:
                    fout.write(line)
            src_path = tmp_utf8_path

        _db_exec(
            target_db,
            f"CREATE OR REPLACE TABLE {_quote_sql_ident(staging_table)} AS "
            "SELECT CAST(row_number() OVER () AS INTEGER) AS __row_num, * "
            "FROM read_csv(?, header=false, all_varchar=true, auto_detect=true, strict_mode=false, null_padding=true)",
            [str(src_path)],
        )
    finally:
        if tmp_utf8_path is not None and tmp_utf8_path.exists():
            tmp_utf8_path.unlink()

    desc = _db_fetchall(
        target_db,
        "SELECT column_name FROM information_schema.columns "
        "WHERE table_schema = 'main' AND table_name = ? ORDER BY ordinal_position",
        [staging_table],
    )
    col_names = [r[0] for r in desc if r[0] != "__row_num"]
    max_row = int(_db_fetchall(target_db, f"SELECT count(*) FROM {_quote_sql_ident(staging_table)}")[0][0])
    error_cells = _scan_staging_error_tokens(target_db, staging_table, col_names)
    backing = FastPathBacking(
        db_or_conn=target_db,
        staging_table=staging_table,
        col_names=col_names,
        max_row=max_row,
        max_col=len(col_names),
        error_cells=error_cells,
    )
    sheet = SheetData(name=p.stem, index=0, fast_path=backing)
    return WorkbookData(
        path=p,
        format="csv",
        sheets=[sheet],
        value_engine="duckdb_csv",
        _owned_conns=owned_conns,
    )


def _load_csv(
    p: Path,
    *,
    db: Any | None = None,
    db_factory: Callable[[], Any] | None = None,
    workbook_id: str = "wb_01",
    row_threshold: int = DEFAULT_FAST_PATH_ROW_THRESHOLD,
) -> WorkbookData:
    if _count_csv_lines_fast(p) > row_threshold:
        return _load_csv_fast_path(p, db=db, db_factory=db_factory, workbook_id=workbook_id)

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


@dataclass(slots=True)
class _SheetPrescan:
    max_row: int = 0
    max_col: int = 0
    has_merges: bool = False
    has_formulas: bool = False
    hidden_rows: set[int] = field(default_factory=set)
    hidden_cols: set[int] = field(default_factory=set)
    autofilter_ref: str | None = None
    declared_dimension: str | None = None
    error_cells: list[CellRecord] = field(default_factory=list)


def _prescan_sheet_xml(zf: zipfile.ZipFile, part: str) -> _SheetPrescan:
    """O(1)-memory streaming XML pre-scan to check row count, <mergeCells>, <f>, and t='e' error cells."""
    info = _SheetPrescan()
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
                    if cur_row > info.max_row:
                        info.max_row = cur_row
                    if _truthy(el.get("hidden")):
                        info.hidden_rows.add(cur_row)
                continue
            if tag == "f":
                info.has_formulas = True
                el.clear()
            elif tag == "c":
                ref = el.get("r")
                if ref:
                    m = _CELL_REF_RE.match(ref.upper())
                    if m:
                        cur_row, cur_col = int(m.group(2)), col_index(m.group(1))
                    else:
                        cur_col += 1
                else:
                    cur_col += 1
                if cur_row > info.max_row:
                    info.max_row = cur_row
                if cur_col > info.max_col:
                    info.max_col = cur_col
                if el.get("t") == "e":
                    v_text = None
                    for child in el:
                        if _local(child.tag) == "v":
                            v_text = child.text
                            break
                    info.error_cells.append(
                        CellRecord(
                            row=cur_row,
                            col=cur_col,
                            value=(v_text or "#N/A").strip(),
                            data_type="error",
                            formula_state="error",
                        )
                    )
                el.clear()
            elif tag == "row":
                el.clear()
            elif tag == "col":
                if _truthy(el.get("hidden")):
                    lo = int(el.get("min", "1"))
                    hi = min(int(el.get("max", str(lo))), 16384)
                    info.hidden_cols.update(range(lo, hi + 1))
                el.clear()
            elif tag == "mergeCell":
                info.has_merges = True
                el.clear()
            elif tag == "autoFilter":
                info.autofilter_ref = el.get("ref")
                el.clear()
            elif tag == "dimension":
                info.declared_dimension = el.get("ref")
                el.clear()
    return info


def _format_fast_path_val(v: Any) -> str:
    if v is None or v == "":
        return ""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, float):
        nv = _normalize_number(v)
        return str(nv) if math.isfinite(v) else ""
    if isinstance(v, (datetime, date, time)):
        return v.isoformat()
    if isinstance(v, timedelta):
        return f"PT{v.total_seconds():g}S"
    return str(v)


def _iter_xlsx_rows_streaming(
    cal_wb: Any,
    op_ws: Any,
    sheet_name: str,
    value_engine: ValueEngine,
) -> tuple[Iterator[tuple[int, list[Any]]], str]:
    if cal_wb is not None and value_engine in ("auto", "calamine"):
        try:
            cal_sh = cal_wb.get_sheet_by_name(sheet_name)
            col_offset = int(cal_sh.start[1]) if cal_sh.start else 0

            def _cal_gen() -> Iterator[tuple[int, list[Any]]]:
                prefix = [None] * col_offset if col_offset > 0 else []
                for idx, raw_row in enumerate(cal_sh.iter_rows(), start=1):
                    row_list = prefix + list(raw_row) if prefix else list(raw_row)
                    yield idx, row_list

            return _cal_gen(), "calamine"
        except Exception:
            if value_engine == "calamine":
                raise

    if op_ws is not None and value_engine != "calamine":
        op_ws.reset_dimensions()

        def _op_gen() -> Iterator[tuple[int, list[Any]]]:
            for idx, raw_row in enumerate(op_ws.iter_rows(min_row=1, min_col=1, values_only=True), start=1):
                yield idx, list(raw_row)

        return _op_gen(), "openpyxl"

    raise EngineError(ErrorCode.WORKBOOK_CORRUPT, f"could not stream cell values of sheet {sheet_name!r}")


def _flush_fast_path_batch(
    target_db: Any,
    staging_table: str,
    col_names: list[str],
    batch: list[list[Any]],
) -> None:
    if not batch:
        return
    cols_spec = ", ".join(
        ["'__row_num': 'INTEGER'"] + [f"'{c}': 'VARCHAR'" for c in col_names]
    )
    fd, tmp_name = tempfile.mkstemp(prefix="sl_fp_batch_", suffix=".csv")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with tmp_path.open("w", encoding="utf-8", newline="") as fh:
            writer = csv.writer(fh)
            writer.writerows(batch)
        _db_exec(
            target_db,
            f"INSERT INTO {_quote_sql_ident(staging_table)} "
            f"SELECT * FROM read_csv(?, header=false, columns={{{cols_spec}}}, nullstr='', strict_mode=false)",
            [str(tmp_path)],
        )
    finally:
        if tmp_path.exists():
            tmp_path.unlink()


def _load_xlsx_sheet_fast_path(
    *,
    entry: _SheetEntry,
    idx: int,
    prescan: _SheetPrescan,
    cal_wb: Any,
    op_ws: Any,
    value_engine: ValueEngine,
    target_db: Any,
    workbook_id: str,
    batch_size: int = DEFAULT_FAST_PATH_BATCH_SIZE,
) -> tuple[SheetData, str]:
    max_col = max(1, prescan.max_col)
    col_names = [f"c{i}" for i in range(1, max_col + 1)]
    staging_table = _safe_fp_table_name(workbook_id, idx)
    cols_ddl = ", ".join(
        ["__row_num INTEGER"] + [f"{_quote_sql_ident(c)} VARCHAR" for c in col_names]
    )
    _db_exec(target_db, f"CREATE OR REPLACE TABLE {_quote_sql_ident(staging_table)} ({cols_ddl})")

    row_iter, engine_used = _iter_xlsx_rows_streaming(cal_wb, op_ws, entry.name, value_engine)
    batch: list[list[Any]] = []
    error_by_pos: dict[tuple[int, int], CellRecord] = {(e.row, e.col): e for e in prescan.error_cells}
    actual_max_row = 0

    for row_num, raw_vals in row_iter:
        padded: list[str] = []
        non_empty = False
        for c_idx in range(1, max_col + 1):
            raw_v = raw_vals[c_idx - 1] if c_idx - 1 < len(raw_vals) else None
            formatted = _format_fast_path_val(raw_v)
            if formatted == "" and (row_num, c_idx) in error_by_pos:
                formatted = str(error_by_pos[(row_num, c_idx)].value or "#N/A")
            if formatted != "":
                non_empty = True
                stripped = formatted.strip()
                if stripped in EXCEL_ERROR_TOKENS and (row_num, c_idx) not in error_by_pos:
                    error_by_pos[(row_num, c_idx)] = CellRecord(
                        row=row_num, col=c_idx, value=stripped, data_type="error", formula_state="error"
                    )
            padded.append(formatted)
        if not non_empty and row_num > prescan.max_row:
            continue
        actual_max_row = row_num
        batch.append([row_num, *padded])
        if len(batch) >= batch_size:
            _flush_fast_path_batch(target_db, staging_table, col_names, batch)
            batch.clear()

    if batch:
        _flush_fast_path_batch(target_db, staging_table, col_names, batch)
        batch.clear()

    error_cells = [error_by_pos[k] for k in sorted(error_by_pos)]
    backing = FastPathBacking(
        db_or_conn=target_db,
        staging_table=staging_table,
        col_names=col_names,
        max_row=max(actual_max_row, prescan.max_row),
        max_col=max_col,
        error_cells=error_cells,
    )
    sheet = SheetData(
        name=entry.name,
        index=idx,
        state=entry.state,
        hidden_rows=set(prescan.hidden_rows),
        hidden_cols=set(prescan.hidden_cols),
        autofilter_ref=prescan.autofilter_ref,
        declared_dimension=prescan.declared_dimension,
        fast_path=backing,
    )
    return sheet, engine_used


def _load_xlsx(
    p: Path,
    value_engine: ValueEngine = "auto",
    *,
    db: Any | None = None,
    db_factory: Callable[[], Any] | None = None,
    workbook_id: str = "wb_01",
    row_threshold: int = DEFAULT_FAST_PATH_ROW_THRESHOLD,
) -> WorkbookData:
    try:
        zf = zipfile.ZipFile(p)
    except zipfile.BadZipFile as exc:
        raise EngineError(
            ErrorCode.UNSUPPORTED_FORMAT,
            f"{p.name} is not an OOXML zip package (encrypted, legacy .xls, or corrupt): {exc}",
        ) from exc

    owned_conns: list[Any] = []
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
            if entry.part not in names:
                sheets.append(SheetData(name=entry.name, index=idx, state=entry.state))
                continue

            # Lightweight streaming XML pre-scan checks row count, empty <mergeCells>, and <f> presence.
            prescan = _prescan_sheet_xml(zf, entry.part)
            op_ws = op_wb[entry.name] if (op_wb is not None and entry.name in op_wb.sheetnames) else None

            if (not prescan.has_merges) and (not prescan.has_formulas) and prescan.max_row > row_threshold:
                target_db = _resolve_fast_path_db(db, db_factory, owned_conns)
                fp_sheet, eng = _load_xlsx_sheet_fast_path(
                    entry=entry,
                    idx=idx,
                    prescan=prescan,
                    cal_wb=cal_wb,
                    op_ws=op_ws,
                    value_engine=value_engine,
                    target_db=target_db,
                    workbook_id=workbook_id,
                )
                engines_used.add(eng)
                sheets.append(fp_sheet)
                continue

            sheet = SheetData(name=entry.name, index=idx, state=entry.state)
            raw_cells = _scan_sheet_xml(zf, entry.part, sheet)
            comments = _comments_for_sheet(zf, entry.part)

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
            op_wb.close()
        if cal_wb is not None:
            cal_wb.close()

        engine = "calamine" if engines_used <= {"calamine"} else ("openpyxl" if engines_used == {"openpyxl"} else "mixed")
        return WorkbookData(
            path=p,
            format="xlsx",
            sheets=sheets,
            complex_objects=_complex_objects(names),
            value_engine=engine,
            _owned_conns=owned_conns,
        )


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
