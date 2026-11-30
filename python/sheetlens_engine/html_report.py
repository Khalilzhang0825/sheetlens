"""Handle-bound offline single-file HTML ``Evidence Report`` deliverable (Ticket 08).

Invariants (ADR-0001 & SheetLens v1 Spec):
* **Strict Handle Binding**: Every KPI card, data table, chart, and inline narrative
  slot (``{{q_01[0].col}}``) resolves exclusively from persisted session DuckDB
  ``_sl_query_cache`` results. Raw numeric arrays or LLM-authored audit sections
  are strictly forbidden.
* **No Silent Missing Values**: Any unknown ``query_id``, malformed ``{{...}}``
  template slot, out-of-range row index, or missing column raises a structured
  :class:`~sheetlens_engine.errors.EngineError` (never rendering ``undefined``,
  ``None``, or blank values).
* **Interactive Cell Provenance Badges**: Every resolved KPI figure, table, chart,
  and inline narrative token renders as a clickable provenance badge exposing
  granularity (``row_exact`` / ``group_compressed`` / ``query_scoped``), SQL,
  participating source coordinates, and excluded Summary Rows.
* **Honest Inline SVG Charts**: Strictly Bar and Line charts only (no polar Pie
  charts). Bar charts start their value axis at ``0`` (`data-y-min="0"`), small
  share comparisons (``<= 3`` categories) render as horizontal share bars, line
  charts render dashed final segments when ``incomplete_last_period`` is true,
  and all charts use the colorblind-safe Okabe-Ito palette.
* **Mechanical Audit & Disclosures Panel**: Rendered strictly from the
  runtime-injected ``AuditLedgerSnapshot`` (or session DB fallback in unit tests).
* **100% Offline Single-File HTML**: Zero external CDN scripts, stylesheets, or
  font URLs.
"""

from __future__ import annotations

import datetime as dt
import html
import json
import logging
import math
import re
from dataclasses import dataclass
from typing import Any

from .contracts import (
    AuditLedgerSnapshot,
    ErrorCode,
    ExportDeliverableData,
    ExportDeliverableParams,
    KpiCard,
    LedgerRef,
    ReportChart,
    ReportSection,
    ReportSpec,
    ReportTable,
    RuntimeContext,
    ToolEnvelope,
)
from .deliverables import (
    register_deliverable_exporter,
    resolve_audit_snapshot,
    resolve_deliverable_path,
)
from .envelope import ok
from .errors import EngineError
from .reader import to_jsonable
from .session import SessionContext
from .session_db import CachedQuery

# Additional structured error codes for handle-bound HTML Evidence Report validation.
ERROR_INVALID_TEMPLATE_SLOT = "INVALID_TEMPLATE_SLOT"
ERROR_ROW_OUT_OF_RANGE = "ROW_OUT_OF_RANGE"
ERROR_COLUMN_NOT_FOUND = "COLUMN_NOT_FOUND"

# Colorblind-safe Okabe-Ito palette.
OKABE_ITO_PALETTE: tuple[str, ...] = (
    "#0072B2",  # blue
    "#E69F00",  # orange
    "#009E73",  # bluish green
    "#CC79A7",  # reddish purple
    "#56B4E9",  # sky blue
    "#D55E00",  # vermilion
)

# Matches any `{{ ... }}` block in narrative templates.
_RAW_MUSTACHE_RE = re.compile(r"\{\{(.*?)\}\}", re.DOTALL)
# Strict slot syntax inside `{{ ... }}`: `q_01[0].col_name` (supports Unicode/Chinese column names).
_STRICT_SLOT_RE = re.compile(
    r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(\d+)\s*\]\s*\.\s*([^\s\[\]\{\}.]+)\s*$"
)


@dataclass
class _LoadedQuery:
    cached: CachedQuery
    rows: list[dict[str, Any]]
    col_names: list[str]
    provenance: dict[str, Any]


# ---------------------------------------------------------------------------
# Query cache resolution & provenance extraction
# ---------------------------------------------------------------------------


def _load_query(
    qid: str,
    ctx: SessionContext,
    cache: dict[str, _LoadedQuery],
    snapshot: AuditLedgerSnapshot,
) -> _LoadedQuery:
    hit = cache.get(qid)
    if hit is not None:
        return hit

    db = ctx.db
    cached = db.get_query(qid)
    if cached is None:
        raise EngineError(
            ErrorCode.UNKNOWN_QUERY_ID,
            f"unknown query_id {qid!r} referenced in html_report; execute query_canonical first",
        )
    rows = db.fetch_cached_rows(qid)
    col_names = [str(c.get("name", "")) for c in cached.columns if isinstance(c, dict)]
    if not col_names and rows:
        col_names = list(rows[0].keys())

    prov = dict(cached.provenance) if isinstance(cached.provenance, dict) else {}
    if not prov:
        snap_q = next((q for q in snapshot.queries if q.query_id == qid), None)
        gran = snap_q.provenance_granularity if snap_q is not None else "query_scoped"
        prov = {
            "granularity": gran,
            "tables": list(cached.table_ids),
            "exact_cells": None,
            "group_ranges": None,
            "excluded_summary_rows": [],
            "sample_cells": [],
        }
    else:
        prov.setdefault("granularity", "query_scoped")
        prov.setdefault("tables", list(cached.table_ids))
        prov.setdefault("excluded_summary_rows", [])
        prov.setdefault("sample_cells", [])

    loaded = _LoadedQuery(cached=cached, rows=rows, col_names=col_names, provenance=prov)
    cache[qid] = loaded
    return loaded


def _resolve_cell_value(
    loaded: _LoadedQuery,
    row_idx: int,
    col_name: str,
    *,
    context_label: str,
) -> Any:
    if row_idx < 0 or row_idx >= len(loaded.rows):
        raise EngineError(
            ERROR_ROW_OUT_OF_RANGE,
            f"{context_label}: row index {row_idx} is out of range for query {loaded.cached.query_id!r} "
            f"(total_rows={len(loaded.rows)})",
        )
    row = loaded.rows[row_idx]
    if col_name not in row and col_name not in loaded.col_names:
        raise EngineError(
            ERROR_COLUMN_NOT_FOUND,
            f"{context_label}: column {col_name!r} not found in query {loaded.cached.query_id!r}; "
            f"available columns: {loaded.col_names}",
        )
    val = row.get(col_name)
    if val is None or (isinstance(val, str) and val == ""):
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"{context_label}: query {loaded.cached.query_id!r} row {row_idx} column {col_name!r} resolved to null/empty value",
        )
    if isinstance(val, float) and not math.isfinite(val):
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"{context_label}: query {loaded.cached.query_id!r} row {row_idx} column {col_name!r} is non-finite ({val})",
        )
    return val


def _format_scalar(val: Any, fmt: str | None = None) -> str:
    """Format a scalar value deterministically for display."""
    if isinstance(val, float) and not isinstance(val, bool):
        if val.is_integer():
            clean_num: int | float = int(val)
        else:
            clean_num = round(val, 6)
    else:
        clean_num = val

    if fmt:
        f_norm = fmt.strip()
        f_lower = f_norm.lower()
        if isinstance(clean_num, (int, float)) and not isinstance(clean_num, bool):
            if f_lower in ("percent", "pct", "%"):
                pct_val = clean_num * 100.0 if abs(clean_num) <= 1.0 else float(clean_num)
                return f"{pct_val:.2f}".rstrip("0").rstrip(".") + "%"
            if f_lower in ("currency", "rmb", "cny", "¥"):
                return f"¥{clean_num:,.2f}" if isinstance(clean_num, float) else f"¥{clean_num:,}"
            if f_lower in ("int", "integer"):
                return f"{int(round(clean_num)):,}"
            try:
                return format(clean_num, f_norm)
            except (ValueError, TypeError) as exc:
                logging.getLogger(__name__).debug("Invalid custom scalar format %r: %s", f_norm, exc)

    if isinstance(clean_num, bool):
        return "true" if clean_num else "false"
    if isinstance(clean_num, int):
        return str(clean_num)
    if isinstance(clean_num, float):
        # Avoid scientific notation or trailing float artifacts
        return f"{clean_num:.6f}".rstrip("0").rstrip(".")
    if isinstance(clean_num, (dt.datetime, dt.date, dt.time)):
        return clean_num.isoformat()
    return str(clean_num)


def _label_width(text: str, font_size: float = 12.5) -> float:
    """Estimate rendered SVG text width accurately for CJK + Latin/digits (huashu-excel craft)."""
    wide = sum(1 for ch in text if ord(ch) > 0x2E80)
    return wide * font_size + (len(text) - wide) * font_size * 0.56


def _truncate_svg_label(text: str, max_px: float, font_size: float = 12.5) -> str:
    if _label_width(text, font_size) <= max_px:
        return text
    cut = text
    while cut and _label_width(cut + "…", font_size) > max_px:
        cut = cut[:-1]
    return (cut + "…") if cut else "…"


def _nice_num(x: float, round_it: bool) -> float:
    if x <= 0:
        return 1.0
    exp = math.floor(math.log10(x))
    frac = x / (10**exp)
    if round_it:
        nf = 1 if frac < 1.5 else (2 if frac < 3 else (5 if frac < 7 else 10))
    else:
        nf = 1 if frac <= 1 else (2 if frac <= 2 else (5 if frac <= 5 else 10))
    return float(nf * (10**exp))


def _nice_scale(lo: float, hi: float, ticks: int = 4) -> tuple[float, float, float]:
    """Compute clean round axis ticks (1/2/5 × 10^n) for readable SVG charts."""
    if hi <= lo:
        hi = lo + 1.0
    step = _nice_num((hi - lo) / max(ticks - 1, 1), True)
    nice_lo = math.floor(lo / step) * step
    nice_hi = math.ceil(hi / step) * step
    return nice_lo, nice_hi, step


def _fmt_axis_tick(val: float) -> str:
    if abs(val) < 1e-12:
        return "0"
    a = abs(val)
    if a >= 1e8:
        return f"{val / 1e8:,.2f}亿"
    if a >= 1e4:
        return f"{val / 1e4:,.1f}万"
    if float(val).is_integer():
        return f"{int(round(val)):,}"
    return f"{val:,.2f}".rstrip("0").rstrip(".")


def _col_decimal_places(values: list[Any]) -> int:
    """Uniform decimal places (0..2) across a numeric table column for crisp tabular scanning."""
    decimals = 0
    for v in values:
        if not isinstance(v, (int, float)) or isinstance(v, bool):
            continue
        if not math.isfinite(float(v)):
            continue
        for k in (0, 1, 2):
            if round(float(v), k) == float(v):
                decimals = max(decimals, k)
                break
        else:
            decimals = 2
    return decimals


def _format_table_scalar(val: Any, decimals: int | None) -> str:
    if val is None:
        return "—"
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, (int, float)) and decimals is not None and math.isfinite(float(val)):
        return f"{float(val):,.{decimals}f}"
    return _format_scalar(val)


# ---------------------------------------------------------------------------
# Provenance badge rendering
# ---------------------------------------------------------------------------


def _summarize_provenance_coords(prov: dict[str, Any]) -> str:
    parts: list[str] = []
    exact = prov.get("exact_cells") or []
    if isinstance(exact, list) and exact:
        for grp in exact[:4]:
            if isinstance(grp, dict):
                cells = grp.get("cells") or []
                if cells:
                    parts.append(", ".join(str(c) for c in cells[:4]))
    group_ranges = prov.get("group_ranges") or []
    if not parts and isinstance(group_ranges, list) and group_ranges:
        for gr in group_ranges[:4]:
            if isinstance(gr, dict):
                sh = gr.get("sheet") or gr.get("table_id") or ""
                rngs = gr.get("row_ranges") or []
                rng_str = ", ".join(f"R{r[0]}..R{r[1]}" for r in rngs if isinstance(r, (list, tuple)) and len(r) == 2)
                if rng_str:
                    parts.append(f"{sh}({rng_str})")
    samples = prov.get("sample_cells") or []
    if not parts and isinstance(samples, list) and samples:
        parts.append(", ".join(str(c) for c in samples[:5]))
    return "; ".join(parts) if parts else "source table scope"


def _summarize_excluded_summaries(prov: dict[str, Any]) -> str:
    excl = prov.get("excluded_summary_rows") or []
    if not isinstance(excl, list) or not excl:
        return "none"
    items: list[str] = []
    for s in excl:
        if isinstance(s, dict):
            sh = s.get("sheet") or s.get("table_id") or ""
            row = s.get("row")
            lvl = s.get("level") or "summary"
            items.append(f"{sh}!R{row}({lvl})")
    return ", ".join(items) if items else "none"


def _render_provenance_badge(
    loaded: _LoadedQuery,
    display_value: str,
    raw_value: Any,
    *,
    row_idx: int | None = None,
    col_name: str | None = None,
    css_extra: str = "",
) -> str:
    qid = loaded.cached.query_id
    prov = loaded.provenance
    gran = str(prov.get("granularity") or "query_scoped")
    tables_str = ",".join(str(t) for t in (prov.get("tables") or loaded.cached.table_ids))
    coords_summary = _summarize_provenance_coords(prov)
    excl_summary = _summarize_excluded_summaries(prov)

    row_attr = f' data-row="{row_idx}"' if row_idx is not None else ""
    col_attr = f' data-column="{html.escape(col_name, quote=True)}"' if col_name is not None else ""
    raw_str = html.escape(str(to_jsonable(raw_value)), quote=True)
    js_row = str(row_idx) if row_idx is not None else "null"
    js_col = json.dumps(col_name) if col_name is not None else "null"
    onclick = html.escape(f"window.showSheetLensProvenance({json.dumps(qid)}, {js_row}, {js_col})", quote=True)

    cls = f"sl-prov-badge {css_extra}".strip()
    return (
        f'<button type="button" class="{html.escape(cls, quote=True)}" '
        f'data-query-id="{html.escape(qid, quote=True)}" '
        f'data-granularity="{html.escape(gran, quote=True)}" '
        f'data-tables="{html.escape(tables_str, quote=True)}" '
        f'data-source-coords="{html.escape(coords_summary, quote=True)}" '
        f'data-excluded-summary-rows="{html.escape(excl_summary, quote=True)}" '
        f'data-raw-value="{raw_str}"'
        f"{row_attr}{col_attr} "
        f'onclick="{onclick}" '
        f'title="Cell Provenance [{html.escape(qid)} · {html.escape(gran)}]: {html.escape(coords_summary, quote=True)} (Excluded summaries: {html.escape(excl_summary, quote=True)})">'
        f'<span class="sl-prov-value">{html.escape(display_value)}</span>'
        f'<span class="sl-prov-chip">{html.escape(qid)} · {html.escape(gran)}</span>'
        f"</button>"
    )


# ---------------------------------------------------------------------------
# Template slot parser & interpolator (`{{q_01[0].col}}`)
# ---------------------------------------------------------------------------


def _interpolate_narrative_template(
    template: str,
    ctx: SessionContext,
    query_cache: dict[str, _LoadedQuery],
    snapshot: AuditLedgerSnapshot,
    *,
    context_label: str,
) -> str:
    """Validate and replace every ``{{q_XX[row].col}}`` slot with a clickable provenance badge."""
    # Check for unbalanced `{{` or `}}` first.
    stripped_valid = _RAW_MUSTACHE_RE.sub("", template)
    if "{{" in stripped_valid or "}}" in stripped_valid:
        raise EngineError(
            ERROR_INVALID_TEMPLATE_SLOT,
            f"{context_label}: unbalanced '{{{{' or '}}}}' in template: {template!r}",
        )

    out_parts: list[str] = []
    last_pos = 0
    for match in _RAW_MUSTACHE_RE.finditer(template):
        out_parts.append(html.escape(template[last_pos : match.start()]))
        inner = match.group(1)
        slot_m = _STRICT_SLOT_RE.match(inner)
        if not slot_m:
            raise EngineError(
                ERROR_INVALID_TEMPLATE_SLOT,
                f"{context_label}: malformed template slot '{{{{{inner}}}}}' "
                "(expected '{{query_id[row_index].column_name}}', e.g. '{{q_01[0].total}}')",
            )
        qid, row_str, col_name = slot_m.group(1), slot_m.group(2), slot_m.group(3)
        row_idx = int(row_str)
        loaded = _load_query(qid, ctx, query_cache, snapshot)
        val = _resolve_cell_value(loaded, row_idx, col_name, context_label=f"{context_label} slot {{{{{inner}}}}}")
        disp = _format_scalar(val)
        out_parts.append(
            _render_provenance_badge(
                loaded,
                disp,
                val,
                row_idx=row_idx,
                col_name=col_name,
                css_extra="sl-inline-slot",
            )
        )
        last_pos = match.end()

    out_parts.append(html.escape(template[last_pos:]))
    return "".join(out_parts)


# ---------------------------------------------------------------------------
# Honest Inline SVG Charts (Bar & Line ONLY — no Pie charts)
# ---------------------------------------------------------------------------


def _coerce_chart_float(val: Any, *, chart_title: str, qid: str, row_idx: int, y_col: str) -> float:
    if val is None or isinstance(val, bool):
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"chart {chart_title!r} ({qid}): row {row_idx} column {y_col!r} is null or boolean",
        )
    try:
        num = float(val)
    except (ValueError, TypeError) as exc:
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"chart {chart_title!r} ({qid}): row {row_idx} column {y_col!r} value {val!r} is not numeric",
        ) from exc
    if not math.isfinite(num):
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"chart {chart_title!r} ({qid}): row {row_idx} column {y_col!r} value is non-finite",
        )
    return num


def _render_chart_card(
    chart: ReportChart,
    ctx: SessionContext,
    query_cache: dict[str, _LoadedQuery],
    snapshot: AuditLedgerSnapshot,
) -> str:
    if chart.type not in ("bar", "line"):
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"Unsupported chart type {chart.type!r}: polar pie charts are forbidden; only 'bar' and 'line' are allowed",
        )
    loaded = _load_query(chart.query_id, ctx, query_cache, snapshot)
    if chart.x_col not in loaded.col_names:
        raise EngineError(
            ERROR_COLUMN_NOT_FOUND,
            f"chart {chart.title!r}: x_col {chart.x_col!r} not found in query {chart.query_id!r}; "
            f"available: {loaded.col_names}",
        )
    if chart.y_col not in loaded.col_names:
        raise EngineError(
            ERROR_COLUMN_NOT_FOUND,
            f"chart {chart.title!r}: y_col {chart.y_col!r} not found in query {chart.query_id!r}; "
            f"available: {loaded.col_names}",
        )
    if not loaded.rows:
        raise EngineError(
            ERROR_ROW_OUT_OF_RANGE,
            f"chart {chart.title!r}: query {chart.query_id!r} returned 0 rows",
        )

    points: list[tuple[str, float]] = []
    for idx, row in enumerate(loaded.rows):
        raw_x = row.get(chart.x_col)
        if raw_x is None or (isinstance(raw_x, str) and raw_x == ""):
            raise EngineError(
                ErrorCode.INVALID_PARAMS,
                f"chart {chart.title!r}: row {idx} x_col {chart.x_col!r} is null/empty",
            )
        y_val = _coerce_chart_float(
            row.get(chart.y_col),
            chart_title=chart.title,
            qid=chart.query_id,
            row_idx=idx,
            y_col=chart.y_col,
        )
        points.append((_format_scalar(raw_x), y_val))

    if chart.type == "bar":
        svg_html = _render_bar_svg(chart, points, loaded)
    else:
        svg_html = _render_line_svg(chart, points, loaded)

    header_badge = _render_provenance_badge(
        loaded,
        f"{len(points)} pts",
        len(points),
        col_name=chart.y_col,
        css_extra="sl-chart-prov-badge",
    )
    inc_note = (
        '<div class="sl-chart-warning">Note: Final period is marked incomplete (rendered with dashed segment).</div>'
        if chart.type == "line" and chart.incomplete_last_period
        else ""
    )
    return (
        f'<div class="sl-chart-card" data-query-id="{html.escape(chart.query_id, quote=True)}" '
        f'data-chart-type="{html.escape(chart.type, quote=True)}">'
        f'<div class="sl-card-header">'
        f'<h4 class="sl-chart-title">{html.escape(chart.title)}</h4>'
        f"{header_badge}"
        f"</div>"
        f"{svg_html}"
        f"{inc_note}"
        f"</div>"
    )


def _render_bar_svg(chart: ReportChart, points: list[tuple[str, float]], loaded: _LoadedQuery) -> str:
    """Render an honest zero-baseline Bar SVG with CJK-aware spacing & round ticks."""
    y_vals = [p[1] for p in points]
    y_min = min(0.0, min(y_vals))
    y_max = max(0.0, max(y_vals))
    span = (y_max - y_min) if (y_max - y_min) > 0 else 1.0

    # Small category comparisons (<= 3 categories with non-negative values): horizontal share/comparison bar layout
    if len(points) <= 3 and y_min >= 0.0:
        shown_labels = [_truncate_svg_label(p[0], 180.0, 13.0) for p in points]
        pad_l = min(max(max((_label_width(s, 13.0) for s in shown_labels), default=80.0) + 18.0, 96.0), 198.0)
        pad_r, pad_top = 128.0, 26.0
        row_h, gap = 30.0, 14.0
        plot_w = 420.0
        width = int(round(pad_l + plot_w + pad_r))
        height = int(round(pad_top + len(points) * (row_h + gap) + 28.0))
        total_pos = sum(v for v in y_vals if v > 0) or 1.0
        max_val = max(y_vals) if y_vals else 0.0

        rects: list[str] = []
        axis_bottom = pad_top + len(points) * (row_h + gap) - gap + 6
        rects.append(
            f'<line class="sl-zero-baseline" data-baseline="0" '
            f'x1="{pad_l:.1f}" y1="{pad_top - 6:.1f}" x2="{pad_l:.1f}" y2="{axis_bottom:.1f}" '
            f'stroke="#161615" stroke-opacity="0.28" stroke-width="1.5"/>'
        )
        rects.append(
            f'<text class="sl-axis-zero" x="{pad_l:.1f}" y="{axis_bottom + 18:.1f}" '
            f'text-anchor="middle" font-size="11" fill="#78766F">0</text>'
        )

        for idx, ((label, val), disp_label) in enumerate(zip(points, shown_labels)):
            color = OKABE_ITO_PALETTE[idx % len(OKABE_ITO_PALETTE)]
            bar_w = max(2.0, (val / span) * plot_w) if val > 0 else 0.0
            row_y = pad_top + idx * (row_h + gap)
            share_pct = (val / total_pos) * 100.0 if total_pos > 0 else 0.0
            val_label = f"{_format_table_scalar(val, _col_decimal_places(y_vals))} ({share_pct:.1f}%)"
            title_el = f"<title>{html.escape(label)}</title>" if disp_label != label else ""
            op = "1" if val == max_val else "0.84"
            rects.append(
                f'<text x="{pad_l - 12:.1f}" y="{row_y + row_h * 0.66:.1f}" text-anchor="end" '
                f'font-size="13" fill="#161615">{title_el}{html.escape(disp_label)}</text>'
            )
            rects.append(
                f'<rect class="sl-bar sl-horizontal-share-bar" '
                f'data-category="{html.escape(label, quote=True)}" '
                f'data-value="{val}" '
                f'x="{pad_l:.1f}" y="{row_y:.1f}" width="{bar_w:.2f}" height="{row_h:.0f}" '
                f'fill="{color}" opacity="{op}" rx="3"/>'
            )
            rects.append(
                f'<text x="{pad_l + bar_w + 10:.2f}" y="{row_y + row_h * 0.66:.1f}" '
                f'font-size="12.5" font-variant-numeric="tabular-nums" fill="#484742">{html.escape(val_label)}</text>'
            )

        return (
            f'<svg class="sl-svg-chart sl-bar-chart" viewBox="0 0 {width} {height}" '
            f'data-chart-type="bar" data-bar-layout="horizontal_share" '
            f'data-query-id="{html.escape(loaded.cached.query_id, quote=True)}" '
            f'data-y-min="0" data-zero-baseline="true" role="img" '
            f'aria-label="{html.escape(chart.title, quote=True)}">'
            + "".join(rects)
            + "</svg>"
        )

    # Standard vertical bar chart (strictly zero-based y-axis with clean round ticks & gridlines)
    nice_lo, nice_hi, step = _nice_scale(y_min, y_max, ticks=4)
    if y_min >= 0.0:
        nice_lo = 0.0
    nice_span = (nice_hi - nice_lo) if (nice_hi - nice_lo) > 0 else 1.0

    width, height = 720, 320
    pad_left, pad_right, pad_top, pad_bottom = 68.0, 24.0, 28.0, 62.0
    plot_w = width - pad_left - pad_right
    plot_h = height - pad_top - pad_bottom

    zero_ratio = (0.0 - nice_lo) / nice_span
    zero_y = pad_top + plot_h * (1.0 - zero_ratio)

    elems: list[str] = []
    # Subtle horizontal gridlines on round ticks
    tick_val = nice_lo
    while tick_val <= nice_hi + step * 0.001:
        ty = pad_top + plot_h * (1.0 - (tick_val - nice_lo) / nice_span)
        is_zero = abs(tick_val) < 1e-9
        if is_zero:
            elems.append(
                f'<line class="sl-zero-baseline" data-baseline="0" '
                f'x1="{pad_left:.1f}" y1="{ty:.2f}" x2="{width - pad_right:.1f}" y2="{ty:.2f}" '
                f'stroke="#161615" stroke-opacity="0.32" stroke-width="1.5"/>'
            )
            elems.append(
                f'<text class="sl-axis-zero" x="{pad_left - 10:.1f}" y="{ty + 4:.2f}" '
                f'text-anchor="end" font-size="11" font-variant-numeric="tabular-nums" fill="#78766F">0</text>'
            )
        else:
            elems.append(
                f'<line x1="{pad_left:.1f}" y1="{ty:.2f}" x2="{width - pad_right:.1f}" y2="{ty:.2f}" '
                f'stroke="#161615" stroke-opacity="0.08" stroke-width="1"/>'
            )
            elems.append(
                f'<text x="{pad_left - 10:.1f}" y="{ty + 4:.2f}" '
                f'text-anchor="end" font-size="11" font-variant-numeric="tabular-nums" fill="#78766F">'
                f"{html.escape(_fmt_axis_tick(tick_val))}</text>"
            )
        tick_val += step

    n = len(points)
    slot_w = plot_w / max(n, 1)
    bar_w = max(10.0, min(46.0, slot_w * 0.58))
    max_abs = max((abs(v) for v in y_vals), default=0.0)
    col_dec = _col_decimal_places(y_vals)
    max_lbl_px = max(slot_w - 6.0, 36.0)
    x_step = 1 if n <= 10 else max(1, n // 8)

    for idx, (label, val) in enumerate(points):
        is_peak = abs(val) == max_abs and max_abs > 0
        color = OKABE_ITO_PALETTE[0]
        op = "1" if is_peak else "0.78"
        cx = pad_left + idx * slot_w + slot_w / 2.0
        bx = cx - bar_w / 2.0
        val_ratio = (val - nice_lo) / nice_span
        vy = pad_top + plot_h * (1.0 - val_ratio)
        if val >= 0:
            by = vy
            bh = max(1.5, zero_y - vy)
            lbl_y = by - 7
        else:
            by = zero_y
            bh = max(1.5, vy - zero_y)
            lbl_y = by + bh + 14

        disp_lbl = _truncate_svg_label(label, max_lbl_px, 11.0)
        title_el = f"<title>{html.escape(label)}: {html.escape(_format_table_scalar(val, col_dec))}</title>"
        elems.append(
            f'<rect class="sl-bar" data-category="{html.escape(label, quote=True)}" '
            f'data-value="{val}" x="{bx:.2f}" y="{by:.2f}" width="{bar_w:.2f}" height="{bh:.2f}" '
            f'fill="{color}" opacity="{op}" rx="3">{title_el}</rect>'
        )
        if n <= 12:
            elems.append(
                f'<text x="{cx:.2f}" y="{lbl_y:.2f}" text-anchor="middle" '
                f'font-size="10.5" font-variant-numeric="tabular-nums" fill="#484742">'
                f"{html.escape(_fmt_axis_tick(val))}</text>"
            )
        if idx % x_step == 0 or idx == n - 1:
            elems.append(
                f'<text x="{cx:.2f}" y="{pad_top + plot_h + 22:.1f}" text-anchor="middle" '
                f'font-size="11" fill="#484742"><title>{html.escape(label)}</title>{html.escape(disp_lbl)}</text>'
            )

    return (
        f'<svg class="sl-svg-chart sl-bar-chart" viewBox="0 0 {width} {height}" '
        f'data-chart-type="bar" data-bar-layout="vertical" '
        f'data-query-id="{html.escape(loaded.cached.query_id, quote=True)}" '
        f'data-y-min="0" data-zero-baseline="true" role="img" '
        f'aria-label="{html.escape(chart.title, quote=True)}">'
        + "".join(elems)
        + "</svg>"
    )


def _render_line_svg(chart: ReportChart, points: list[tuple[str, float]], loaded: _LoadedQuery) -> str:
    """Render an honest Line SVG with round nice_scale ticks & dashed incomplete final period."""
    width, height = 720, 300
    pad_left, pad_right, pad_top, pad_bottom = 68.0, 28.0, 26.0, 52.0
    plot_w = width - pad_left - pad_right
    plot_h = height - pad_top - pad_bottom

    y_vals = [p[1] for p in points]
    dlo, dhi = min(y_vals), max(y_vals)
    pad = (dhi - dlo) * 0.12 if dhi > dlo else max(abs(dhi) * 0.1, 1.0)
    nice_lo, nice_hi, step = _nice_scale(dlo - pad, dhi + pad, ticks=4)
    if dlo >= 0.0 and nice_lo < 0.0:
        nice_lo = 0.0
    span = (nice_hi - nice_lo) if (nice_hi - nice_lo) > 0 else 1.0

    n = len(points)
    coords: list[tuple[float, float, str, float]] = []
    for idx, (label, val) in enumerate(points):
        x = pad_left + (plot_w / 2.0 if n == 1 else (idx / (n - 1)) * plot_w)
        y = pad_top + plot_h * (1.0 - (val - nice_lo) / span)
        coords.append((x, y, label, val))

    color = OKABE_ITO_PALETTE[0]
    accent_color = OKABE_ITO_PALETTE[1]
    elems: list[str] = []

    # Round-tick horizontal gridlines
    tick_val = nice_lo
    while tick_val <= nice_hi + step * 0.001:
        ty = pad_top + plot_h * (1.0 - (tick_val - nice_lo) / span)
        elems.append(
            f'<line x1="{pad_left:.1f}" y1="{ty:.2f}" x2="{width - pad_right:.1f}" y2="{ty:.2f}" '
            f'stroke="#161615" stroke-opacity="0.09" stroke-width="1"/>'
        )
        elems.append(
            f'<text x="{pad_left - 10:.1f}" y="{ty + 4:.2f}" text-anchor="end" '
            f'font-size="11" font-variant-numeric="tabular-nums" fill="#78766F">'
            f"{html.escape(_fmt_axis_tick(tick_val))}</text>"
        )
        tick_val += step

    # Line segments
    for i in range(len(coords) - 1):
        x1, y1, _, _ = coords[i]
        x2, y2, _, _ = coords[i + 1]
        is_trailing_incomplete = chart.incomplete_last_period and (i == len(coords) - 2)
        if is_trailing_incomplete:
            elems.append(
                f'<line class="sl-line-segment sl-incomplete-period-segment" '
                f'data-incomplete-segment="true" '
                f'x1="{x1:.2f}" y1="{y1:.2f}" x2="{x2:.2f}" y2="{y2:.2f}" '
                f'stroke="{accent_color}" stroke-width="2.5" stroke-dasharray="6,4"/>'
            )
        else:
            elems.append(
                f'<line class="sl-line-segment" '
                f'x1="{x1:.2f}" y1="{y1:.2f}" x2="{x2:.2f}" y2="{y2:.2f}" '
                f'stroke="{color}" stroke-width="2.5"/>'
            )

    # Points & thinned labels
    x_step = 1 if n <= 10 else max(1, n // 8)
    for idx, (x, y, label, val) in enumerate(coords):
        is_last_inc = chart.incomplete_last_period and (idx == len(coords) - 1)
        pt_color = accent_color if is_last_inc else color
        elems.append(
            f'<circle class="sl-line-point" data-category="{html.escape(label, quote=True)}" '
            f'data-value="{val}" cx="{x:.2f}" cy="{y:.2f}" r="4" '
            f'fill="{pt_color}" stroke="#FFFFFF" stroke-width="1.5">'
            f"<title>{html.escape(label)}: {html.escape(_format_scalar(val))}</title></circle>"
        )
        if n <= 12 or idx == 0 or idx == n - 1:
            elems.append(
                f'<text x="{x:.2f}" y="{y - 10:.2f}" text-anchor="middle" '
                f'font-size="10.5" font-variant-numeric="tabular-nums" fill="#484742">'
                f"{html.escape(_fmt_axis_tick(val))}</text>"
            )
        if idx % x_step == 0 or idx == n - 1:
            disp_lbl = _truncate_svg_label(label, 72.0, 11.0)
            elems.append(
                f'<text x="{x:.2f}" y="{pad_top + plot_h + 22:.1f}" text-anchor="middle" '
                f'font-size="11" fill="#484742">{html.escape(disp_lbl)}</text>'
            )

    inc_attr = "true" if chart.incomplete_last_period else "false"
    return (
        f'<svg class="sl-svg-chart sl-line-chart" viewBox="0 0 {width} {height}" '
        f'data-chart-type="line" data-incomplete-last-period="{inc_attr}" '
        f'data-query-id="{html.escape(loaded.cached.query_id, quote=True)}" role="img" '
        f'aria-label="{html.escape(chart.title, quote=True)}">'
        + "".join(elems)
        + "</svg>"
    )


# ---------------------------------------------------------------------------
# KPI Cards & Handle-Bound Data Tables
# ---------------------------------------------------------------------------


def _render_kpi_card(
    card: KpiCard,
    ctx: SessionContext,
    query_cache: dict[str, _LoadedQuery],
    snapshot: AuditLedgerSnapshot,
) -> str:
    loaded = _load_query(card.query_id, ctx, query_cache, snapshot)
    val = _resolve_cell_value(
        loaded,
        card.row,
        card.column,
        context_label=f"kpi_card {card.label!r}",
    )
    disp = _format_scalar(val, card.format)
    badge = _render_provenance_badge(
        loaded,
        disp,
        val,
        row_idx=card.row,
        col_name=card.column,
        css_extra="sl-kpi-badge",
    )
    return (
        f'<div class="sl-kpi-card" data-query-id="{html.escape(card.query_id, quote=True)}">'
        f'<div class="sl-kpi-label">{html.escape(card.label)}</div>'
        f'<div class="sl-kpi-value-wrap">{badge}</div>'
        f"</div>"
    )


def _render_report_table(
    tbl: ReportTable,
    ctx: SessionContext,
    query_cache: dict[str, _LoadedQuery],
    snapshot: AuditLedgerSnapshot,
) -> str:
    loaded = _load_query(tbl.query_id, ctx, query_cache, snapshot)
    max_rows = tbl.max_rows if tbl.max_rows is not None else len(loaded.rows)
    display_rows = loaded.rows[:max_rows]

    header_badge = _render_provenance_badge(
        loaded,
        f"共 {len(display_rows)}/{len(loaded.rows)} 行",
        len(loaded.rows),
        css_extra="sl-table-prov-badge",
    )

    # Compute uniform decimal places & numeric alignment per column (huashu-excel table craft)
    col_numeric: dict[str, bool] = {}
    col_decimals: dict[str, int | None] = {}
    for col in loaded.col_names:
        col_vals = [r.get(col) for r in display_rows]
        nums = [v for v in col_vals if isinstance(v, (int, float)) and not isinstance(v, bool)]
        is_num = bool(nums) and len(nums) >= max(1, len([v for v in col_vals if v is not None]) // 2)
        col_numeric[col] = is_num
        col_decimals[col] = _col_decimal_places(nums) if is_num else None

    ths = "".join(
        f'<th class="{"num" if col_numeric.get(col) else ""}">{html.escape(col)}</th>'
        for col in loaded.col_names
    )
    trs: list[str] = []
    for r_idx, row in enumerate(display_rows):
        tds: list[str] = []
        for col in loaded.col_names:
            raw_v = row.get(col)
            is_num = isinstance(raw_v, (int, float)) and not isinstance(raw_v, bool)
            disp_v = _format_table_scalar(raw_v, col_decimals.get(col) if is_num else None)
            cell_badge = _render_provenance_badge(
                loaded,
                disp_v,
                raw_v,
                row_idx=r_idx,
                col_name=col,
                css_extra="sl-table-cell-badge",
            )
            tds.append(f'<td class="{"num" if is_num else ""}">{cell_badge}</td>')
        trs.append(f"<tr>{''.join(tds)}</tr>")

    return (
        f'<div class="sl-table-card" data-query-id="{html.escape(tbl.query_id, quote=True)}">'
        f'<div class="sl-card-header">'
        f'<h4 class="sl-table-title">{html.escape(tbl.title)}</h4>'
        f"{header_badge}"
        f"</div>"
        f'<div class="sl-table-scroll">'
        f'<table class="sl-data-table">'
        f"<thead><tr>{ths}</tr></thead>"
        f"<tbody>{''.join(trs)}</tbody>"
        f"</table>"
        f"</div>"
        f"</div>"
    )


# ---------------------------------------------------------------------------
# Mechanical Audit & Disclosures Panel
# ---------------------------------------------------------------------------


def _render_audit_panel(
    snapshot: AuditLedgerSnapshot,
    query_cache: dict[str, _LoadedQuery],
    workbook_name: str | None,
) -> str:
    parts: list[str] = []
    parts.append('<section id="sl-audit-disclosures" class="sl-audit-panel">')
    parts.append("<h2>Mechanical Audit &amp; Disclosures</h2>")
    parts.append(
        '<p class="sl-audit-subtitle">Mechanically generated from authoritative SessionLedger state — zero LLM input.</p>'
    )

    if snapshot.critic_unresolved_conflict:
        parts.append(
            '<div class="sl-alert sl-alert-danger" data-disclosure="CRITIC_UNRESOLVED_CONFLICT">'
            "<strong>CRITIC_UNRESOLVED_CONFLICT:</strong> Independent Critic verification remained in FAIL status after retry. "
            "Review Critic findings and SQL provenance below before relying on contested claims."
            "</div>"
        )
    if snapshot.unverified_by_sql:
        parts.append(
            '<div class="sl-alert sl-alert-warn" data-disclosure="UNVERIFIED_BY_SQL">'
            "<strong>unverified_by_sql: true</strong> — No DuckDB analytical queries were recorded in SessionLedger."
            "</div>"
        )

    # 1. Session overview metadata
    parts.append('<div class="sl-audit-meta">')
    parts.append(f"<span><strong>Session ID:</strong> {html.escape(snapshot.session_id)}</span>")
    parts.append(f"<span><strong>Generated At:</strong> {html.escape(snapshot.generated_at)}</span>")
    if workbook_name:
        parts.append(f"<span><strong>Source Workbook:</strong> {html.escape(workbook_name)}</span>")
    parts.append(f"<span><strong>Unverified by SQL:</strong> {str(snapshot.unverified_by_sql).lower()}</span>")
    parts.append("</div>")

    # 2. Canonical Tables & Verification Basis
    parts.append("<h3>Canonical Tables &amp; Verification Basis</h3>")
    if snapshot.tables:
        t_rows = []
        for t in snapshot.tables:
            excl_sum = (
                ", ".join(f"row {s.row} ({s.level}{':' + s.label if s.label else ''})" for s in t.excluded_summary_rows)
                or "none"
            )
            excl_hid = ", ".join(str(r) for r in t.excluded_hidden_rows) or "none"
            t_rows.append(
                f"<tr>"
                f"<td><code>{html.escape(t.table_id)}</code></td>"
                f"<td>{html.escape(t.sheet)}!{html.escape(t.source_range)}</td>"
                f"<td><span class=\"sl-tag\">{html.escape(t.status)}</span></td>"
                f"<td><span class=\"sl-tag\">{html.escape(t.verification_basis)}</span></td>"
                f"<td>{t.row_count}</td>"
                f"<td>{html.escape(excl_sum)}</td>"
                f"<td>{html.escape(excl_hid)}</td>"
                f"</tr>"
            )
        parts.append(
            '<table class="sl-audit-table">'
            "<thead><tr><th>Table ID</th><th>Source Region</th><th>Status</th><th>Verification Basis</th>"
            "<th>Rows</th><th>Excluded Summary Rows</th><th>Excluded Hidden Rows</th></tr></thead>"
            f"<tbody>{''.join(t_rows)}</tbody></table>"
        )
    else:
        parts.append('<p class="sl-empty">No Canonical Tables recorded in snapshot.</p>')

    # 3. Verification Gates & Active Gate Overrides
    parts.append("<h3>Verification Gates &amp; Active Gate Overrides</h3>")
    gate_items: list[str] = []
    for t in snapshot.tables:
        for gv in t.gate_verdicts:
            ov_text = f" — Overridden: {gv.override_reason}" if gv.overridden and gv.override_reason else ""
            cells_text = f" ({', '.join(gv.cells)})" if gv.cells else ""
            gate_items.append(
                f"<li><strong>{html.escape(t.table_id)} · {html.escape(gv.gate_id)}</strong> "
                f"[<span class=\"sl-tag\">{html.escape(gv.verdict)}</span>]{html.escape(cells_text)}: "
                f"{html.escape(gv.message)}{html.escape(ov_text)}</li>"
            )
    for ov in snapshot.gate_overrides:
        gate_items.append(
            f'<li class="sl-gate-override"><strong>Gate Override [{html.escape(ov.table_id)} · {html.escape(ov.gate_id)}]:</strong> '
            f"{html.escape(ov.reason)}</li>"
        )
    if gate_items:
        parts.append(f'<ul class="sl-audit-list">{"".join(gate_items)}</ul>')
    else:
        parts.append('<p class="sl-empty">All Verification Gates passed with zero overrides.</p>')

    # 4. Reconciliation Mismatches
    parts.append("<h3>Reconciliation Mismatches</h3>")
    if snapshot.reconciliation_mismatches:
        rm_items = []
        for rm in snapshot.reconciliation_mismatches:
            cells_str = ", ".join(rm.cells)
            rm_items.append(
                f"<li><strong>{html.escape(rm.table_id)}</strong> row {rm.summary_row} ({html.escape(rm.level)}) "
                f"column <code>{html.escape(rm.column)}</code>: recorded={html.escape(str(rm.recorded))} vs "
                f"recomputed={html.escape(str(rm.recomputed))} [{html.escape(cells_str)}]</li>"
            )
        parts.append(f'<ul class="sl-audit-list">{"".join(rm_items)}</ul>')
    else:
        parts.append('<p class="sl-empty">No Reconciliation Mismatches.</p>')

    # 5. Analytical Traps
    parts.append("<h3>Analytical Traps</h3>")
    trap_items: list[str] = []
    for t in snapshot.tables:
        for tr in t.table_traps:
            c_str = f" [{', '.join(tr.cells)}]" if tr.cells else ""
            trap_items.append(
                f"<li><strong>Table {html.escape(t.table_id)} · {html.escape(tr.id)}</strong> "
                f"({html.escape(tr.severity)}){html.escape(c_str)}: {html.escape(tr.message)}</li>"
            )
    for q in snapshot.queries:
        for tr in q.query_traps:
            c_str = f" [{', '.join(tr.cells)}]" if tr.cells else ""
            trap_items.append(
                f"<li><strong>Query {html.escape(q.query_id)} · {html.escape(tr.id)}</strong> "
                f"({html.escape(tr.severity)}){html.escape(c_str)}: {html.escape(tr.message)}</li>"
            )
    for qid, lq in query_cache.items():
        for raw_tr in lq.cached.query_traps or []:
            if isinstance(raw_tr, dict):
                tid = str(raw_tr.get("id") or "TRAP")
                tmsg = str(raw_tr.get("message") or "")
                entry = f"<li><strong>Query {html.escape(qid)} · {html.escape(tid)}</strong>: {html.escape(tmsg)}</li>"
                if entry not in trap_items:
                    trap_items.append(entry)
    if trap_items:
        parts.append(f'<ul class="sl-audit-list">{"".join(trap_items)}</ul>')
    else:
        parts.append('<p class="sl-empty">No Analytical Traps triggered.</p>')

    # 6. Ambiguity Points & Clarifications
    parts.append("<h3>Ambiguity Points &amp; Clarifications</h3>")
    if snapshot.ambiguity_points:
        ap_items = []
        for ap in snapshot.ambiguity_points:
            ap_items.append(
                f"<li><strong>{html.escape(ap.ambiguity_type)}</strong> (mode={html.escape(ap.mode)}, "
                f"selected=<code>{html.escape(ap.selected_option_id or ap.default_option_id)}</code>, "
                f"assumed={str(ap.assumed).lower()}): {html.escape(ap.summary_with_findings)}</li>"
            )
        parts.append(f'<ul class="sl-audit-list">{"".join(ap_items)}</ul>')
    else:
        parts.append('<p class="sl-empty">No Ambiguity Points recorded.</p>')

    # 7. Independent Critic Verdicts
    parts.append("<h3>Independent Critic Verdicts</h3>")
    if snapshot.critic_verdicts:
        cv_items = []
        for cv in snapshot.critic_verdicts:
            f_strs = [
                f"[{html.escape(f.kind)}:{html.escape(f.severity)}] {html.escape(f.detail)}"
                + (f" (evidence: {html.escape(f.evidence_query_id)})" if f.evidence_query_id else "")
                for f in cv.findings
            ]
            detail_html = "; ".join(f_strs) if f_strs else "No adverse findings."
            cv_items.append(
                f"<li><strong>Attempt #{cv.attempt}: <span class=\"sl-tag\">{html.escape(cv.status)}</span></strong> — {detail_html}</li>"
            )
        parts.append(f'<ul class="sl-audit-list">{"".join(cv_items)}</ul>')
    else:
        parts.append('<p class="sl-empty">Independent Critic was not invoked for this session.</p>')

    # 8. Referenced Queries & Cell Provenance Catalog
    parts.append("<h3>Executed Queries &amp; Cell Provenance Catalog</h3>")
    if query_cache:
        q_items = []
        for qid, lq in query_cache.items():
            gran = str(lq.provenance.get("granularity") or "query_scoped")
            coords = _summarize_provenance_coords(lq.provenance)
            excl = _summarize_excluded_summaries(lq.provenance)
            q_items.append(
                f'<li data-catalog-query-id="{html.escape(qid, quote=True)}" '
                f'data-catalog-granularity="{html.escape(gran, quote=True)}">'
                f"<strong><code>{html.escape(qid)}</code></strong> "
                f"[granularity: <code>{html.escape(gran)}</code> | coords: <code>{html.escape(coords)}</code> | "
                f"excluded summaries: <code>{html.escape(excl)}</code>]<br/>"
                f"<pre class=\"sl-sql-code\">{html.escape(lq.cached.sql)}</pre>"
                f"</li>"
            )
        parts.append(f'<ul class="sl-audit-list">{"".join(q_items)}</ul>')

    parts.append("</section>")
    return "\n".join(parts)


# ---------------------------------------------------------------------------
# Self-contained CSS & Vanilla JS Provenance Inspector
# ---------------------------------------------------------------------------

_INLINE_CSS = """
:root {
  --sl-bg: #F9F8F4;
  --sl-stone: #F2F0E8;
  --sl-card: #FFFFFF;
  --sl-border: rgba(22, 22, 21, 0.11);
  --sl-border-strong: rgba(22, 22, 21, 0.18);
  --sl-text: #161615;
  --sl-text-2: #484742;
  --sl-muted: #78766F;
  --sl-accent: #1F6B52;
  --sl-accent-tint: #E9F3EE;
  --sl-accent-border: rgba(31, 107, 82, 0.28);
  --sl-yellow-bg: #FBF4E6;
  --sl-danger-bg: #FCECEB;
  --sl-serif: "Songti SC", "STSong", "Noto Serif SC", "Iowan Old Style", Georgia, serif;
  --sl-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --sl-mono: "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 0;
  font-family: var(--sl-sans);
  background: var(--sl-bg);
  color: var(--sl-text);
  line-height: 1.78;
  font-size: 15.5px;
  -webkit-font-smoothing: antialiased;
}
.sl-container {
  max-width: 980px;
  margin: 0 auto;
  padding: 52px 32px 88px;
}
.sl-header {
  margin-bottom: 32px;
  padding-bottom: 24px;
  border-bottom: 1.5px solid var(--sl-border-strong);
}
.sl-header-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}
.sl-kicker {
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--sl-accent);
  margin-bottom: 8px;
}
.sl-header h1 {
  font-family: var(--sl-serif);
  margin: 0 0 8px 0;
  font-size: 31px;
  line-height: 1.3;
  letter-spacing: -0.02em;
  color: var(--sl-text);
}
.sl-subtitle {
  color: var(--sl-muted);
  margin: 0 0 20px 0;
  font-size: 14.5px;
}
.sl-print-btn {
  border: 1px solid var(--sl-border-strong);
  background: var(--sl-card);
  color: var(--sl-text-2);
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}
.sl-print-btn:hover { border-color: var(--sl-accent); color: var(--sl-accent); background: var(--sl-accent-tint); }
.sl-exec-summary {
  background: var(--sl-stone);
  border-left: 3.5px solid var(--sl-accent);
  padding: 18px 22px;
  border-radius: 0 10px 10px 0;
  font-size: 16px;
  line-height: 1.8;
  color: var(--sl-text);
}
.sl-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 14px;
  margin-bottom: 36px;
}
.sl-kpi-card {
  background: var(--sl-card);
  border: 1px solid var(--sl-border);
  border-radius: 11px;
  padding: 18px 20px;
}
.sl-kpi-label {
  font-size: 12.5px;
  color: var(--sl-muted);
  margin-bottom: 8px;
}
.sl-section {
  margin-bottom: 44px;
}
.sl-section h2 {
  font-family: var(--sl-serif);
  margin: 0 0 14px 0;
  font-size: 21px;
  font-weight: 700;
  letter-spacing: -0.015em;
  padding-bottom: 9px;
  border-bottom: 1px solid var(--sl-border-strong);
}
.sl-section-body {
  font-size: 15.5px;
  color: var(--sl-text-2);
  margin-bottom: 18px;
}
.sl-card-grid {
  display: flex;
  flex-direction: column;
  gap: 24px;
  margin-top: 16px;
}
.sl-chart-card, .sl-table-card {
  background: var(--sl-card);
  border: 1px solid var(--sl-border);
  border-radius: 12px;
  padding: 20px 22px;
}
.sl-card-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}
.sl-chart-title, .sl-table-title {
  margin: 0;
  font-size: 15.5px;
  font-weight: 600;
  color: var(--sl-text);
}
.sl-svg-chart { width: 100%; height: auto; display: block; }
.sl-chart-warning { font-size: 12.5px; color: #9A5509; margin-top: 10px; }
.sl-table-scroll { overflow-x: auto; }
.sl-data-table, .sl-audit-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}
.sl-data-table th, .sl-audit-table th {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--sl-muted);
  padding: 9px 12px;
  text-align: left;
  border-bottom: 1.5px solid var(--sl-border-strong);
  white-space: nowrap;
}
.sl-data-table th.num { text-align: right; }
.sl-data-table td, .sl-audit-table td {
  padding: 9px 12px;
  border-bottom: 1px solid var(--sl-border);
  text-align: left;
  color: var(--sl-text);
}
.sl-data-table td.num {
  text-align: right;
  font-family: var(--sl-mono);
  font-size: 13px;
}
.sl-data-table tbody tr:last-child td { border-bottom: none; }
.sl-data-table tbody tr:hover td { background: rgba(31, 107, 82, 0.04); }

/* Provenance interactive badges: crisp inline pill in narrative/KPI, clean borderless text in tables */
.sl-prov-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  background: var(--sl-accent-tint);
  border: 1px solid var(--sl-accent-border);
  color: var(--sl-accent);
  border-radius: 6px;
  padding: 1px 7px;
  font-size: 13.5px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  vertical-align: baseline;
  transition: background 140ms ease, color 140ms ease;
}
.sl-prov-badge:hover { background: var(--sl-accent); color: #FFFFFF; }
.sl-prov-badge:hover .sl-prov-chip { background: rgba(255,255,255,0.2); color: #FFFFFF; }
.sl-kpi-badge {
  background: transparent;
  border: none;
  padding: 0;
  color: var(--sl-text);
  font-size: 27px;
  font-weight: 700;
  letter-spacing: -0.025em;
  font-variant-numeric: tabular-nums;
  flex-wrap: wrap;
}
.sl-kpi-badge:hover { background: transparent; color: var(--sl-accent); }
.sl-kpi-badge .sl-prov-chip {
  font-size: 11px;
  background: var(--sl-accent-tint);
  color: var(--sl-accent);
  border: 1px solid var(--sl-accent-border);
  padding: 1px 6px;
  border-radius: 5px;
  font-weight: 500;
}
.sl-table-cell-badge {
  background: transparent;
  border: none;
  padding: 0;
  color: inherit;
  font-size: inherit;
  font-weight: inherit;
  border-radius: 0;
  border-bottom: 1px dashed transparent;
}
.sl-table-cell-badge:hover {
  background: transparent;
  color: var(--sl-accent);
  border-bottom-color: var(--sl-accent);
}
.sl-table-cell-badge .sl-prov-chip { display: none; }
.sl-prov-chip {
  font-family: var(--sl-mono);
  font-size: 10.5px;
  font-weight: 500;
  background: rgba(255, 255, 255, 0.85);
  color: var(--sl-accent);
  border-radius: 4px;
  padding: 0 5px;
}

/* Mechanical Audit & Disclosures Appendix (warm editorial card) */
.sl-audit-panel {
  background: var(--sl-card);
  border: 1px dashed var(--sl-border-strong);
  border-radius: 12px;
  padding: 24px 28px;
  margin-top: 48px;
}
.sl-audit-panel h2 {
  font-family: var(--sl-serif);
  margin: 0 0 6px 0;
  font-size: 18px;
}
.sl-audit-panel h3 {
  font-size: 14.5px;
  margin: 20px 0 8px;
  color: var(--sl-text);
}
.sl-audit-subtitle {
  font-size: 13px;
  color: var(--sl-muted);
  margin: 0 0 16px;
}
.sl-audit-meta { display: flex; flex-wrap: wrap; gap: 14px; font-size: 12.5px; color: var(--sl-muted); margin-bottom: 16px; }
.sl-audit-list { margin: 6px 0 12px 18px; padding: 0; font-size: 13.5px; color: var(--sl-text-2); }
.sl-audit-list li { margin-bottom: 6px; }
.sl-empty { font-size: 13px; color: var(--sl-muted); margin: 4px 0 10px; }
.sl-alert { padding: 12px 16px; border-radius: 8px; margin-bottom: 14px; font-size: 13.5px; }
.sl-alert-danger { background: var(--sl-danger-bg); border: 1px solid rgba(184, 50, 39, 0.35); color: #7A1B14; }
.sl-alert-warn { background: var(--sl-yellow-bg); border: 1px solid rgba(166, 96, 12, 0.35); color: #704108; }
.sl-tag {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 4px;
  background: var(--sl-stone);
  font-size: 11.5px;
  font-family: var(--sl-mono);
}
.sl-sql-code {
  background: var(--sl-stone);
  color: var(--sl-text);
  border: 1px solid var(--sl-border);
  padding: 9px 12px;
  border-radius: 8px;
  font-family: var(--sl-mono);
  font-size: 11.5px;
  overflow-x: auto;
  margin: 6px 0 0 0;
}
#sl-prov-drawer {
  position: fixed;
  right: 22px;
  bottom: 22px;
  width: 420px;
  max-width: calc(100vw - 40px);
  max-height: 75vh;
  overflow-y: auto;
  background: var(--sl-card);
  border: 1.5px solid var(--sl-accent);
  border-radius: 12px;
  box-shadow: 0 14px 36px rgba(22, 22, 21, 0.16);
  padding: 18px 20px;
  display: none;
  z-index: 9999;
  font-size: 13.5px;
}
#sl-prov-drawer.sl-open { display: block; }
.sl-drawer-close {
  float: right;
  border: 1px solid var(--sl-border);
  background: var(--sl-stone);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  cursor: pointer;
}
@media (max-width: 640px) {
  .sl-container { padding: 28px 16px 56px; }
  .sl-header h1 { font-size: 24px; }
}
@media print {
  body { background: #FFFFFF; }
  .sl-container { padding: 0; max-width: 100%; }
  .sl-print-btn, #sl-prov-drawer { display: none !important; }
  .sl-chart-card, .sl-table-card, .sl-kpi-card { break-inside: avoid; }
}
"""

_INLINE_JS = """
(function() {
  function getCatalog() {
    var el = document.getElementById("sl-provenance-data");
    if (!el) return {};
    try { return JSON.parse(el.textContent || "{}"); } catch (e) { return {}; }
  }
  window.showSheetLensProvenance = function(queryId, rowIdx, colName) {
    var catalog = getCatalog();
    var entry = catalog[queryId];
    var drawer = document.getElementById("sl-prov-drawer");
    var body = document.getElementById("sl-prov-drawer-body");
    if (!drawer || !body || !entry) return;
    var prov = entry.provenance || {};
    var html = [];
    html.push("<div><strong>Query ID:</strong> <code>" + queryId + "</code></div>");
    if (rowIdx !== null && typeof rowIdx === "number") {
      html.push("<div><strong>Result Coordinate:</strong> row " + rowIdx + (colName ? ", col <code>" + colName + "</code>" : "") + "</div>");
    }
    html.push("<div><strong>Granularity Tier:</strong> <span class='sl-tag'>" + (prov.granularity || "query_scoped") + "</span></div>");
    html.push("<div><strong>Tables:</strong> " + ((prov.tables || []).join(", ") || "none") + "</div>");
    html.push("<div><strong>Source Coordinates:</strong> <code>" + (entry.coords_summary || "") + "</code></div>");
    html.push("<div><strong>Excluded Summary Rows:</strong> <code>" + (entry.excluded_summary || "none") + "</code></div>");
    html.push("<div style='margin-top:8px;'><strong>Executed SQL:</strong><pre class='sl-sql-code'>" + (entry.sql || "") + "</pre></div>");
    body.innerHTML = html.join("");
    drawer.classList.add("sl-open");
  };
  window.closeSheetLensProvenance = function() {
    var drawer = document.getElementById("sl-prov-drawer");
    if (drawer) drawer.classList.remove("sl-open");
  };
})();
"""


# ---------------------------------------------------------------------------
# Public exporter entry point
# ---------------------------------------------------------------------------


def export_html_report(
    params: ExportDeliverableParams,
    ctx: SessionContext,
    runtime: RuntimeContext,
) -> ToolEnvelope:
    """Render a handle-bound, offline single-file HTML ``Evidence Report``."""
    if params.report_spec is None:
        raise EngineError(ErrorCode.INVALID_PARAMS, "format='html_report' requires report_spec")

    spec: ReportSpec = params.report_spec
    snapshot = resolve_audit_snapshot(ctx, runtime)
    query_cache: dict[str, _LoadedQuery] = {}

    # 1. Interpolate Executive Summary narrative template
    exec_summary_html = _interpolate_narrative_template(
        spec.executive_summary_template,
        ctx,
        query_cache,
        snapshot,
        context_label="executive_summary_template",
    )

    # 2. Render KPI Cards
    kpi_cards_html: list[str] = []
    for card in spec.kpi_cards:
        kpi_cards_html.append(_render_kpi_card(card, ctx, query_cache, snapshot))

    # 3. Render Sections (narrative body_template + tables + charts)
    sections_html: list[str] = []
    for sec_idx, sec in enumerate(spec.sections):
        body_html = _interpolate_narrative_template(
            sec.body_template,
            ctx,
            query_cache,
            snapshot,
            context_label=f"sections[{sec_idx}] ({sec.heading!r})",
        )
        cards: list[str] = []
        for tbl in sec.tables or []:
            cards.append(_render_report_table(tbl, ctx, query_cache, snapshot))
        for ch in sec.charts or []:
            cards.append(_render_chart_card(ch, ctx, query_cache, snapshot))

        cards_block = f'<div class="sl-card-grid">{"".join(cards)}</div>' if cards else ""
        sections_html.append(
            f'<section class="sl-section">'
            f"<h2>{html.escape(sec.heading)}</h2>"
            f'<div class="sl-section-body">{body_html}</div>'
            f"{cards_block}"
            f"</section>"
        )

    # 4. Build embedded JSON provenance payload for interactive drawer
    prov_catalog: dict[str, Any] = {}
    referenced_tables: list[str] = []
    for qid, lq in query_cache.items():
        for tid in lq.cached.table_ids:
            if tid not in referenced_tables:
                referenced_tables.append(tid)
        prov_catalog[qid] = {
            "query_id": qid,
            "sql": lq.cached.sql,
            "table_ids": lq.cached.table_ids,
            "total_rows": lq.cached.total_rows,
            "provenance": lq.provenance,
            "coords_summary": _summarize_provenance_coords(lq.provenance),
            "excluded_summary": _summarize_excluded_summaries(lq.provenance),
        }

    if params.table_ids:
        for tid in params.table_ids:
            if tid not in referenced_tables:
                referenced_tables.append(tid)
    elif not referenced_tables:
        for t in snapshot.tables:
            if t.active and t.table_id not in referenced_tables:
                referenced_tables.append(t.table_id)

    # 5. Render mechanical Audit & Disclosures panel
    wb_name = ctx.workbook_path.name if ctx.workbook_path else None
    audit_html = _render_audit_panel(snapshot, query_cache, wb_name)

    subtitle_html = f'<p class="sl-subtitle">{html.escape(spec.subtitle)}</p>' if spec.subtitle else ""
    kpi_grid_html = f'<div class="sl-kpi-grid">{"".join(kpi_cards_html)}</div>' if kpi_cards_html else ""
    prov_json_safe = json.dumps(prov_catalog, ensure_ascii=False, indent=2).replace("</", "<\\/")

    full_html = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>{html.escape(spec.title)} — SheetLens Evidence Report</title>
<style>{_INLINE_CSS}</style>
</head>
<body>
<div class="sl-container">
  <header class="sl-header">
    <div class="sl-header-top">
      <div>
        <div class="sl-kicker">SheetLens 可溯源数据分析报告</div>
        <h1>{html.escape(spec.title)}</h1>
        {subtitle_html}
      </div>
      <button type="button" class="sl-print-btn" onclick="window.print()">打印 / 保存 PDF</button>
    </div>
    <div class="sl-exec-summary">{exec_summary_html}</div>
  </header>
  {kpi_grid_html}
  {"".join(sections_html)}
  {audit_html}
</div>
<aside id="sl-prov-drawer" aria-label="Cell Provenance Inspector">
  <button type="button" class="sl-drawer-close" onclick="window.closeSheetLensProvenance()">Close</button>
  <h3 style="margin-top:0;">Cell Provenance Inspector</h3>
  <div id="sl-prov-drawer-body"></div>
</aside>
<script id="sl-provenance-data" type="application/json">{prov_json_safe}</script>
<script>{_INLINE_JS}</script>
</body>
</html>
"""

    default_stem = f"{ctx.workbook_path.stem}_evidence_report" if ctx.workbook_path else "evidence_report"
    out_path = resolve_deliverable_path(ctx, params.output_name, default_stem, ".html")
    out_path.write_text(full_html, encoding="utf-8")

    data = ExportDeliverableData(
        format="html_report",
        artifact_path=str(out_path),
        artifacts=[str(out_path)],
        table_ids=referenced_tables,
        degraded_reason=None,
        source_unmodified=True,
        annotations_applied=0,
    )
    return ok(data, ledger_ref=LedgerRef(artifact_path=str(out_path)))


register_deliverable_exporter("html_report", export_html_report)
