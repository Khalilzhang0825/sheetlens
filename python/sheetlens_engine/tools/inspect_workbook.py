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
    wb = ctx.workbook()
    if params.sheets is not None:
        selected = [wb.sheet(name) for name in params.sheets]
    else:
        selected = wb.sheets

    sheet_maps = [discover_sheet(s) for s in selected]
    fmt: WorkbookFormat = "csv" if wb.format == "csv" else "xlsx"
    return ok(
        InspectWorkbookData(
            format=fmt,
            workbook_name=wb.name,
            has_complex_objects=wb.complex_objects,
            sheets=sheet_maps,
        )
    )
