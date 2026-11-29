"""Tukey 5-number + IQR column profiling and table-level Analytical Traps.

Computed once per ``normalize_region`` call and persisted into
``_sl_canonical_tables.table_traps`` so downstream ``query_canonical`` (Ticket 06)
can link ``WHERE`` filters against registered ``ghost_groups`` without re-scanning.
"""

from __future__ import annotations

import datetime as dt
import math
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Sequence

from .contracts import (
    TRAP_GHOST_GROUP,
    TRAP_INCOMPLETE_TRAILING_PERIOD,
    TRAP_TABLE_SKEW,
    TRAP_TIME_SERIES_GAP,
    ColumnProfile,
    GateTrapItem,
    TukeySummary,
)
from .gates import parse_date_value

_YM_RE = re.compile(r"^(\d{4})[-/年](\d{1,2})月?$")
_YQ_RE = re.compile(r"^(\d{4})[-/\s]?Q([1-4])$", re.I)
_PARTIAL_TEXT_RE = re.compile(
    r"(?:截至\s*\d|未完|部分月|partial|\bMTD\b|\bYTD\b|至\d{1,2}月\d{1,2}日)",
    re.I,
)
_PERCENT_OR_RATE_RE = re.compile(
    r"(?:率|比|占比|比例|pct|rate|ratio|share|margin|percent)",
    re.I,
)


# ---------------------------------------------------------------------------
# Tukey five-number summary + IQR
# ---------------------------------------------------------------------------


def _quantile(sorted_vals: Sequence[float], p: float) -> float:
    n = len(sorted_vals)
    if n == 1:
        return float(sorted_vals[0])
    pos = p * (n - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    frac = pos - lo
    return float(sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac)


def compute_tukey_summary(values: Sequence[Any]) -> TukeySummary | None:
    nums = sorted(
        float(v)
        for v in values
        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))
    )
    if not nums:
        return None
    q1 = _quantile(nums, 0.25)
    med = _quantile(nums, 0.50)
    q3 = _quantile(nums, 0.75)
    return TukeySummary(
        count=len(nums),
        min=float(nums[0]),
        q1=q1,
        median=med,
        q3=q3,
        max=float(nums[-1]),
        iqr=q3 - q1,
    )


# ---------------------------------------------------------------------------
# Table-level Analytical Traps
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class ColumnSample:
    profile: ColumnProfile
    values: list[Any]
    raw_header: str = ""


def _scan_ghost_groups(table_id: str, columns: Sequence[ColumnSample]) -> list[GateTrapItem]:
    traps: list[GateTrapItem] = []
    for cs in columns:
        if cs.profile.inferred_type not in ("string", "id_code"):
            continue
        buckets: dict[str, set[str]] = {}
        for v in cs.values:
            if not isinstance(v, str) or not v:
                continue
            canon = unicodedata.normalize("NFKC", v).strip().lower()
            if not canon:
                continue
            buckets.setdefault(canon, set()).add(v)

        collisions = [
            {"canonical": canon, "variants": sorted(variants)}
            for canon, variants in sorted(buckets.items())
            if len(variants) >= 2
        ]
        if not collisions:
            continue

        all_variants = [v for c in collisions for v in c["variants"]]
        sample_str = ", ".join(repr(v) for v in all_variants[:6])
        traps.append(
            GateTrapItem(
                kind="trap",
                id=TRAP_GHOST_GROUP,
                severity="WARN",
                message=(
                    f"Ghost groups detected in column '{cs.profile.name}': "
                    f"{len(collisions)} canonical group(s) split across whitespace/case/width variants ({sample_str})"
                ),
                table_id=table_id,
                details={
                    "column": cs.profile.name,
                    "collisions": collisions,
                    "variants": all_variants,
                },
            )
        )
    return traps


def _parse_period_ym(value: object) -> tuple[int, int] | None:
    if isinstance(value, str):
        m = _YM_RE.match(value.strip())
        if m:
            y, mo = int(m.group(1)), int(m.group(2))
            if 1 <= mo <= 12:
                return y, mo
    return None


def _parse_period_yq(value: object) -> tuple[int, int] | None:
    if isinstance(value, str):
        m = _YQ_RE.match(value.strip())
        if m:
            return int(m.group(1)), int(m.group(2))
    return None


def _scan_time_series_gaps(table_id: str, columns: Sequence[ColumnSample]) -> list[GateTrapItem]:
    traps: list[GateTrapItem] = []
    for cs in columns:
        # 1. Explicit YYYY-MM period column.
        yms = [_parse_period_ym(v) for v in cs.values if v not in (None, "")]
        if len(yms) >= 3 and all(p is not None for p in yms):
            idxs = sorted({y * 12 + (m - 1) for y, m in yms if y is not None})  # type: ignore[misc]
            missing = [
                f"{idx // 12:04d}-{(idx % 12) + 1:02d}"
                for idx in range(idxs[0], idxs[-1] + 1)
                if idx not in set(idxs)
            ]
            if missing:
                traps.append(
                    GateTrapItem(
                        kind="trap",
                        id=TRAP_TIME_SERIES_GAP,
                        severity="WARN",
                        message=f"Time-series gap in '{cs.profile.name}': missing monthly period(s) {', '.join(missing[:8])}",
                        table_id=table_id,
                        details={"column": cs.profile.name, "granularity": "month", "missing_periods": missing},
                    )
                )
            continue

        # 2. Explicit YYYY-Q[1-4] period column.
        yqs = [_parse_period_yq(v) for v in cs.values if v not in (None, "")]
        if len(yqs) >= 3 and all(p is not None for p in yqs):
            idxs = sorted({y * 4 + (q - 1) for y, q in yqs if y is not None})  # type: ignore[misc]
            missing = [
                f"{idx // 4:04d}-Q{(idx % 4) + 1}"
                for idx in range(idxs[0], idxs[-1] + 1)
                if idx not in set(idxs)
            ]
            if missing:
                traps.append(
                    GateTrapItem(
                        kind="trap",
                        id=TRAP_TIME_SERIES_GAP,
                        severity="WARN",
                        message=f"Time-series gap in '{cs.profile.name}': missing quarter(s) {', '.join(missing[:8])}",
                        table_id=table_id,
                        details={"column": cs.profile.name, "granularity": "quarter", "missing_periods": missing},
                    )
                )
            continue

        # 3. Regular date/datetime cadence (only flag clear cadence breaks, not irregular order logs).
        if cs.profile.inferred_type in ("date", "datetime"):
            dates = sorted(
                {
                    p.date() if isinstance(p, dt.datetime) else p
                    for p in (parse_date_value(v) for v in cs.values)
                    if p is not None
                }
            )
            if len(dates) < 4:
                continue
            # Monthly date series (all dates fall on day 1 or same day-of-month, or >= 70% diffs in 28..31)
            diffs = [(dates[i + 1] - dates[i]).days for i in range(len(dates) - 1)]
            monthly_diffs = sum(1 for d in diffs if 28 <= d <= 31)
            month_starts = sum(1 for d in dates if d.day == 1)
            month_ends = sum(1 for d in dates if (d + dt.timedelta(days=1)).day == 1)
            if monthly_diffs >= 0.6 * len(diffs) or month_starts >= 0.6 * len(dates) or month_ends >= 0.6 * len(dates):
                idxs = [d.year * 12 + (d.month - 1) for d in dates]
                missing = [
                    f"{idx // 12:04d}-{(idx % 12) + 1:02d}"
                    for idx in range(idxs[0], idxs[-1] + 1)
                    if idx not in set(idxs)
                ]
                if missing:
                    traps.append(
                        GateTrapItem(
                            kind="trap",
                            id=TRAP_TIME_SERIES_GAP,
                            severity="WARN",
                            message=f"Time-series gap in '{cs.profile.name}': missing month(s) {', '.join(missing[:8])}",
                            table_id=table_id,
                            details={"column": cs.profile.name, "granularity": "month", "missing_periods": missing},
                        )
                    )
                continue

            # Regular daily / weekly series: >=75% consecutive steps share exact step S in {1, 7} and max gap >= 2*S.
            for step in (1, 7):
                if sum(1 for d in diffs if d == step) >= 0.75 * len(diffs) and max(diffs) >= 2 * step:
                    missing_dates: list[str] = []
                    cur = dates[0] + dt.timedelta(days=step)
                    dset = set(dates)
                    while cur < dates[-1] and len(missing_dates) < 20:
                        if cur not in dset:
                            missing_dates.append(cur.isoformat())
                        cur += dt.timedelta(days=step)
                    if missing_dates:
                        traps.append(
                            GateTrapItem(
                                kind="trap",
                                id=TRAP_TIME_SERIES_GAP,
                                severity="WARN",
                                message=f"Time-series gap in '{cs.profile.name}': missing {step}-day period(s) {', '.join(missing_dates[:6])}",
                                table_id=table_id,
                                details={
                                    "column": cs.profile.name,
                                    "granularity": "day" if step == 1 else "week",
                                    "missing_periods": missing_dates,
                                },
                            )
                        )
                    break
    return traps


def _scan_incomplete_trailing_period(
    table_id: str,
    columns: Sequence[ColumnSample],
    context_texts: Sequence[str],
) -> list[GateTrapItem]:
    reasons: list[str] = []
    evidence: dict[str, Any] = {}

    # 1. Explicit cutoff/partial markers in column headers (e.g. "6月(截至6/15)") or table titles/footnotes.
    flagged_headers = [cs.profile.name for cs in columns if _PARTIAL_TEXT_RE.search(cs.raw_header or cs.profile.name)]
    if flagged_headers:
        reasons.append(f"column header(s) indicate partial cutoff: {', '.join(flagged_headers)}")
        evidence["flagged_headers"] = flagged_headers

    flagged_notes = [t.strip() for t in context_texts if _PARTIAL_TEXT_RE.search(t)]
    if flagged_notes:
        reasons.append(f"sheet title/footnote indicates partial period: {flagged_notes[0][:80]}")
        evidence["context_notes"] = flagged_notes

    # 2. Structural trailing-period drop in a period/date time-series table.
    period_col: ColumnSample | None = None
    for cs in columns:
        yms = [_parse_period_ym(v) for v in cs.values if v not in (None, "")]
        if len(yms) >= 4 and all(p is not None for p in yms):
            period_col = cs
            break
    if period_col is not None:
        # Check if the last period's additive metric values drop sharply (<55% of prior median).
        for cs in columns:
            if cs is period_col or cs.profile.inferred_type not in ("integer", "float") or cs.profile.is_summary_column:
                continue
            if _PERCENT_OR_RATE_RE.search(cs.profile.name):
                continue
            pairs = [
                (str(period_col.values[i]), float(cs.values[i]))
                for i in range(len(period_col.values))
                if period_col.values[i] is not None
                and isinstance(cs.values[i], (int, float))
                and not isinstance(cs.values[i], bool)
            ]
            if len(pairs) < 4:
                continue
            pairs.sort(key=lambda kv: kv[0])
            prior = sorted(v for _, v in pairs[:-1])
            prior_med = _quantile(prior, 0.5)
            last_label, last_val = pairs[-1]
            if prior_med > 0 and 0 <= last_val < 0.55 * prior_med:
                evidence["trailing_period"] = last_label
                evidence["trailing_column"] = cs.profile.name
                evidence["trailing_value"] = last_val
                evidence["prior_median"] = prior_med
                if not reasons:
                    reasons.append(
                        f"trailing period '{last_label}' in '{cs.profile.name}' ({last_val:g}) is <55% of prior median ({prior_med:g}), likely incomplete"
                    )
                break

    # 3. Regular date series ending mid-month (< day 25) while earlier months had >= 25.
    if not reasons:
        for cs in columns:
            if cs.profile.inferred_type not in ("date", "datetime"):
                continue
            dates = sorted(
                p.date() if isinstance(p, dt.datetime) else p
                for p in (parse_date_value(v) for v in cs.values)
                if p is not None
            )
            if len(dates) >= 4 and dates[-1].day < 20 and all(d.day >= 25 for d in dates[:-1]):
                reasons.append(f"trailing date {dates[-1].isoformat()} in '{cs.profile.name}' ends mid-month")
                evidence["trailing_date"] = dates[-1].isoformat()
                break

    if not reasons:
        return []

    return [
        GateTrapItem(
            kind="trap",
            id=TRAP_INCOMPLETE_TRAILING_PERIOD,
            severity="WARN",
            message="Incomplete trailing period suspected: " + "; ".join(reasons),
            table_id=table_id,
            details=evidence,
        )
    ]


def _scan_table_skew(table_id: str, columns: Sequence[ColumnSample]) -> list[GateTrapItem]:
    traps: list[GateTrapItem] = []
    for cs in columns:
        if cs.profile.inferred_type not in ("integer", "float") or cs.profile.is_summary_column:
            continue
        if _PERCENT_OR_RATE_RE.search(cs.profile.name):
            continue
        summary = cs.profile.numeric_summary
        if summary is None or summary.count < 4:
            continue
        nums = [
            float(v)
            for v in cs.values
            if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))
        ]
        mean_val = sum(nums) / len(nums)
        extreme_fence = summary.q3 + 3.0 * summary.iqr
        upper_fence = summary.q3 + 1.5 * summary.iqr
        outliers = [x for x in nums if x > upper_fence]

        skewed = False
        if summary.median > 0:
            if summary.max > 3.0 * summary.median and (summary.max > extreme_fence or abs(mean_val - summary.median) / summary.median > 0.5):
                skewed = True
        elif summary.min >= 0 and summary.max > 0 and summary.median == 0 and len(outliers) >= 1:
            skewed = True

        total = sum(nums)
        top1_share = (summary.max / total) if (summary.min >= 0 and total > 0) else None
        if not skewed and top1_share is not None and top1_share > 0.65 and summary.count >= 4:
            skewed = True

        if not skewed:
            continue

        traps.append(
            GateTrapItem(
                kind="trap",
                id=TRAP_TABLE_SKEW,
                severity="WARN",
                message=(
                    f"Extreme skew in numeric column '{cs.profile.name}': "
                    f"median={summary.median:g}, mean={mean_val:g}, max={summary.max:g}, IQR={summary.iqr:g} "
                    f"(use median/IQR rather than mean alone)"
                ),
                table_id=table_id,
                details={
                    "column": cs.profile.name,
                    "count": summary.count,
                    "median": summary.median,
                    "mean": round(mean_val, 4),
                    "q1": summary.q1,
                    "q3": summary.q3,
                    "iqr": summary.iqr,
                    "max": summary.max,
                    "outlier_count": len(outliers),
                    "top1_share": round(top1_share, 4) if top1_share is not None else None,
                },
            )
        )
    return traps


def scan_table_traps(
    table_id: str,
    columns: Sequence[ColumnSample],
    *,
    context_texts: Sequence[str] = (),
) -> list[GateTrapItem]:
    """Run all 4 table-level Analytical Traps once during normalization."""
    return [
        *_scan_ghost_groups(table_id, columns),
        *_scan_time_series_gaps(table_id, columns),
        *_scan_incomplete_trailing_period(table_id, columns, context_texts),
        *_scan_table_skew(table_id, columns),
    ]
