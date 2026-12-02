"""Internal RPCs for Ticket 04: ``_reconcile_tables`` and ``_workbook_diff``."""

from __future__ import annotations

from ..contracts import (
    ReconcileTablesParams,
    ReconciliationSummaryData,
    RuntimeContext,
    WorkbookDiffParams,
    WorkbookDiffStub,
    WorkbookEntryInfo,
)
from ..envelope import ok
from ..reconciliation import reconcile_canonical_tables
from ..registry import tool
from ..session import SessionContext
from ..workbook_diff import (
    build_workbook_diff,
    load_workbook_diff_sidecar,
    resolve_deliverable_for_diff,
    save_workbook_diff_sidecar,
)
from .transform_workbook import register_workbook_diff_builder

# Wire business-grade Workbook Diff into transform_workbook automatically.
register_workbook_diff_builder(build_workbook_diff)


@tool("_reconcile_tables", params_model=ReconcileTablesParams, data_model=ReconciliationSummaryData)
def reconcile_tables_rpc(
    params: ReconcileTablesParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
):
    """Compute a structured 4-bucket Reconciliation Summary between two Canonical Tables."""
    summary = reconcile_canonical_tables(
        ctx.db,
        left_table=params.left_table,
        right_table=params.right_table,
        left_key=params.left_key,
        right_key=params.right_key,
        left_value=params.left_value,
        right_value=params.right_value,
        tolerance=params.tolerance,
        max_samples=params.max_samples,
        allowed_tables=runtime.allowed_tables,
    )
    return ok(summary.model_dump(mode="json"))


@tool("_workbook_diff", params_model=WorkbookDiffParams, data_model=WorkbookDiffStub)
def workbook_diff_rpc(
    params: WorkbookDiffParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
):
    """Load persisted ``<deliverable>.diff.json`` or compute a fresh business-grade Workbook Diff."""
    deliverable_path = resolve_deliverable_for_diff(ctx, params.filename)

    if not params.recompute and params.reconciliation is None:
        cached = load_workbook_diff_sidecar(deliverable_path)
        if cached is not None and cached.status == "computed":
            return ok(cached.model_dump(mode="json"))

    recon_summary: ReconciliationSummaryData | None = None
    if params.reconciliation is not None:
        r = params.reconciliation
        recon_summary = reconcile_canonical_tables(
            ctx.db,
            left_table=r.left_table,
            right_table=r.right_table,
            left_key=r.left_key,
            right_key=r.right_key,
            left_value=r.left_value,
            right_value=r.right_value,
            tolerance=r.tolerance,
            max_samples=r.max_samples,
            allowed_tables=runtime.allowed_tables,
        )

    base_entry: WorkbookEntryInfo | None = None
    wb_ids = ctx.workbook_ids()
    target_base_id = params.base_workbook_id or (wb_ids[0] if wb_ids else None)
    if target_base_id and target_base_id in wb_ids:
        base_entry = ctx.workbook_entry(target_base_id)

    source_ids = list(params.source_workbook_ids) if params.source_workbook_ids is not None else list(wb_ids)
    diff = build_workbook_diff(
        deliverable_path,
        base_entry=base_entry,
        source_workbook_ids=source_ids,
        ctx=ctx,
        reconciliation_summary=recon_summary,
        max_cell_samples=params.max_cell_samples,
    )
    save_workbook_diff_sidecar(deliverable_path, diff)
    return ok(diff.model_dump(mode="json"))
