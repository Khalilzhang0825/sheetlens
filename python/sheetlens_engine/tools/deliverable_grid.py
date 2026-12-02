"""Internal ``_deliverable_grid`` RPC: Hybrid OOXML preview of a Derived Workbook with formulas & recalc status."""

from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any

from ..contracts import (
    NOTICE_CAP_CLAMPED,
    VIEWPORT_MAX_PAGE_ROWS,
    DeliverableGridCell,
    DeliverableGridData,
    DeliverableGridParams,
    DeliverableGridRow,
    ErrorCode,
    GateTrapItem,
    RecalcStatus,
    RuntimeContext,
)
from ..envelope import ok
from ..errors import EngineError
from ..reader import CellRecord, load_workbook, to_jsonable
from ..registry import tool
from ..session import SessionContext

_SUPPORTED_GRID_SUFFIXES = frozenset({".xlsx", ".xlsm", ".csv"})
_PERCENT_DECIMALS_RE = re.compile(r"0(?:\.(0+))?%")
_NUM_DECIMALS_RE = re.compile(r"[#0],##0(?:\.(0+))?|0\.(0+)")


def _resolve_deliverable_for_grid(ctx: SessionContext, filename: str) -> Path:
    """Strictly confine ``filename`` inside ``<session_dir>/deliverables/`` and reject symlinks."""
    raw = filename.strip()
    if not raw or "\x00" in raw:
        raise EngineError(ErrorCode.INVALID_PARAMS, "filename must not be empty")
    deliverables_dir = (ctx.session_dir / "deliverables").resolve()
    p = Path(raw)
    if p.is_absolute() or ".." in p.parts or len(p.parts) != 1:
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"deliverable filename {filename!r} must be a plain filename inside session deliverables/",
        )
    candidate = deliverables_dir / p.name
    if candidate.is_symlink():
        raise EngineError(ErrorCode.INVALID_PARAMS, f"deliverable {filename!r} must not be a symlink")
    resolved = candidate.resolve(strict=False)
    try:
        resolved.relative_to(deliverables_dir)
    except ValueError as exc:
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"deliverable {filename!r} escapes session deliverables/",
        ) from exc
    if not resolved.exists() or not resolved.is_file():
        raise EngineError(ErrorCode.WORKBOOK_NOT_FOUND, f"deliverable not found: {filename!r}")
    if resolved.suffix.lower() not in _SUPPORTED_GRID_SUFFIXES:
        raise EngineError(
            ErrorCode.UNSUPPORTED_FORMAT,
            f"deliverable grid only supports .xlsx/.xlsm/.csv deliverables, got {resolved.suffix!r}",
        )
    return resolved


def _format_display_value(value: Any, number_format: str, is_formula: bool, formula_state: str) -> str:
    if is_formula and formula_state == "uncached":
        return ""
    val = to_jsonable(value)
    if val is None:
        return ""
    if isinstance(val, bool):
        return "TRUE" if val else "FALSE"
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        num = float(val)
        if math.isnan(num) or math.isinf(num):
            return str(val)
        fmt = (number_format or "General").split(";")[0]
        if "%" in fmt:
            m = _PERCENT_DECIMALS_RE.search(fmt)
            decimals = len(m.group(1)) if (m and m.group(1)) else 0
            return f"{num * 100:.{decimals}f}%"
        if "#,##0" in fmt:
            m = _NUM_DECIMALS_RE.search(fmt)
            decimals = len(m.group(1)) if (m and m.group(1)) else 0
            prefix = ""
            if "¥" in fmt or "￥" in fmt:
                prefix = "¥"
            elif "$" in fmt:
                prefix = "$"
            return f"{prefix}{num:,.{decimals}f}"
        if isinstance(val, int) or num.is_integer():
            return str(int(round(num)))
        m = _NUM_DECIMALS_RE.search(fmt)
        if m and (m.group(1) or m.group(2)):
            decimals = len(m.group(1) or m.group(2))
            return f"{num:.{decimals}f}"
        return f"{num:g}"
    return str(val)


def _cell_recalc_status(cell: CellRecord) -> RecalcStatus:
    if not cell.is_formula:
        return "not_applicable"
    if cell.formula_state == "uncached":
        return "static_only_uncached"
    return "recalculated_verified"


def _workbook_recalc_status(wb: Any) -> RecalcStatus:
    has_formula = False
    has_uncached = False
    for sheet in wb.sheets:
        if getattr(sheet, "fast_path", None) is not None:
            continue
        for cell in sheet.cells.values():
            if cell.is_formula:
                has_formula = True
                if cell.formula_state == "uncached":
                    has_uncached = True
    if not has_formula:
        return "no_formulas"
    if has_uncached:
        return "static_only_uncached"
    return "recalculated_verified"


@tool("_deliverable_grid", params_model=DeliverableGridParams, data_model=DeliverableGridData)
def deliverable_grid(params: DeliverableGridParams, ctx: SessionContext, runtime: RuntimeContext):
    """Read a Derived Workbook inside ``<session_dir>/deliverables/`` with formula + cached value inspection."""
    del runtime
    target = _resolve_deliverable_for_grid(ctx, params.filename)
    wb = load_workbook(target)

    sheets = [s.name for s in wb.sheets]
    if not sheets:
        return ok(
            DeliverableGridData(
                filename=target.name,
                sheets=[],
                active_sheet="",
                offset=params.offset,
                limit=params.limit,
                total_rows=0,
                has_more=False,
                recalc_status="no_formulas",
                rows=[],
            )
        )

    target_sheet_name = (params.sheet or "").strip() or sheets[0]
    sheet = wb.sheet(target_sheet_name)
    total_rows = sheet.max_row

    notices: list[GateTrapItem] = []
    effective_limit = params.limit
    if effective_limit > VIEWPORT_MAX_PAGE_ROWS:
        effective_limit = VIEWPORT_MAX_PAGE_ROWS
        notices.append(
            GateTrapItem(
                kind="notice",
                id=NOTICE_CAP_CLAMPED,
                severity="WARN",
                message=f"_deliverable_grid limit={params.limit} exceeded hard cap {VIEWPORT_MAX_PAGE_ROWS}; clamped",
                details={"requested": params.limit, "clamped": VIEWPORT_MAX_PAGE_ROWS},
            )
        )

    start_row = params.offset + 1
    end_row = min(params.offset + effective_limit, total_rows)
    recalc_status = _workbook_recalc_status(wb)

    rows: list[DeliverableGridRow] = []
    if total_rows > 0 and start_row <= end_row:
        if getattr(sheet, "fast_path", None) is not None:
            fetched, _ = sheet.fast_path.fetch_page(
                start_row=start_row,
                end_row=end_row,
                min_col=1,
                max_col=sheet.max_col,
                limit=end_row - start_row + 1,
            )
            for r, cell_recs in fetched:
                cells = [
                    DeliverableGridCell(
                        col=c.col,
                        coord=c.coord,
                        formula=c.formula,
                        cached_value=None if (c.is_formula and c.formula_state == "uncached") else to_jsonable(c.value),
                        display_value=_format_display_value(c.value, c.number_format, c.is_formula, c.formula_state),
                        is_formula=c.is_formula,
                        number_format=c.number_format or "General",
                        recalc_status=_cell_recalc_status(c),
                    )
                    for c in cell_recs
                ]
                rows.append(DeliverableGridRow(row=r, cells=cells))
        else:
            for r in range(start_row, end_row + 1):
                cells = [
                    DeliverableGridCell(
                        col=c.col,
                        coord=c.coord,
                        formula=c.formula,
                        cached_value=None if (c.is_formula and c.formula_state == "uncached") else to_jsonable(c.value),
                        display_value=_format_display_value(c.value, c.number_format, c.is_formula, c.formula_state),
                        is_formula=c.is_formula,
                        number_format=c.number_format or "General",
                        recalc_status=_cell_recalc_status(c),
                    )
                    for c in sheet.iter_row(r)
                ]
                rows.append(DeliverableGridRow(row=r, cells=cells))

    reported_end = rows[-1].row if rows else 0
    has_more = bool(rows) and reported_end < total_rows

    return ok(
        DeliverableGridData(
            filename=target.name,
            sheets=sheets,
            active_sheet=sheet.name,
            offset=params.offset,
            limit=effective_limit,
            total_rows=total_rows,
            has_more=has_more,
            recalc_status=recalc_status,
            rows=rows,
        ),
        gates_and_traps=notices,
    )
