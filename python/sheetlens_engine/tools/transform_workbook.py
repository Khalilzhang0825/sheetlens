"""``transform_workbook`` primitive: isolated-subprocess guarded Excel writer + Post-Write Gate."""

from __future__ import annotations

import inspect
import shutil
from pathlib import Path
from typing import Any, Callable

import openpyxl

from ..contracts import (
    GATE_POST_WRITE_XLSX,
    ComplexObjects,
    ErrorCode,
    GateTrapItem,
    LedgerRef,
    NextAction,
    PostWriteGateResult,
    RuntimeContext,
    ToolEnvelope,
    TransformExpectedCheck,
    TransformWorkbookData,
    TransformWorkbookParams,
    WorkbookDiffStub,
    WorkbookEntryInfo,
    WriteMode,
)
from ..deliverables import resolve_deliverable_path
from ..envelope import envelope, ok
from ..errors import EngineError
from ..post_write_xlsx import run_post_write_xlsx_gate
from ..registry import tool
from ..session import SessionContext, compute_file_sha256
from ..transform_sandbox import run_sandboxed_transform
from ..workbook_diff import build_workbook_diff, save_workbook_diff_sidecar

WorkbookDiffBuilder = Callable[..., WorkbookDiffStub]

_DIFF_BUILDER: WorkbookDiffBuilder | None = None


def register_workbook_diff_builder(builder: WorkbookDiffBuilder | None) -> None:
    """Allow Ticket 04's ``workbook_diff.py`` to plug into ``transform_workbook`` cleanly."""
    global _DIFF_BUILDER
    _DIFF_BUILDER = builder


def _complex_object_labels(co: ComplexObjects) -> list[str]:
    labels: list[str] = []
    if co.charts:
        labels.append("charts")
    if co.pivot_tables:
        labels.append("pivot_tables")
    if co.vba:
        labels.append("vba")
    return labels


def _resolve_source_workbooks(
    params: TransformWorkbookParams,
    ctx: SessionContext,
) -> tuple[list[str], dict[str, WorkbookEntryInfo]]:
    requested_ids: list[str] = []
    if params.source_workbook_ids is not None:
        for wb_id in params.source_workbook_ids:
            if wb_id not in requested_ids:
                requested_ids.append(wb_id)
    else:
        for wb_id in ctx.workbook_ids():
            if wb_id not in requested_ids:
                requested_ids.append(wb_id)

    if params.base_workbook_id and params.base_workbook_id not in requested_ids:
        requested_ids.insert(0, params.base_workbook_id)

    entries: dict[str, WorkbookEntryInfo] = {}
    for wb_id in requested_ids:
        entries[wb_id] = ctx.workbook_entry(wb_id)
    return requested_ids, entries


def _resolve_tables_to_export(
    params: TransformWorkbookParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
) -> list[str]:
    allowed_set = set(runtime.allowed_tables) if runtime.allowed_tables is not None else None
    if not ctx.db_attached and not (ctx.session_dir / "session.duckdb").exists():
        if params.source_table_ids:
            raise EngineError(
                ErrorCode.UNKNOWN_TABLE,
                f"requested source_table_ids {params.source_table_ids} do not exist (no Canonical Tables normalized yet)",
            )
        return []

    db = ctx.db
    if params.source_table_ids is not None:
        out: list[str] = []
        seen: set[str] = set()
        for tid in params.source_table_ids:
            if tid in seen:
                continue
            seen.add(tid)
            if allowed_set is not None and tid not in allowed_set:
                raise EngineError(
                    ErrorCode.TABLE_NOT_ALLOWED,
                    f"table {tid!r} is not in runtime allowed_tables",
                )
            rec = db.get_canonical_table(tid)
            if rec is None or not db.table_exists(tid):
                raise EngineError(ErrorCode.UNKNOWN_TABLE, f"canonical table {tid!r} not found")
            if rec.status not in ("query_ready", "overridden"):
                raise EngineError(
                    ErrorCode.TABLE_NOT_ALLOWED,
                    f"canonical table {tid!r} has status={rec.status!r} and is not query_ready/overridden",
                )
            out.append(tid)
        return out

    active = db.list_canonical_tables(active_only=True)
    return [
        rec.table_id
        for rec in active
        if rec.status in ("query_ready", "overridden")
        and db.table_exists(rec.table_id)
        and (allowed_set is None or rec.table_id in allowed_set)
    ]


def _build_workbook_diff_stub(
    output_path: Path,
    base_entry: WorkbookEntryInfo | None,
    source_workbook_ids: list[str],
    formula_cells_count: int,
    *,
    ctx: SessionContext | None = None,
    gate_result: PostWriteGateResult | None = None,
    expected_checks: list[TransformExpectedCheck] | None = None,
) -> WorkbookDiffStub:
    builder = _DIFF_BUILDER or build_workbook_diff
    sig = inspect.signature(builder)
    accepts_kwargs = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
    extra_kwargs: dict[str, Any] = {}
    if accepts_kwargs or "ctx" in sig.parameters:
        extra_kwargs["ctx"] = ctx
    if accepts_kwargs or "gate_result" in sig.parameters:
        extra_kwargs["gate_result"] = gate_result
    if accepts_kwargs or "expected_checks" in sig.parameters:
        extra_kwargs["expected_checks"] = expected_checks
    return builder(output_path, base_entry, source_workbook_ids, formula_cells_count, **extra_kwargs)


def _gate_to_envelope_items(
    gate: PostWriteGateResult,
    complex_disclosure: str | None,
) -> list[GateTrapItem]:
    items: list[GateTrapItem] = []
    if complex_disclosure:
        items.append(
            GateTrapItem(
                kind="notice",
                id=GATE_POST_WRITE_XLSX,
                severity="WARN",
                message=complex_disclosure,
            )
        )
    for fail in gate.failures:
        items.append(
            GateTrapItem(
                kind="gate",
                id=fail.check_id,
                severity="SOFT_BLOCK",
                message=fail.message,
                cells=list(fail.cells),
                details=dict(fail.details),
            )
        )
    for warn in gate.warnings:
        items.append(
            GateTrapItem(
                kind="gate",
                id=warn.check_id,
                severity="WARN",
                message=warn.message,
                cells=list(warn.cells),
                details=dict(warn.details),
            )
        )
    return items


@tool("transform_workbook")
def transform_workbook(
    params: TransformWorkbookParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
) -> ToolEnvelope:
    """Execute a guarded transformation script in an isolated subprocess and run Post-Write Gate."""
    raw_out = params.output_filename.strip()
    if (
        not raw_out
        or "\x00" in raw_out
        or "/" in raw_out
        or "\\" in raw_out
        or ".." in raw_out
        or raw_out.startswith(".")
    ):
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"output_filename {params.output_filename!r} must be a plain filename without path separators or traversal",
        )
    source_ids, source_entries = _resolve_source_workbooks(params, ctx)

    # Snapshot source workbook SHA-256 digests before running anything
    pre_sha: dict[str, tuple[Path, str]] = {}
    for wb_id, entry in source_entries.items():
        p = Path(entry.path)
        pre_sha[wb_id] = (p, compute_file_sha256(p))

    # Resolve write_mode & complex-object honesty
    write_mode_requested: WriteMode = params.write_mode
    write_mode_applied: WriteMode = write_mode_requested
    base_wb_id: str | None = params.base_workbook_id
    if write_mode_requested == "copy_augment" and base_wb_id is None:
        base_wb_id = source_ids[0] if source_ids else ctx.resolve_workbook_id(None)
        if base_wb_id not in source_entries:
            source_entries[base_wb_id] = ctx.workbook_entry(base_wb_id)
            source_ids.insert(0, base_wb_id)
            p = Path(source_entries[base_wb_id].path)
            pre_sha[base_wb_id] = (p, compute_file_sha256(p))

    base_entry: WorkbookEntryInfo | None = source_entries.get(base_wb_id) if base_wb_id else None
    complex_disclosure: str | None = None

    if base_entry is not None:
        complex_labels = _complex_object_labels(base_entry.has_complex_objects)
        if write_mode_requested == "copy_augment":
            if base_entry.format != "xlsx":
                write_mode_applied = "clean_rebuild"
                complex_disclosure = (
                    f"Base workbook {base_entry.workbook_id} ({base_entry.filename!r}) has format={base_entry.format!r}; "
                    "forced write_mode='clean_rebuild' to emit a clean .xlsx Derived Workbook. Original source untouched."
                )
            elif complex_labels:
                write_mode_applied = "clean_rebuild"
                complex_disclosure = (
                    f"Base workbook {base_entry.workbook_id} ({base_entry.filename!r}) contains complex objects "
                    f"({', '.join(complex_labels)}); forced write_mode='clean_rebuild' to prevent silent chart/pivot/macro "
                    "corruption. Original source file remains untouched."
                )
        elif complex_labels:
            complex_disclosure = (
                f"Referenced base workbook {base_entry.workbook_id} ({base_entry.filename!r}) contains complex objects "
                f"({', '.join(complex_labels)}); building clean Derived Workbook via write_mode='clean_rebuild'."
            )

    table_ids = _resolve_tables_to_export(params, ctx, runtime)

    source_map: dict[str, tuple[Path, str]] = {
        wb_id: (Path(entry.path), entry.filename) for wb_id, entry in source_entries.items()
    }
    base_copy_src = Path(base_entry.path) if (write_mode_applied == "copy_augment" and base_entry is not None) else None

    sandbox_res = run_sandboxed_transform(
        ctx=ctx,
        python_script=params.python_script,
        output_filename=params.output_filename,
        write_mode=write_mode_applied,
        base_workbook_path=base_copy_src,
        source_workbooks=source_map,
        table_ids=table_ids,
        description=params.description,
    )

    try:
        # Run mandatory tiered Excel Post-Write Gate on the validated staged artifact
        gate_result, recalc_status = run_post_write_xlsx_gate(
            sandbox_res.staged_output_path,
            ctx=ctx if ctx.db_attached else None,
            allowed_tables=runtime.allowed_tables,
            expected_checks=params.expected_checks,
        )

        # Verify source workbook immutability mechanically
        source_unmodified = True
        for wb_id, (src_path, before_digest) in pre_sha.items():
            if not src_path.exists() or compute_file_sha256(src_path) != before_digest:
                source_unmodified = False
                raise EngineError(
                    ErrorCode.SANDBOX_VIOLATION,
                    f"source workbook {wb_id!r} was modified during transform_workbook",
                )

        diff_stub = _build_workbook_diff_stub(
            sandbox_res.staged_output_path,
            base_entry,
            source_ids,
            gate_result.formula_cells_count,
            ctx=ctx,
            gate_result=gate_result,
            expected_checks=params.expected_checks,
        )
        gates_and_traps = _gate_to_envelope_items(gate_result, complex_disclosure)

        if gate_result.status == "FAIL":
            fail_summary = "; ".join(f"{f.check_id}: {f.message}" for f in gate_result.failures[:4])
            data = TransformWorkbookData(
                deliverable_path=None,
                artifact_path=None,
                filename=sandbox_res.safe_filename,
                description=params.description,
                write_mode_requested=write_mode_requested,
                write_mode_applied=write_mode_applied,
                base_workbook_id=base_wb_id,
                source_workbook_ids=source_ids,
                exported_tables=sandbox_res.exported_tables,
                post_write_gate=gate_result,
                recalc_status=recalc_status,
                workbook_diff=diff_stub,
                complex_object_disclosure=complex_disclosure,
                source_unmodified=source_unmodified,
                stdout=sandbox_res.stdout,
                stderr=sandbox_res.stderr,
            )
            return envelope(
                status="soft_blocked",
                error_code=ErrorCode.POST_WRITE_GATE_FAILED,
                data=data.model_dump(mode="json"),
                gates_and_traps=gates_and_traps,
                ledger_ref=LedgerRef(artifact_path=None),
                next_actions=[
                    NextAction(
                        tool="transform_workbook",
                        reason=f"Fix Post-Write Gate failure(s) and re-run transform_workbook: {fail_summary}",
                    )
                ],
            )

        # Promote verified (and LibreOffice-recalculated if available) artifact into <session_dir>/deliverables/
        dest_path = resolve_deliverable_path(ctx, params.output_filename, "derived_workbook", ".xlsx")
        tmp_dest = dest_path.with_suffix(".xlsx.tmp")
        shutil.copy2(sandbox_res.staged_output_path, tmp_dest)
        tmp_dest.replace(dest_path)
        save_workbook_diff_sidecar(dest_path, diff_stub)

        data = TransformWorkbookData(
            deliverable_path=str(dest_path),
            artifact_path=str(dest_path),
            filename=dest_path.name,
            description=params.description,
            write_mode_requested=write_mode_requested,
            write_mode_applied=write_mode_applied,
            base_workbook_id=base_wb_id,
            source_workbook_ids=source_ids,
            exported_tables=sandbox_res.exported_tables,
            post_write_gate=gate_result,
            recalc_status=recalc_status,
            workbook_diff=diff_stub,
            complex_object_disclosure=complex_disclosure,
            source_unmodified=source_unmodified,
            stdout=sandbox_res.stdout,
            stderr=sandbox_res.stderr,
        )
        return ok(
            data.model_dump(mode="json"),
            gates_and_traps=gates_and_traps,
            ledger_ref=LedgerRef(artifact_path=str(dest_path)),
        )
    finally:
        sandbox_res.cleanup()
