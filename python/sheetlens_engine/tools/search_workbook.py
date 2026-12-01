"""``search_workbook`` tool: cross-sheet & cross-workbook substring/regex search across values, formulas, and comments."""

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
    search_all = params.workbook_id == "all"
    if search_all:
        wb_ids = ctx.workbook_ids()
        if not wb_ids:
            ctx.resolve_workbook_id(None)  # raises NO_WORKBOOK
        target_wb_id = "all"
    else:
        wb_id = ctx.resolve_workbook_id(params.workbook_id)
        wb_ids = [wb_id]
        target_wb_id = wb_id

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
    row_preview_cache: dict[tuple[str, str, int], str] = {}
    matched_any_sheet = False

    for cur_wb_id in wb_ids:
        wb = ctx.workbook(cur_wb_id)
        if params.sheets is not None:
            if search_all:
                selected = [s for s in wb.sheets if s.name in params.sheets]
            else:
                selected = [wb.sheet(name) for name in params.sheets]
        else:
            selected = wb.sheets
        if selected:
            matched_any_sheet = True

        for sheet in selected:
            regions = discover_sheet(sheet).regions
            if getattr(sheet, "fast_path", None) is not None:
                if "values" not in facets:
                    continue
                fp_total, fp_hits = sheet.fast_path.search(
                    query=params.query,
                    mode=params.mode,
                    limit=max(0, limit - len(matches)),
                )
                total_matches += fp_total
                for hit in fp_hits:
                    matches.append(
                        SearchMatch(
                            workbook_id=cur_wb_id,
                            sheet=sheet.name,
                            cell=hit["cell"],
                            match_in="values",
                            value=hit["value"],
                            formula=None,
                            comment=None,
                            region_id=find_region_for_cell(regions, hit["row"], hit["col"]),
                            row_preview=hit["row_preview"],
                        )
                    )
                continue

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
                    pk = (cur_wb_id, sheet.name, cell.row)
                    preview = row_preview_cache.get(pk)
                    if preview is None:
                        preview = _row_preview(sheet, cell.row)
                        row_preview_cache[pk] = preview
                    matches.append(
                        SearchMatch(
                            workbook_id=cur_wb_id,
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

    if search_all and params.sheets is not None and not matched_any_sheet:
        raise EngineError(ErrorCode.SHEET_NOT_FOUND, f"none of sheets {params.sheets!r} found across loaded workbooks")

    return ok(
        SearchWorkbookData(
            workbook_id=target_wb_id,
            total_matches=total_matches,
            truncated=total_matches > len(matches),
            matches=matches,
        ),
        gates_and_traps=notices,
    )
