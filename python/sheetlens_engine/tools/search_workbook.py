"""``search_workbook`` tool: cross-sheet substring/regex search across values, formulas, and comments."""

from __future__ import annotations

import re

from ..contracts import (
    NOTICE_CAP_CLAMPED,
    SEARCH_MAX_LIMIT,
    ErrorCode,
    GateTrapItem,
    RuntimeContext,
    SearchMatch,
    SearchWorkbookData,
    SearchWorkbookParams,
)
from ..discovery import discover_sheet, find_region_for_cell
from ..envelope import ok
from ..errors import EngineError
from ..reader import SheetData, to_jsonable
from ..registry import tool
from ..session import SessionContext

_MAX_PREVIEW_CHARS = 140


def _row_preview(sheet: SheetData, row: int) -> str:
    parts: list[str] = []
    for c in sheet.iter_row(row):
        if c.value is None or c.value == "":
            continue
        parts.append(str(to_jsonable(c.value)))
    joined = " | ".join(parts)
    if len(joined) > _MAX_PREVIEW_CHARS:
        return joined[: _MAX_PREVIEW_CHARS - 3] + "..."
    return joined


@tool("search_workbook")
def search_workbook(params: SearchWorkbookParams, ctx: SessionContext, runtime: RuntimeContext):
    wb = ctx.workbook()
    selected = [wb.sheet(name) for name in params.sheets] if params.sheets is not None else wb.sheets

    notices: list[GateTrapItem] = []
    limit = params.limit
    if limit > SEARCH_MAX_LIMIT:
        limit = SEARCH_MAX_LIMIT
        notices.append(
            GateTrapItem(
                kind="notice",
                id=NOTICE_CAP_CLAMPED,
                severity="WARN",
                message=f"search_workbook limit={params.limit} exceeded hard cap {SEARCH_MAX_LIMIT}; clamped to {SEARCH_MAX_LIMIT}",
                details={"requested": params.limit, "clamped": SEARCH_MAX_LIMIT},
            )
        )

    if params.mode == "regex":
        try:
            pattern = re.compile(params.query)
        except re.error as exc:
            raise EngineError(ErrorCode.INVALID_PARAMS, f"invalid regex {params.query!r}: {exc}") from exc

        def _matches(text: str) -> bool:
            return pattern.search(text) is not None
    else:
        needle = params.query.lower()

        def _matches(text: str) -> bool:
            return needle in text.lower()

    facets: tuple[str, ...] = ("values", "formulas", "comments") if params.scope == "all" else (params.scope,)

    total_matches = 0
    matches: list[SearchMatch] = []
    row_preview_cache: dict[tuple[str, int], str] = {}

    for sheet in selected:
        regions = discover_sheet(sheet).regions
        for cell in sheet.iter_cells():
            hit_in: str | None = None
            for facet in facets:
                if facet == "values":
                    if cell.value is None or cell.value == "":
                        continue
                    candidate = str(to_jsonable(cell.value))
                elif facet == "formulas":
                    if not cell.formula:
                        continue
                    candidate = cell.formula
                else:  # comments
                    if not cell.comment:
                        continue
                    candidate = cell.comment
                if _matches(candidate):
                    hit_in = facet
                    break
            if hit_in is None:
                continue

            total_matches += 1
            if len(matches) < limit:
                pk = (sheet.name, cell.row)
                preview = row_preview_cache.get(pk)
                if preview is None:
                    preview = _row_preview(sheet, cell.row)
                    row_preview_cache[pk] = preview
                matches.append(
                    SearchMatch(
                        sheet=sheet.name,
                        cell=cell.coord,
                        match_in=hit_in,  # type: ignore[arg-type]
                        value=to_jsonable(cell.value),
                        formula=cell.formula,
                        comment=cell.comment,
                        region_id=find_region_for_cell(regions, cell.row, cell.col),
                        row_preview=preview,
                    )
                )

    return ok(
        SearchWorkbookData(
            total_matches=total_matches,
            truncated=total_matches > len(matches),
            matches=matches,
        ),
        gates_and_traps=notices,
    )
