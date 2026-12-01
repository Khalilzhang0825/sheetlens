"""Structured 4-bucket cross-table Reconciliation Summary engine.

Computes 4 mutually exclusive, exhaustive discrepancy buckets between two
Canonical Tables stored in the session DuckDB:
1. ``left_only``: keys present only in left table (with exact source coordinates)
2. ``right_only``: keys present only in right table (with exact source coordinates)
3. ``value_delta``: exact key matches whose pre-aggregated numeric values differ
4. ``suspected_key_collision``: unmatched keys that match after normalization
   (TRIM, case-folding, stripping leading zeros, stripping dashes/spaces) OR
   duplicate-key collisions, with original keys, amount impact, and exact source
   coordinates.

Guarantees closed bridge arithmetic:
``left_total - right_total ≈ left_only.total_amount - right_only.total_amount
  + value_delta.net_delta + suspected_key_collision.net_delta``
"""

from __future__ import annotations

import decimal
import math
import re
from dataclasses import dataclass, field
from typing import Any

from .contracts import (
    ErrorCode,
    ReconciliationBridge,
    ReconciliationKeyCollisionBucket,
    ReconciliationKeyCollisionSample,
    ReconciliationSideOnlyBucket,
    ReconciliationSideOnlySample,
    ReconciliationSummaryData,
    ReconciliationValueDeltaBucket,
    ReconciliationValueDeltaSample,
    SourceCellCoord,
)
from .errors import EngineError
from .session_db import CanonicalTableRecord, SessionDB, quote_ident

_STRIP_SEP_RE = re.compile(r"[\s\u3000\-_/]+")
_LEADING_ZERO_RE = re.compile(r"(?<![0-9])0+(?=[0-9])")


def normalize_reconciliation_key(raw: str) -> str:
    """Normalize a key for suspected key-format collision matching.

    Applies TRIM, case-folding, separator stripping (spaces, full-width spaces,
    hyphens, underscores, slashes), and leading-zero stripping before digits
    (preserving a single ``"0"`` when all-zeros).
    """
    trimmed = raw.strip().lower()
    compact = _STRIP_SEP_RE.sub("", trimmed)
    if not compact:
        return ""
    return _LEADING_ZERO_RE.sub("", compact)


def _to_float(val: Any) -> float:
    if val is None or isinstance(val, bool):
        return 0.0
    if isinstance(val, (int, float, decimal.Decimal)):
        f = float(val)
        return 0.0 if (math.isnan(f) or math.isinf(f)) else f
    try:
        cleaned = str(val).strip().replace(",", "")
        f = float(cleaned)
        return 0.0 if (math.isnan(f) or math.isinf(f)) else f
    except (ValueError, TypeError):
        return 0.0


def _to_key_str(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, float) and val.is_integer():
        return str(int(val))
    return str(val)


@dataclass
class _KeyGroup:
    key: str
    amount: float = 0.0
    row_count: int = 0
    values: list[float] = field(default_factory=list)
    coords: list[SourceCellCoord] = field(default_factory=list)


def _validate_table(
    db: SessionDB,
    table_name: str,
    allowed_tables: list[str] | None,
) -> CanonicalTableRecord:
    if allowed_tables is not None:
        allow_lower = {t.lower() for t in allowed_tables}
        if table_name.lower() not in allow_lower:
            raise EngineError(
                ErrorCode.TABLE_NOT_ALLOWED,
                f"table {table_name!r} is not in runtime allowed_tables",
            )
    rec = db.get_canonical_table(table_name)
    if rec is None or not db.table_exists(rec.table_id):
        raise EngineError(ErrorCode.UNKNOWN_TABLE, f"canonical table {table_name!r} not found")
    if rec.status not in ("query_ready", "overridden"):
        raise EngineError(
            ErrorCode.TABLE_NOT_ALLOWED,
            f"canonical table {table_name!r} has status={rec.status!r} and is not query_ready/overridden",
        )
    return rec


def _load_side_groups(
    db: SessionDB,
    rec: CanonicalTableRecord,
    key_col: str,
    value_col: str,
) -> tuple[dict[str, _KeyGroup], int]:
    """Read (key, value, provenance coords) from DuckDB and pre-aggregate by exact raw key."""
    table_ident = quote_ident(rec.table_id)
    cols_meta = db.fetchall(f"DESCRIBE {table_ident}")
    col_names = [str(r[0]) for r in cols_meta]
    col_lookup = {c.lower(): c for c in col_names}

    actual_key = col_lookup.get(key_col.lower())
    if actual_key is None:
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"column {key_col!r} not found in table {rec.table_id!r} (available: {[c for c in col_names if not c.startswith('__src_')]})",
        )
    actual_val = col_lookup.get(value_col.lower())
    if actual_val is None:
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"column {value_col!r} not found in table {rec.table_id!r} (available: {[c for c in col_names if not c.startswith('__src_')]})",
        )

    has_wb = "__src_workbook" in col_names
    has_sheet = "__src_sheet" in col_names
    has_row = "__src_row" in col_names

    col_map: dict[str, str] = {}
    if isinstance(rec.source_coordinates, dict):
        raw_map = rec.source_coordinates.get("column_map")
        if isinstance(raw_map, dict):
            col_map = {str(k).lower(): str(v) for k, v in raw_map.items()}
    val_col_letter = col_map.get(actual_val.lower()) or col_map.get(actual_key.lower())

    wb_expr = quote_ident("__src_workbook") if has_wb else f"'{rec.workbook_id}'"
    sheet_expr = quote_ident("__src_sheet") if has_sheet else f"'{rec.sheet}'"
    row_expr = quote_ident("__src_row") if has_row else "ROW_NUMBER() OVER ()"

    sql = (
        f"SELECT {quote_ident(actual_key)}, {quote_ident(actual_val)}, "
        f"{wb_expr}, {sheet_expr}, {row_expr} "
        f"FROM {table_ident}"
    )
    rows = db.fetchall(sql)

    groups: dict[str, _KeyGroup] = {}
    for k_raw, v_raw, wb_id, sheet_name, row_num in rows:
        key_str = _to_key_str(k_raw)
        val_f = _to_float(v_raw)
        row_i = max(1, int(row_num or 1))
        cell_ref = f"{val_col_letter}{row_i}" if val_col_letter else None
        coord = SourceCellCoord(
            workbook_id=str(wb_id or rec.workbook_id or "wb_01"),
            sheet=str(sheet_name or rec.sheet),
            row=row_i,
            cell=cell_ref,
        )
        grp = groups.get(key_str)
        if grp is None:
            grp = _KeyGroup(key=key_str)
            groups[key_str] = grp
        grp.amount += val_f
        grp.row_count += 1
        grp.values.append(val_f)
        grp.coords.append(coord)

    return groups, len(rows)


def _is_exact_duplicate_key_collision(
    lg: _KeyGroup,
    rg: _KeyGroup,
    tolerance: float,
) -> bool:
    """Detect accidental duplicate-row posting on an exact key (e.g. [300, 300] vs [300])."""
    if lg.row_count == 1 and rg.row_count == 1:
        return False
    # Check if left has repeated identical entries where a single entry (or subset) matches right
    if lg.row_count > rg.row_count and lg.row_count > 1:
        if any(abs(v - rg.amount) <= tolerance for v in lg.values):
            return True
        if len({round(v, 6) for v in lg.values}) == 1 and abs(lg.values[0] * rg.row_count - rg.amount) <= tolerance:
            return True
    if rg.row_count > lg.row_count and rg.row_count > 1:
        if any(abs(v - lg.amount) <= tolerance for v in rg.values):
            return True
        if len({round(v, 6) for v in rg.values}) == 1 and abs(rg.values[0] * lg.row_count - lg.amount) <= tolerance:
            return True
    return False


def reconcile_canonical_tables(
    db: SessionDB,
    left_table: str,
    right_table: str,
    left_key: str,
    right_key: str,
    left_value: str,
    right_value: str,
    *,
    tolerance: float = 1e-2,
    max_samples: int = 25,
    allowed_tables: list[str] | None = None,
) -> ReconciliationSummaryData:
    """Compute a mutually exclusive, exhaustive 4-bucket Reconciliation Summary."""
    left_rec = _validate_table(db, left_table, allowed_tables)
    right_rec = _validate_table(db, right_table, allowed_tables)

    left_groups, left_rows = _load_side_groups(db, left_rec, left_key, left_value)
    right_groups, right_rows = _load_side_groups(db, right_rec, right_key, right_value)

    left_total = sum(g.amount for g in left_groups.values())
    right_total = sum(g.amount for g in right_groups.values())
    raw_diff = left_total - right_total

    exact_keys = set(left_groups) & set(right_groups)
    unmatched_left = set(left_groups) - exact_keys
    unmatched_right = set(right_groups) - exact_keys

    # Index unmatched keys by normalized key
    norm_u_left: dict[str, list[str]] = {}
    for k in unmatched_left:
        nk = normalize_reconciliation_key(k)
        if nk:
            norm_u_left.setdefault(nk, []).append(k)

    norm_u_right: dict[str, list[str]] = {}
    for k in unmatched_right:
        nk = normalize_reconciliation_key(k)
        if nk:
            norm_u_right.setdefault(nk, []).append(k)

    # Also check if any unmatched key shares a normalized key with an exact-matched key that has a non-zero delta
    # (e.g., left has both "00102" and "102" while right has "102").
    exact_by_norm: dict[str, list[str]] = {}
    for k in exact_keys:
        nk = normalize_reconciliation_key(k)
        if nk:
            exact_by_norm.setdefault(nk, []).append(k)

    collision_items: list[ReconciliationKeyCollisionSample] = []
    consumed_left: set[str] = set()
    consumed_right: set[str] = set()
    promoted_exact_to_collision: set[str] = set()

    # 1) Cross-side normalized collisions (including multi-key splits across exact + unmatched)
    candidate_norms = (set(norm_u_left) & set(norm_u_right)) | (
        (set(norm_u_left) | set(norm_u_right)) & set(exact_by_norm)
    )
    for nk in sorted(candidate_norms):
        l_keys = sorted(norm_u_left.get(nk, []))
        r_keys = sorted(norm_u_right.get(nk, []))
        e_keys = sorted(exact_by_norm.get(nk, []))

        # Only pull exact-matched keys into a normalized collision if they have a discrepancy
        # or if only one side has unmatched keys colliding with them.
        pull_exact = [
            ek
            for ek in e_keys
            if abs(left_groups[ek].amount - right_groups[ek].amount) > tolerance
            or (not l_keys or not r_keys)
        ]

        all_l_keys = sorted(set(l_keys) | set(pull_exact))
        all_r_keys = sorted(set(r_keys) | set(pull_exact))
        if not all_l_keys or not all_r_keys:
            continue

        for k in l_keys:
            consumed_left.add(k)
        for k in r_keys:
            consumed_right.add(k)
        for ek in pull_exact:
            promoted_exact_to_collision.add(ek)

        l_amt = sum(left_groups[k].amount for k in all_l_keys)
        r_amt = sum(right_groups[k].amount for k in all_r_keys)
        l_coords = [c for k in all_l_keys for c in left_groups[k].coords]
        r_coords = [c for k in all_r_keys for c in right_groups[k].coords]
        ctype = (
            "normalized_multi_key"
            if (len(all_l_keys) > 1 or len(all_r_keys) > 1 or pull_exact)
            else "format_mismatch"
        )
        collision_items.append(
            ReconciliationKeyCollisionSample(
                normalized_key=nk,
                collision_type=ctype,
                left_keys=all_l_keys,
                right_keys=all_r_keys,
                left_amount=round(l_amt, 6),
                right_amount=round(r_amt, 6),
                delta=round(l_amt - r_amt, 6),
                left_coords=l_coords[:20],
                right_coords=r_coords[:20],
            )
        )

    # 2) Remaining exact keys -> Exact Matched, Duplicate-Key Collision, or Value Delta
    matched_exact_count = 0
    matched_exact_amount = 0.0
    matched_residual_sum = 0.0
    pre_aggregated_keys_count = 0
    value_delta_items: list[ReconciliationValueDeltaSample] = []

    for k in sorted(exact_keys - promoted_exact_to_collision):
        lg = left_groups[k]
        rg = right_groups[k]
        if lg.row_count > 1 or rg.row_count > 1:
            pre_aggregated_keys_count += 1
        delta = lg.amount - rg.amount
        if abs(delta) <= tolerance:
            matched_exact_count += 1
            matched_exact_amount += lg.amount
            matched_residual_sum += delta
        elif _is_exact_duplicate_key_collision(lg, rg, tolerance):
            collision_items.append(
                ReconciliationKeyCollisionSample(
                    normalized_key=normalize_reconciliation_key(k) or k.lower(),
                    collision_type="duplicate_key",
                    left_keys=[k],
                    right_keys=[k],
                    left_amount=round(lg.amount, 6),
                    right_amount=round(rg.amount, 6),
                    delta=round(delta, 6),
                    left_coords=lg.coords[:20],
                    right_coords=rg.coords[:20],
                )
            )
        else:
            value_delta_items.append(
                ReconciliationValueDeltaSample(
                    key=k,
                    left_amount=round(lg.amount, 6),
                    right_amount=round(rg.amount, 6),
                    delta=round(delta, 6),
                    left_row_count=lg.row_count,
                    right_row_count=rg.row_count,
                    left_coords=lg.coords[:20],
                    right_coords=rg.coords[:20],
                )
            )

    # 3) Remaining unmatched keys -> left_only & right_only
    left_only_items: list[ReconciliationSideOnlySample] = []
    left_only_total = 0.0
    left_only_rows = 0
    for k in sorted(unmatched_left - consumed_left):
        lg = left_groups[k]
        left_only_total += lg.amount
        left_only_rows += lg.row_count
        left_only_items.append(
            ReconciliationSideOnlySample(
                key=k,
                amount=round(lg.amount, 6),
                row_count=lg.row_count,
                coords=lg.coords[:20],
            )
        )

    right_only_items: list[ReconciliationSideOnlySample] = []
    right_only_total = 0.0
    right_only_rows = 0
    for k in sorted(unmatched_right - consumed_right):
        rg = right_groups[k]
        right_only_total += rg.amount
        right_only_rows += rg.row_count
        right_only_items.append(
            ReconciliationSideOnlySample(
                key=k,
                amount=round(rg.amount, 6),
                row_count=rg.row_count,
                coords=rg.coords[:20],
            )
        )

    # Sort each bucket by largest absolute impact descending for high-signal samples
    left_only_items.sort(key=lambda x: (-abs(x.amount), x.key))
    right_only_items.sort(key=lambda x: (-abs(x.amount), x.key))
    value_delta_items.sort(key=lambda x: (-abs(x.delta), x.key))
    collision_items.sort(key=lambda x: (-abs(x.delta), -abs(x.left_amount), x.normalized_key))

    vd_net = sum(x.delta for x in value_delta_items)
    vd_abs = sum(abs(x.delta) for x in value_delta_items)
    vd_l = sum(x.left_amount for x in value_delta_items)
    vd_r = sum(x.right_amount for x in value_delta_items)

    coll_net = sum(x.delta for x in collision_items)
    coll_abs = sum(abs(x.delta) for x in collision_items)
    coll_l = sum(x.left_amount for x in collision_items)
    coll_r = sum(x.right_amount for x in collision_items)

    explained_diff = left_only_total - right_only_total + vd_net + coll_net
    residual = raw_diff - explained_diff
    # Allow tiny sub-tolerance rounding residuals from matched exact keys
    bridge_tol = max(tolerance * max(1, matched_exact_count), 1e-4)
    closed = abs(residual - matched_residual_sum) <= 1e-4 and abs(residual) <= bridge_tol

    bridge = ReconciliationBridge(
        left_total=round(left_total, 6),
        right_total=round(right_total, 6),
        raw_difference=round(raw_diff, 6),
        explained_difference=round(explained_diff, 6),
        residual=round(residual, 6),
        closed=closed,
    )

    summary = (
        f"Reconciled {left_rec.table_id} ({left_total:,.2f}) vs {right_rec.table_id} ({right_total:,.2f}): "
        f"raw_diff={raw_diff:+,.2f} | matched={matched_exact_count}, "
        f"left_only={len(left_only_items)} ({left_only_total:,.2f}), "
        f"right_only={len(right_only_items)} ({right_only_total:,.2f}), "
        f"value_delta={len(value_delta_items)} ({vd_net:+,.2f}), "
        f"suspected_key_collision={len(collision_items)} ({coll_net:+,.2f}); "
        f"bridge={'CLOSED' if closed else 'OPEN'} (residual={residual:+,.4f})."
    )

    return ReconciliationSummaryData(
        left_table=left_rec.table_id,
        right_table=right_rec.table_id,
        left_key=left_key,
        right_key=right_key,
        left_value=left_value,
        right_value=right_value,
        tolerance=tolerance,
        left_row_count=left_rows,
        right_row_count=right_rows,
        left_distinct_keys=len(left_groups),
        right_distinct_keys=len(right_groups),
        left_total=round(left_total, 6),
        right_total=round(right_total, 6),
        raw_difference=round(raw_diff, 6),
        matched_exact_count=matched_exact_count,
        matched_exact_amount=round(matched_exact_amount, 6),
        pre_aggregated_keys_count=pre_aggregated_keys_count,
        left_only=ReconciliationSideOnlyBucket(
            count=len(left_only_items),
            row_count=left_only_rows,
            total_amount=round(left_only_total, 6),
            truncated=len(left_only_items) > max_samples,
            samples=left_only_items[:max_samples],
        ),
        right_only=ReconciliationSideOnlyBucket(
            count=len(right_only_items),
            row_count=right_only_rows,
            total_amount=round(right_only_total, 6),
            truncated=len(right_only_items) > max_samples,
            samples=right_only_items[:max_samples],
        ),
        value_delta=ReconciliationValueDeltaBucket(
            count=len(value_delta_items),
            net_delta=round(vd_net, 6),
            abs_delta=round(vd_abs, 6),
            left_amount=round(vd_l, 6),
            right_amount=round(vd_r, 6),
            truncated=len(value_delta_items) > max_samples,
            samples=value_delta_items[:max_samples],
        ),
        suspected_key_collision=ReconciliationKeyCollisionBucket(
            count=len(collision_items),
            net_delta=round(coll_net, 6),
            abs_delta=round(coll_abs, 6),
            left_amount=round(coll_l, 6),
            right_amount=round(coll_r, 6),
            truncated=len(collision_items) > max_samples,
            samples=collision_items[:max_samples],
        ),
        bridge=bridge,
        summary=summary,
    )
