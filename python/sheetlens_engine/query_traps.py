"""Query-level Analytical Traps for ``query_canonical``.

Checks three deterministic traps on every query result:
1. ``TRAP_SMALL_BASE`` – percentage/rate/ratio column with small denominator/count (``N < 30``).
2. ``TRAP_TOP1_CONCENTRATION`` – grouped breakdown (>=2 non-negative rows) where top-1 share > 60%.
3. ``TRAP_WHERE_GHOST_GROUP`` – ``WHERE`` filter predicate targeting a column with registered
   table-level Ghost Group collisions in ``_sl_canonical_tables.table_traps``.
"""

from __future__ import annotations

import math
import re
import unicodedata
from typing import Any, Sequence

from sqlglot import exp

from .contracts import (
    TRAP_GHOST_GROUP,
    TRAP_SMALL_BASE,
    TRAP_TOP1_CONCENTRATION,
    TRAP_WHERE_GHOST_GROUP,
    GateTrapItem,
)
from .provenance import ParsedQuery
from .session_db import CanonicalTableRecord

_RATE_COL_RE = re.compile(
    r"(?:率|比|占比|比例|pct|percent|rate|ratio|share|margin|conversion)",
    re.I,
)
_BASE_COUNT_COL_RE = re.compile(
    r"(?:人数|期初|样本|客流|数量|订单|次数|总[数人]|基数|分母|(?:^|_)(?:n|cnt|count|base|sample|denom|pop|headcount)(?:$|_))",
    re.I,
)
_NON_ADDITIVE_COL_RE = re.compile(
    r"(?:率|比|占比|比例|均|平均|单价|客单价|id|code|编码|编号|单号|rate|ratio|pct|percent|share|avg|mean|median|price|margin)",
    re.I,
)
_STRING_COL_TYPES = {"VARCHAR", "TEXT", "STRING", "CHAR"}


def _detect_small_base(
    parsed: ParsedQuery,
    columns: Sequence[dict[str, Any]],
    all_rows: Sequence[dict[str, Any]],
    tables: Sequence[CanonicalTableRecord],
) -> list[GateTrapItem]:
    if not all_rows:
        return []
    col_names = [c["name"] for c in columns]
    rate_cols = [n for n in col_names if _RATE_COL_RE.search(n)]
    if not rate_cols:
        # Also detect SQL-computed percentage/ratio expressions (e.g. `a / b AS ratio` or `* 100.0 /`)
        has_div_expr = any(isinstance(n, exp.Div) for n in parsed.tree.walk())
        if not has_div_expr:
            return []
        # Check float columns when SQL explicitly divides and has a count/base column
        rate_cols = [c["name"] for c in columns if "DOUBLE" in c["type"].upper() or "FLOAT" in c["type"].upper() or "DECIMAL" in c["type"].upper()]
        if not rate_cols:
            return []

    base_cols = [n for n in col_names if _BASE_COUNT_COL_RE.search(n) and n not in rate_cols]
    small_hits: list[dict[str, Any]] = []

    if base_cols:
        for r_idx, row in enumerate(all_rows):
            has_rate = any(isinstance(row.get(rc), (int, float)) and not isinstance(row.get(rc), bool) for rc in rate_cols)
            if not has_rate:
                continue
            for bc in base_cols:
                bv = row.get(bc)
                if isinstance(bv, (int, float)) and not isinstance(bv, bool) and 0 < float(bv) < 30:
                    small_hits.append({"row_index": r_idx, "base_column": bc, "base_value": bv, "rate_columns": rate_cols})
                    break
    else:
        # If no base column was projected in SELECT, inspect if SQL used COUNT(...) or if a small-base
        # count column exists on a single referenced small table? Only flag when an explicit base column
        # or COUNT(*) / small-N table aggregate rate is clearly < 30.
        count_like = [
            n
            for n in col_names
            if n not in rate_cols and any(tok in n.lower() for tok in ("count", "cnt", "num", "n", "人", "数", "样本"))
        ]
        for r_idx, row in enumerate(all_rows):
            for cc in count_like:
                cv = row.get(cc)
                if isinstance(cv, (int, float)) and not isinstance(cv, bool) and 0 < float(cv) < 30:
                    small_hits.append({"row_index": r_idx, "base_column": cc, "base_value": cv, "rate_columns": rate_cols})
                    break
        if not small_hits and len(tables) == 1 and 0 < tables[0].row_count < 30 and any(isinstance(n, exp.AggFunc) for n in parsed.tree.walk()):
            small_hits.append(
                {
                    "row_index": 0,
                    "base_column": f"{tables[0].table_id}.row_count",
                    "base_value": tables[0].row_count,
                    "rate_columns": rate_cols,
                }
            )

    if not small_hits:
        return []

    first = small_hits[0]
    return [
        GateTrapItem(
            kind="trap",
            id=TRAP_SMALL_BASE,
            severity="WARN",
            message=(
                f"Small-base percentage warning: {len(small_hits)} row(s) compute/display rate/ratio ({', '.join(rate_cols[:3])}) "
                f"over a small denominator ({first['base_column']}={first['base_value']:g} < 30)"
            ),
            table_id=tables[0].table_id if len(tables) == 1 else None,
            details={"hits": small_hits[:10], "total_small_base_rows": len(small_hits), "threshold": 30},
        )
    ]


def _detect_top1_concentration(
    columns: Sequence[dict[str, Any]],
    all_rows: Sequence[dict[str, Any]],
    tables: Sequence[CanonicalTableRecord],
) -> list[GateTrapItem]:
    if len(all_rows) < 2:
        return []

    has_group_label = any(
        any(tok in c["type"].upper() for tok in _STRING_COL_TYPES) or "DATE" in c["type"].upper()
        for c in columns
    )
    if not has_group_label:
        return []

    traps: list[GateTrapItem] = []
    for col in columns:
        cname = col["name"]
        ctype = col["type"].upper()
        if any(tok in ctype for tok in (*_STRING_COL_TYPES, "DATE", "TIME", "BOOL")):
            continue
        if _NON_ADDITIVE_COL_RE.search(cname) or _BASE_COUNT_COL_RE.search(cname):
            # Only check concentration on non-rate/non-ID additive numeric metrics (or allow counts if >100?
            # Skip rates/ids; allow counts only if no other metric? Actually checking non-rate/non-id additive metrics
            # including count/sales/revenue is helpful unless base count is tiny).
            if _NON_ADDITIVE_COL_RE.search(cname):
                continue

        vals = [
            float(row[cname])
            for row in all_rows
            if isinstance(row.get(cname), (int, float))
            and not isinstance(row.get(cname), bool)
            and math.isfinite(float(row[cname]))
        ]
        if len(vals) < 2 or min(vals) < 0:
            continue
        total = sum(vals)
        if total <= 0:
            continue
        top1 = max(vals)
        share = top1 / total
        if share > 0.60:
            traps.append(
                GateTrapItem(
                    kind="trap",
                    id=TRAP_TOP1_CONCENTRATION,
                    severity="WARN",
                    message=(
                        f"Top-1 concentration alert in '{cname}': largest row accounts for {share * 100:.1f}% "
                        f"({top1:g} / {total:g} > 60%)"
                    ),
                    table_id=tables[0].table_id if len(tables) == 1 else None,
                    details={
                        "column": cname,
                        "top1_value": top1,
                        "total": round(total, 6),
                        "share": round(share, 4),
                        "threshold": 0.60,
                    },
                )
            )
    return traps


def _extract_where_string_filters(tree: exp.Expression) -> list[tuple[str | None, str, list[str]]]:
    """Return ``[(table_or_alias_or_None, column_name, [literal_values])]`` from WHERE clauses."""
    filters: list[tuple[str | None, str, list[str]]] = []
    for where in tree.find_all(exp.Where):
        for pred in where.find_all((exp.EQ, exp.NEQ, exp.In, exp.Like, exp.ILike)):
            col_node = pred.this
            if not isinstance(col_node, exp.Column) or not col_node.name:
                continue
            tbl_ref = col_node.table.lower() if col_node.table else None
            col_name = col_node.name

            literals: list[str] = []
            if isinstance(pred, exp.In):
                for item in pred.expressions:
                    if isinstance(item, exp.Literal) and item.is_string:
                        literals.append(str(item.this))
            else:
                rhs = pred.expression
                if isinstance(rhs, exp.Literal) and rhs.is_string:
                    literals.append(str(rhs.this))
            if literals:
                filters.append((tbl_ref, col_name, literals))
    return filters


def _detect_where_ghost_group_linkage(
    parsed: ParsedQuery,
    tables: Sequence[CanonicalTableRecord],
) -> list[GateTrapItem]:
    filters = _extract_where_string_filters(parsed.tree)
    if not filters:
        return []

    by_id_lower = {t.table_id.lower(): t for t in tables}
    # Index registered TRAP_GHOST_GROUP metadata per (table_id, col_lower)
    ghost_index: dict[tuple[str, str], dict[str, Any]] = {}
    for t in tables:
        for trap in t.table_traps:
            if trap.get("id") == TRAP_GHOST_GROUP:
                details = trap.get("details") or {}
                cname = details.get("column")
                if isinstance(cname, str) and cname:
                    ghost_index[(t.table_id.lower(), cname.lower())] = details

    if not ghost_index:
        return []

    traps: list[GateTrapItem] = []
    seen_alerts: set[tuple[str, str]] = set()

    for tbl_ref, col_name, filter_literals in filters:
        target_tables: list[CanonicalTableRecord]
        if tbl_ref:
            resolved_id = parsed.table_aliases.get(tbl_ref, tbl_ref)
            tbl_obj = by_id_lower.get(resolved_id)
            target_tables = [tbl_obj] if tbl_obj is not None else list(tables)
        else:
            target_tables = list(tables)

        for t in target_tables:
            details = ghost_index.get((t.table_id.lower(), col_name.lower()))
            if details is None:
                continue
            key = (t.table_id.lower(), col_name.lower())
            if key in seen_alerts:
                continue
            seen_alerts.add(key)

            collisions = details.get("collisions") or []
            all_variants = details.get("variants") or []
            matched_excluded: list[str] = []
            for lit in filter_literals:
                canon_lit = unicodedata.normalize("NFKC", lit).strip().lower()
                for c in collisions:
                    if c.get("canonical") == canon_lit or any(lit.rstrip("%") in v for v in c.get("variants", [])):
                        for v in c.get("variants", []):
                            if v != lit and v not in matched_excluded:
                                matched_excluded.append(v)

            excluded_list = matched_excluded or all_variants
            traps.append(
                GateTrapItem(
                    kind="trap",
                    id=TRAP_WHERE_GHOST_GROUP,
                    severity="WARN",
                    message=(
                        f"WHERE filter on '{t.table_id}.{col_name}' ({filter_literals}) hits a known Ghost-Group column; "
                        f"colliding variant(s) {excluded_list} exist in the table and may be missed without TRIM/LOWER/NFKC normalization"
                    ),
                    table_id=t.table_id,
                    details={
                        "table_id": t.table_id,
                        "column": col_name,
                        "filter_values": filter_literals,
                        "potentially_missed_variants": excluded_list,
                        "collisions": collisions,
                    },
                )
            )
    return traps


def scan_query_traps(
    parsed: ParsedQuery,
    columns: Sequence[dict[str, Any]],
    all_rows: Sequence[dict[str, Any]],
    tables: Sequence[CanonicalTableRecord],
) -> list[GateTrapItem]:
    return [
        *_detect_small_base(parsed, columns, all_rows, tables),
        *_detect_top1_concentration(columns, all_rows, tables),
        *_detect_where_ghost_group_linkage(parsed, tables),
    ]
