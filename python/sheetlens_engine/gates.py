"""Verification Gates & profiling hooks for ``normalize_region``.

Ticket 04 implements Gate #1 (structure/headers), Gate #3 (hidden/filter),
and Gate #4 (formula fidelity + date/long-ID protection), plus reasoned
**Gate Override** resolution. Ticket 05 plugs Gate #2 (hierarchical summary
reconciliation), Gate #5 (unit/scale conflicts), Tukey 5-number summaries, and
table-level Analytical Traps into this module cleanly.
"""

from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass

from .contracts import (
    GATE_FORMULA_FIDELITY,
    GATE_HIDDEN_FILTER,
    GATE_STRUCTURE,
    ColumnInferredType,
    GateOverrideRecord,
    GateOverrideRequest,
    GateTrapItem,
    GateVerdict,
)
from .coords import col_letter, coord
from .reader import CellRecord, SheetData

# ---------------------------------------------------------------------------
# Date & Long-ID protection (Gate #4)
# ---------------------------------------------------------------------------

_ISO_DATE_RE = re.compile(r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$")
_CN_DATE_RE = re.compile(r"^(\d{4})年(\d{1,2})月(\d{1,2})日?$")
_ISO_DATETIME_RE = re.compile(r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?$")
_DIGITS_ONLY_RE = re.compile(r"^\d+$")
_ID_HEADER_RE = re.compile(
    r"(?:^|_)(?:id|code|no|num|sku|zip|tel|phone)(?:$|_)|(?:编码|编号|单号|工号|卡号|账号|税号|邮编|物流|订单)",
    re.I,
)
_MEASURE_HEADER_RE = re.compile(
    r"(?:金额|收入|营收|成本|费用|利润|资产|负债|权益|销量|数量|人数|客流|单价|总额|预算|实际|元|万元|亿元|amount|revenue|cost|sales|price|qty|count|total|profit|budget)",
    re.I,
)


def parse_date_value(value: object) -> dt.date | dt.datetime | None:
    """Parse Excel dates or ISO / slash / dot / Chinese date strings."""
    if isinstance(value, dt.datetime):
        return value.date() if value.time() == dt.time(0) else value
    if isinstance(value, dt.date):
        return value
    if not isinstance(value, str):
        return None
    s = value.strip()
    if not s:
        return None
    for pat in (_ISO_DATE_RE, _CN_DATE_RE):
        m = pat.match(s)
        if m:
            try:
                return dt.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
            except ValueError:
                return None
    m = _ISO_DATETIME_RE.match(s)
    if m:
        try:
            return dt.datetime(
                int(m.group(1)), int(m.group(2)), int(m.group(3)),
                int(m.group(4)), int(m.group(5)), int(m.group(6) or 0),
            )
        except ValueError:
            return None
    return None


def _is_leading_zero_code(value: object) -> bool:
    return isinstance(value, str) and len(value) >= 2 and value.startswith("0") and bool(_DIGITS_ONLY_RE.match(value))


def _is_long_digit_str(value: object) -> bool:
    return isinstance(value, str) and len(value) >= 12 and bool(_DIGITS_ONLY_RE.match(value))


def _is_long_int(value: object) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and float(value).is_integer()
        and abs(float(value)) >= 10**11
    )


def format_id_value(value: object) -> str | None:
    if value is None or value == "":
        return None
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    return str(value).strip()


def infer_and_coerce_column(col_name: str, values: list[object]) -> tuple[ColumnInferredType, str, list[object]]:
    """Infer column type and coerce values cleanly for DuckDB insertion.

    Returns ``(inferred_type, duckdb_sql_type, coerced_values)``.
    Protects mixed date formats (normalizing to ``DATE`` / ``TIMESTAMP``) and
    long numeric IDs (>= 12 digits) or leading-zero codes (preserved as ``VARCHAR``).
    """
    non_null = [v for v in values if v is not None and v != ""]
    if not non_null:
        return "empty", "VARCHAR", [None for _ in values]

    # 1. Long-ID & leading-zero protection (must run before plain int/float inference).
    has_leading_zero = any(_is_leading_zero_code(v) for v in non_null)
    has_long_str_id = any(_is_long_digit_str(v) for v in non_null)
    has_long_int = any(_is_long_int(v) for v in non_null)
    has_fraction = any(isinstance(v, float) and not v.is_integer() for v in non_null)
    id_header = bool(_ID_HEADER_RE.search(col_name))
    measure_header = bool(_MEASURE_HEADER_RE.search(col_name))

    if has_leading_zero or has_long_str_id or (has_long_int and not has_fraction and (id_header or not measure_header)):
        return "id_code", "VARCHAR", [format_id_value(v) for v in values]

    # 2. Mixed date/datetime normalization.
    if all(isinstance(v, dt.time) for v in non_null):
        return "time", "TIME", [v if isinstance(v, dt.time) else None for v in values]

    parsed_dates = [parse_date_value(v) for v in non_null]
    if all(p is not None for p in parsed_dates):
        if any(isinstance(p, dt.datetime) for p in parsed_dates):
            out_dt = [
                (p if isinstance(p, dt.datetime) else dt.datetime.combine(p, dt.time(0))) if p is not None else None
                for p in (parse_date_value(v) for v in values)
            ]
            return "datetime", "TIMESTAMP", out_dt
        out_d = [
            (p.date() if isinstance(p, dt.datetime) else p) if p is not None else None
            for p in (parse_date_value(v) for v in values)
        ]
        return "date", "DATE", out_d

    # 3. Booleans (strictly bool; do not coerce 0/1 ints).
    if all(isinstance(v, bool) for v in non_null):
        return "boolean", "BOOLEAN", [v if isinstance(v, bool) else None for v in values]

    # 4. Numerics (int / float).
    if all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in non_null):
        if all(isinstance(v, int) or (isinstance(v, float) and v.is_integer()) for v in non_null):
            return "integer", "BIGINT", [int(v) if v is not None and v != "" else None for v in values]
        return "float", "DOUBLE", [float(v) if v is not None and v != "" else None for v in values]

    # 5. Fallback string (preserving exact integer text without .0 if mixed with strings).
    out_str: list[object] = []
    for v in values:
        if v is None or v == "":
            out_str.append(None)
        elif isinstance(v, (dt.date, dt.datetime, dt.time)):
            out_str.append(v.isoformat())
        elif isinstance(v, float) and v.is_integer():
            out_str.append(str(int(v)))
        else:
            out_str.append(str(v))
    return "string", "VARCHAR", out_str


# ---------------------------------------------------------------------------
# Gate #4: Formula Fidelity (HARD_BLOCK)
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class Gate4Scan:
    formula_errors: list[CellRecord]
    uncached_formulas: list[CellRecord]

    @property
    def blocked(self) -> bool:
        return bool(self.formula_errors or self.uncached_formulas)


def scan_formula_fidelity(
    sheet: SheetData,
    r1: int,
    c1: int,
    r2: int,
    c2: int,
    *,
    excluded_rows: set[int] = frozenset(),  # type: ignore[assignment]
) -> Gate4Scan:
    errors: list[CellRecord] = []
    uncached: list[CellRecord] = []
    for r in range(r1, r2 + 1):
        if r in excluded_rows:
            continue
        for c in range(c1, c2 + 1):
            rec = sheet.cell(r, c)
            if rec is None:
                continue
            if rec.is_formula_error or rec.is_error:
                errors.append(rec)
            elif rec.is_uncached_formula:
                uncached.append(rec)
    return Gate4Scan(formula_errors=errors, uncached_formulas=uncached)


def evaluate_gate_4_block(sheet: SheetData, scan: Gate4Scan, table_id: str) -> tuple[list[GateTrapItem], list[GateVerdict]]:
    items: list[GateTrapItem] = []
    verdict_cells: list[str] = []
    parts: list[str] = []

    if scan.formula_errors:
        refs = [f"{sheet.name}!{c.coord}" for c in scan.formula_errors]
        vals = sorted({str(c.value) for c in scan.formula_errors})
        verdict_cells.extend(refs)
        msg = f"Formula error cells detected ({', '.join(vals)}) at {', '.join(c.coord for c in scan.formula_errors[:10])}"
        parts.append(msg)
        items.append(
            GateTrapItem(
                kind="gate",
                id=GATE_FORMULA_FIDELITY,
                severity="HARD_BLOCK",
                message=msg,
                cells=refs,
                table_id=table_id,
                details={"subkind": "formula_error", "error_values": vals, "count": len(refs)},
                overridable=False,
            )
        )

    if scan.uncached_formulas:
        refs = [f"{sheet.name}!{c.coord}" for c in scan.uncached_formulas]
        verdict_cells.extend(refs)
        msg = f"Uncached formula cells (<f> without cached <v>) detected at {', '.join(c.coord for c in scan.uncached_formulas[:10])}"
        parts.append(msg)
        items.append(
            GateTrapItem(
                kind="gate",
                id=GATE_FORMULA_FIDELITY,
                severity="HARD_BLOCK",
                message=msg,
                cells=refs,
                table_id=table_id,
                details={"subkind": "uncached_formula", "count": len(refs)},
                overridable=False,
            )
        )

    verdicts = [
        GateVerdict(
            gate_id=GATE_FORMULA_FIDELITY,
            verdict="HARD_BLOCK",
            message="; ".join(parts),
            cells=verdict_cells,
        )
    ]
    return items, verdicts


# ---------------------------------------------------------------------------
# Gate #1: Structure & Multi-Level Header
# ---------------------------------------------------------------------------


def evaluate_gate_1(
    sheet: SheetData,
    table_id: str,
    *,
    unnamed_cols: list[str],
    duplicate_cols: list[str],
    row_count: int,
    header_cells: list[str],
) -> tuple[list[GateTrapItem], list[GateVerdict]]:
    problems: list[str] = []
    if unnamed_cols:
        problems.append(f"unresolved unnamed column(s): {', '.join(unnamed_cols)}")
    if duplicate_cols:
        problems.append(f"duplicate column name(s): {', '.join(duplicate_cols)}")
    if row_count == 0:
        problems.append("no data rows remain after filtering headers/summary/hidden rows")

    if not problems:
        return [], [GateVerdict(gate_id=GATE_STRUCTURE, verdict="PASS", message="Column structure valid")]

    msg = "Structure/header issue: " + "; ".join(problems)
    cells = [f"{sheet.name}!{c}" for c in header_cells]
    item = GateTrapItem(
        kind="gate",
        id=GATE_STRUCTURE,
        severity="SOFT_BLOCK",
        message=msg,
        cells=cells,
        table_id=table_id,
        details={"unnamed_cols": unnamed_cols, "duplicate_cols": duplicate_cols, "row_count": row_count},
        overridable=True,
    )
    verdict = GateVerdict(gate_id=GATE_STRUCTURE, verdict="SOFT_BLOCK", message=msg, cells=cells)
    return [item], [verdict]


# ---------------------------------------------------------------------------
# Gate #3: Hidden Row/Column & AutoFilter
# ---------------------------------------------------------------------------


def evaluate_gate_3(
    sheet: SheetData,
    table_id: str,
    *,
    c1: int,
    c2: int,
    hidden_rows_in_region: list[int],
    excluded_hidden_rows: list[int],
    include_hidden_rows: bool,
) -> tuple[list[GateTrapItem], list[GateVerdict]]:
    hidden_cols = [col_letter(c) for c in range(c1, c2 + 1) if sheet.is_col_hidden(c)]
    filtered_in_region = sorted(set(hidden_rows_in_region) & sheet.filtered_rows)

    if not hidden_rows_in_region and not hidden_cols:
        return [], [GateVerdict(gate_id=GATE_HIDDEN_FILTER, verdict="PASS", message="No hidden rows/columns or active AutoFilter exclusions")]

    parts: list[str] = []
    if hidden_rows_in_region:
        action = "included (include_hidden_rows=true)" if include_hidden_rows else f"excluded ({len(excluded_hidden_rows)} row(s))"
        parts.append(f"{len(hidden_rows_in_region)} hidden row(s) detected ({len(filtered_in_region)} via AutoFilter) and {action}: rows {hidden_rows_in_region}")
    if hidden_cols:
        parts.append(f"{len(hidden_cols)} hidden column(s) in range: {', '.join(hidden_cols)}")

    msg = "; ".join(parts)
    cells = [f"{sheet.name}!{coord(r, c1)}" for r in hidden_rows_in_region] + [f"{sheet.name}!{col}1" for col in hidden_cols]
    item = GateTrapItem(
        kind="gate",
        id=GATE_HIDDEN_FILTER,
        severity="WARN",
        message=msg,
        cells=cells,
        table_id=table_id,
        details={
            "hidden_rows": hidden_rows_in_region,
            "excluded_hidden_rows": excluded_hidden_rows,
            "filtered_rows": filtered_in_region,
            "hidden_cols": hidden_cols,
            "include_hidden_rows": include_hidden_rows,
        },
        overridable=False,
    )
    verdict = GateVerdict(gate_id=GATE_HIDDEN_FILTER, verdict="WARN", message=msg, cells=cells)
    return [item], [verdict]


# ---------------------------------------------------------------------------
# Gate Override resolution (for heuristic SOFT_BLOCK / CLARIFY gates)
# ---------------------------------------------------------------------------


def apply_gate_overrides(
    table_id: str,
    items: list[GateTrapItem],
    verdicts: list[GateVerdict],
    overrides: list[GateOverrideRequest] | None,
) -> tuple[list[GateTrapItem], list[GateVerdict], list[GateOverrideRecord], list[GateTrapItem]]:
    """Apply reasoned overrides to ``SOFT_BLOCK``/``CLARIFY`` items.

    Returns ``(updated_items, updated_verdicts, applied_records, remaining_blocking_items)``.
    ``HARD_BLOCK`` items are never overridable.
    """
    by_id = {ov.gate_id.strip().upper(): ov.reason.strip() for ov in (overrides or [])}
    applied: dict[str, GateOverrideRecord] = {}
    new_items: list[GateTrapItem] = []
    remaining: list[GateTrapItem] = []

    for item in items:
        key = item.id.upper()
        if item.severity in ("SOFT_BLOCK", "CLARIFY") and item.overridable and key in by_id:
            reason = by_id[key]
            applied[item.id] = GateOverrideRecord(table_id=table_id, gate_id=item.id, reason=reason)
            new_items.append(item.model_copy(update={"overridden": True, "override_reason": reason}))
        else:
            new_items.append(item)
            if item.severity in ("HARD_BLOCK", "SOFT_BLOCK", "CLARIFY"):
                remaining.append(item)

    new_verdicts: list[GateVerdict] = []
    for v in verdicts:
        rec = applied.get(v.gate_id)
        if rec is not None and v.verdict in ("SOFT_BLOCK", "CLARIFY"):
            new_verdicts.append(v.model_copy(update={"overridden": True, "override_reason": rec.reason}))
        else:
            new_verdicts.append(v)

    return new_items, new_verdicts, list(applied.values()), remaining
