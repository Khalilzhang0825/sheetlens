"""Internal ``_viewport_slice`` RPC: paginated source rows + summary/hidden flags for the Web viewport."""

from __future__ import annotations

from ..contracts import (
    NOTICE_CAP_CLAMPED,
    VIEWPORT_MAX_PAGE_ROWS,
    GateTrapItem,
    RuntimeContext,
    ViewportCell,
    ViewportRow,
    ViewportSliceData,
    ViewportSliceParams,
)
from ..discovery import row_summary_map
from ..envelope import ok
from ..reader import to_jsonable
from ..registry import tool
from ..session import SessionContext


@tool("_viewport_slice")
def viewport_slice(params: ViewportSliceParams, ctx: SessionContext, runtime: RuntimeContext):
    wb = ctx.workbook()
    sheet = wb.sheet(params.sheet)
    total_rows = sheet.max_row

    notices: list[GateTrapItem] = []
    requested_span = params.end_row - params.start_row + 1
    end_row = params.end_row
    if requested_span > VIEWPORT_MAX_PAGE_ROWS:
        end_row = params.start_row + VIEWPORT_MAX_PAGE_ROWS - 1
        notices.append(
            GateTrapItem(
                kind="notice",
                id=NOTICE_CAP_CLAMPED,
                severity="WARN",
                message=f"_viewport_slice span={requested_span} exceeded hard cap {VIEWPORT_MAX_PAGE_ROWS}; clamped to {VIEWPORT_MAX_PAGE_ROWS} rows",
                details={"requested": requested_span, "clamped": VIEWPORT_MAX_PAGE_ROWS},
            )
        )

    actual_end = min(end_row, total_rows)
    summary_map = row_summary_map(sheet)

    rows: list[ViewportRow] = []
    if total_rows > 0 and params.start_row <= actual_end:
        for r in range(params.start_row, actual_end + 1):
            cells = [
                ViewportCell(
                    col=c.col,
                    coord=c.coord,
                    value=to_jsonable(c.value),
                    data_type=c.data_type,
                )
                for c in sheet.iter_row(r)
            ]
            rows.append(
                ViewportRow(
                    row=r,
                    is_hidden=sheet.is_row_hidden(r),
                    summary_tag=summary_map.get(r),
                    cells=cells,
                )
            )

    reported_end = rows[-1].row if rows else 0
    has_more = bool(rows) and reported_end < total_rows
    return ok(
        ViewportSliceData(
            sheet=sheet.name,
            start_row=params.start_row,
            end_row=reported_end,
            total_rows=total_rows,
            has_more=has_more,
            rows=rows,
        ),
        gates_and_traps=notices,
    )
