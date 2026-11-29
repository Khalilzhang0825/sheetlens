"""``peek_region`` tool: bounded cell-level inspection capped at 40 rows."""

from __future__ import annotations

from ..contracts import (
    NOTICE_CAP_CLAMPED,
    PEEK_MAX_ROWS_CAP,
    GateTrapItem,
    PeekCell,
    PeekRegionData,
    PeekRegionParams,
    PeekRow,
    RegionHazards,
    RuntimeContext,
)
from ..coords import coord, parse_range, range_ref
from ..envelope import ok
from ..reader import to_jsonable
from ..registry import tool
from ..session import SessionContext


@tool("peek_region")
def peek_region(params: PeekRegionParams, ctx: SessionContext, runtime: RuntimeContext):
    wb = ctx.workbook()
    sheet = wb.sheet(params.sheet)
    r1, c1, r2, c2 = parse_range(params.range)
    requested_range = range_ref(r1, c1, r2, c2)

    notices: list[GateTrapItem] = []
    max_rows = params.max_rows
    if max_rows > PEEK_MAX_ROWS_CAP:
        max_rows = PEEK_MAX_ROWS_CAP
        notices.append(
            GateTrapItem(
                kind="notice",
                id=NOTICE_CAP_CLAMPED,
                severity="WARN",
                message=f"peek_region max_rows={params.max_rows} exceeded hard cap {PEEK_MAX_ROWS_CAP}; clamped to {PEEK_MAX_ROWS_CAP}",
                details={"requested": params.max_rows, "clamped": PEEK_MAX_ROWS_CAP},
            )
        )

    # Count hazards over the entire requested bounding box so hidden rows/errors beyond max_rows are still visible.
    hidden_row_count = 0
    formula_error_count = 0
    uncached_formula_count = 0
    for r in range(r1, r2 + 1):
        if sheet.is_row_hidden(r):
            hidden_row_count += 1
        for c in range(c1, c2 + 1):
            rec = sheet.cell(r, c)
            if rec is None:
                continue
            if rec.is_formula_error:
                formula_error_count += 1
            elif rec.is_uncached_formula:
                uncached_formula_count += 1

    rows: list[PeekRow] = []
    truncated = False
    for r in range(r1, r2 + 1):
        is_hidden_row = sheet.is_row_hidden(r)
        if not params.include_hidden and is_hidden_row:
            continue
        if len(rows) >= max_rows:
            truncated = True
            break

        cells: list[PeekCell] = []
        for c in range(c1, c2 + 1):
            rec = sheet.cell(r, c)
            anchor = sheet.merge_anchor(r, c)
            is_hidden_col = sheet.is_col_hidden(c)
            if rec is None and anchor is None and not is_hidden_col:
                continue

            hazard_tag = None
            if rec is not None and (rec.is_formula_error or rec.is_error):
                hazard_tag = "formula_error"
            elif rec is not None and rec.is_uncached_formula:
                hazard_tag = "uncached_formula"
            elif is_hidden_row or is_hidden_col:
                hazard_tag = "hidden"
            elif anchor is not None:
                hazard_tag = "merged"

            fmt = rec.number_format if (rec is not None and rec.number_format != "General") else None
            cells.append(
                PeekCell(
                    coord=coord(r, c),
                    value=to_jsonable(rec.value) if rec is not None else None,
                    data_type=rec.data_type if rec is not None else "empty",
                    formula=rec.formula if rec is not None else None,
                    number_format=fmt,
                    merge_anchor=anchor,
                    is_hidden_row=is_hidden_row,
                    is_hidden_col=is_hidden_col,
                    comment=rec.comment if rec is not None else None,
                    hazard_tag=hazard_tag,  # type: ignore[arg-type]
                )
            )
        rows.append(PeekRow(row=r, is_hidden=is_hidden_row, cells=cells))

    returned_range = range_ref(rows[0].row, c1, rows[-1].row, c2) if rows else requested_range
    return ok(
        PeekRegionData(
            sheet=sheet.name,
            requested_range=requested_range,
            range=returned_range,
            rows_returned=len(rows),
            truncated=truncated,
            rows=rows,
            hazards=RegionHazards(
                hidden_rows=hidden_row_count,
                formula_errors=formula_error_count,
                uncached_formulas=uncached_formula_count,
            ),
        ),
        gates_and_traps=notices,
    )
