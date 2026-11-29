"""``export_deliverable`` tool: non-destructive file deliverables & format dispatcher."""

from __future__ import annotations

from ..contracts import ExportDeliverableParams, RuntimeContext
from ..deliverables import export_deliverable_impl
from ..registry import tool
from ..session import SessionContext


@tool("export_deliverable")
def export_deliverable(params: ExportDeliverableParams, ctx: SessionContext, runtime: RuntimeContext):
    return export_deliverable_impl(params, ctx, runtime)
