"""Internal workspace RPCs: ``_add_workbook``, ``_remove_workbook``, ``_list_workbooks``, ``_promote_workbook``."""

from __future__ import annotations

import os
import re
import shutil
import uuid
import zipfile
from pathlib import Path
from xml.etree.ElementTree import iterparse

from ..contracts import (
    GATE_FORMULA_FIDELITY,
    AddWorkbookData,
    AddWorkbookParams,
    ErrorCode,
    GateTrapItem,
    ListWorkbooksData,
    ListWorkbooksParams,
    NextAction,
    PromoteWorkbookData,
    PromoteWorkbookParams,
    RecalcStatus,
    RemoveWorkbookData,
    RemoveWorkbookParams,
    RuntimeContext,
)
from ..envelope import envelope, ok
from ..errors import EngineError
from ..reader import CSV_SUFFIXES, XLSX_SUFFIXES, _local, _workbook_sheets, enforce_file_size_limit
from ..registry import tool
from ..session import SessionContext

_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._\-\u4e00-\u9fff]+")


def _resolve_confined_deliverable(ctx: SessionContext, raw_artifact_path: str) -> Path:
    deliverables_dir = (ctx.session_dir / "deliverables").resolve()
    raw = raw_artifact_path.strip()
    if not raw or "\x00" in raw:
        raise EngineError(ErrorCode.INVALID_PARAMS, "artifact_path must not be empty")

    p = Path(raw)
    if p.is_absolute():
        candidate = p
    else:
        if ".." in p.parts:
            raise EngineError(
                ErrorCode.INVALID_PARAMS,
                f"artifact_path {raw_artifact_path!r} escapes session deliverables directory",
            )
        candidate = deliverables_dir / p

    if candidate.is_symlink():
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"artifact_path {raw_artifact_path!r} must not be a symlink",
        )
    resolved = candidate.resolve(strict=False)
    try:
        resolved.relative_to(deliverables_dir)
    except ValueError as exc:
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"artifact_path {raw_artifact_path!r} must reside inside session deliverables/",
        ) from exc
    if not resolved.exists() or not resolved.is_file():
        raise EngineError(ErrorCode.WORKBOOK_NOT_FOUND, f"derived workbook not found: {resolved}")
    suffix = resolved.suffix.lower()
    if suffix not in XLSX_SUFFIXES and suffix not in CSV_SUFFIXES:
        raise EngineError(
            ErrorCode.UNSUPPORTED_FORMAT,
            f"cannot promote unsupported artifact format {suffix!r}; expected .xlsx/.xlsm/.csv",
        )
    return resolved


def _inspect_derived_formula_cache(path: Path) -> tuple[RecalcStatus, int, int]:
    """Streaming XML inspection of a Derived Workbook to detect uncached formulas."""
    if path.suffix.lower() in CSV_SUFFIXES:
        return "not_applicable", 0, 0
    try:
        zf = zipfile.ZipFile(path)
    except zipfile.BadZipFile as exc:
        raise EngineError(ErrorCode.WORKBOOK_CORRUPT, f"{path.name} is not a valid OOXML workbook: {exc}") from exc

    total_formulas = 0
    uncached_formulas = 0
    with zf:
        names = set(zf.namelist())
        if "xl/workbook.xml" not in names:
            raise EngineError(ErrorCode.WORKBOOK_CORRUPT, f"{path.name} has no xl/workbook.xml part")
        entries = _workbook_sheets(zf)
        for entry in entries:
            if entry.part not in names:
                continue
            with zf.open(entry.part) as fh:
                for _, el in iterparse(fh, events=("end",)):
                    if _local(el.tag) != "c":
                        continue
                    t_attr = el.get("t")
                    has_f = False
                    has_v = False
                    v_text: str | None = None
                    for child in el:
                        ct = _local(child.tag)
                        if ct == "f":
                            has_f = True
                        elif ct == "v":
                            has_v = True
                            v_text = child.text
                    if has_f:
                        total_formulas += 1
                        if t_attr != "e":
                            v_empty = not (v_text or "")
                            if not has_v or (v_empty and t_attr not in ("str", "inlineStr")):
                                uncached_formulas += 1
                    el.clear()

    if uncached_formulas > 0:
        return "static_only_uncached", total_formulas, uncached_formulas
    if total_formulas > 0:
        return "recalculated_verified", total_formulas, 0
    return "not_applicable", 0, 0


@tool("_add_workbook", params_model=AddWorkbookParams, data_model=AddWorkbookData)
def add_workbook(params: AddWorkbookParams, ctx: SessionContext, runtime: RuntimeContext):
    entry = ctx.register_workbook(
        params.path,
        workbook_id=params.workbook_id,
        filename=params.filename,
        max_upload_mb=params.max_upload_mb,
        fast_path_row_threshold=params.fast_path_row_threshold,
    )
    return ok(
        AddWorkbookData(
            workbook=entry,
            workbooks=ctx.list_workbooks(),
        )
    )


@tool("_remove_workbook", params_model=RemoveWorkbookParams, data_model=RemoveWorkbookData)
def remove_workbook(params: RemoveWorkbookParams, ctx: SessionContext, runtime: RuntimeContext):
    remaining = ctx.remove_workbook(params.workbook_id)
    return ok(
        RemoveWorkbookData(
            removed_workbook_id=params.workbook_id,
            workbooks=remaining,
        )
    )


@tool("_list_workbooks", params_model=ListWorkbooksParams, data_model=ListWorkbooksData)
def list_workbooks(params: ListWorkbooksParams, ctx: SessionContext, runtime: RuntimeContext):
    return ok(ListWorkbooksData(workbooks=ctx.list_workbooks()))


@tool("_promote_workbook", params_model=PromoteWorkbookParams, data_model=PromoteWorkbookData)
def promote_workbook(params: PromoteWorkbookParams, ctx: SessionContext, runtime: RuntimeContext):
    resolved = _resolve_confined_deliverable(ctx, params.artifact_path)
    enforce_file_size_limit(resolved, max_upload_mb=params.max_upload_mb)

    detected_status, _total_formulas, uncached_formulas = _inspect_derived_formula_cache(resolved)
    if params.recalc_status == "static_only_uncached" or uncached_formulas > 0:
        effective_status: RecalcStatus = "static_only_uncached"
    else:
        effective_status = params.recalc_status or detected_status

    if effective_status == "static_only_uncached" and not params.allow_uncached_formulas:
        gate_item = GateTrapItem(
            kind="gate",
            id=GATE_FORMULA_FIDELITY,
            severity="SOFT_BLOCK",
            message=(
                f"Derived Workbook {resolved.name!r} is marked static_only_uncached "
                f"(detected {uncached_formulas} uncached formula cell(s)); promoting it without cached formula values "
                "will trip G4_FORMULA_FIDELITY during normalize_region. Recalculate via LibreOffice/Excel first, "
                "or re-run _promote_workbook with allow_uncached_formulas=true to explicitly override."
            ),
            overridable=True,
            details={
                "artifact_path": str(resolved),
                "recalc_status": "static_only_uncached",
                "uncached_formulas": uncached_formulas,
            },
        )
        return envelope(
            "soft_blocked",
            PromoteWorkbookData(
                workbook=None,
                workbooks=ctx.list_workbooks(),
                recalc_status="static_only_uncached",
                uncached_formulas=uncached_formulas,
                promoted=False,
            ),
            error_code=ErrorCode.UNCACHED_FORMULA,
            gates_and_traps=[gate_item],
            next_actions=[
                NextAction(
                    tool="_promote_workbook",
                    reason="Retry with allow_uncached_formulas=true if you intend to inspect/use non-formula columns only",
                    suggested_params={
                        "artifact_path": params.artifact_path,
                        "allow_uncached_formulas": True,
                    },
                )
            ],
        )

    # Copy-on-write into session source/ with read-only permissions (0o444) so promoted wb_N is immutable.
    source_dir = (ctx.session_dir / "source").resolve()
    source_dir.mkdir(parents=True, exist_ok=True)
    safe_base = _SAFE_NAME_RE.sub("_", resolved.name).strip("_") or "promoted.xlsx"
    promoted_dest = source_dir / f"promoted_{uuid.uuid4().hex[:8]}_{safe_base}"
    shutil.copy2(resolved, promoted_dest)
    os.chmod(promoted_dest, 0o444)

    display_name = params.filename or resolved.name
    entry = ctx.register_workbook(
        promoted_dest,
        filename=display_name,
        source_kind="promoted_derived",
        recalc_status=effective_status,
        max_upload_mb=params.max_upload_mb,
        fast_path_row_threshold=params.fast_path_row_threshold,
    )

    warnings: list[GateTrapItem] = []
    if effective_status == "static_only_uncached":
        warnings.append(
            GateTrapItem(
                kind="gate",
                id=GATE_FORMULA_FIDELITY,
                severity="WARN",
                message=(
                    f"Promoted {entry.workbook_id} ({display_name}) with allow_uncached_formulas=true; "
                    f"recalc_status='static_only_uncached' ({uncached_formulas} uncached formula cell(s) detected). "
                    "Formula columns will still trip G4_FORMULA_FIDELITY during normalize_region until recalculated."
                ),
                overridable=True,
                overridden=True,
                override_reason="allow_uncached_formulas=true",
                details={
                    "workbook_id": entry.workbook_id,
                    "recalc_status": "static_only_uncached",
                    "uncached_formulas": uncached_formulas,
                },
            )
        )

    return ok(
        PromoteWorkbookData(
            workbook=entry,
            workbooks=ctx.list_workbooks(),
            recalc_status=effective_status,
            uncached_formulas=uncached_formulas,
            promoted=True,
        ),
        gates_and_traps=warnings,
    )
