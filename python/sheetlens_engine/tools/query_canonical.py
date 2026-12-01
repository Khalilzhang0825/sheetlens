"""``query_canonical`` tool: read-only DuckDB SQL, persistent ``query_id`` cache, 3-tier Provenance & Query Traps."""

from __future__ import annotations

from ..contracts import (
    NOTICE_CAP_CLAMPED,
    QUERY_PREVIEW_CAP,
    QUERY_TIMEOUT_SECONDS,
    ErrorCode,
    GateTrapItem,
    LedgerRef,
    QueryCanonicalData,
    QueryCanonicalParams,
    QueryColumn,
    RuntimeContext,
)
from ..envelope import ok
from ..errors import EngineError
from ..provenance import compute_provenance, validate_and_parse_sql
from ..query_traps import scan_query_traps
from ..reader import to_jsonable
from ..registry import tool
from ..session import SessionContext
from ..session_db import CanonicalTableRecord, quote_ident

_INTERNAL_SRC_COLS = frozenset({"__src_workbook", "__src_sheet", "__src_row", "__src_col"})


@tool("query_canonical")
def query_canonical(params: QueryCanonicalParams, ctx: SessionContext, runtime: RuntimeContext):
    notices: list[GateTrapItem] = []
    preview_limit = params.preview_limit
    if preview_limit > QUERY_PREVIEW_CAP:
        preview_limit = QUERY_PREVIEW_CAP
        notices.append(
            GateTrapItem(
                kind="notice",
                id=NOTICE_CAP_CLAMPED,
                severity="WARN",
                message=f"query_canonical preview_limit={params.preview_limit} exceeded hard cap {QUERY_PREVIEW_CAP}; clamped to {QUERY_PREVIEW_CAP}",
                details={"requested": params.preview_limit, "clamped": QUERY_PREVIEW_CAP},
            )
        )

    parsed = validate_and_parse_sql(params.sql)
    db = ctx.db

    active_tables = db.list_canonical_tables(active_only=True)
    by_lower: dict[str, CanonicalTableRecord] = {t.table_id.lower(): t for t in active_tables}
    allowed_lower = {a.lower() for a in runtime.allowed_tables} if runtime.allowed_tables is not None else None

    resolved_tables: list[CanonicalTableRecord] = []
    for raw_name in parsed.physical_tables:
        rec = by_lower.get(raw_name.lower())
        if rec is None:
            raise EngineError(
                ErrorCode.UNKNOWN_TABLE,
                f"table {raw_name!r} is not a registered Canonical Table; normalize_region must run first",
            )
        if rec.status not in ("query_ready", "overridden") or not db.table_exists(rec.table_id):
            raise EngineError(
                ErrorCode.TABLE_NOT_ALLOWED,
                f"table {rec.table_id!r} has status {rec.status!r} and is not query-ready",
            )
        if allowed_lower is not None and rec.table_id.lower() not in allowed_lower:
            raise EngineError(
                ErrorCode.TABLE_NOT_ALLOWED,
                f"table {rec.table_id!r} is not in runtime allowed_tables",
            )
        resolved_tables.append(rec)

    body = params.sql.strip().rstrip(";")
    exec_sql = body
    if not parsed.uses_internal_src_cols:
        # Probe column names without materializing, stripping hidden __src_* columns unless explicitly requested.
        desc = db.execute(f"SELECT * FROM ({body}) _sl_probe LIMIT 0", timeout_s=QUERY_TIMEOUT_SECONDS).description
        col_names = [d[0] for d in desc]
        visible_cols = [c for c in col_names if c not in _INTERNAL_SRC_COLS]
        if visible_cols and len(visible_cols) < len(col_names):
            exec_sql = f"SELECT {', '.join(quote_ident(c) for c in visible_cols)} FROM ({body}) _sl_vis"

    cached = db.cache_query(
        exec_sql,
        table_ids=[t.table_id for t in resolved_tables],
        timeout_s=QUERY_TIMEOUT_SECONDS,
    )

    provenance = compute_provenance(db, parsed, resolved_tables, multi_workbook=ctx.has_multiple_workbooks())
    all_rows_raw = db.fetch_cached_rows(cached.query_id)
    traps = scan_query_traps(parsed, cached.columns, all_rows_raw, resolved_tables)

    db.update_query_metadata(
        cached.query_id,
        provenance=provenance.model_dump(mode="json"),
        query_traps=[t.model_dump(mode="json") for t in traps],
    )

    preview_rows = [
        {k: to_jsonable(v) for k, v in row.items()}
        for row in all_rows_raw[:preview_limit]
    ]

    return ok(
        QueryCanonicalData(
            query_id=cached.query_id,
            columns=[QueryColumn(name=c["name"], type=c["type"]) for c in cached.columns],
            total_rows=cached.total_rows,
            preview_rows=preview_rows,
            truncated=cached.total_rows > len(preview_rows),
            provenance=provenance,
            query_traps=traps,
        ),
        gates_and_traps=[*notices, *traps],
        ledger_ref=LedgerRef(query_id=cached.query_id),
    )
