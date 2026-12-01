"""Copy-on-write file deliverables: ``clean_csv``, ``clean_xlsx``, and B-lite ``annotated_copy``.

Also provides an extensible format dispatcher and registration hook
(:func:`register_deliverable_exporter`) so Ticket 08's ``html_report`` exporter
plugs in cleanly without overlapping file edits.

Invariants (ADR-0001):
* Original source workbooks (``.xlsx`` / ``.xlsm`` / ``.csv``) are NEVER modified
  in place on disk.
* Every output artifact is confined strictly inside ``<session_dir>/deliverables/``
  with path-traversal sanitization on ``output_name``.
* Internal provenance columns (``__src_sheet``, ``__src_row``, ``__src_col``) are
  excluded from exported clean Canonical Tables.
* Mechanical ``Audit Summary`` sheets and companion audit artifacts are rendered
  strictly from ``runtime.audit_ledger_snapshot`` (falling back to session DuckDB
  metadata only when called directly in unit tests without a runtime snapshot),
  never from LLM-authored prose.
"""

from __future__ import annotations

import csv
import datetime as dt
import importlib
import json
import re
import shutil
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import openpyxl
from openpyxl.cell.cell import MergedCell
from openpyxl.comments import Comment
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from .contracts import (
    Annotation,
    AuditLedgerSnapshot,
    AuditQueryEntry,
    AuditTableEntry,
    ErrorCode,
    ExportDeliverableData,
    ExportDeliverableParams,
    GateOverrideRecord,
    GateTrapItem,
    GateVerdict,
    LedgerRef,
    ReconciliationMismatch,
    RuntimeContext,
    SummaryRowRef,
    ToolEnvelope,
)
from .coords import coord, parse_range
from .envelope import ok
from .errors import EngineError
from .reader import WorkbookData
from .session import SessionContext
from .session_db import CanonicalTableRecord, quote_ident

DeliverableExporter = Callable[[ExportDeliverableParams, SessionContext, RuntimeContext], ToolEnvelope]

_EXPORTERS: dict[str, DeliverableExporter] = {}

INTERNAL_SRC_COLS = frozenset({"__src_workbook", "__src_sheet", "__src_row", "__src_col"})
_UNSAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._\-\u4e00-\u9fff]+")
_INVALID_SHEET_TITLE_RE = re.compile(r"[:\\/?*\[\]]")

YELLOW_HIGHLIGHT_FILL = PatternFill(fill_type="solid", start_color="FFF59D", end_color="FFF59D")
HEADER_FILL = PatternFill(fill_type="solid", start_color="E8EEF5", end_color="E8EEF5")
SECTION_FILL = PatternFill(fill_type="solid", start_color="D9E2EC", end_color="D9E2EC")
HEADER_FONT = Font(bold=True)
TITLE_FONT = Font(bold=True, size=12)


# ---------------------------------------------------------------------------
# Pluggable exporter registry (Ticket 08 html_report hook)
# ---------------------------------------------------------------------------


def register_deliverable_exporter(fmt: str, handler: DeliverableExporter) -> None:
    """Register or override a deliverable format exporter (e.g. ``"html_report"``)."""
    _EXPORTERS[fmt] = handler


def get_deliverable_exporter(fmt: str) -> DeliverableExporter | None:
    """Look up a deliverable exporter by format name, auto-probing ``html_report`` if needed."""
    handler = _EXPORTERS.get(fmt)
    if handler is not None:
        return handler
    if fmt == "html_report":
        try:
            mod = importlib.import_module(f"{__package__}.html_report")
            fn = getattr(mod, "export_html_report", None)
            if callable(fn):
                register_deliverable_exporter("html_report", fn)
                return fn
        except ImportError:
            return None
    return None


# ---------------------------------------------------------------------------
# Path sanitization & output directory
# ---------------------------------------------------------------------------


def ensure_deliverables_dir(ctx: SessionContext) -> Path:
    out_dir = (ctx.session_dir / "deliverables").resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    return out_dir


def sanitize_output_filename(raw_name: str | None, default_stem: str, expected_suffix: str) -> str:
    """Derive a safe single-component filename (preventing path traversal)."""
    if not expected_suffix.startswith("."):
        expected_suffix = "." + expected_suffix

    if not raw_name or not raw_name.strip():
        stem = _UNSAFE_FILENAME_RE.sub("_", default_stem).strip("._-") or "deliverable"
        return f"{stem}{expected_suffix}"

    normalized = raw_name.strip().replace("\\", "/")
    # Take the final non-dot path segment so `../../etc/passwd` becomes `passwd`.
    segments = [seg for seg in normalized.split("/") if seg and seg not in (".", "..")]
    candidate = segments[-1] if segments else default_stem

    cand_path = Path(candidate)
    if cand_path.suffix.lower() in (".csv", ".xlsx", ".xlsm", ".html", ".htm", ".json", ".md"):
        stem_part = cand_path.stem
    else:
        stem_part = candidate

    safe_stem = _UNSAFE_FILENAME_RE.sub("_", stem_part).strip("._-")
    if not safe_stem:
        safe_stem = _UNSAFE_FILENAME_RE.sub("_", default_stem).strip("._-") or "deliverable"

    return f"{safe_stem}{expected_suffix}"


def resolve_deliverable_path(ctx: SessionContext, raw_name: str | None, default_stem: str, expected_suffix: str) -> Path:
    """Resolve an output path guaranteed to reside inside ``<session_dir>/deliverables``."""
    out_dir = ensure_deliverables_dir(ctx)
    filename = sanitize_output_filename(raw_name, default_stem, expected_suffix)
    target = (out_dir / filename).resolve()
    if target.parent != out_dir or not target.is_relative_to(out_dir):
        raise EngineError(ErrorCode.INVALID_PARAMS, f"invalid output_name {raw_name!r}: path traversal blocked")
    if ctx.workbook_path is not None and target == ctx.workbook_path.resolve():
        raise EngineError(ErrorCode.INVALID_PARAMS, "output deliverable path must not overwrite source workbook")
    return target


# ---------------------------------------------------------------------------
# Canonical Table & AuditLedgerSnapshot resolution
# ---------------------------------------------------------------------------


def resolve_export_tables(
    params: ExportDeliverableParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
    *,
    require_non_empty: bool = True,
) -> list[CanonicalTableRecord]:
    """Resolve and validate verified/overridden Canonical Tables from session DuckDB."""
    db = ctx.db
    allowed_set = set(runtime.allowed_tables) if runtime.allowed_tables is not None else None

    if params.table_ids is not None and len(params.table_ids) > 0:
        records: list[CanonicalTableRecord] = []
        seen: set[str] = set()
        for tid in params.table_ids:
            if tid in seen:
                continue
            seen.add(tid)
            if allowed_set is not None and tid not in allowed_set:
                raise EngineError(
                    ErrorCode.TABLE_NOT_ALLOWED,
                    f"table {tid!r} is not in runtime allowed_tables",
                )
            rec = db.get_canonical_table(tid)
            if rec is None:
                raise EngineError(
                    ErrorCode.UNKNOWN_TABLE,
                    f"canonical table {tid!r} not found in session DuckDB",
                )
            if rec.status not in ("query_ready", "overridden") or not db.table_exists(tid):
                raise EngineError(
                    ErrorCode.TABLE_NOT_ALLOWED,
                    f"canonical table {tid!r} has status={rec.status!r} and is not query_ready or overridden",
                )
            records.append(rec)
        return records

    active_records = db.list_canonical_tables(active_only=True)
    if runtime.allowed_tables is not None:
        order_index = {tid: idx for idx, tid in enumerate(runtime.allowed_tables)}
        active_records.sort(key=lambda r: order_index.get(r.table_id, len(order_index)))
    verified = [
        rec
        for rec in active_records
        if rec.status in ("query_ready", "overridden")
        and db.table_exists(rec.table_id)
        and (allowed_set is None or rec.table_id in allowed_set)
    ]
    if require_non_empty and not verified:
        raise EngineError(
            ErrorCode.UNKNOWN_TABLE,
            "no verified or overridden Canonical Tables available to export; run normalize_region first",
        )
    return verified


def resolve_audit_snapshot(
    ctx: SessionContext,
    runtime: RuntimeContext,
    records: list[CanonicalTableRecord] | None = None,
) -> AuditLedgerSnapshot:
    """Return ``runtime.audit_ledger_snapshot`` or mechanically synthesize one from ``SessionDB``."""
    if runtime.audit_ledger_snapshot is not None:
        return runtime.audit_ledger_snapshot

    db = ctx.db
    table_recs = records if records is not None else db.list_canonical_tables(active_only=True)
    audit_tables: list[AuditTableEntry] = []
    all_overrides: list[GateOverrideRecord] = []

    for rec in table_recs:
        verdicts = [GateVerdict.model_validate(v) for v in rec.gate_verdicts]
        overrides = [GateOverrideRecord.model_validate(o) for o in rec.gate_overrides]
        traps = [GateTrapItem.model_validate(t) for t in rec.table_traps]
        excl_summaries = [SummaryRowRef.model_validate(s) for s in rec.excluded_summary_rows]
        status_val = rec.status if rec.status in ("query_ready", "overridden", "soft_blocked") else "query_ready"
        v_basis = (
            rec.verification_basis
            if rec.verification_basis in ("reconciled", "mismatch", "no_source_checksum")
            else "no_source_checksum"
        )
        audit_tables.append(
            AuditTableEntry(
                table_id=rec.table_id,
                table_name=rec.table_name,
                version=rec.version or 1,
                active=rec.active,
                sheet=rec.sheet,
                source_range=rec.source_range,
                status=status_val,  # type: ignore[arg-type]
                verification_basis=v_basis,  # type: ignore[arg-type]
                row_count=rec.row_count,
                gate_verdicts=verdicts,
                gate_overrides=overrides,
                table_traps=traps,
                excluded_summary_rows=excl_summaries,
                excluded_hidden_rows=list(rec.excluded_hidden_rows),
            )
        )
        all_overrides.extend(overrides)

    queries: list[AuditQueryEntry] = []
    for q in db.list_queries():
        gran = "query_scoped"
        if isinstance(q.provenance, dict) and q.provenance.get("granularity") in (
            "row_exact",
            "group_compressed",
            "query_scoped",
        ):
            gran = q.provenance["granularity"]
        q_traps = [GateTrapItem.model_validate(t) for t in (q.query_traps or [])]
        queries.append(
            AuditQueryEntry(
                query_id=q.query_id,
                sql=q.sql,
                table_ids=list(q.table_ids),
                provenance_granularity=gran,  # type: ignore[arg-type]
                query_traps=q_traps,
            )
        )

    return AuditLedgerSnapshot(
        session_id=ctx.session_dir.name,
        generated_at=dt.datetime.now(dt.timezone.utc).isoformat(),
        tables=audit_tables,
        queries=queries,
        gate_overrides=all_overrides,
        reconciliation_mismatches=[],
        ambiguity_points=[],
        critic_verdicts=[],
        critic_unresolved_conflict=False,
        unverified_by_sql=len(queries) == 0,
    )


def fetch_clean_table_data(ctx: SessionContext, table_id: str) -> tuple[list[str], list[tuple[Any, ...]]]:
    """Fetch user columns and rows for ``table_id``, excluding internal ``__src_*`` columns."""
    db = ctx.db
    col_rows = db.fetchall(
        "SELECT column_name FROM information_schema.columns "
        "WHERE table_schema = 'main' AND table_name = ? ORDER BY ordinal_position",
        [table_id],
    )
    all_cols = [str(r[0]) for r in col_rows]
    user_cols = [c for c in all_cols if c not in INTERNAL_SRC_COLS and not c.startswith("__src_")]
    if not user_cols:
        return [], []

    select_expr = ", ".join(quote_ident(c) for c in user_cols)
    order_clause = f" ORDER BY {quote_ident('__src_row')}" if "__src_row" in all_cols else ""
    rows = db.fetchall(f"SELECT {select_expr} FROM {quote_ident(table_id)}{order_clause}")
    return user_cols, rows


# ---------------------------------------------------------------------------
# Excel worksheet helpers (clean tables & mechanical Audit Summary)
# ---------------------------------------------------------------------------


def make_safe_sheet_title(desired: str, existing_titles: set[str], *, prefix: str = "") -> str:
    """Create a valid, unique Excel sheet name <= 31 characters."""
    raw = f"{prefix}{desired}".strip()
    cleaned = _INVALID_SHEET_TITLE_RE.sub("_", raw).strip("'")
    if not cleaned:
        cleaned = "Sheet"
    base = cleaned[:31]
    if base not in existing_titles:
        existing_titles.add(base)
        return base

    idx = 2
    while True:
        suffix = f"_{idx}"
        candidate = f"{cleaned[: 31 - len(suffix)]}{suffix}"
        if candidate not in existing_titles:
            existing_titles.add(candidate)
            return candidate
        idx += 1


def _to_excel_value(val: Any) -> Any:
    if val is None or isinstance(val, (bool, int, float, str, dt.date, dt.datetime, dt.time)):
        return val
    return str(val)


def _to_csv_value(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, (dt.datetime, dt.date, dt.time)):
        return val.isoformat()
    return str(val)


def write_canonical_table_sheet(
    wb: openpyxl.Workbook,
    sheet_title: str,
    columns: list[str],
    rows: list[tuple[Any, ...]],
) -> openpyxl.worksheet.worksheet.Worksheet:
    """Append one clean Canonical Table worksheet with styled headers."""
    ws = wb.create_sheet(title=sheet_title)
    if columns:
        ws.append(columns)
        for col_idx in range(1, len(columns) + 1):
            cell = ws.cell(row=1, column=col_idx)
            cell.font = HEADER_FONT
            cell.fill = HEADER_FILL
    for row in rows:
        ws.append([_to_excel_value(v) for v in row])
    return ws


def _format_summary_rows(rows: list[SummaryRowRef]) -> str:
    if not rows:
        return "none"
    parts = []
    for s in rows:
        lbl = f":{s.label}" if s.label else ""
        parts.append(f"row {s.row} ({s.level}{lbl})")
    return ", ".join(parts)


def write_audit_summary_sheet(
    wb: openpyxl.Workbook,
    snapshot: AuditLedgerSnapshot,
    existing_titles: set[str],
    *,
    workbook_name: str | None = None,
    degraded_reason: str | None = None,
) -> openpyxl.worksheet.worksheet.Worksheet:
    """Mechanically render the ``Audit Summary`` sheet strictly from ``AuditLedgerSnapshot``."""
    title = make_safe_sheet_title("Audit Summary", existing_titles)
    ws = wb.create_sheet(title=title)

    def _add_section_header(text: str) -> None:
        ws.append([text])
        r = ws.max_row
        c = ws.cell(row=r, column=1)
        c.font = TITLE_FONT
        c.fill = SECTION_FILL

    def _add_table_header(headers: list[str]) -> None:
        ws.append(headers)
        r = ws.max_row
        for i in range(1, len(headers) + 1):
            cell = ws.cell(row=r, column=i)
            cell.font = HEADER_FONT
            cell.fill = HEADER_FILL

    # 1. Session & Verification Overview
    _add_section_header("SheetLens Mechanical Audit Summary")
    _add_table_header(["Field", "Value"])
    ws.append(["session_id", snapshot.session_id])
    ws.append(["generated_at", snapshot.generated_at])
    if workbook_name:
        ws.append(["source_workbook", workbook_name])
    ws.append(["unverified_by_sql", str(snapshot.unverified_by_sql).lower()])
    ws.append(["critic_unresolved_conflict", str(snapshot.critic_unresolved_conflict).lower()])
    if degraded_reason:
        ws.append(["degraded_reason", degraded_reason])
    ws.append([])

    # 2. Canonical Tables & Verification Basis
    _add_section_header("Canonical Tables")
    _add_table_header(
        [
            "table_id",
            "table_name",
            "version",
            "active",
            "sheet",
            "source_range",
            "status",
            "verification_basis",
            "row_count",
            "excluded_summary_rows",
            "excluded_hidden_rows",
        ]
    )
    if snapshot.tables:
        for t in snapshot.tables:
            ws.append(
                [
                    t.table_id,
                    t.table_name,
                    t.version,
                    str(t.active).lower(),
                    t.sheet,
                    t.source_range,
                    t.status,
                    t.verification_basis,
                    t.row_count,
                    _format_summary_rows(t.excluded_summary_rows),
                    json.dumps(t.excluded_hidden_rows, ensure_ascii=False),
                ]
            )
    else:
        ws.append(["(none)", "", "", "", "", "", "", "", 0, "none", "[]"])
    ws.append([])

    # 3. Verification Gate Verdicts & Active Gate Overrides
    _add_section_header("Gate Verdicts & Active Gate Overrides")
    _add_table_header(["table_id", "gate_id", "verdict", "overridden", "override_reason", "cells", "message"])
    verdict_rows_written = 0
    for t in snapshot.tables:
        for gv in t.gate_verdicts:
            ws.append(
                [
                    t.table_id,
                    gv.gate_id,
                    gv.verdict,
                    str(gv.overridden).lower(),
                    gv.override_reason or "",
                    ", ".join(gv.cells),
                    gv.message,
                ]
            )
            verdict_rows_written += 1
    for ov in snapshot.gate_overrides:
        ws.append([ov.table_id, ov.gate_id, "OVERRIDDEN", "true", ov.reason, "", f"Gate Override: {ov.reason}"])
        verdict_rows_written += 1
    if verdict_rows_written == 0:
        ws.append(["(none)", "", "PASS", "false", "", "", "No gate blocks or overrides"])
    ws.append([])

    # 4. Reconciliation Mismatches
    _add_section_header("Reconciliation Mismatches")
    _add_table_header(["table_id", "summary_row", "level", "column", "recorded", "recomputed", "cells"])
    if snapshot.reconciliation_mismatches:
        for rm in snapshot.reconciliation_mismatches:
            ws.append(
                [
                    rm.table_id,
                    rm.summary_row,
                    rm.level,
                    rm.column,
                    rm.recorded,
                    rm.recomputed,
                    ", ".join(rm.cells),
                ]
            )
    else:
        ws.append(["(none)", "", "", "", "", "", ""])
    ws.append([])

    # 5. Analytical Traps (Table-Level & Query-Level)
    _add_section_header("Analytical Traps")
    _add_table_header(["scope", "id", "severity", "cells", "message"])
    trap_count = 0
    for t in snapshot.tables:
        for trap in t.table_traps:
            ws.append([f"table:{t.table_id}", trap.id, trap.severity, ", ".join(trap.cells), trap.message])
            trap_count += 1
    for q in snapshot.queries:
        for trap in q.query_traps:
            ws.append([f"query:{q.query_id}", trap.id, trap.severity, ", ".join(trap.cells), trap.message])
            trap_count += 1
    if trap_count == 0:
        ws.append(["(none)", "", "", "", ""])
    ws.append([])

    # 6. Executed Queries
    _add_section_header("Executed Queries")
    _add_table_header(["query_id", "table_ids", "provenance_granularity", "sql"])
    if snapshot.queries:
        for q in snapshot.queries:
            ws.append([q.query_id, ", ".join(q.table_ids), q.provenance_granularity, q.sql])
    else:
        ws.append(["(none)", "", "", ""])
    ws.append([])

    # 7. Ambiguity Points & Clarifications
    _add_section_header("Clarifications & Ambiguity Points")
    _add_table_header(
        ["ambiguity_type", "mode", "selected_option_id", "default_option_id", "assumed", "summary_with_findings"]
    )
    if snapshot.ambiguity_points:
        for ap in snapshot.ambiguity_points:
            ws.append(
                [
                    ap.ambiguity_type,
                    ap.mode,
                    ap.selected_option_id or "",
                    ap.default_option_id,
                    str(ap.assumed).lower(),
                    ap.summary_with_findings,
                ]
            )
    else:
        ws.append(["(none)", "", "", "", "", ""])
    ws.append([])

    # 8. Independent Critic Verdicts
    _add_section_header("Independent Critic Verdicts")
    _add_table_header(["attempt", "status", "findings_count", "findings_detail"])
    if snapshot.critic_verdicts:
        for cv in snapshot.critic_verdicts:
            details = "; ".join(f"[{f.kind}:{f.severity}] {f.detail}" for f in cv.findings)
            ws.append([cv.attempt, cv.status, len(cv.findings), details])
    else:
        ws.append(["(none)", "", 0, ""])

    return ws


# ---------------------------------------------------------------------------
# 1. clean_csv exporter
# ---------------------------------------------------------------------------


def export_clean_csv(
    params: ExportDeliverableParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
) -> ToolEnvelope:
    records = resolve_export_tables(params, ctx, runtime, require_non_empty=True)
    snapshot = resolve_audit_snapshot(ctx, runtime, records)
    wb_stem = ctx.workbook_path.stem if ctx.workbook_path else "workbook"

    csv_paths: list[Path] = []
    if len(records) == 1:
        rec = records[0]
        target = resolve_deliverable_path(ctx, params.output_name, rec.table_id, ".csv")
        cols, rows = fetch_clean_table_data(ctx, rec.table_id)
        _write_csv_file(target, cols, rows)
        csv_paths.append(target)
    else:
        base_stem = (
            Path(sanitize_output_filename(params.output_name, wb_stem, ".csv")).stem
            if params.output_name
            else None
        )
        for rec in records:
            name_hint = f"{base_stem}_{rec.table_id}.csv" if base_stem else f"{rec.table_id}.csv"
            target = resolve_deliverable_path(ctx, name_hint, rec.table_id, ".csv")
            cols, rows = fetch_clean_table_data(ctx, rec.table_id)
            _write_csv_file(target, cols, rows)
            csv_paths.append(target)

    primary_csv = csv_paths[0]
    audit_filename = f"{primary_csv.stem}_audit_summary.json"
    audit_path = resolve_deliverable_path(ctx, audit_filename, f"{primary_csv.stem}_audit_summary", ".json")

    audit_payload = {
        "format": "clean_csv_audit_summary",
        "workbook_name": ctx.workbook_path.name if ctx.workbook_path else None,
        "exported_table_ids": [r.table_id for r in records],
        "csv_artifacts": [str(p) for p in csv_paths],
        "audit_ledger_snapshot": snapshot.model_dump(mode="json"),
    }
    audit_path.write_text(json.dumps(audit_payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    all_artifacts = [*(str(p) for p in csv_paths), str(audit_path)]
    data = ExportDeliverableData(
        format="clean_csv",
        artifact_path=str(primary_csv),
        artifacts=all_artifacts,
        table_ids=[r.table_id for r in records],
        degraded_reason=None,
        source_unmodified=True,
        annotations_applied=0,
    )
    return ok(data, ledger_ref=LedgerRef(artifact_path=str(primary_csv)))


def _write_csv_file(path: Path, columns: list[str], rows: list[tuple[Any, ...]]) -> None:
    with path.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh)
        if columns:
            writer.writerow(columns)
        for row in rows:
            writer.writerow([_to_csv_value(v) for v in row])


# ---------------------------------------------------------------------------
# 2. clean_xlsx exporter
# ---------------------------------------------------------------------------


def export_clean_xlsx(
    params: ExportDeliverableParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
) -> ToolEnvelope:
    records = resolve_export_tables(params, ctx, runtime, require_non_empty=True)
    snapshot = resolve_audit_snapshot(ctx, runtime, records)
    wb_stem = ctx.workbook_path.stem if ctx.workbook_path else "workbook"
    out_path = resolve_deliverable_path(ctx, params.output_name, f"{wb_stem}_clean", ".xlsx")

    op_wb = openpyxl.Workbook()
    default_ws = op_wb.active
    existing_titles: set[str] = set()

    for rec in records:
        cols, rows = fetch_clean_table_data(ctx, rec.table_id)
        title = make_safe_sheet_title(rec.table_name or rec.table_id, existing_titles)
        write_canonical_table_sheet(op_wb, title, cols, rows)

    write_audit_summary_sheet(
        op_wb,
        snapshot,
        existing_titles,
        workbook_name=ctx.workbook_path.name if ctx.workbook_path else None,
    )

    if default_ws is not None and len(op_wb.sheetnames) > 1:
        op_wb.remove(default_ws)

    op_wb.save(out_path)
    op_wb.close()

    data = ExportDeliverableData(
        format="clean_xlsx",
        artifact_path=str(out_path),
        artifacts=[str(out_path)],
        table_ids=[r.table_id for r in records],
        degraded_reason=None,
        source_unmodified=True,
        annotations_applied=0,
    )
    return ok(data, ledger_ref=LedgerRef(artifact_path=str(out_path)))


# ---------------------------------------------------------------------------
# 3. annotated_copy exporter (Copy-on-Write B-lite + Complex Object / CSV Fallback)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _ResolvedAnnotation:
    sheet: str
    cell: str
    severity: str
    source: str
    message: str


def _normalize_cell_ref(default_sheet: str, raw_ref: str) -> tuple[str, str]:
    """Parse ``'Sheet!A1:B2'`` or ``'C8'`` into ``(sheet_name, anchor_coord)``."""
    ref = raw_ref.strip()
    if "!" in ref:
        sh, cell_part = ref.rsplit("!", 1)
        sh = sh.strip().strip("'")
    else:
        sh, cell_part = default_sheet, ref
    r1, c1, _, _ = parse_range(cell_part)
    return sh, coord(r1, c1)


def _collect_annotations(
    params: ExportDeliverableParams,
    snapshot: AuditLedgerSnapshot,
    records: list[CanonicalTableRecord],
    default_sheet: str,
) -> list[_ResolvedAnnotation]:
    """Combine explicit ``params.annotations`` with flagged gate/mismatch/trap cells."""
    out: list[_ResolvedAnnotation] = []
    seen: set[tuple[str, str, str]] = set()

    def _add(sheet: str, raw_cell: str, severity: str, source: str, message: str) -> None:
        try:
            sh, cell_coord = _normalize_cell_ref(sheet or default_sheet, raw_cell)
        except EngineError:
            return
        key = (sh, cell_coord, message)
        if key in seen:
            return
        seen.add(key)
        out.append(_ResolvedAnnotation(sheet=sh, cell=cell_coord, severity=severity, source=source, message=message))

    # 1. Caller-supplied annotations
    for ann in params.annotations or []:
        _add(ann.sheet, ann.cell, ann.severity, "explicit_annotation", ann.message)

    # 2. Snapshot table gate verdicts & traps
    table_sheet_map = {t.table_id: t.sheet for t in snapshot.tables}
    for r in records:
        table_sheet_map.setdefault(r.table_id, r.sheet)

    for t in snapshot.tables:
        for gv in t.gate_verdicts:
            if gv.verdict == "PASS" and not gv.overridden:
                continue
            sev = "error" if gv.verdict == "HARD_BLOCK" else ("warn" if gv.verdict in ("SOFT_BLOCK", "CLARIFY", "WARN") else "info")
            override_note = f" (Overridden: {gv.override_reason})" if gv.overridden and gv.override_reason else ""
            msg = f"[{gv.gate_id}:{gv.verdict}] {gv.message}{override_note}".strip()
            for c_ref in gv.cells:
                _add(t.sheet, c_ref, sev, gv.gate_id, msg)

        for trap in t.table_traps:
            sev = "warn" if trap.severity in ("WARN", "SOFT_BLOCK", "CLARIFY") else "info"
            msg = f"[{trap.id}] {trap.message}"
            for c_ref in trap.cells:
                _add(t.sheet, c_ref, sev, trap.id, msg)

        # Excluded summary rows without explicit cell refs: highlight column A/B on the summary row
        for sr in t.excluded_summary_rows:
            label_note = f" ({sr.label})" if sr.label else ""
            msg = f"[G2_SUMMARY_RECONCILIATION] Excluded {sr.level} summary row {sr.row}{label_note}"
            _add(t.sheet, f"A{sr.row}", "info", "G2_SUMMARY_RECONCILIATION", msg)

    # 3. Snapshot reconciliation mismatches
    for rm in snapshot.reconciliation_mismatches:
        sh = table_sheet_map.get(rm.table_id, default_sheet)
        msg = (
            f"[G2_SUMMARY_RECONCILIATION] Reconciliation mismatch on row {rm.summary_row} "
            f"({rm.level}, column {rm.column}): recorded={rm.recorded}, recomputed={rm.recomputed}"
        )
        if rm.cells:
            for c_ref in rm.cells:
                _add(sh, c_ref, "warn", "G2_SUMMARY_RECONCILIATION", msg)
        else:
            _add(sh, f"A{rm.summary_row}", "warn", "G2_SUMMARY_RECONCILIATION", msg)

    return out


def _inspect_degradation_reason(wb: WorkbookData, src_path: Path) -> str | None:
    """Inspect source workbook format and ZIP archive for charts, pivot tables, or VBA macros."""
    if wb.format == "csv" or src_path.suffix.lower() == ".csv":
        return (
            "Source workbook is CSV format (.csv does not support cell fills, comments, or multiple sheets); "
            "safely degraded to a standalone Audit & Canonical .xlsx workbook."
        )

    has_charts = wb.complex_objects.charts
    has_pivots = wb.complex_objects.pivot_tables
    has_vba = wb.complex_objects.vba

    # Direct ZIP verification for xl/charts/, xl/pivotTables/, and vbaProject.bin
    if zipfile.is_zipfile(src_path):
        with zipfile.ZipFile(src_path, "r") as zf:
            names = zf.namelist()
            has_charts = has_charts or any(n.startswith("xl/charts/") for n in names)
            has_pivots = has_pivots or any(n.startswith("xl/pivotTables/") for n in names)
            has_vba = has_vba or any(n.rsplit("/", 1)[-1].lower() == "vbaproject.bin" for n in names)

    detected: list[str] = []
    if has_charts:
        detected.append("charts (xl/charts/)")
    if has_pivots:
        detected.append("pivot_tables (xl/pivotTables/)")
    if has_vba:
        detected.append("vba (vbaProject.bin)")

    if detected:
        return (
            f"Source .xlsx contains complex OOXML objects ({', '.join(detected)}); "
            "safely degraded to a standalone Audit & Canonical .xlsx workbook so source charts/pivots/macros are never stripped."
        )
    return None


def _resolve_comment_target_cell(ws: openpyxl.worksheet.worksheet.Worksheet, cell_coord: str) -> Any:
    """Return the openpyxl cell to attach a comment to (resolving merged-range anchors)."""
    target = ws[cell_coord]
    if not isinstance(target, MergedCell):
        return target
    for rng in ws.merged_cells.ranges:
        if cell_coord in rng:
            return ws.cell(row=rng.min_row, column=rng.min_col)
    return target


def export_annotated_copy(
    params: ExportDeliverableParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
) -> ToolEnvelope:
    wb = ctx.workbook()
    assert ctx.workbook_path is not None
    src_path = ctx.workbook_path.resolve()

    records = resolve_export_tables(params, ctx, runtime, require_non_empty=False)
    snapshot = resolve_audit_snapshot(ctx, runtime, records)
    default_sheet = wb.sheets[0].name if wb.sheets else "Sheet1"
    annotations = _collect_annotations(params, snapshot, records, default_sheet)

    degraded_reason = _inspect_degradation_reason(wb, src_path)
    out_path = resolve_deliverable_path(ctx, params.output_name, f"{src_path.stem}_annotated", ".xlsx")

    if degraded_reason is None:
        annotations_applied = _write_normal_annotated_copy(
            src_path=src_path,
            out_path=out_path,
            ctx=ctx,
            records=records,
            snapshot=snapshot,
            annotations=annotations,
        )
    else:
        annotations_applied = _write_fallback_audit_workbook(
            src_path=src_path,
            out_path=out_path,
            ctx=ctx,
            records=records,
            snapshot=snapshot,
            annotations=annotations,
            degraded_reason=degraded_reason,
        )

    data = ExportDeliverableData(
        format="annotated_copy",
        artifact_path=str(out_path),
        artifacts=[str(out_path)],
        table_ids=[r.table_id for r in records],
        degraded_reason=degraded_reason,
        source_unmodified=True,
        annotations_applied=annotations_applied,
    )
    return ok(data, ledger_ref=LedgerRef(artifact_path=str(out_path)))


def _write_normal_annotated_copy(
    *,
    src_path: Path,
    out_path: Path,
    ctx: SessionContext,
    records: list[CanonicalTableRecord],
    snapshot: AuditLedgerSnapshot,
    annotations: list[_ResolvedAnnotation],
) -> int:
    """Copy source `.xlsx`, highlight & comment anomaly cells without mutating values/formulas, and append clean + audit sheets."""
    shutil.copyfile(src_path, out_path)
    op_wb = openpyxl.load_workbook(out_path, data_only=False)

    grouped: dict[tuple[str, str], list[_ResolvedAnnotation]] = {}
    for ann in annotations:
        if ann.sheet in op_wb.sheetnames:
            grouped.setdefault((ann.sheet, ann.cell), []).append(ann)

    applied = 0
    for (sheet_name, cell_coord), items in grouped.items():
        ws = op_wb[sheet_name]
        cell = ws[cell_coord]
        # NEVER mutate cell.value or formulas — only style fill and comment!
        cell.fill = YELLOW_HIGHLIGHT_FILL
        comment_cell = _resolve_comment_target_cell(ws, cell_coord)
        comment_cell.fill = YELLOW_HIGHLIGHT_FILL

        lines = [f"[{it.severity.upper()}] {it.message}" for it in items]
        new_block = "[SheetLens] " + "\n".join(lines)
        if comment_cell.comment is not None and comment_cell.comment.text:
            combined_text = f"{comment_cell.comment.text}\n{new_block}"
            author = comment_cell.comment.author or "SheetLens"
        else:
            combined_text = new_block
            author = "SheetLens"
        comment_cell.comment = Comment(combined_text, author)
        applied += len(items)

    existing_titles = set(op_wb.sheetnames)
    for rec in records:
        cols, rows = fetch_clean_table_data(ctx, rec.table_id)
        title = make_safe_sheet_title(rec.table_name or rec.table_id, existing_titles, prefix="SL_")
        write_canonical_table_sheet(op_wb, title, cols, rows)

    write_audit_summary_sheet(
        op_wb,
        snapshot,
        existing_titles,
        workbook_name=src_path.name,
        degraded_reason=None,
    )

    op_wb.save(out_path)
    op_wb.close()
    return applied


def _write_fallback_audit_workbook(
    *,
    src_path: Path,
    out_path: Path,
    ctx: SessionContext,
    records: list[CanonicalTableRecord],
    snapshot: AuditLedgerSnapshot,
    annotations: list[_ResolvedAnnotation],
    degraded_reason: str,
) -> int:
    """Write a standalone Audit & Canonical `.xlsx` workbook when charts/pivots/VBA or `.csv` trigger safe fallback."""
    op_wb = openpyxl.Workbook()
    ws_findings = op_wb.active
    assert ws_findings is not None
    ws_findings.title = "Anomaly Findings"
    existing_titles: set[str] = {"Anomaly Findings"}

    ws_findings.append(["SheetLens Standalone Audit & Canonical Workbook (Safe Fallback)"])
    ws_findings.cell(row=1, column=1).font = TITLE_FONT
    ws_findings.append(["source_workbook", src_path.name])
    ws_findings.append(["degraded_reason", degraded_reason])
    ws_findings.append([])

    headers = ["sheet", "cell", "severity", "source", "message"]
    ws_findings.append(headers)
    hdr_row = ws_findings.max_row
    for col_idx in range(1, len(headers) + 1):
        c = ws_findings.cell(row=hdr_row, column=col_idx)
        c.font = HEADER_FONT
        c.fill = HEADER_FILL

    for ann in annotations:
        ws_findings.append([ann.sheet, ann.cell, ann.severity, ann.source, ann.message])
        r = ws_findings.max_row
        for col_idx in range(1, len(headers) + 1):
            ws_findings.cell(row=r, column=col_idx).fill = YELLOW_HIGHLIGHT_FILL

    for rec in records:
        cols, rows = fetch_clean_table_data(ctx, rec.table_id)
        title = make_safe_sheet_title(rec.table_name or rec.table_id, existing_titles)
        write_canonical_table_sheet(op_wb, title, cols, rows)

    write_audit_summary_sheet(
        op_wb,
        snapshot,
        existing_titles,
        workbook_name=src_path.name,
        degraded_reason=degraded_reason,
    )

    op_wb.save(out_path)
    op_wb.close()
    return len(annotations)


# ---------------------------------------------------------------------------
# Top-level dispatcher entry point
# ---------------------------------------------------------------------------


register_deliverable_exporter("clean_csv", export_clean_csv)
register_deliverable_exporter("clean_xlsx", export_clean_xlsx)
register_deliverable_exporter("annotated_copy", export_annotated_copy)
get_deliverable_exporter("html_report")


def export_deliverable_impl(
    params: ExportDeliverableParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
) -> ToolEnvelope:
    """Dispatch ``export_deliverable`` by ``params.format``."""
    handler = get_deliverable_exporter(params.format)
    if handler is None:
        raise EngineError(
            ErrorCode.NOT_IMPLEMENTED,
            f"export_deliverable format={params.format!r} is not implemented in this engine build",
        )
    return handler(params, ctx, runtime)
