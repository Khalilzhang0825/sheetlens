"""``inspect_workbook`` tool: compact multi-region Sheet Map before any computation."""

from __future__ import annotations

from ..contracts import (
    InspectWorkbookData,
    InspectWorkbookParams,
    RuntimeContext,
    WorkbookFormat,
)
from ..discovery import discover_sheet
from ..envelope import ok
from ..registry import tool
from ..session import SessionContext


@tool("inspect_workbook")
def inspect_workbook(params: InspectWorkbookParams, ctx: SessionContext, runtime: RuntimeContext):
    wb_id = ctx.resolve_workbook_id(params.workbook_id)
    wb = ctx.workbook(wb_id)
    entry = ctx.workbook_entry(wb_id)
    if params.sheets is not None:
        selected = [wb.sheet(name) for name in params.sheets]
    else:
        selected = wb.sheets

    sheet_maps = [discover_sheet(s) for s in selected]
    fmt: WorkbookFormat = "csv" if wb.format == "csv" else "xlsx"
    overview = ctx.workbooks_overview() if ctx.has_multiple_workbooks() else None
    return ok(
        InspectWorkbookData(
            workbook_id=wb_id,
            format=fmt,
            workbook_name=entry.filename,
            has_complex_objects=wb.complex_objects,
            fast_path=wb.fast_path,
            sheets=sheet_maps,
            workbooks=overview,
        )
    )
