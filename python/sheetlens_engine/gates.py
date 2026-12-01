"""Verification Gates & profiling hooks for ``normalize_region``.

Ticket 04 implements Gate #1 (structure/headers), Gate #3 (hidden/filter),
and Gate #4 (formula fidelity + date/long-ID protection), plus reasoned
**Gate Override** resolution. Ticket 05 plugs Gate #2 (hierarchical summary
reconciliation), Gate #5 (unit/scale conflicts), Tukey 5-number summaries, and
table-level Analytical Traps into this module cleanly.
"""

from __future__ import annotations

import datetime as dt
import math
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Sequence

from .contracts import (
    GATE_FORMULA_FIDELITY,
    GATE_HIDDEN_FILTER,
    GATE_STRUCTURE,
    GATE_SUMMARY_RECONCILIATION,
    GATE_UNIT_SCALE,
    ColumnInferredType,
    ColumnProfile,
    GateOverrideRecord,
    GateOverrideRequest,
    GateTrapItem,
    GateVerdict,
    ReconciliationCheck,
    SummaryRowRef,
    VerificationBasis,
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
_NON_ADDITIVE_HEADER_RE = re.compile(
    r"(?:率|比|占比|比例|均|平均|单价|客单价|rate|ratio|pct|share|percent|avg|mean|median|price|margin)",
    re.I,
)
_SUMMARY_COL_HEADER_RE = re.compile(
    r"(?:合计|总计|汇总|小计|(?:^|_)total(?:$|_)|(?:^|_)subtotal(?:$|_)|(?:^|_)sum(?:$|_))",
    re.I,
)
_HORIZONTAL_SUM_RE = re.compile(
    r"^=\s*SUM\s*\(\s*\$?([A-Z]{1,3})\$?(\d+)\s*:\s*\$?([A-Z]{1,3})\$?(\d+)\s*\)\s*$",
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
    if sheet.fast_path is not None:
        fp_errors = [
            rec
            for rec in sheet.fast_path.error_cells
            if r1 <= rec.row <= r2 and c1 <= rec.col <= c2 and rec.row not in excluded_rows
        ]
        return Gate4Scan(formula_errors=fp_errors, uncached_formulas=[])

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
    hidden_row_labels: dict[int, str] | None = None,
    hidden_numeric_impact: list[dict[str, Any]] | None = None,
) -> tuple[list[GateTrapItem], list[GateVerdict]]:
    hidden_cols = [col_letter(c) for c in range(c1, c2 + 1) if sheet.is_col_hidden(c)]
    filtered_in_region = sorted(set(hidden_rows_in_region) & sheet.filtered_rows)

    if not hidden_rows_in_region and not hidden_cols:
        return [], [GateVerdict(gate_id=GATE_HIDDEN_FILTER, verdict="PASS", message="No hidden rows/columns or active AutoFilter exclusions")]

    parts: list[str] = []
    if hidden_rows_in_region:
        action = "included (include_hidden_rows=true)" if include_hidden_rows else f"excluded ({len(excluded_hidden_rows)} row(s))"
        row_desc = str(hidden_rows_in_region)
        if hidden_row_labels:
            lbls = [f"r{r}={hidden_row_labels[r]!r}" for r in hidden_rows_in_region[:4] if r in hidden_row_labels]
            if lbls:
                row_desc = f"{hidden_rows_in_region} ({', '.join(lbls)})"
        parts.append(f"{len(hidden_rows_in_region)} hidden row(s) detected ({len(filtered_in_region)} via AutoFilter) and {action}: rows {row_desc}")
        if hidden_numeric_impact:
            imp_strs = [
                f"{imp['column']} visible={imp['visible_sum']:g} vs incl_hidden={imp['incl_hidden_sum']:g} (hidden_delta={imp['hidden_delta']:+g})"
                for imp in hidden_numeric_impact[:6]
            ]
            parts.append("numeric impact: " + "; ".join(imp_strs))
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
            **({"hidden_numeric_impact": hidden_numeric_impact} if hidden_numeric_impact else {}),
        },
        overridable=False,
    )
    verdict = GateVerdict(gate_id=GATE_HIDDEN_FILTER, verdict="WARN", message=msg, cells=cells)
    return [item], [verdict]


# ---------------------------------------------------------------------------
# Gate #5: Unit & Scale Conflict + unit_map conversion
# ---------------------------------------------------------------------------

_UNIT_SCALE: dict[str, tuple[str, float]] = {
    "元": ("cny", 1.0),
    "rmb": ("cny", 1.0),
    "cny": ("cny", 1.0),
    "¥": ("cny", 1.0),
    "￥": ("cny", 1.0),
    "千": ("cny", 1_000.0),
    "千元": ("cny", 1_000.0),
    "k": ("cny", 1_000.0),
    "万": ("cny", 10_000.0),
    "万元": ("cny", 10_000.0),
    "m": ("cny", 1_000_000.0),
    "亿": ("cny", 100_000_000.0),
    "亿元": ("cny", 100_000_000.0),
    "usd": ("usd", 1.0),
    "$": ("usd", 1.0),
    "g": ("weight", 1.0),
    "kg": ("weight", 1_000.0),
    "t": ("weight", 1_000_000.0),
    "吨": ("weight", 1_000_000.0),
    "件": ("count", 1.0),
    "台": ("count", 1.0),
    "个": ("count", 1.0),
    "套": ("count", 1.0),
}
_PREFIX_UNIT_VAL_RE = re.compile(r"^([¥￥$])\s*([+-]?\d[\d,]*(?:\.\d+)?)$")
_SUFFIX_UNIT_VAL_RE = re.compile(
    r"^([+-]?\d[\d,]*(?:\.\d+)?)\s*(亿元|万元|千元|元|亿|万|千|USD|CNY|RMB|kg|吨|件|台|个|套|[kKmM])$",
    re.I,
)
_LARGE_UNIT_SUSPICION_THRESHOLD: dict[str, float] = {
    "万": 100_000.0,
    "万元": 100_000.0,
    "千": 1_000_000.0,
    "千元": 1_000_000.0,
    "亿": 10_000.0,
    "亿元": 10_000.0,
}


def parse_unit_bearing_number(value: object) -> tuple[float, str] | None:
    """If ``value`` is a string like ``'15.2万'`` or ``'¥1,200'``, return ``(num, unit_token)``."""
    if not isinstance(value, str):
        return None
    s = unicodedata.normalize("NFKC", value).strip()
    if not s:
        return None
    m = _PREFIX_UNIT_VAL_RE.match(s)
    if m:
        return float(m.group(2).replace(",", "")), m.group(1)
    m = _SUFFIX_UNIT_VAL_RE.match(s)
    if m:
        return float(m.group(1).replace(",", "")), m.group(2)
    return None


def _canonical_unit_key(unit: str) -> str:
    return unicodedata.normalize("NFKC", unit).strip().lower()


def convert_unit_value(value: object, target_unit: str | None) -> tuple[object, bool]:
    """Convert a unit-bearing string or raw number to ``target_unit``."""
    if value is None or value == "":
        return value, False
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value, False
    parsed = parse_unit_bearing_number(value)
    if parsed is None:
        return value, False
    num, src_unit = parsed
    if target_unit is None:
        return value, False
    src_info = _UNIT_SCALE.get(_canonical_unit_key(src_unit))
    dst_info = _UNIT_SCALE.get(_canonical_unit_key(target_unit))
    if src_info is None or dst_info is None or src_info[0] != dst_info[0]:
        return value, True
    scaled = num * (src_info[1] / dst_info[1])
    if math.isfinite(scaled) and scaled.is_integer() and abs(scaled) < 2**53:
        return int(scaled), False
    return scaled, False


def extract_banner_unit(context_texts: Sequence[str]) -> str | None:
    for text in context_texts:
        m = re.search(r"单位\s*[：:]\s*([^\s/；;，,]+)", text)
        if m:
            u = m.group(1).strip()
            if "/" not in u:
                return u
    return None


def evaluate_gate_5(
    sheet: SheetData,
    table_id: str,
    *,
    source_cols: Sequence[int | None],
    raw_columns_values: Sequence[Sequence[Any]],
    coerced_profiles: Sequence[ColumnProfile],
    unit_map: dict[str, str] | None,
    banner_unit: str | None,
    src_rows: Sequence[int],
) -> tuple[list[GateTrapItem], list[GateVerdict]]:
    items: list[GateTrapItem] = []
    worst = "PASS"
    messages: list[str] = []
    all_cells: list[str] = []

    for idx, profile in enumerate(coerced_profiles):
        raw_vals = raw_columns_values[idx]
        src_col = source_cols[idx]
        has_explicit_unit_map = bool(
            unit_map and (profile.name in unit_map or (src_col is not None and col_letter(src_col) in unit_map))
        )

        unit_hits: list[tuple[int, str, str]] = []
        raw_nums = 0
        for r_i, v in enumerate(raw_vals):
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                raw_nums += 1
            else:
                parsed = parse_unit_bearing_number(v)
                if parsed is not None:
                    unit_hits.append((r_i, str(v), parsed[1]))

        if unit_hits:
            distinct_units = sorted({_canonical_unit_key(u) for _, _, u in unit_hits})
            converted_cleanly = has_explicit_unit_map and profile.inferred_type in ("integer", "float")
            if not converted_cleanly and (raw_nums > 0 or len(distinct_units) >= 2 or has_explicit_unit_map):
                worst = "SOFT_BLOCK"
                cells = [
                    f"{sheet.name}!{coord(src_rows[r_i], src_col)}"
                    for r_i, _, _ in unit_hits[:10]
                    if src_col is not None and r_i < len(src_rows)
                ]
                all_cells.extend(cells)
                sample_vals = [raw for _, raw, _ in unit_hits[:4]]
                msg = (
                    f"Unit/scale conflict in column '{profile.name}': mixed units {distinct_units} "
                    f"(e.g. {sample_vals}) with {raw_nums} raw number(s); pass unit_map or override"
                )
                messages.append(msg)
                items.append(
                    GateTrapItem(
                        kind="gate",
                        id=GATE_UNIT_SCALE,
                        severity="SOFT_BLOCK",
                        message=msg,
                        cells=cells,
                        table_id=table_id,
                        details={
                            "column": profile.name,
                            "units_found": distinct_units,
                            "raw_numeric_count": raw_nums,
                            "unit_bearing_count": len(unit_hits),
                        },
                        overridable=True,
                    )
                )
                continue

        if profile.inferred_type in ("integer", "float") and profile.numeric_summary is not None:
            if _NON_ADDITIVE_HEADER_RE.search(profile.name) or _ID_HEADER_RE.search(profile.name):
                continue
            unit_to_check = profile.declared_unit or banner_unit
            if not unit_to_check:
                continue
            threshold = _LARGE_UNIT_SUSPICION_THRESHOLD.get(_canonical_unit_key(unit_to_check))
            if threshold is not None and profile.numeric_summary.max >= threshold:
                if worst == "PASS":
                    worst = "WARN"
                msg = (
                    f"Scale suspicion in '{profile.name}': declared unit is '{unit_to_check}' "
                    f"while values reach {profile.numeric_summary.max:g} (non-blocking warning)"
                )
                messages.append(msg)
                items.append(
                    GateTrapItem(
                        kind="gate",
                        id=GATE_UNIT_SCALE,
                        severity="WARN",
                        message=msg,
                        cells=[f"{sheet.name}!{c}" for c in profile.header_cells],
                        table_id=table_id,
                        details={
                            "column": profile.name,
                            "declared_unit": unit_to_check,
                            "max": profile.numeric_summary.max,
                            "median": profile.numeric_summary.median,
                            "threshold": threshold,
                        },
                        overridable=False,
                    )
                )

    verdict = GateVerdict(
        gate_id=GATE_UNIT_SCALE,
        verdict=worst,  # type: ignore[arg-type]
        message="; ".join(messages) if messages else "Unit and scale check passed",
        cells=all_cells,
    )
    return items, [verdict]


# ---------------------------------------------------------------------------
# Gate #2: Hierarchical Summary Row Reconciliation & Horizontal Summary Cols
# ---------------------------------------------------------------------------


def is_horizontal_summary_column(
    sheet: SheetData,
    col_name: str,
    raw_header: str,
    src_col: int | None,
    detail_rows: Sequence[int],
) -> bool:
    """Detect horizontal total/subtotal columns (e.g. ``上半年合计``, ``Q3合计``, ``合计``)."""
    if _NON_ADDITIVE_HEADER_RE.search(raw_header) or _NON_ADDITIVE_HEADER_RE.search(col_name):
        return False
    if _SUMMARY_COL_HEADER_RE.search(raw_header) or _SUMMARY_COL_HEADER_RE.search(col_name):
        return True
    if src_col is None or not detail_rows:
        return False

    h_sums = 0
    non_empty = 0
    for r in detail_rows:
        rec = sheet.cell(r, src_col)
        if rec is None or rec.value in (None, ""):
            continue
        non_empty += 1
        if rec.formula:
            m = _HORIZONTAL_SUM_RE.match(rec.formula.strip())
            if m and int(m.group(2)) == r and int(m.group(4)) == r and m.group(1).upper() != m.group(3).upper():
                h_sums += 1
    return non_empty > 0 and h_sums >= max(1, (non_empty + 1) // 2)


def is_summable_column(
    sheet: SheetData,
    profile: ColumnProfile,
    raw_header: str,
    src_col: int | None,
    sample_rows: Sequence[int],
) -> bool:
    if profile.inferred_type not in ("integer", "float"):
        return False
    if _NON_ADDITIVE_HEADER_RE.search(raw_header) or _NON_ADDITIVE_HEADER_RE.search(profile.name):
        return False
    if src_col is not None and sample_rows:
        pct_cells = sum(
            1
            for r in sample_rows
            if (rec := sheet.cell(r, src_col)) is not None and "%" in (rec.number_format or "")
        )
        if pct_cells > 0 and pct_cells >= len(sample_rows) / 2:
            return False
    return True


def _numeric_cell_in_unit(value: object, target_unit: str | None) -> float | None:
    if value is None or value == "" or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(float(value)) else None
    converted, err = convert_unit_value(value, target_unit)
    if not err and isinstance(converted, (int, float)) and not isinstance(converted, bool):
        return float(converted)
    return None


def _within_reconciliation_tolerance(recorded: float, recomputed: float) -> bool:
    tol = max(0.01, 1e-6 * max(abs(recorded), abs(recomputed)))
    return abs(recorded - recomputed) <= tol


def evaluate_gate_2(
    sheet: SheetData,
    table_id: str,
    *,
    excluded_summary_rows: Sequence[SummaryRowRef],
    all_source_rows_in_order: Sequence[int],
    visible_detail_rows_set: set[int],
    hierarchy_summary_children: dict[int, list[int]] | None,
    profiles: Sequence[ColumnProfile],
    raw_headers: Sequence[str],
    source_cols: Sequence[int | None],
    unit_map: dict[str, str] | None,
) -> tuple[VerificationBasis, list[ReconciliationCheck], list[GateTrapItem], list[GateVerdict]]:
    """Reconcile hierarchical ``group`` and ``total`` Summary Rows against detail sums."""
    if not excluded_summary_rows:
        return (
            "no_source_checksum",
            [],
            [],
            [GateVerdict(gate_id=GATE_SUMMARY_RECONCILIATION, verdict="PASS", message="No source summary rows (no_source_checksum)")],
        )

    summary_map = {s.row: s for s in excluded_summary_rows}
    all_detail_rows = [r for r in all_source_rows_in_order if r not in summary_map]

    summary_scopes: dict[int, list[int]] = {}
    if hierarchy_summary_children:
        for s in excluded_summary_rows:
            if s.row in hierarchy_summary_children:
                summary_scopes[s.row] = hierarchy_summary_children[s.row]

    current_group: list[int] = []
    seen_details: list[int] = []
    for r in all_source_rows_in_order:
        s = summary_map.get(r)
        if s is None:
            current_group.append(r)
            seen_details.append(r)
            continue
        if s.row in summary_scopes:
            current_group = []
            continue
        if s.level == "group":
            summary_scopes[s.row] = list(current_group)
            current_group = []
        else:
            summary_scopes[s.row] = list(seen_details) if seen_details else list(all_detail_rows)
            current_group = []

    checks: list[ReconciliationCheck] = []
    mismatches: list[ReconciliationCheck] = []

    for idx, profile in enumerate(profiles):
        src_col = source_cols[idx]
        if src_col is None:
            continue
        if not is_summable_column(sheet, profile, raw_headers[idx], src_col, all_detail_rows):
            continue
        target_unit = (unit_map or {}).get(profile.name) or (unit_map or {}).get(col_letter(src_col)) or profile.declared_unit

        for s in excluded_summary_rows:
            scope_all = summary_scopes.get(s.row, [])
            if not scope_all:
                continue
            rec_val = _numeric_cell_in_unit(sheet.value(s.row, src_col), target_unit)
            if rec_val is None:
                continue

            all_nums = [n for r in scope_all if (n := _numeric_cell_in_unit(sheet.value(r, src_col), target_unit)) is not None]
            vis_nums = [
                n
                for r in scope_all
                if r in visible_detail_rows_set and (n := _numeric_cell_in_unit(sheet.value(r, src_col), target_unit)) is not None
            ]
            recomp_all = float(sum(all_nums))
            recomp_vis = float(sum(vis_nums))

            if _within_reconciliation_tolerance(rec_val, recomp_all):
                recomp = recomp_all
                ok = True
            elif len(vis_nums) != len(all_nums) and _within_reconciliation_tolerance(rec_val, recomp_vis):
                recomp = recomp_vis
                ok = True
            else:
                recomp = recomp_all
                ok = False

            delta = round(rec_val - recomp, 6)
            cell_ref = f"{sheet.name}!{coord(s.row, src_col)}"
            chk = ReconciliationCheck(
                summary_row=s.row,
                level=s.level,
                column=profile.name,
                recorded=rec_val,
                recomputed=round(recomp, 6),
                delta=delta,
                ok=ok,
                cells=[cell_ref],
            )
            checks.append(chk)
            if not ok:
                mismatches.append(chk)

    if not checks:
        return (
            "no_source_checksum",
            [],
            [],
            [GateVerdict(gate_id=GATE_SUMMARY_RECONCILIATION, verdict="PASS", message="Summary rows present without summable numeric checksum cells (no_source_checksum)")],
        )

    if mismatches:
        mismatch_cells = [c for m in mismatches for c in m.cells]
        summary_strs = [
            f"{m.cells[0]} ({m.level} '{m.column}'): recorded={m.recorded:g}, recomputed={m.recomputed:g}, delta={m.delta:g}"
            for m in mismatches[:5]
        ]
        msg = f"Reconciliation Mismatch on {len(mismatches)} cell(s): " + "; ".join(summary_strs)
        item = GateTrapItem(
            kind="gate",
            id=GATE_SUMMARY_RECONCILIATION,
            severity="SOFT_BLOCK",
            message=msg,
            cells=mismatch_cells,
            table_id=table_id,
            details={
                "mismatch_count": len(mismatches),
                "mismatches": [m.model_dump(mode="json") for m in mismatches],
            },
            overridable=True,
        )
        verdict = GateVerdict(
            gate_id=GATE_SUMMARY_RECONCILIATION,
            verdict="SOFT_BLOCK",
            message=msg,
            cells=mismatch_cells,
        )
        return "mismatch", checks, [item], [verdict]

    verdict = GateVerdict(
        gate_id=GATE_SUMMARY_RECONCILIATION,
        verdict="PASS",
        message=f"All {len(checks)} hierarchical summary check(s) reconciled within tolerance",
    )
    return "reconciled", checks, [], [verdict]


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
