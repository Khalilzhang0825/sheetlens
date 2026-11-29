"""A1 coordinate helpers (thin wrappers over ``openpyxl.utils``)."""

from __future__ import annotations

import re

from openpyxl.utils.cell import column_index_from_string, get_column_letter

from .contracts import ErrorCode
from .errors import EngineError

_CELL_RE = re.compile(r"^\$?([A-Za-z]{1,3})\$?(\d+)$")


def col_letter(col: int) -> str:
    return get_column_letter(col)


def col_index(letters: str) -> int:
    return column_index_from_string(letters.upper())


def coord(row: int, col: int) -> str:
    return f"{get_column_letter(col)}{row}"


def parse_cell(ref: str) -> tuple[int, int]:
    """``"B7"`` -> ``(7, 2)`` (row, col)."""
    m = _CELL_RE.match(ref.strip())
    if not m:
        raise EngineError(ErrorCode.INVALID_RANGE, f"invalid cell reference: {ref!r}")
    return int(m.group(2)), col_index(m.group(1))


def parse_range(ref: str) -> tuple[int, int, int, int]:
    """``"A1:C5"`` -> ``(min_row, min_col, max_row, max_col)``; a single cell is a 1x1 range."""
    ref = ref.strip()
    if "!" in ref:
        ref = ref.rsplit("!", 1)[1]
    parts = ref.split(":")
    if len(parts) == 1:
        r, c = parse_cell(parts[0])
        return r, c, r, c
    if len(parts) != 2:
        raise EngineError(ErrorCode.INVALID_RANGE, f"invalid range: {ref!r}")
    r1, c1 = parse_cell(parts[0])
    r2, c2 = parse_cell(parts[1])
    return min(r1, r2), min(c1, c2), max(r1, r2), max(c1, c2)


def range_ref(min_row: int, min_col: int, max_row: int, max_col: int) -> str:
    return f"{coord(min_row, min_col)}:{coord(max_row, max_col)}"
