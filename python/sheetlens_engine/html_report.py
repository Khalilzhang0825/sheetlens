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
            except (ValueError, TypeError):
                pass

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
    """Render an honest zero-baseline Bar SVG (using horizontal share bars when <= 3 categories)."""
    y_vals = [p[1] for p in points]
    y_min = min(0.0, min(y_vals))
    y_max = max(0.0, max(y_vals))
    span = (y_max - y_min) if (y_max - y_min) > 0 else 1.0

    # Small category comparisons (<= 3 categories with non-negative values): horizontal share/comparison bar layout
    if len(points) <= 3 and y_min >= 0.0:
        width, height = 600, 70 + len(points) * 52
        pad_left, pad_right, pad_top = 130, 90, 28
        plot_w = width - pad_left - pad_right
        total_pos = sum(v for v in y_vals if v > 0) or 1.0

        rects: list[str] = []
        # Zero baseline vertical axis line at x = pad_left (value 0)
        axis_bottom = pad_top + len(points) * 44
        rects.append(
            f'<line class="sl-zero-baseline" data-baseline="0" '
            f'x1="{pad_left}" y1="{pad_top - 8}" x2="{pad_left}" y2="{axis_bottom}" '
            f'stroke="#334E68" stroke-width="2"/>'
        )
        rects.append(
            f'<text class="sl-axis-zero" x="{pad_left}" y="{axis_bottom + 18}" '
            f'text-anchor="middle" font-size="11" fill="#486581">0</text>'
        )

        for idx, (label, val) in enumerate(points):
            color = OKABE_ITO_PALETTE[idx % len(OKABE_ITO_PALETTE)]
            bar_w = max(2.0, (val / span) * plot_w) if val > 0 else 0.0
            row_y = pad_top + idx * 44
            share_pct = (val / total_pos) * 100.0 if total_pos > 0 else 0.0
            val_label = f"{_format_scalar(val)} ({share_pct:.1f}%)"
            rects.append(
                f'<text x="{pad_left - 10}" y="{row_y + 18}" text-anchor="end" '
                f'font-size="12" fill="#102A43">{html.escape(label)}</text>'
            )
            rects.append(
                f'<rect class="sl-bar sl-horizontal-share-bar" '
                f'data-category="{html.escape(label, quote=True)}" '
                f'data-value="{val}" '
                f'x="{pad_left}" y="{row_y + 2}" width="{bar_w:.2f}" height="24" '
                f'fill="{color}" rx="3"/>'
            )
            rects.append(
                f'<text x="{pad_left + bar_w + 8:.2f}" y="{row_y + 18}" '
                f'font-size="11" fill="#243B53">{html.escape(val_label)}</text>'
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

    # Standard vertical bar chart (strictly zero-based y-axis)
    width, height = 640, 300
    pad_left, pad_right, pad_top, pad_bottom = 64, 24, 24, 56
    plot_w = width - pad_left - pad_right
    plot_h = height - pad_top - pad_bottom

    zero_ratio = (0.0 - y_min) / span
    zero_y = pad_top + plot_h * (1.0 - zero_ratio)

    elems: list[str] = []
    # Y-axis line and 0-baseline
    elems.append(
        f'<line x1="{pad_left}" y1="{pad_top}" x2="{pad_left}" y2="{pad_top + plot_h}" '
        f'stroke="#BCCCDC" stroke-width="1"/>'
    )
    elems.append(
        f'<line class="sl-zero-baseline" data-baseline="0" '
        f'x1="{pad_left}" y1="{zero_y:.2f}" x2="{width - pad_right}" y2="{zero_y:.2f}" '
        f'stroke="#334E68" stroke-width="2"/>'
    )
    elems.append(
        f'<text class="sl-axis-zero" x="{pad_left - 8}" y="{zero_y + 4:.2f}" '
        f'text-anchor="end" font-size="11" fill="#486581">0</text>'
    )
    elems.append(
        f'<text x="{pad_left - 8}" y="{pad_top + 8}" '
        f'text-anchor="end" font-size="11" fill="#486581">{html.escape(_format_scalar(y_max))}</text>'
    )

    n = len(points)
    slot_w = plot_w / max(n, 1)
    bar_w = max(8.0, min(48.0, slot_w * 0.62))

    for idx, (label, val) in enumerate(points):
        color = OKABE_ITO_PALETTE[0]
        cx = pad_left + idx * slot_w + slot_w / 2.0
        bx = cx - bar_w / 2.0
        val_ratio = (val - y_min) / span
        vy = pad_top + plot_h * (1.0 - val_ratio)
        if val >= 0:
            by = vy
            bh = max(1.5, zero_y - vy)
            lbl_y = by - 6
        else:
            by = zero_y
            bh = max(1.5, vy - zero_y)
            lbl_y = by + bh + 14

        elems.append(
            f'<rect class="sl-bar" data-category="{html.escape(label, quote=True)}" '
            f'data-value="{val}" x="{bx:.2f}" y="{by:.2f}" width="{bar_w:.2f}" height="{bh:.2f}" '
            f'fill="{color}" rx="2"/>'
        )
        elems.append(
            f'<text x="{cx:.2f}" y="{lbl_y:.2f}" text-anchor="middle" '
            f'font-size="10" fill="#243B53">{html.escape(_format_scalar(val))}</text>'
        )
        elems.append(
            f'<text x="{cx:.2f}" y="{pad_top + plot_h + 20}" text-anchor="middle" '
            f'font-size="11" fill="#102A43">{html.escape(label)}</text>'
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
    """Render an honest Line SVG (with dashed trailing segment when incomplete_last_period is true)."""
    width, height = 640, 280
    pad_left, pad_right, pad_top, pad_bottom = 64, 28, 24, 52
    plot_w = width - pad_left - pad_right
    plot_h = height - pad_top - pad_bottom

    y_vals = [p[1] for p in points]
    y_min = min(0.0, min(y_vals))
    y_max = max(y_vals)
    span = (y_max - y_min) if (y_max - y_min) > 0 else 1.0

    n = len(points)
    coords: list[tuple[float, float, str, float]] = []
    for idx, (label, val) in enumerate(points):
        x = pad_left + (plot_w / 2.0 if n == 1 else (idx / (n - 1)) * plot_w)
        y = pad_top + plot_h * (1.0 - (val - y_min) / span)
        coords.append((x, y, label, val))

    color = OKABE_ITO_PALETTE[0]
    accent_color = OKABE_ITO_PALETTE[1]
    elems: list[str] = []

    # Axes
    elems.append(
        f'<line x1="{pad_left}" y1="{pad_top}" x2="{pad_left}" y2="{pad_top + plot_h}" '
        f'stroke="#BCCCDC" stroke-width="1"/>'
    )
    elems.append(
        f'<line x1="{pad_left}" y1="{pad_top + plot_h}" x2="{width - pad_right}" y2="{pad_top + plot_h}" '
        f'stroke="#334E68" stroke-width="1.5"/>'
    )
    elems.append(
        f'<text x="{pad_left - 8}" y="{pad_top + plot_h + 4}" text-anchor="end" '
        f'font-size="11" fill="#486581">{html.escape(_format_scalar(y_min))}</text>'
    )
    elems.append(
        f'<text x="{pad_left - 8}" y="{pad_top + 8}" text-anchor="end" '
        f'font-size="11" fill="#486581">{html.escape(_format_scalar(y_max))}</text>'
    )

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

    # Points & labels
    for idx, (x, y, label, val) in enumerate(coords):
        is_last_inc = chart.incomplete_last_period and (idx == len(coords) - 1)
        pt_color = accent_color if is_last_inc else color
        elems.append(
            f'<circle class="sl-line-point" data-category="{html.escape(label, quote=True)}" '
            f'data-value="{val}" cx="{x:.2f}" cy="{y:.2f}" r="4.5" '
            f'fill="{pt_color}" stroke="#FFFFFF" stroke-width="1.5"/>'
        )
        elems.append(
            f'<text x="{x:.2f}" y="{y - 9:.2f}" text-anchor="middle" '
            f'font-size="10" fill="#243B53">{html.escape(_format_scalar(val))}</text>'
        )
        elems.append(
            f'<text x="{x:.2f}" y="{pad_top + plot_h + 20}" text-anchor="middle" '
            f'font-size="11" fill="#102A43">{html.escape(label)}</text>'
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
        f"{len(display_rows)}/{len(loaded.rows)} rows",
        len(loaded.rows),
        css_extra="sl-table-prov-badge",
    )

    ths = "".join(f"<th>{html.escape(col)}</th>" for col in loaded.col_names)
    trs: list[str] = []
    for r_idx, row in enumerate(display_rows):
        tds: list[str] = []
        for col in loaded.col_names:
            raw_v = row.get(col)
            disp_v = "—" if raw_v is None else _format_scalar(raw_v)
            cell_badge = _render_provenance_badge(
                loaded,
                disp_v,
                raw_v,
                row_idx=r_idx,
                col_name=col,
                css_extra="sl-table-cell-badge",
            )
            tds.append(f"<td>{cell_badge}</td>")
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
  --sl-bg: #F7F9FC;
  --sl-card: #FFFFFF;
  --sl-border: #D9E2EC;
  --sl-text: #102A43;
  --sl-muted: #486581;
  --sl-blue: #0072B2;
  --sl-orange: #E69F00;
  --sl-green: #009E73;
  --sl-yellow-bg: #FFF9DB;
  --sl-danger-bg: #FFE3E3;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 28px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  background: var(--sl-bg);
  color: var(--sl-text);
  line-height: 1.6;
}
.sl-container { max-width: 1120px; margin: 0 auto; }
.sl-header {
  background: var(--sl-card);
  border: 1px solid var(--sl-border);
  border-radius: 10px;
  padding: 24px 28px;
  margin-bottom: 20px;
}
.sl-header h1 { margin: 0 0 6px 0; font-size: 24px; }
.sl-subtitle { color: var(--sl-muted); margin: 0 0 14px 0; font-size: 14px; }
.sl-exec-summary {
  background: #F0F4F8;
  border-left: 4px solid var(--sl-blue);
  padding: 14px 18px;
  border-radius: 6px;
}
.sl-kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 14px;
  margin-bottom: 22px;
}
.sl-kpi-card {
  background: var(--sl-card);
  border: 1px solid var(--sl-border);
  border-radius: 8px;
  padding: 16px 18px;
}
.sl-kpi-label { font-size: 13px; color: var(--sl-muted); margin-bottom: 8px; }
.sl-section {
  background: var(--sl-card);
  border: 1px solid var(--sl-border);
  border-radius: 10px;
  padding: 22px 26px;
  margin-bottom: 20px;
}
.sl-section h2 { margin-top: 0; font-size: 19px; border-bottom: 1px solid var(--sl-border); padding-bottom: 8px; }
.sl-card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(460px, 1fr));
  gap: 18px;
  margin-top: 16px;
}
.sl-chart-card, .sl-table-card {
  border: 1px solid var(--sl-border);
  border-radius: 8px;
  padding: 14px 16px;
  background: #FAFCFF;
}
.sl-card-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 10px;
}
.sl-chart-title, .sl-table-title { margin: 0; font-size: 15px; }
.sl-svg-chart { width: 100%; height: auto; display: block; }
.sl-chart-warning { font-size: 12px; color: #8D2B0B; margin-top: 6px; }
.sl-table-scroll { overflow-x: auto; }
.sl-data-table, .sl-audit-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.sl-data-table th, .sl-data-table td, .sl-audit-table th, .sl-audit-table td {
  border: 1px solid var(--sl-border);
  padding: 7px 10px;
  text-align: left;
}
.sl-data-table th, .sl-audit-table th { background: #E8EEF5; font-weight: 600; }
.sl-prov-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: #E6F6FF;
  border: 1px solid #84C5F4;
  color: #035388;
  border-radius: 999px;
  padding: 2px 9px;
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
}
.sl-prov-badge:hover { background: #BAE3FF; }
.sl-kpi-badge { font-size: 18px; font-weight: 700; padding: 4px 12px; }
.sl-prov-chip {
  font-size: 11px;
  font-weight: 500;
  background: #FFFFFF;
  color: #0B69A3;
  border-radius: 999px;
  padding: 1px 6px;
}
.sl-audit-panel {
  background: var(--sl-card);
  border: 2px solid #BCCCDC;
  border-radius: 10px;
  padding: 22px 26px;
  margin-top: 24px;
}
.sl-audit-meta { display: flex; flex-wrap: wrap; gap: 16px; font-size: 13px; margin-bottom: 14px; }
.sl-alert { padding: 12px 16px; border-radius: 6px; margin-bottom: 14px; font-size: 13px; }
.sl-alert-danger { background: var(--sl-danger-bg); border: 1px solid #E12D39; color: #610404; }
.sl-alert-warn { background: var(--sl-yellow-bg); border: 1px solid #F0B429; color: #5C4813; }
.sl-tag {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 4px;
  background: #E8EEF5;
  font-size: 12px;
  font-family: monospace;
}
.sl-sql-code {
  background: #102A43;
  color: #F0F4F8;
  padding: 8px 12px;
  border-radius: 6px;
  font-size: 12px;
  overflow-x: auto;
  margin: 6px 0 0 0;
}
#sl-prov-drawer {
  position: fixed;
  right: 20px;
  bottom: 20px;
  width: 420px;
  max-width: calc(100vw - 40px);
  max-height: 75vh;
  overflow-y: auto;
  background: #FFFFFF;
  border: 2px solid var(--sl-blue);
  border-radius: 10px;
  box-shadow: 0 12px 32px rgba(16, 42, 67, 0.22);
  padding: 18px;
  display: none;
  z-index: 9999;
}
#sl-prov-drawer.sl-open { display: block; }
.sl-drawer-close {
  float: right;
  border: none;
  background: #E8EEF5;
  border-radius: 4px;
  padding: 4px 8px;
  cursor: pointer;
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
    <h1>{html.escape(spec.title)}</h1>
    {subtitle_html}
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
