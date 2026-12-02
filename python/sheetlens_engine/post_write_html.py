"""Deterministic scale-aware HTML Post-Write Gate for SheetLens v2 Evidence Reports.

Enforces ADR-0005 & Ticket 06 invariants:
1. 100% offline self-containment (zero ``http://``/``https://`` or protocol-relative external links
   in scripts, stylesheets, fonts, images, iframes, media, or CSS ``url(...)``/``@import``).
2. Scale-aware numeric, unit-bound & KPI-coverage reconciliation against DuckDB ``_sl_query_cache``
   and/or ``VerifiedDataBundle`` query snapshots:
   - Every ``data-query-ref`` must resolve to a real session ``query_id``.
   - Every ``data-raw-value`` (or ``data-cell-ref``) must match actual cached query values.
   - Displayed text must match ``data-raw-value`` with strict sign parity + unit-token-bound
     scaling (``1e4`` only with ``万``/``W``/``10k``, ``1e8`` only with ``亿``, ``1e3`` only with
     ``K``/``千``, ``1e6`` only with ``百万``/``M``, ``×100`` only with ``%``/``pp``/``百分点``)
     + rounding tolerance.
   - Every ``.kpi-value`` / ``[data-kpi]`` / headline metric element must carry a valid ledger
     binding, and every report must contain ``>= 1`` valid ledger binding.
3. Structural & SVG honesty checks: valid ``<svg viewBox>``, zero-baseline bar chart check,
   absence of ``undefined``/``NaN``/``None`` in visible text, closing ``</html>``, and presence
   of a collapsible ``<details><summary>...</summary>...</details>`` Audit Appendix.
4. Optional Playwright headless visual overflow/overlap audit when installed (cleanly skipped with
   explicit disclosure ``"skipped_playwright_not_installed"`` when absent).
5. Script-free print sanitizer :func:`sanitize_html_for_print` stripping ``<script>``, inline
   ``on*`` handlers, and ``javascript:`` URLs.
"""

from __future__ import annotations

import html as html_lib
import math
import re
from dataclasses import dataclass, field
from decimal import Decimal
from html.parser import HTMLParser
from typing import Any

from .session_db import SessionDB

# ---------------------------------------------------------------------------
# Constants & regexes
# ---------------------------------------------------------------------------

_VOID_TAGS: frozenset[str] = frozenset(
    {
        "area",
        "base",
        "br",
        "col",
        "embed",
        "hr",
        "img",
        "input",
        "link",
        "meta",
        "param",
        "source",
        "track",
        "wbr",
    }
)

_RAW_TEXT_TAGS: frozenset[str] = frozenset({"script", "style"})

_KPI_CLASSES: frozenset[str] = frozenset(
    {
        "kpi-value",
        "kpi-num",
        "kpi-number",
        "kpi-figure",
        "metric-value",
        "headline-metric",
        "stat-value",
    }
)

_UNIT_SIBLING_CLASS_HINTS: tuple[str, ...] = (
    "unit",
    "label",
    "suffix",
    "caption",
    "title",
    "sub",
    "meta",
)

_UNIT_SIBLING_TAGS: frozenset[str] = frozenset(
    {"small", "span", "sup", "sub", "em", "label", "th", "div", "p"}
)

_VIEWBOX_RE = re.compile(
    r"^\s*(-?\d+(?:\.\d+)?)\s*[\s,]\s*(-?\d+(?:\.\d+)?)\s*[\s,]\s*(\d+(?:\.\d+)?)\s*[\s,]\s*(\d+(?:\.\d+)?)\s*$"
)
_CELL_REF_RE = re.compile(
    r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(\d+)\s*\]\s*\.\s*([^\s\[\]\{\}.]+)\s*$"
)
_EXTERNAL_URL_RE = re.compile(r"^(?:https?:)?//", re.IGNORECASE)
_CSS_URL_RE = re.compile(r"url\(\s*(['\"]?)\s*((?:https?:)?//[^)'\"\s]+)\s*\1\s*\)", re.IGNORECASE)
_CSS_IMPORT_RE = re.compile(
    r"@import\s+(?:url\(\s*)?(['\"])\s*((?:https?:)?//[^'\"\s)]+)\s*\1", re.IGNORECASE
)
_DESIGN_PLAN_COMMENT_RE = re.compile(r"/\*\s*Design\s+Plan[\s\S]*?\*/", re.IGNORECASE)
_ROOT_VARS_RE = re.compile(r":root\s*\{[\s\S]*?--[A-Za-z0-9_-]+\s*:", re.IGNORECASE)
_PRINT_CSS_RE = re.compile(r"@media\s+print\b", re.IGNORECASE)
_CLOSING_HTML_RE = re.compile(r"</html\s*>\s*$", re.IGNORECASE)
_FORBIDDEN_TOKEN_RE = re.compile(r"\b(?:undefined|NaN|None)\b")

# Unit-token regexes (strict word boundaries to prevent false matches like "Week" -> W or "KPI" -> K)
_UNIT_WAN_RE = re.compile(r"万|(?<![A-Za-z])10k(?![A-Za-z])|(?:[\d\s(/（]|^)W(?![A-Za-z])", re.IGNORECASE)
_UNIT_YI_RE = re.compile(r"亿")
_UNIT_K_RE = re.compile(r"千|(?:[\d\s(/（]|^)K(?![A-Za-z])", re.IGNORECASE)
_UNIT_M_RE = re.compile(r"百万|(?<![A-Za-z])million(?![A-Za-z])|(?:[\d\s(/（]|^)M(?![A-Za-z])")
_UNIT_B_RE = re.compile(r"十亿|(?<![A-Za-z])billion(?![A-Za-z])|(?:[\d\s(/（]|^)B(?![A-Za-z])")
_UNIT_PCT_RE = re.compile(r"[%％]|百分点|(?<![A-Za-z])(?:pp|pct)(?![A-Za-z])", re.IGNORECASE)

# Displayed number extraction (handles optional sign, optional currency symbol before/after sign, commas, decimals)
_DISPLAY_NUM_RE = re.compile(
    r"(?P<paren_open>\()?\s*"
    r"(?P<sign1>[+-])?\s*"
    r"(?:(?:¥|￥|\$|€|£|RMB|CNY|USD)\s*)?"
    r"(?P<sign2>[+-])?\s*"
    r"(?P<int>\d{1,3}(?:,\d{3})+|\d+)(?:\.(?P<frac>\d+))?"
    r"(?P<rest>[^()]*)"
    r"(?P<paren_close>\))?"
)

_TICK_NUM_RE = re.compile(r"^\s*([+-]?\d{1,3}(?:,\d{3})+|[+-]?\d+)(?:\.(\d+))?\s*(?:[%％万亿KkMm])?\s*$")


# ---------------------------------------------------------------------------
# Lightweight DOM tree
# ---------------------------------------------------------------------------


@dataclass
class _Node:
    tag: str
    attrs: dict[str, str] = field(default_factory=dict)
    parent: "_Node | None" = None
    children: list["_Node"] = field(default_factory=list)
    text_parts: list[str] = field(default_factory=list)
    order: int = 0

    def classes(self) -> set[str]:
        raw = self.attrs.get("class", "")
        return {c.strip().lower() for c in raw.split() if c.strip()}

    def direct_text(self) -> str:
        return "".join(self.text_parts)

    def full_text(self) -> str:
        parts: list[str] = []
        if self.text_parts:
            parts.append("".join(self.text_parts))
        for ch in self.children:
            if ch.tag not in _RAW_TEXT_TAGS:
                parts.append(ch.full_text())
        return " ".join(p.strip() for p in parts if p and p.strip())

    def iter_descendants(self) -> list["_Node"]:
        out: list[_Node] = []
        stack = list(reversed(self.children))
        while stack:
            n = stack.pop()
            out.append(n)
            for ch in reversed(n.children):
                stack.append(ch)
        return out


class _DomBuilder(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.root = _Node(tag="#document")
        self._stack: list[_Node] = [self.root]
        self._counter = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): (v if v is not None else "") for k, v in attrs}
        self._counter += 1
        node = _Node(tag=t, attrs=attr_map, parent=self._stack[-1], order=self._counter)
        self._stack[-1].children.append(node)
        if t not in _VOID_TAGS:
            self._stack.append(node)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): (v if v is not None else "") for k, v in attrs}
        self._counter += 1
        node = _Node(tag=t, attrs=attr_map, parent=self._stack[-1], order=self._counter)
        self._stack[-1].children.append(node)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        for idx in range(len(self._stack) - 1, 0, -1):
            if self._stack[idx].tag == t:
                del self._stack[idx:]
                break

    def handle_data(self, data: str) -> None:
        if data:
            self._stack[-1].text_parts.append(data)


def _parse_dom(html: str) -> _Node:
    parser = _DomBuilder()
    parser.feed(html)
    parser.close()
    return parser.root


# ---------------------------------------------------------------------------
# Query cache & snapshot loader
# ---------------------------------------------------------------------------


@dataclass
class _QueryDataSet:
    query_id: str
    rows: list[dict[str, Any]]
    numeric_values: list[float]
    column_sums: list[float]
    complete: bool


def _to_finite_float(val: Any) -> float | None:
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, (int, float, Decimal)):
        f = float(val)
        return f if math.isfinite(f) else None
    if isinstance(val, str):
        cleaned = val.strip().replace(",", "")
        if not cleaned:
            return None
        try:
            f = float(cleaned)
            return f if math.isfinite(f) else None
        except ValueError:
            return None
    return None


def _build_query_dataset(query_id: str, rows: list[dict[str, Any]], *, complete: bool) -> _QueryDataSet:
    numeric_values: list[float] = []
    col_buckets: dict[str, list[float]] = {}
    col_has_non_numeric: set[str] = set()

    for row in rows:
        if not isinstance(row, dict):
            continue
        for k, v in row.items():
            if v is None:
                continue
            if isinstance(v, bool):
                col_has_non_numeric.add(k)
                continue
            num = _to_finite_float(v)
            if num is not None:
                numeric_values.append(num)
                col_buckets.setdefault(k, []).append(num)
            else:
                col_has_non_numeric.add(k)

    column_sums: list[float] = []
    if complete and len(rows) > 1:
        for k, vals in col_buckets.items():
            if k not in col_has_non_numeric and len(vals) >= 2:
                s = math.fsum(vals)
                if math.isfinite(s):
                    column_sums.append(s)

    return _QueryDataSet(
        query_id=query_id,
        rows=rows,
        numeric_values=numeric_values,
        column_sums=column_sums,
        complete=complete,
    )


def _load_query_datasets(
    db: SessionDB | None,
    query_snapshots: list[dict[str, Any]] | None,
) -> dict[str, _QueryDataSet]:
    datasets: dict[str, _QueryDataSet] = {}

    if db is not None:
        for cached in db.list_queries():
            try:
                rows = db.fetch_cached_rows(cached.query_id)
            except Exception:
                rows = []
            datasets[cached.query_id] = _build_query_dataset(cached.query_id, rows, complete=True)

    for snap in query_snapshots or []:
        if not isinstance(snap, dict):
            continue
        qid = str(snap.get("query_id") or "").strip()
        if not qid or qid in datasets:
            continue
        raw_rows = snap.get("rows")
        if raw_rows is None:
            raw_rows = snap.get("preview_rows")
        rows = [r for r in raw_rows if isinstance(r, dict)] if isinstance(raw_rows, list) else []
        truncated = bool(snap.get("truncated", False))
        datasets[qid] = _build_query_dataset(qid, rows, complete=not truncated)

    return datasets


# ---------------------------------------------------------------------------
# External URL checks
# ---------------------------------------------------------------------------


def _find_external_urls(root: _Node, raw_html: str) -> list[str]:
    urls: list[str] = []

    def _add(u: str) -> None:
        cleaned = u.strip()
        if cleaned and _EXTERNAL_URL_RE.match(cleaned) and cleaned not in urls:
            urls.append(cleaned)

    for node in root.iter_descendants():
        tag = node.tag
        attrs = node.attrs

        if tag in ("link", "base"):
            href = attrs.get("href", "").strip()
            if _EXTERNAL_URL_RE.match(href):
                _add(href)

        if tag in ("script", "img", "iframe", "source", "video", "audio", "embed", "input", "track"):
            for attr_name in ("src", "poster"):
                val = attrs.get(attr_name, "").strip()
                if _EXTERNAL_URL_RE.match(val):
                    _add(val)
            srcset = attrs.get("srcset", "")
            if srcset:
                for candidate in srcset.split(","):
                    part = candidate.strip().split()[0] if candidate.strip() else ""
                    if _EXTERNAL_URL_RE.match(part):
                        _add(part)

        if tag == "object":
            data_val = attrs.get("data", "").strip()
            if _EXTERNAL_URL_RE.match(data_val):
                _add(data_val)

        if tag == "form":
            action_val = attrs.get("action", "").strip()
            if _EXTERNAL_URL_RE.match(action_val):
                _add(action_val)

        # Inline style attribute CSS url() / @import
        inline_style = attrs.get("style", "")
        if inline_style:
            for m in _CSS_URL_RE.finditer(inline_style):
                _add(m.group(2))
            for m in _CSS_IMPORT_RE.finditer(inline_style):
                _add(m.group(2))

        # <style> tag CSS url() / @import
        if tag == "style":
            css_text = node.direct_text()
            for m in _CSS_URL_RE.finditer(css_text):
                _add(m.group(2))
            for m in _CSS_IMPORT_RE.finditer(css_text):
                _add(m.group(2))

    return urls


# ---------------------------------------------------------------------------
# Scale-aware unit-token-bound numeric reconciliation
# ---------------------------------------------------------------------------


def _normalize_display_text(text: str) -> str:
    return (
        text.replace("\u2212", "-")  # Unicode minus −
        .replace("\u2013", "-")  # en-dash –
        .replace("\u2014", "-")  # em-dash —
        .replace("\uff0c", ",")  # full-width comma
        .replace("\uff05", "%")  # full-width %
        .replace("\u00a0", " ")  # nbsp
        .strip()
    )


def _extract_adjacent_unit_text(node: _Node) -> str:
    """Collect narrow, card-local unit hints without leaking across unrelated cards."""
    snippets: list[str] = []
    for attr in ("data-unit", "aria-label", "title"):
        val = node.attrs.get(attr, "").strip()
        if val and len(val) <= 60:
            snippets.append(val)

    parent = node.parent
    if parent is None or parent.tag in ("body", "html", "section", "main", "article", "table", "tbody", "#document"):
        return " ".join(snippets)

    siblings = parent.children
    try:
        idx = siblings.index(node)
    except ValueError:
        return " ".join(snippets)

    for offset in (-1, 1):
        sib_idx = idx + offset
        if 0 <= sib_idx < len(siblings):
            sib = siblings[sib_idx]
            sib_classes = sib.classes()
            has_unit_hint = any(
                hint in cls for cls in sib_classes for hint in _UNIT_SIBLING_CLASS_HINTS
            )
            if has_unit_hint or sib.tag in ("small", "span", "sup", "sub", "em", "label"):
                # Never pull unit text from another KPI value sibling
                if not (sib_classes & _KPI_CLASSES) and "data-kpi" not in sib.attrs and "data-raw-value" not in sib.attrs:
                    txt = sib.full_text().strip()
                    if txt and len(txt) <= 48:
                        snippets.append(txt)

    return " ".join(snippets)


def _detect_allowed_scales(unit_scope: str) -> tuple[list[tuple[str, float, bool]], list[str]]:
    """Return list of (label, factor, multiply) allowed scales plus detected token names.

    ``multiply=False`` means ``expected = raw / factor`` (e.g. ``万`` divides by ``1e4``).
    ``multiply=True`` means ``expected = raw * factor`` (e.g. ``%`` multiplies by ``100``).
    """
    scales: list[tuple[str, float, bool]] = [("1", 1.0, False)]
    tokens: list[str] = []

    if _UNIT_WAN_RE.search(unit_scope):
        scales.append(("1e4(万/W/10k)", 1e4, False))
        tokens.append("万/W/10k")
    if _UNIT_YI_RE.search(unit_scope):
        scales.append(("1e8(亿)", 1e8, False))
        tokens.append("亿")
    if _UNIT_K_RE.search(unit_scope):
        scales.append(("1e3(K/千)", 1e3, False))
        tokens.append("K/千")
    if _UNIT_M_RE.search(unit_scope):
        scales.append(("1e6(百万/M)", 1e6, False))
        tokens.append("百万/M")
    if _UNIT_B_RE.search(unit_scope):
        scales.append(("1e9(十亿/B)", 1e9, False))
        tokens.append("十亿/B")
    if _UNIT_PCT_RE.search(unit_scope):
        scales.append(("x100(%/pp)", 100.0, True))
        tokens.append("%/pp")

    return scales, tokens


def _parse_displayed_number(text: str) -> tuple[float, int] | None:
    """Parse the primary displayed numeric figure and its decimal precision."""
    norm = _normalize_display_text(text)
    if not norm:
        return None
    m = _DISPLAY_NUM_RE.search(norm)
    if not m:
        return None
    int_part = m.group("int").replace(",", "")
    frac_part = m.group("frac") or ""
    mag = float(f"{int_part}.{frac_part}" if frac_part else int_part)
    if not math.isfinite(mag):
        return None

    sign_str = m.group("sign1") or m.group("sign2")
    accounting_neg = bool(m.group("paren_open") and m.group("paren_close"))
    is_negative = sign_str == "-" or accounting_neg
    val = -mag if is_negative and mag != 0 else mag
    return val, len(frac_part)


def _approx_equal(a: float, b: float) -> bool:
    return abs(a - b) <= max(1e-6, 1e-6 * max(abs(a), abs(b)))


def _reconcile_display_text(
    raw_val: float,
    element_text: str,
    adjacent_unit_text: str,
) -> tuple[str | None, str | None]:
    """Verify displayed text against ``raw_val`` with strict sign parity and unit-token scaling.

    Returns ``(error_code, message)`` or ``(None, None)`` when valid.
    """
    parsed = _parse_displayed_number(element_text)
    if parsed is None:
        return (
            "DISPLAY_VALUE_MISMATCH",
            f"Bound metric element text {element_text!r} contains no parseable number for raw value {raw_val}.",
        )

    disp_val, decimal_places = parsed
    unit_scope = _normalize_display_text(f"{element_text} {adjacent_unit_text}")
    allowed_scales, detected_tokens = _detect_allowed_scales(unit_scope)

    # Strict sign parity check (positive vs negative mismatch MUST fail)
    if raw_val < -1e-12 and disp_val > 0:
        return (
            "SIGN_MISMATCH",
            f"Sign mismatch: raw value is negative ({raw_val}) but displayed text {element_text!r} is positive ({disp_val}).",
        )
    if raw_val > 1e-12 and disp_val < 0:
        return (
            "SIGN_MISMATCH",
            f"Sign mismatch: raw value is positive ({raw_val}) but displayed text {element_text!r} is negative ({disp_val}).",
        )

    def _matches_scale(factor: float, multiply: bool) -> bool:
        expected = raw_val * factor if multiply else raw_val / factor
        ulp_tol = 0.55 * (10.0 ** (-decimal_places))
        rel_tol = 0.005 * abs(expected)
        tol = max(ulp_tol, rel_tol, 1e-9)
        return abs(disp_val - expected) <= tol

    for _label, factor, multiply in allowed_scales:
        if _matches_scale(factor, multiply):
            return None, None

    # Diagnostic hint if an unallowed scale would have matched (e.g. missing '万' or '%')
    all_known_scales = (
        ("万/W/10k (1e4)", 1e4, False),
        ("亿 (1e8)", 1e8, False),
        ("K/千 (1e3)", 1e3, False),
        ("百万/M (1e6)", 1e6, False),
        ("%/pp (×100)", 100.0, True),
    )
    hint = ""
    for label, factor, multiply in all_known_scales:
        if _matches_scale(factor, multiply):
            hint = f" (appears scaled by {label} without the required unit token in element or adjacent unit label)"
            break

    return (
        "DISPLAY_VALUE_MISMATCH",
        f"Displayed text {element_text!r} ({disp_val}) does not match raw value {raw_val} "
        f"under unit-bound scales (detected tokens={detected_tokens}){hint}.",
    )


# ---------------------------------------------------------------------------
# SVG honesty & bar zero-baseline checks
# ---------------------------------------------------------------------------


def _parse_float_attr(node: _Node, *names: str) -> float | None:
    for name in names:
        raw = node.attrs.get(name)
        if raw is not None and raw.strip() != "":
            val = _to_finite_float(raw)
            if val is not None:
                return val
    return None


def _check_svg_honesty(svg_node: _Node, issues: list[dict[str, Any]]) -> None:
    vb_raw = svg_node.attrs.get("viewbox", "")
    vb_match = _VIEWBOX_RE.match(vb_raw)
    if not vb_match:
        issues.append(
            {
                "code": "SVG_MISSING_VIEWBOX",
                "severity": "error",
                "message": "Inline <svg> is missing a valid numeric viewBox='minX minY width height' attribute.",
            }
        )
        vb_w, vb_h = 0.0, 0.0
    else:
        vb_w = float(vb_match.group(3))
        vb_h = float(vb_match.group(4))
        if vb_w <= 0 or vb_h <= 0:
            issues.append(
                {
                    "code": "SVG_MISSING_VIEWBOX",
                    "severity": "error",
                    "message": f"Inline <svg> has non-positive viewBox dimensions ({vb_raw!r}).",
                }
            )

    descendants = svg_node.iter_descendants()
    chart_type = (svg_node.attrs.get("data-chart-type") or "").strip().lower()
    is_explicit_bar = chart_type in ("bar", "horizontal_bar", "column", "grouped_bar", "stacked_bar")

    # Collect candidate data bar <rect> elements (ignore full-canvas background rects)
    bar_rects: list[_Node] = []
    for node in descendants:
        if node.tag != "rect":
            continue
        rw = _parse_float_attr(node, "width") or 0.0
        rh = _parse_float_attr(node, "height") or 0.0
        if rw <= 0 or rh <= 0:
            continue
        if vb_w > 0 and vb_h > 0 and rw >= 0.9 * vb_w and rh >= 0.9 * vb_h:
            continue
        # Ignore tiny legend swatches (e.g. 10x10 or 12x12)
        if rw <= 16 and rh <= 16:
            continue
        bar_rects.append(node)

    is_bar_chart = is_explicit_bar or len(bar_rects) >= 2
    if not is_bar_chart:
        return

    # Check 1: Explicit non-zero baseline attribute on <svg> or inner chart groups
    for cand in [svg_node, *descendants]:
        for attr_name in ("data-baseline", "data-y-min", "data-x-min", "data-axis-min"):
            val = _parse_float_attr(cand, attr_name)
            if val is not None and abs(val) > 1e-9:
                issues.append(
                    {
                        "code": "SVG_BAR_NONZERO_BASELINE",
                        "severity": "error",
                        "message": f"Bar chart declares non-zero baseline {attr_name}={val}; bar charts must start at 0.",
                    }
                )
                return

    # Check 2: Truncated value-axis tick labels (aligned numeric ticks all > 0 with no 0 tick)
    tick_candidates: list[tuple[float, float, float, bool]] = []  # (x, y, numeric_val, is_explicit_tick)
    for node in descendants:
        if node.tag != "text":
            continue
        classes = node.classes()
        is_tick_class = any(k in c for c in classes for k in ("tick", "axis"))
        # Skip bound data labels (e.g. right-aligned value labels on horizontal bars)
        if not is_tick_class and (
            node.attrs.get("data-query-ref") is not None
            or node.attrs.get("data-raw-value") is not None
            or any(k in c for c in classes for k in ("val", "value", "data", "bar-label"))
        ):
            continue
        txt = _normalize_display_text(node.full_text())
        tm = _TICK_NUM_RE.match(txt)
        if not tm:
            continue
        num_str = tm.group(1).replace(",", "") + (f".{tm.group(2)}" if tm.group(2) else "")
        try:
            tval = float(num_str)
        except ValueError:
            continue
        tx = _parse_float_attr(node, "x")
        ty = _parse_float_attr(node, "y")
        if tx is None or ty is None:
            continue
        if is_tick_class or len(bar_rects) >= 2:
            tick_candidates.append((tx, ty, tval, is_tick_class))

    def _cluster_axis_ticks(
        items: list[tuple[float, float, float, bool]],
    ) -> list[list[tuple[float, float, bool]]]:
        """Group tick items sharing nearly the same axis coordinate (within 6px).
        Each entry in a cluster is (perp_coord, value, is_explicit_tick)."""
        clusters: list[tuple[float, list[tuple[float, float, bool]]]] = []
        for coord, perp, val, is_exp in items:
            placed = False
            for idx, (ref_c, bucket) in enumerate(clusters):
                if abs(coord - ref_c) <= 6.0:
                    bucket.append((perp, val, is_exp))
                    placed = True
                    break
            if not placed:
                clusters.append((coord, [(perp, val, is_exp)]))
        return [b for _, b in clusters if len(b) >= 3]

    # Vertical axis ticks share x (vary along y); horizontal axis ticks share y (vary along x)
    x_groups = _cluster_axis_ticks([(tx, ty, tv, exp) for tx, ty, tv, exp in tick_candidates])
    y_groups = _cluster_axis_ticks([(ty, tx, tv, exp) for tx, ty, tv, exp in tick_candidates])
    all_groups = [*x_groups, *y_groups]
    svg_has_zero_axis = any(
        any(abs(val) <= 1e-9 for _, val, _ in grp)
        for grp in all_groups
    )
    for grp in all_groups:
        ordered = sorted(grp, key=lambda item: item[0])
        vals = [v for _, v, _ in ordered]
        has_explicit_tick = any(exp for _, _, exp in ordered)
        # Ignore year-like sequential labels on category axis (e.g. 2021, 2022, 2023, 2024)
        if all(1900 <= v <= 2100 and float(int(v)) == v for v in vals):
            continue
        has_zero = any(abs(v) <= 1e-9 for v in vals)
        all_positive = all(v > 0 for v in vals)
        if not (all_positive and not has_zero):
            continue
        # If the chart already has a 0-based numeric axis and this cluster is not explicitly
        # tagged as an axis/tick class, it is almost certainly aligned bar value labels.
        if svg_has_zero_axis and not has_explicit_tick:
            continue
        # Real numeric axis ticks are strictly monotonic along the perpendicular coordinate
        diffs = [vals[idx + 1] - vals[idx] for idx in range(len(vals) - 1)]
        strictly_inc = all(d > 1e-9 for d in diffs)
        strictly_dec = all(d < -1e-9 for d in diffs)
        if not (strictly_inc or strictly_dec):
            continue
        # Real axis ticks have roughly uniform intervals (unlike arbitrary bar data values)
        if not has_explicit_tick:
            abs_diffs = [abs(d) for d in diffs]
            if min(abs_diffs) > 0 and (max(abs_diffs) / min(abs_diffs)) > 2.5:
                continue
        sorted_vals = sorted(set(vals))
        if len(sorted_vals) >= 3:
            issues.append(
                {
                    "code": "SVG_BAR_NONZERO_BASELINE",
                    "severity": "error",
                    "message": f"Bar chart value-axis ticks {sorted_vals} omit 0 baseline (truncated axis distorts bar comparison).",
                }
            )
            return

    # Check 3: Bar proportionality when rects declare explicit positive data-value / data-raw-value
    valued_bars: list[tuple[float, float, float]] = []  # (value, width, height)
    for rect in bar_rects:
        val = _parse_float_attr(rect, "data-raw-value", "data-value")
        if val is not None and val > 0:
            rw = _parse_float_attr(rect, "width") or 0.0
            rh = _parse_float_attr(rect, "height") or 0.0
            if rw > 0 and rh > 0:
                valued_bars.append((val, rw, rh))

    if len(valued_bars) >= 2:
        # Determine whether bars vary along width (horizontal) or height (vertical)
        widths = [b[1] for b in valued_bars]
        heights = [b[2] for b in valued_bars]
        w_spread = max(widths) - min(widths)
        h_spread = max(heights) - min(heights)
        lengths = widths if w_spread >= h_spread else heights
        ratios = [length / val for (val, _, _), length in zip(valued_bars, lengths)]
        min_r, max_r = min(ratios), max(ratios)
        if min_r > 0 and (max_r / min_r) > 1.45:
            issues.append(
                {
                    "code": "SVG_BAR_NONZERO_BASELINE",
                    "severity": "error",
                    "message": (
                        f"Bar lengths are severely disproportional to their positive data values "
                        f"(scale ratio spread {max_r / min_r:.2f}x), indicating a truncated non-zero baseline."
                    ),
                }
            )


# ---------------------------------------------------------------------------
# Optional Playwright headless visual audit
# ---------------------------------------------------------------------------


def _run_playwright_visual_check(html: str) -> tuple[str, list[dict[str, Any]]]:
    """Run headless Chromium overflow/overlap audit if Playwright is installed."""
    try:
        from playwright.sync_api import sync_playwright  # type: ignore[import-not-found]
    except ImportError:
        return "skipped_playwright_not_installed", []

    visual_issues: list[dict[str, Any]] = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                # Block any network request during visual check
                page.route("**/*", lambda route: route.abort() if route.request.url.startswith(("http://", "https://")) else route.continue_())
                page.set_content(html, wait_until="load")
                audit = page.evaluate(
                    """() => {
                        const overflowX = document.documentElement.scrollWidth - window.innerWidth;
                        const cards = Array.from(document.querySelectorAll('.kpi-value, [data-kpi], .card'));
                        const rects = cards.map((el) => {
                            const r = el.getBoundingClientRect();
                            return { el, left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height };
                        }).filter((r) => r.w > 2 && r.h > 2);
                        let overlaps = 0;
                        for (let i = 0; i < rects.length; i++) {
                            for (let j = i + 1; j < rects.length; j++) {
                                const a = rects[i], b = rects[j];
                                if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
                                const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
                                const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
                                if (ox > 4 && oy > 4) overlaps += 1;
                            }
                        }
                        return { overflowX, overlaps };
                    }"""
                )
                if audit.get("overflowX", 0) > 8:
                    visual_issues.append(
                        {
                            "code": "VISUAL_OVERFLOW",
                            "severity": "warn",
                            "message": f"Playwright visual audit detected horizontal overflow ({audit['overflowX']}px at 1280px viewport).",
                        }
                    )
                if audit.get("overlaps", 0) > 0:
                    visual_issues.append(
                        {
                            "code": "VISUAL_OVERLAP",
                            "severity": "warn",
                            "message": f"Playwright visual audit detected {audit['overlaps']} overlapping KPI/card element pair(s).",
                        }
                    )
            finally:
                browser.close()
    except Exception as exc:
        msg = str(exc)
        if "Executable doesn't exist" in msg or "browser" in msg.lower():
            return "skipped_playwright_browser_missing", []
        return f"skipped_playwright_error:{type(exc).__name__}", []

    return ("failed" if visual_issues else "passed"), visual_issues


# ---------------------------------------------------------------------------
# Main Post-Write Gate entrypoint
# ---------------------------------------------------------------------------


def verify_report_html(
    html: str,
    *,
    db: SessionDB | None = None,
    query_snapshots: list[dict[str, Any]] | None = None,
    artifact_path: str | None = None,
    run_visual_check: bool = True,
) -> dict[str, Any]:
    """Run the deterministic, scale-aware HTML Post-Write Gate on a custom Evidence Report."""
    issues: list[dict[str, Any]] = []
    trimmed = (html or "").strip()
    byte_length = len((html or "").encode("utf-8"))
    has_closing_html = bool(trimmed and _CLOSING_HTML_RE.search(trimmed))

    if not has_closing_html:
        issues.append(
            {
                "code": "INCOMPLETE_HTML",
                "severity": "error",
                "message": "HTML document appears truncated or missing closing </html> tag.",
            }
        )

    root = _parse_dom(html or "")
    all_nodes = root.iter_descendants()

    # 1. 100% offline self-containment
    external_urls = _find_external_urls(root, html or "")
    if external_urls:
        preview = ", ".join(external_urls[:4])
        issues.append(
            {
                "code": "EXTERNAL_URL_FORBIDDEN",
                "severity": "error",
                "message": f"Report must be 100% offline self-contained; found {len(external_urls)} external URL(s): {preview}",
            }
        )

    # Design Plan & Print CSS (reported in metrics + advisory warnings if omitted)
    has_design_plan = bool(_DESIGN_PLAN_COMMENT_RE.search(html or "") and _ROOT_VARS_RE.search(html or ""))
    if not has_design_plan:
        issues.append(
            {
                "code": "MISSING_DESIGN_PLAN",
                "severity": "warn",
                "message": "Report <style> should declare a 5-token `/* Design Plan ... */` comment block mapped to `:root` CSS variables.",
            }
        )

    has_print_css = bool(_PRINT_CSS_RE.search(html or ""))
    if not has_print_css:
        issues.append(
            {
                "code": "MISSING_PRINT_CSS",
                "severity": "warn",
                "message": "Report should include `@media print` CSS rules with `break-inside: avoid` for clean Print-to-PDF.",
            }
        )

    # 2. Collapsible <details><summary>...</summary>...</details> Audit Appendix
    has_audit_appendix = any(
        n.tag == "details" and any(ch.tag == "summary" for ch in n.iter_descendants())
        for n in all_nodes
    )
    if not has_audit_appendix:
        issues.append(
            {
                "code": "MISSING_AUDIT_APPENDIX",
                "severity": "error",
                "message": "Report must include a collapsible `<details><summary>...</summary>...</details>` Audit Appendix.",
            }
        )

    # 3. Inline SVG honesty checks
    svg_nodes = [n for n in all_nodes if n.tag == "svg"]
    for svg_node in svg_nodes:
        _check_svg_honesty(svg_node, issues)

    # 4. Visible text placeholder literal check (undefined / NaN / None)
    without_comments = re.sub(r"<!--[\s\S]*?-->", " ", html or "")
    without_scripts = re.sub(r"<script\b[^>]*>[\s\S]*?</script>", " ", without_comments, flags=re.IGNORECASE)
    without_styles = re.sub(r"<style\b[^>]*>[\s\S]*?</style>", " ", without_scripts, flags=re.IGNORECASE)
    visible_text = html_lib.unescape(re.sub(r"<[^>]+>", " ", without_styles))
    bad_tok = _FORBIDDEN_TOKEN_RE.search(visible_text)
    if bad_tok:
        issues.append(
            {
                "code": "FORBIDDEN_LITERAL_TOKEN",
                "severity": "error",
                "message": f"Visible report text contains forbidden placeholder token {bad_tok.group(0)!r}.",
            }
        )

    # 5. Scale-aware numeric, unit-bound & KPI-coverage reconciliation
    datasets = _load_query_datasets(db, query_snapshots)
    valid_bound_nodes: set[int] = set()
    unknown_query_refs: set[str] = set()

    for node in all_nodes:
        if node.tag in _RAW_TEXT_TAGS:
            continue
        qref = node.attrs.get("data-query-ref", "").strip()
        raw_attr = node.attrs.get("data-raw-value", "").strip()
        cell_ref = node.attrs.get("data-cell-ref", "").strip()

        if qref and qref not in datasets:
            unknown_query_refs.add(qref)

        # Case A: Element carries data-cell-ref="q_01[0].revenue"
        if cell_ref:
            cm = _CELL_REF_RE.match(cell_ref)
            if not cm:
                issues.append(
                    {
                        "code": "CELL_REF_INVALID",
                        "severity": "error",
                        "message": f"Malformed data-cell-ref {cell_ref!r}; expected 'q_XX[row].column'.",
                    }
                )
                continue
            ref_qid, row_idx_str, col_name = cm.group(1), cm.group(2), cm.group(3)
            if ref_qid not in datasets:
                unknown_query_refs.add(ref_qid)
                continue
            ds = datasets[ref_qid]
            row_idx = int(row_idx_str)
            if row_idx < 0 or row_idx >= len(ds.rows) or col_name not in ds.rows[row_idx]:
                issues.append(
                    {
                        "code": "CELL_REF_INVALID",
                        "severity": "error",
                        "message": f"data-cell-ref {cell_ref!r} does not exist in cached results of {ref_qid} (rows={len(ds.rows)}).",
                    }
                )
                continue
            cell_val = ds.rows[row_idx][col_name]
            cell_num = _to_finite_float(cell_val)
            if raw_attr:
                parsed_raw = _to_finite_float(raw_attr)
                if cell_num is not None and (parsed_raw is None or not _approx_equal(parsed_raw, cell_num)):
                    issues.append(
                        {
                            "code": "RAW_VALUE_MISMATCH",
                            "severity": "error",
                            "message": f"data-raw-value={raw_attr!r} conflicts with {cell_ref!r} cached value {cell_val!r}.",
                        }
                    )
                    continue
            if cell_num is not None:
                elem_text = node.full_text()
                if elem_text:
                    err_code, err_msg = _reconcile_display_text(
                        cell_num, elem_text, _extract_adjacent_unit_text(node)
                    )
                    if err_code:
                        issues.append({"code": err_code, "severity": "error", "message": err_msg})
                        continue
            valid_bound_nodes.add(node.order)
            continue

        # Case B: Element carries data-raw-value
        if raw_attr:
            if not qref:
                issues.append(
                    {
                        "code": "UNBOUND_RAW_VALUE",
                        "severity": "error",
                        "message": f"Element with data-raw-value={raw_attr!r} must also declare data-query-ref or data-cell-ref.",
                    }
                )
                continue
            if qref not in datasets:
                # Already recorded in unknown_query_refs
                continue
            raw_num = _to_finite_float(raw_attr)
            if raw_num is None:
                issues.append(
                    {
                        "code": "RAW_VALUE_MISMATCH",
                        "severity": "error",
                        "message": f"data-raw-value={raw_attr!r} on query {qref!r} is not a valid finite number.",
                    }
                )
                continue
            ds = datasets[qref]
            matched_cached = any(_approx_equal(raw_num, v) for v in ds.numeric_values) or any(
                _approx_equal(raw_num, s) for s in ds.column_sums
            )
            if not matched_cached:
                issues.append(
                    {
                        "code": "RAW_VALUE_MISMATCH",
                        "severity": "error",
                        "message": f"data-raw-value={raw_attr!r} does not match any cached value in query {qref!r}.",
                    }
                )
                continue

            elem_text = node.full_text()
            if elem_text:
                err_code, err_msg = _reconcile_display_text(
                    raw_num, elem_text, _extract_adjacent_unit_text(node)
                )
                if err_code:
                    issues.append({"code": err_code, "severity": "error", "message": err_msg})
                    continue

            valid_bound_nodes.add(node.order)

    if unknown_query_refs:
        issues.append(
            {
                "code": "UNKNOWN_QUERY_REF",
                "severity": "error",
                "message": f"Report references unknown data-query-ref id(s): {', '.join(sorted(unknown_query_refs))}.",
            }
        )

    # KPI coverage check
    kpi_count = 0
    unbound_kpi_count = 0
    for node in all_nodes:
        if node.tag in _RAW_TEXT_TAGS:
            continue
        classes = node.classes()
        is_kpi = bool(classes & _KPI_CLASSES) or ("data-kpi" in node.attrs)
        if not is_kpi:
            continue
        kpi_count += 1
        # Valid if this node itself is validly bound OR if it's a wrapper card containing a validly bound descendant
        self_bound = node.order in valid_bound_nodes
        descendant_bound = any(ch.order in valid_bound_nodes for ch in node.iter_descendants())
        if not (self_bound or descendant_bound):
            unbound_kpi_count += 1

    if unbound_kpi_count > 0:
        issues.append(
            {
                "code": "UNBOUND_KPI",
                "severity": "error",
                "message": (
                    f"Found {unbound_kpi_count} KPI element(s) missing valid verified "
                    "`data-query-ref` + `data-raw-value` (or `data-cell-ref`) ledger bindings."
                ),
            }
        )

    bound_metric_count = len(valid_bound_nodes)
    if bound_metric_count == 0:
        issues.append(
            {
                "code": "NO_LEDGER_BINDINGS",
                "severity": "error",
                "message": "Report must contain at least 1 valid verified metric binding (`data-query-ref` + `data-raw-value` or `data-cell-ref`).",
            }
        )

    # 6. Optional Playwright headless visual overflow/overlap pass
    if run_visual_check:
        visual_status, visual_issues = _run_playwright_visual_check(html or "")
        issues.extend(visual_issues)
    else:
        visual_status = "skipped_disabled"

    has_error = any(i["severity"] == "error" for i in issues)
    return {
        "passed": not has_error,
        "status": "FAIL" if has_error else "PASS",
        "issues": issues,
        "visual_check": visual_status,
        "metrics": {
            "bound_metric_count": bound_metric_count,
            "kpi_count": kpi_count,
            "unbound_kpi_count": unbound_kpi_count,
            "svg_count": len(svg_nodes),
            "has_design_plan": has_design_plan,
            "has_print_css": has_print_css,
            "has_audit_appendix": has_audit_appendix,
            "has_closing_html": has_closing_html,
            "external_url_count": len(external_urls),
            "byte_length": byte_length,
            "visual_check": visual_status,
        },
        **({"artifact_path": artifact_path} if artifact_path else {}),
    }


# ---------------------------------------------------------------------------
# Script-free Print PDF sanitizer (Python mirror of TS `sanitizeHtmlForPrint`)
# ---------------------------------------------------------------------------

_SCRIPT_TAG_RE = re.compile(r"<script\b[^>]*>[\s\S]*?</script\s*>", re.IGNORECASE)
_STRAY_SCRIPT_RE = re.compile(r"</?script\b[^>]*>", re.IGNORECASE)
_INLINE_EVENT_ATTR_RE = re.compile(
    r"""\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)""",
    re.IGNORECASE,
)
_JS_URL_ATTR_RE = re.compile(
    r"""(\b(?:href|src|action|formaction|xlink:href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))""",
    re.IGNORECASE,
)


def _scrub_js_url(match: re.Match[str]) -> str:
    prefix = match.group(1)
    raw_val = match.group(2) if match.group(2) is not None else (
        match.group(3) if match.group(3) is not None else (match.group(4) or "")
    )
    decoded = re.sub(r"[\s\x00-\x1f]+", "", html_lib.unescape(raw_val)).lower()
    if decoded.startswith(("javascript:", "vbscript:", "data:text/html")):
        return f'{prefix}"#"'
    return match.group(0)


def sanitize_html_for_print(html: str) -> str:
    """Strip all ``<script>`` blocks, inline ``on*`` event handlers, and ``javascript:`` URLs."""
    cleaned = _SCRIPT_TAG_RE.sub("", html or "")
    cleaned = _STRAY_SCRIPT_RE.sub("", cleaned)
    cleaned = _INLINE_EVENT_ATTR_RE.sub("", cleaned)
    cleaned = _JS_URL_ATTR_RE.sub(_scrub_js_url, cleaned)
    return cleaned
