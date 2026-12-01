"""Read-only SQL AST validation and 3-tier Cell Provenance for ``query_canonical``."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Sequence

import sqlglot
from sqlglot import exp

from .contracts import (
    ROW_EXACT_MAX_ROWS,
    ErrorCode,
    Provenance,
    ProvenanceCellGroup,
    ProvenanceRowRange,
    ProvenanceSummaryRow,
)
from .errors import EngineError
from .session_db import CanonicalTableRecord, SessionDB, quote_ident

# ---------------------------------------------------------------------------
# Read-only DuckDB SQL validation + CTE-aware table extraction
# ---------------------------------------------------------------------------

_ALLOWED_ROOT_EXPS = (exp.Select, exp.Union, exp.Intersect, exp.Except, exp.Values)
_FORBIDDEN_STATEMENT_EXPS = tuple(
    cls
    for cls in (
        getattr(exp, name, None)
        for name in (
            "Create",
            "Drop",
            "Alter",
            "Insert",
            "Update",
            "Delete",
            "Merge",
            "Copy",
            "Attach",
            "Detach",
            "Pragma",
            "Set",
            "Use",
            "Transaction",
            "Commit",
            "Rollback",
            "LoadData",
            "Command",
            "Kill",
            "Show",
            "Describe",
            "Analyze",
            "Vacuum",
        )
    )
    if cls is not None
)
_FORBIDDEN_FUNC_EXPS = tuple(
    cls
    for cls in (
        getattr(exp, name, None)
        for name in ("ReadCSV", "ReadParquet")
    )
    if cls is not None
)
_FORBIDDEN_TABLE_FUNCS = frozenset(
    {
        "read_csv",
        "read_csv_auto",
        "read_parquet",
        "parquet_scan",
        "read_json",
        "read_json_auto",
        "read_json_objects",
        "read_ndjson",
        "read_ndjson_auto",
        "read_xlsx",
        "excel_scan",
        "read_text",
        "read_blob",
        "glob",
        "st_read",
        "sqlite_scan",
        "sqlite_attach",
        "postgres_scan",
        "mysql_scan",
        "iceberg_scan",
        "delta_scan",
        "duckdb_tables",
        "duckdb_columns",
        "duckdb_views",
        "duckdb_databases",
        "duckdb_settings",
        "duckdb_secrets",
        "duckdb_extensions",
        "http_get",
        "getenv",
        "current_setting",
        "pragma_table_info",
        "pragma_database_list",
    }
)
_FILE_LIKE_RE = re.compile(r"(?:[\\/]|(?:\.(?:csv|tsv|xlsx|xlsm|xls|parquet|json|ndjson|duckdb|db|sqlite))$)", re.I)
_INTERNAL_SCHEMA_PREFIXES = ("information_schema", "pg_catalog", "system", "temp")


@dataclass(slots=True)
class ParsedQuery:
    tree: exp.Expression
    physical_tables: list[str]
    table_aliases: dict[str, str]  # lowercase alias -> lowercase physical table name
    referenced_columns: list[str]
    has_star: bool
    uses_internal_src_cols: bool


def _extract_tables_in_scope(node: exp.Expression, visible_ctes: frozenset[str], out: list[str], aliases: dict[str, str]) -> None:
    if isinstance(node, exp.With):
        # Should normally be attached to a Select/SetOp via args["with"], handled below.
        return

    with_clause = (node.args.get("with_") or node.args.get("with")) if hasattr(node, "args") else None
    local_ctes = set(visible_ctes)
    if isinstance(with_clause, exp.With):
        is_rec = bool(with_clause.args.get("recursive"))
        for cte in with_clause.expressions:
            cte_name = cte.alias_or_name.lower()
            if is_rec and cte_name:
                local_ctes.add(cte_name)
            if cte.this is not None:
                _extract_tables_in_scope(cte.this, frozenset(local_ctes), out, aliases)
            if not is_rec and cte_name:
                local_ctes.add(cte_name)

    frozen_ctes = frozenset(local_ctes)

    if isinstance(node, exp.Table):
        if _FORBIDDEN_FUNC_EXPS and isinstance(node.this, _FORBIDDEN_FUNC_EXPS):
            raise EngineError(ErrorCode.READ_ONLY_VIOLATION, "external file-reading table functions are forbidden in query_canonical")
        if isinstance(node.this, (exp.Anonymous, exp.Func)):
            fname = (node.this.name or type(node.this).__name__).lower()
            if fname in _FORBIDDEN_TABLE_FUNCS:
                raise EngineError(ErrorCode.READ_ONLY_VIOLATION, f"table function {fname!r} is forbidden in query_canonical")
            raise EngineError(ErrorCode.READ_ONLY_VIOLATION, f"table-valued function {fname!r} is not permitted in query_canonical")

        db_name = (node.db or "").lower()
        cat_name = (node.catalog or "").lower()
        tname = node.name
        if db_name in _INTERNAL_SCHEMA_PREFIXES or cat_name in _INTERNAL_SCHEMA_PREFIXES:
            raise EngineError(ErrorCode.TABLE_NOT_ALLOWED, f"access to system schema {db_name or cat_name!r} is forbidden")
        if db_name or cat_name:
            raise EngineError(ErrorCode.TABLE_NOT_ALLOWED, f"cross-database/schema table reference {node.sql('duckdb')!r} is forbidden")
        if not tname or _FILE_LIKE_RE.search(tname):
            raise EngineError(ErrorCode.READ_ONLY_VIOLATION, f"direct file/path table reference {tname!r} is forbidden")
        if tname.lower() not in frozen_ctes:
            out.append(tname)
            alias = (node.alias or tname).lower()
            aliases[alias] = tname.lower()
        return

    for key, val in node.args.items():
        if key == "with" or key == "with_":
            continue
        if isinstance(val, exp.Expression):
            _extract_tables_in_scope(val, frozen_ctes, out, aliases)
        elif isinstance(val, list):
            for item in val:
                if isinstance(item, exp.Expression):
                    _extract_tables_in_scope(item, frozen_ctes, out, aliases)


def validate_and_parse_sql(sql: str) -> ParsedQuery:
    """Parse ``sql`` with ``sqlglot(read='duckdb')`` and enforce strict read-only rules."""
    stripped = sql.strip()
    if not stripped:
        raise EngineError(ErrorCode.INVALID_PARAMS, "sql must not be empty")
    try:
        trees = sqlglot.parse(stripped, read="duckdb")
    except sqlglot.errors.ParseError as exc:
        raise EngineError(ErrorCode.SQL_ERROR, f"SQL syntax error: {exc}") from exc

    non_empty = [t for t in trees if t is not None]
    if len(non_empty) != 1:
        raise EngineError(ErrorCode.READ_ONLY_VIOLATION, "only a single read-only SELECT statement is allowed per query_canonical call")

    tree = non_empty[0]
    if not isinstance(tree, _ALLOWED_ROOT_EXPS):
        raise EngineError(
            ErrorCode.READ_ONLY_VIOLATION,
            f"statement type {type(tree).__name__} is forbidden; query_canonical only allows read-only SELECT queries",
        )

    for node in tree.walk():
        if _FORBIDDEN_STATEMENT_EXPS and isinstance(node, _FORBIDDEN_STATEMENT_EXPS):
            raise EngineError(
                ErrorCode.READ_ONLY_VIOLATION,
                f"forbidden SQL operation {type(node).__name__} detected in query",
            )
        if _FORBIDDEN_FUNC_EXPS and isinstance(node, _FORBIDDEN_FUNC_EXPS):
            raise EngineError(ErrorCode.READ_ONLY_VIOLATION, "external file-reading table functions are forbidden")
        if isinstance(node, exp.Anonymous):
            fname = (node.name or "").lower()
            if fname in _FORBIDDEN_TABLE_FUNCS:
                raise EngineError(ErrorCode.READ_ONLY_VIOLATION, f"forbidden DuckDB function {fname!r}")
        if isinstance(node, exp.Command):
            raise EngineError(ErrorCode.READ_ONLY_VIOLATION, "arbitrary SQL Command nodes are forbidden")

    raw_tables: list[str] = []
    aliases: dict[str, str] = {}
    _extract_tables_in_scope(tree, frozenset(), raw_tables, aliases)

    # Deduplicate preserving order.
    dedup_tables: list[str] = []
    seen_lower: set[str] = set()
    for t in raw_tables:
        low = t.lower()
        if low.startswith("_sl_") or low.startswith("duckdb_") or low.startswith("sqlite_") or low.startswith("pragma_"):
            raise EngineError(ErrorCode.TABLE_NOT_ALLOWED, f"internal/system table {t!r} cannot be queried")
        if low not in seen_lower:
            seen_lower.add(low)
            dedup_tables.append(t)

    if not dedup_tables:
        raise EngineError(ErrorCode.TABLE_NOT_ALLOWED, "query must reference at least one verified Canonical Table")

    ref_cols = [c.name for c in tree.find_all(exp.Column) if c.name]
    has_star = any(isinstance(n, exp.Star) for n in tree.walk())
    uses_src = bool(re.search(r"\b__src_(?:workbook|sheet|row|col)\b", sql))
    return ParsedQuery(
        tree=tree,
        physical_tables=dedup_tables,
        table_aliases=aliases,
        referenced_columns=ref_cols,
        has_star=has_star,
        uses_internal_src_cols=uses_src,
    )


# ---------------------------------------------------------------------------
# Row-range compression & Cell Provenance helpers
# ---------------------------------------------------------------------------


def compress_row_ranges(rows: Sequence[int]) -> list[tuple[int, int]]:
    if not rows:
        return []
    ordered = sorted(set(int(r) for r in rows))
    out: list[tuple[int, int]] = [(ordered[0], ordered[0])]
    for r in ordered[1:]:
        if r == out[-1][1] + 1:
            out[-1] = (out[-1][0], r)
        else:
            out.append((r, r))
    return out


def _mapped_cells_for_row(
    table: CanonicalTableRecord,
    row: int,
    referenced_cols: Sequence[str],
    src_col_override: str | None = None,
) -> list[str]:
    if src_col_override:
        return [f"{table.sheet}!{src_col_override}{row}"]
    col_map: dict[str, str] = table.source_coordinates.get("column_map", {})
    if not col_map:
        return []
    lower_map = {k.lower(): v for k, v in col_map.items()}
    chosen: list[str] = []
    seen: set[str] = set()
    for col_name in referenced_cols:
        letter = lower_map.get(col_name.lower())
        if letter and letter not in seen:
            seen.add(letter)
            chosen.append(f"{table.sheet}!{letter}{row}")
    if not chosen:
        for letter in list(col_map.values())[:6]:
            if letter not in seen:
                seen.add(letter)
                chosen.append(f"{table.sheet}!{letter}{row}")
    return chosen


def _table_workbook_id(table: CanonicalTableRecord) -> str:
    return table.workbook_id or str(table.source_coordinates.get("__src_workbook") or "wb_01")


def _excluded_summary_rows(
    tables: Sequence[CanonicalTableRecord], *, include_workbook_id: bool = False
) -> list[ProvenanceSummaryRow]:
    out: list[ProvenanceSummaryRow] = []
    for t in tables:
        wb_id = _table_workbook_id(t) if include_workbook_id else None
        for s in t.excluded_summary_rows:
            out.append(
                ProvenanceSummaryRow(
                    table_id=t.table_id,
                    sheet=t.sheet,
                    row=int(s["row"]),
                    level=s["level"],
                    workbook_id=wb_id,
                )
            )
    return out


def _is_whitelisted_single_table_select(tree: exp.Expression) -> tuple[bool, bool]:
    """Return ``(is_single_table_simple, is_aggregated)``.

    Strict whitelist: single-table ``Select`` with no ``WITH``, no ``JOIN``,
    no subqueries, no set operations, no window functions, no ``UNPIVOT``/``PIVOT``.
    """
    if not isinstance(tree, exp.Select):
        return False, False
    if tree.args.get("with") is not None:
        return False, False
    if tree.args.get("joins") or tree.args.get("pivots") or tree.args.get("having") is not None:
        return False, False
    for node in tree.walk():
        if node is tree:
            continue
        if isinstance(node, (exp.Select, exp.Subquery, exp.Union, exp.Intersect, exp.Except, exp.Window, exp.Pivot)):
            return False, False
    has_agg = bool(tree.args.get("group") is not None or any(isinstance(n, exp.AggFunc) for n in tree.walk()))
    return True, has_agg


def _json_scalar(v: Any) -> str | int | float | bool | None:
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    return str(v)


def _fetch_single_table_contributing_rows(
    db: SessionDB,
    tree: exp.Select,
    table: CanonicalTableRecord,
    *,
    is_aggregated: bool,
) -> list[tuple[int, str | None]] | None:
    """Return contributing ``(__src_row, __src_col)`` rows, or ``None`` if > ROW_EXACT_MAX_ROWS or query error."""
    has_src_col = any(
        r[0] == "__src_col"
        for r in db.fetchall(
            "SELECT column_name FROM information_schema.columns WHERE table_schema='main' AND table_name=?",
            [table.table_id],
        )
    )
    src_col_expr = "__src_col" if has_src_col else "NULL::VARCHAR"

    from_clause = tree.args.get("from_")
    where_clause = tree.args.get("where")
    if from_clause is None:
        return None

    parts = [f"SELECT DISTINCT __src_row, {src_col_expr} {from_clause.sql('duckdb')}"]
    if where_clause is not None:
        parts.append(where_clause.sql("duckdb"))
    # For non-aggregated queries with ORDER BY + LIMIT (e.g. top-5 rows), scope to returned rows.
    if not is_aggregated:
        if tree.args.get("order") is not None:
            parts.append(tree.args["order"].sql("duckdb"))
        if tree.args.get("limit") is not None:
            parts.append(tree.args["limit"].sql("duckdb"))
        if tree.args.get("offset") is not None:
            parts.append(tree.args["offset"].sql("duckdb"))

    probe_sql = f"SELECT * FROM ({' '.join(parts)}) _p LIMIT {ROW_EXACT_MAX_ROWS + 1}"
    try:
        rows = db.fetchall(probe_sql, timeout_s=5.0)
    except Exception:
        return None
    if len(rows) > ROW_EXACT_MAX_ROWS:
        return None
    return [(int(r[0]), str(r[1]) if r[1] else None) for r in rows]


def _build_group_compressed_provenance(
    db: SessionDB,
    tree: exp.Select,
    table: CanonicalTableRecord,
    referenced_cols: Sequence[str],
    excluded_summaries: list[ProvenanceSummaryRow],
    *,
    include_workbook_id: bool = False,
) -> Provenance | None:
    """Strictly whitelisted single-table aggregation -> ``group_compressed``.

    Extracts ``FROM + WHERE + GROUP BY`` via ``sqlglot(read='duckdb')`` to run a
    companion query collecting contributing ``__src_row`` values per group. Any
    AST/SQL failure returns ``None`` so the caller silently degrades to ``query_scoped``.
    """
    try:
        if tree.args.get("having") is not None:
            return None
        from_clause = tree.args.get("from_")
        if from_clause is None:
            return None

        group_clause = tree.args.get("group")
        group_exprs = list(group_clause.expressions) if isinstance(group_clause, exp.Group) else []
        # Reject positional GROUP BY (e.g. GROUP BY 1) or GROUPING SETS / ROLLUP / CUBE.
        if isinstance(group_clause, exp.Group) and (group_clause.args.get("grouping_sets") or group_clause.args.get("cube") or group_clause.args.get("rollup")):
            return None
        for ge in group_exprs:
            if isinstance(ge, exp.Literal) and ge.is_int:
                return None

        group_selects: list[str] = []
        group_keys: list[str] = []
        for idx, ge in enumerate(group_exprs):
            alias = ge.name if isinstance(ge, exp.Column) and ge.name else f"group_{idx + 1}"
            group_selects.append(f"{ge.sql('duckdb')} AS {quote_ident(alias)}")
            group_keys.append(alias)

        where_sql = f" {tree.args['where'].sql('duckdb')}" if tree.args.get("where") is not None else ""
        from_sql = from_clause.sql("duckdb")
        if group_selects:
            grp_sql = ", ".join(ge.sql("duckdb") for ge in group_exprs)
            companion_sql = (
                f"SELECT {', '.join(group_selects)}, list(DISTINCT __src_row ORDER BY __src_row) AS __sl_rows "
                f"{from_sql}{where_sql} GROUP BY {grp_sql}"
            )
        else:
            companion_sql = (
                f"SELECT list(DISTINCT __src_row ORDER BY __src_row) AS __sl_rows "
                f"{from_sql}{where_sql}"
            )

        rows = db.fetchall(companion_sql, timeout_s=5.0)
    except Exception:
        return None

    group_ranges: list[ProvenanceRowRange] = []
    sample_cells: list[str] = []
    tbl_wb_id = _table_workbook_id(table)
    item_wb_id = tbl_wb_id if include_workbook_id else None
    for row in rows:
        if group_keys:
            key_dict = {group_keys[i]: _json_scalar(row[i]) for i in range(len(group_keys))}
            raw_src_rows = row[len(group_keys)] or []
        else:
            key_dict = {}
            raw_src_rows = row[0] or []
        compressed = compress_row_ranges(raw_src_rows)
        group_ranges.append(
            ProvenanceRowRange(
                table_id=table.table_id,
                sheet=table.sheet,
                group_key=key_dict,
                row_ranges=compressed,
                workbook_id=item_wb_id,
            )
        )
        if len(sample_cells) < 10 and raw_src_rows:
            for c in _mapped_cells_for_row(table, int(raw_src_rows[0]), referenced_cols):
                if len(sample_cells) < 10 and c not in sample_cells:
                    sample_cells.append(c)

    return Provenance(
        granularity="group_compressed",
        tables=[table.table_id],
        workbooks={table.table_id: tbl_wb_id},
        group_ranges=group_ranges,
        excluded_summary_rows=excluded_summaries,
        sample_cells=sample_cells,
    )


def _table_row_ranges(table: CanonicalTableRecord) -> list[tuple[int, int]]:
    raw = table.source_coordinates.get("row_ranges", [])
    out: list[tuple[int, int]] = []
    for pair in raw:
        if isinstance(pair, (list, tuple)) and len(pair) == 2:
            out.append((int(pair[0]), int(pair[1])))
    return out


def _filtered_single_table_row_ranges(
    db: SessionDB,
    tree: exp.Select,
    table: CanonicalTableRecord,
) -> list[tuple[int, int]] | None:
    if tree.args.get("where") is None or tree.args.get("from_") is None:
        return None
    try:
        sql = f"SELECT DISTINCT __src_row {tree.args['from_'].sql('duckdb')} {tree.args['where'].sql('duckdb')} ORDER BY __src_row"
        rows = [int(r[0]) for r in db.fetchall(sql, timeout_s=5.0)]
        return compress_row_ranges(rows)
    except Exception:
        return None


def compute_provenance(
    db: SessionDB,
    parsed: ParsedQuery,
    tables: Sequence[CanonicalTableRecord],
    *,
    multi_workbook: bool = False,
) -> Provenance:
    """Compute honest 3-tier Cell Provenance (``row_exact`` / ``group_compressed`` / ``query_scoped``)."""
    wb_map = {t.table_id: _table_workbook_id(t) for t in tables}
    include_item_wb = multi_workbook or any(wb != "wb_01" for wb in wb_map.values())
    excluded = _excluded_summary_rows(tables, include_workbook_id=include_item_wb)
    ref_cols = parsed.referenced_columns

    is_single_simple, is_agg = _is_whitelisted_single_table_select(parsed.tree)
    if is_single_simple and len(tables) == 1:
        tbl = tables[0]
        item_wb_id = wb_map[tbl.table_id] if include_item_wb else None
        assert isinstance(parsed.tree, exp.Select)
        small_rows = _fetch_single_table_contributing_rows(db, parsed.tree, tbl, is_aggregated=is_agg)
        if small_rows is not None:
            exact_groups: list[ProvenanceCellGroup] = []
            sample_cells: list[str] = []
            for r, src_col in small_rows:
                cells = _mapped_cells_for_row(tbl, r, ref_cols, src_col_override=src_col)
                exact_groups.append(
                    ProvenanceCellGroup(
                        table_id=tbl.table_id,
                        sheet=tbl.sheet,
                        row=r,
                        cells=cells,
                        workbook_id=item_wb_id,
                    )
                )
                for c in cells:
                    if len(sample_cells) < 12 and c not in sample_cells:
                        sample_cells.append(c)
            return Provenance(
                granularity="row_exact",
                tables=[tbl.table_id],
                workbooks=wb_map,
                exact_cells=exact_groups,
                group_ranges=[
                    ProvenanceRowRange(
                        table_id=tbl.table_id,
                        sheet=tbl.sheet,
                        group_key={},
                        row_ranges=compress_row_ranges([r for r, _ in small_rows]),
                        workbook_id=item_wb_id,
                    )
                ],
                excluded_summary_rows=excluded,
                sample_cells=sample_cells,
            )

        if is_agg:
            grouped = _build_group_compressed_provenance(
                db, parsed.tree, tbl, ref_cols, excluded, include_workbook_id=include_item_wb
            )
            if grouped is not None:
                return grouped

    # Fallback / complex multi-table / CTE / JOIN / window / >20 unaggregated rows -> query_scoped.
    scoped_ranges: list[ProvenanceRowRange] = []
    sample_cells = []
    for idx, tbl in enumerate(tables):
        ranges = (
            _filtered_single_table_row_ranges(db, parsed.tree, tbl)
            if (is_single_simple and len(tables) == 1 and isinstance(parsed.tree, exp.Select))
            else None
        )
        if ranges is None:
            ranges = _table_row_ranges(tbl)
        scoped_ranges.append(
            ProvenanceRowRange(
                table_id=tbl.table_id,
                sheet=tbl.sheet,
                group_key={},
                row_ranges=ranges,
                workbook_id=wb_map[tbl.table_id] if include_item_wb else None,
            )
        )
        if len(sample_cells) < 10 and ranges:
            for c in _mapped_cells_for_row(tbl, ranges[0][0], ref_cols):
                if len(sample_cells) < 10 and c not in sample_cells:
                    sample_cells.append(c)

    return Provenance(
        granularity="query_scoped",
        tables=[t.table_id for t in tables],
        workbooks=wb_map,
        group_ranges=scoped_ranges,
        excluded_summary_rows=excluded,
        sample_cells=sample_cells,
    )
