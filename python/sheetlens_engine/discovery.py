"""Sheet Map construction: multi-region segmentation, headers, summary rows & footnotes.

Shared by ``inspect_workbook``, ``search_workbook``, ``_viewport_slice``, and
downstream ``normalize_region`` (Ticket 04/05).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from .contracts import (
    SheetMap,
    SummaryLevel,
    SummaryRowRef,
    TableRegion,
)
from .coords import coord, range_ref
from .reader import CellRecord, SheetData

# ---------------------------------------------------------------------------
# Summary-row & footnote heuristics
# ---------------------------------------------------------------------------

_SENTENCE_PUNCT_RE = re.compile(r"[，。；！？]")
_TOTAL_EXACT_RE = re.compile(
    r"^(?:"
    r"总计|合计|总合计|总汇总|全部合计|全公司合计|公司合计|集团合计"
    r"|grand\s+total|overall\s+total|net\s+total|sum\s+total|all\s+total|total"
    r")$",
    re.I,
)
_TOTAL_PATTERN_RE = re.compile(
    r"(?:"
    r"(?:合计|总计|总合计)$|^grand\s+total\b|^total(?:\s*\(|:|\s+all\b)|^合计\s*[（(].*[）)]$"
    r")",
    re.I,
)
_SUBTOTAL_RE = re.compile(
    r"(?:小计$|分计$|^小计\b|sub[\s-]*total)",
    re.I,
)
_FOOTNOTE_PREFIX_RE = re.compile(
    r"^(?:注\s*[：:0-9一二三四五六七八九]|备注\s*[：:]|说明\s*[：:]|来源\s*[：:]|数据来源\s*[：:]|资料来源\s*[：:]|notes?\s*[:.]|source\s*[:.]|\*|※)",
    re.I,
)
_VERTICAL_SUM_FORMULA_RE = re.compile(
    r"^=\s*(?:SUM|SUBTOTAL|AGGREGATE)\s*\(([^()]+)\)\s*$",
    re.I,
)
_RANGE_CELL_RE = re.compile(r"\$?([A-Z]{1,3})\$?(\d+):\$?([A-Z]{1,3})\$?(\d+)", re.I)


def _clean_label(value: object) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip().rstrip("：:").strip()


def classify_summary_label(text: str) -> SummaryLevel | None:
    """Classify a row's leading text label as ``group`` (subtotal) or ``total``."""
    s = _clean_label(text)
    if not s or len(s) > 18 or _SENTENCE_PUNCT_RE.search(s):
        return None
    if _SUBTOTAL_RE.search(s):
        return "group"
    if _TOTAL_EXACT_RE.match(s) or _TOTAL_PATTERN_RE.search(s):
        return "total"
    return None


def is_footnote_text(text: str) -> bool:
    return bool(_FOOTNOTE_PREFIX_RE.match(text.strip()))


def _is_vertical_sum_formula(formula: str | None) -> bool:
    if not formula:
        return False
    m = _VERTICAL_SUM_FORMULA_RE.match(formula.strip())
    if not m:
        return False
    rm = _RANGE_CELL_RE.search(m.group(1))
    if not rm:
        return False
    c1, r1, c2, r2 = rm.group(1).upper(), int(rm.group(2)), rm.group(3).upper(), int(rm.group(4))
    return c1 == c2 and abs(r2 - r1) >= 1


# ---------------------------------------------------------------------------
# Internal geometry helpers over SheetData
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class _GridIndex:
    sheet: SheetData
    # (r, c) -> True if the cell holds content or is covered by a non-empty merge
    occupied: set[tuple[int, int]] = field(default_factory=set)
    # (r, c) -> anchor (mr, mc) for active merges
    merge_anchors: dict[tuple[int, int], tuple[int, int]] = field(default_factory=dict)

    @classmethod
    def build(cls, sheet: SheetData) -> "_GridIndex":
        occ: set[tuple[int, int]] = set()
        anchors: dict[tuple[int, int], tuple[int, int]] = {}
        for (r, c), rec in sheet.cells.items():
            if (rec.value is not None and rec.value != "") or rec.is_formula:
                occ.add((r, c))
        for m in sheet.merged_ranges:
            anchor = (m.min_row, m.min_col)
            rec = sheet.cell(m.min_row, m.min_col)
            has_content = rec is not None and ((rec.value is not None and rec.value != "") or rec.is_formula)
            if has_content:
                for r in range(m.min_row, m.max_row + 1):
                    for c in range(m.min_col, m.max_col + 1):
                        occ.add((r, c))
                        anchors[(r, c)] = anchor
        return cls(sheet=sheet, occupied=occ, merge_anchors=anchors)

    def tight_bounds(self, r1: int, c1: int, r2: int, c2: int) -> tuple[int, int, int, int] | None:
        pts = [(r, c) for (r, c) in self.occupied if r1 <= r <= r2 and c1 <= c <= c2]
        if not pts:
            return None
        return min(r for r, _ in pts), min(c for _, c in pts), max(r for r, _ in pts), max(c for _, c in pts)

    def row_occupied_cols(self, r: int, c1: int, c2: int) -> list[int]:
        return sorted(c for c in range(c1, c2 + 1) if (r, c) in self.occupied)

    def row_distinct_anchors(self, r: int, c1: int, c2: int) -> list[tuple[int, int]]:
        """Distinct cell/merge anchors contributing to row ``r`` within ``[c1..c2]``."""
        seen: list[tuple[int, int]] = []
        seen_set: set[tuple[int, int]] = set()
        for c in range(c1, c2 + 1):
            if (r, c) not in self.occupied:
                continue
            anchor = self.merge_anchors.get((r, c), (r, c))
            if anchor not in seen_set:
                seen_set.add(anchor)
                seen.append(anchor)
        return seen

    def merge_crosses_row_gap(self, r: int, c1: int, c2: int) -> bool:
        """True if an active merge covers both row ``r`` and row ``r+1`` in ``[c1..c2]``."""
        for c in range(c1, c2 + 1):
            a = self.merge_anchors.get((r, c))
            if a is not None and self.merge_anchors.get((r + 1, c)) == a:
                return True
        return False

    def merge_crosses_col_gap(self, c: int, r1: int, r2: int) -> bool:
        """True if an active merge covers both col ``c`` and col ``c+1`` in ``[r1..r2]``."""
        for r in range(r1, r2 + 1):
            a = self.merge_anchors.get((r, c))
            if a is not None and self.merge_anchors.get((r, c + 1)) == a:
                return True
        return False


@dataclass(slots=True)
class _Box:
    r1: int
    c1: int
    r2: int
    c2: int
    title_rows: list[int] = field(default_factory=list)
    footnote_rows: list[int] = field(default_factory=list)

    @property
    def nrows(self) -> int:
        return self.r2 - self.r1 + 1

    @property
    def ncols(self) -> int:
        return self.c2 - self.c1 + 1


# ---------------------------------------------------------------------------
# Multi-region segmentation (recursive XY-cut + banner/footnote peeling)
# ---------------------------------------------------------------------------


def _is_text_only_single_anchor(grid: _GridIndex, r: int, c1: int, c2: int) -> tuple[bool, tuple[int, int] | None, str]:
    anchors = grid.row_distinct_anchors(r, c1, c2)
    if len(anchors) != 1:
        return False, None, ""
    ar, ac = anchors[0]
    rec = grid.sheet.cell(ar, ac)
    if rec is None or rec.data_type != "string" or not isinstance(rec.value, str):
        return False, None, ""
    return True, (ar, ac), rec.value


def _can_peel_top_banner(grid: _GridIndex, r: int, c1: int, c2: int, r2: int) -> bool:
    if r >= r2 or grid.merge_crosses_row_gap(r, c1, c2):
        return False
    ok, anchor, _ = _is_text_only_single_anchor(grid, r, c1, c2)
    if not ok or anchor is None:
        return False
    _, ac = anchor
    if ac != c1:
        return False
    # Look ahead: only peel if there's a multi-column row underneath.
    has_wider_below = any(len(grid.row_distinct_anchors(rr, c1, c2)) >= 2 for rr in range(r + 1, min(r2 + 1, r + 5)))
    if not has_wider_below:
        return False
    # Check if this single anchor spans >= 2 cols (merged banner) OR the next row also starts at c1
    # (e.g. an unmerged sub-banner like "表一：费用预算" directly above header col A "区域").
    m = grid.sheet.merge_at(r, ac)
    if m is not None and m.max_col > m.min_col:
        return True
    return (r + 1, c1) in grid.occupied


def _can_peel_bottom_footnote(grid: _GridIndex, r: int, r1: int, c1: int, c2: int) -> bool:
    if r <= r1 or grid.merge_crosses_row_gap(r - 1, c1, c2):
        return False
    ok, anchor, text = _is_text_only_single_anchor(grid, r, c1, c2)
    if not ok or anchor is None:
        return False
    if anchor[1] != c1:
        return False
    # Only peel an attached bottom row if it explicitly looks like a footnote and the table above has >= 2 cols.
    return is_footnote_text(text) and any(
        len(grid.row_distinct_anchors(rr, c1, c2)) >= 2 for rr in range(r1, r)
    )


def _split_bands(grid: _GridIndex, r1: int, c1: int, r2: int, c2: int) -> list[_Box]:
    tight = grid.tight_bounds(r1, c1, r2, c2)
    if tight is None:
        return []
    r1, c1, r2, c2 = tight

    # 1. Split on completely empty horizontal rows (not bridged by vertical merges).
    empty_rows = [
        r for r in range(r1 + 1, r2)
        if not grid.row_occupied_cols(r, c1, c2) and not grid.merge_crosses_row_gap(r - 1, c1, c2)
    ]
    if empty_rows:
        out: list[_Box] = []
        prev = r1
        for er in (*empty_rows, r2 + 1):
            if prev <= er - 1:
                out.extend(_split_bands(grid, prev, c1, er - 1, c2))
            prev = er + 1
        return out

    # 2. Split on completely empty vertical columns (not bridged by horizontal merges).
    empty_cols = [
        c for c in range(c1 + 1, c2)
        if not any((r, c) in grid.occupied for r in range(r1, r2 + 1))
        and not grid.merge_crosses_col_gap(c - 1, r1, r2)
    ]
    if empty_cols:
        out = []
        prev_c = c1
        for ec in (*empty_cols, c2 + 1):
            if prev_c <= ec - 1:
                out.extend(_split_bands(grid, r1, prev_c, r2, ec - 1))
            prev_c = ec + 1
        return out

    # 3. Peel top title banners / bottom attached footnotes and re-split if anything changed.
    titles: list[int] = []
    cur_r1 = r1
    while cur_r1 < r2 and _can_peel_top_banner(grid, cur_r1, c1, c2, r2):
        titles.append(cur_r1)
        cur_r1 += 1

    footnotes: list[int] = []
    cur_r2 = r2
    while cur_r2 > cur_r1 and _can_peel_bottom_footnote(grid, cur_r2, cur_r1, c1, c2):
        footnotes.append(cur_r2)
        cur_r2 -= 1
    footnotes.reverse()

    if titles or footnotes:
        children = _split_bands(grid, cur_r1, c1, cur_r2, c2)
        if children:
            for ch in children:
                ch.title_rows = sorted(set(titles + ch.title_rows))
            children[-1].footnote_rows = sorted(set(children[-1].footnote_rows + footnotes))
        return children

    return [_Box(r1=r1, c1=c1, r2=r2, c2=c2)]


def _is_banner_block(grid: _GridIndex, box: _Box) -> bool:
    if box.nrows > 3:
        return False
    for r in range(box.r1, box.r2 + 1):
        ok, _, text = _is_text_only_single_anchor(grid, r, box.c1, box.c2)
        if not ok or is_footnote_text(text):
            return False
    return True


def _is_footnote_block(grid: _GridIndex, box: _Box) -> bool:
    if box.nrows > 5:
        return False
    for r in range(box.r1, box.r2 + 1):
        ok, _, _ = _is_text_only_single_anchor(grid, r, box.c1, box.c2)
        if not ok:
            return False
    first_text = (grid.sheet.value(box.r1, box.c1) or "").strip()
    if is_footnote_text(first_text):
        return True
    # Single trailing note sentence after a multi-column table.
    return box.nrows == 1 and (len(first_text) >= 12 or any(ch in first_text for ch in ("：", ":", "。", ".")))


def _cols_overlap(a: _Box, b: _Box) -> bool:
    return not (a.c2 < b.c1 or b.c2 < a.c1)


def _attach_standalone_banners_and_footnotes(grid: _GridIndex, boxes: list[_Box]) -> list[_Box]:
    """Attach isolated banner/footnote blocks to adjacent multi-column tables."""
    has_table = any(b.ncols >= 2 and b.nrows >= 2 for b in boxes)
    if not has_table:
        return boxes

    used: set[int] = set()
    # Pass 1: attach banner blocks downward to the first matching table below.
    for i, b in enumerate(boxes):
        if not _is_banner_block(grid, b):
            continue
        targets = [
            j for j in range(i + 1, len(boxes))
            if boxes[j].r1 > b.r2 and boxes[j].ncols >= 2 and boxes[j].nrows >= 2 and _cols_overlap(b, boxes[j])
        ]
        if not targets:
            continue
        first_row = boxes[targets[0]].r1
        for j in targets:
            if boxes[j].r1 == first_row:
                boxes[j].title_rows = sorted(set(boxes[j].title_rows + list(range(b.r1, b.r2 + 1))))
        used.add(i)

    # Pass 2: attach footnote blocks upward to the nearest preceding table.
    for i, b in enumerate(boxes):
        if i in used or not _is_footnote_block(grid, b):
            continue
        prev_tables = [
            j for j in range(i - 1, -1, -1)
            if j not in used and boxes[j].r2 < b.r1 and boxes[j].ncols >= 2 and boxes[j].nrows >= 2 and _cols_overlap(b, boxes[j])
        ]
        if not prev_tables:
            continue
        t = boxes[prev_tables[0]]
        t.footnote_rows = sorted(set(t.footnote_rows + list(range(b.r1, b.r2 + 1))))
        used.add(i)

    return [b for i, b in enumerate(boxes) if i not in used]


# ---------------------------------------------------------------------------
# Candidate header_rows & summary_rows per TableRegion
# ---------------------------------------------------------------------------


def _row_has_data_values(sheet: SheetData, r: int, c1: int, c2: int) -> bool:
    for c in range(c1, c2 + 1):
        rec = sheet.cell(r, c)
        if rec is None:
            continue
        if rec.data_type in ("number", "date", "datetime", "time", "duration", "bool", "error"):
            return True
        if rec.is_formula:
            return True
    return False


def detect_header_rows(grid: _GridIndex, r1: int, c1: int, r2: int, c2: int) -> list[int]:
    if r1 > r2:
        return []
    if r1 == r2:
        # Single-row region: only treat as header if it contains text labels.
        has_str = any(
            (rec := grid.sheet.cell(r1, c)) is not None and rec.data_type == "string"
            for c in range(c1, c2 + 1)
        )
        return [r1] if has_str else []

    sheet = grid.sheet
    # Check merge depth starting on row r1.
    max_header_row = r1
    for c in range(c1, c2 + 1):
        m = sheet.merge_at(r1, c)
        if m is not None and m.min_row == r1 and m.max_row > max_header_row:
            max_header_row = m.max_row
    max_header_row = min(max_header_row, r1 + 3, r2)

    # Check if row r1 is data-like (headless table).
    r1_cells = [sheet.cell(r1, c) for c in range(c1, c2 + 1)]
    r1_nonempty = [rec for rec in r1_cells if rec is not None and rec.value not in (None, "")]
    if r1_nonempty and all(rec.data_type in ("number", "date", "datetime", "time") for rec in r1_nonempty) and max_header_row == r1:
        return []

    headers = list(range(r1, max_header_row + 1))

    # Even without vertical merges on row r1, a horizontal merge on the last header row
    # (e.g. C4:D4="Q1") followed by sub-header labels on r+1 (before numeric data on r+2)
    # indicates one extra sub-header row.
    while headers[-1] < min(r2, r1 + 3):
        last_h = headers[-1]
        nxt = last_h + 1
        has_h_merge = any(
            (m := sheet.merge_at(last_h, c)) is not None and m.min_row == last_h and m.max_col > m.min_col
            for c in range(c1, c2 + 1)
        )
        if not has_h_merge:
            break
        if _row_has_data_values(sheet, nxt, c1, c2):
            break
        if any((rec := sheet.cell(nxt, c)) is not None and rec.data_type == "string" for c in range(c1, c2 + 1)):
            headers.append(nxt)
        else:
            break

    return headers


def detect_summary_rows(
    sheet: SheetData,
    r1: int,
    c1: int,
    r2: int,
    c2: int,
    header_rows: list[int],
) -> list[SummaryRowRef]:
    if c2 <= c1:
        return []  # single-column prose/list blocks have no summary rows
    start_row = (max(header_rows) + 1) if header_rows else r1
    out: list[SummaryRowRef] = []
    for r in range(start_row, r2 + 1):
        # Scan up to the first 2 non-empty string cells in the row for summary keywords.
        label_hits: list[tuple[SummaryLevel, str]] = []
        scanned = 0
        for c in range(c1, min(c2 + 1, c1 + 4)):
            rec = sheet.cell(r, c)
            if rec is None or rec.value in (None, ""):
                continue
            if rec.data_type == "string" and isinstance(rec.value, str):
                scanned += 1
                lvl = classify_summary_label(rec.value)
                if lvl is not None:
                    label_hits.append((lvl, rec.value.strip()))
                if scanned >= 2:
                    break
            elif rec.data_type in ("number", "date", "datetime"):
                break

        if label_hits:
            # Verify the row isn't a stray text-only row by checking that it has either >=2 cells
            # or matches an unmistakable summary keyword.
            lvl, lbl = label_hits[0]
            out.append(SummaryRowRef(row=r, level=lvl, label=lbl))
            continue

        # Fallback: no keyword, but vertical =SUM(...) / =SUBTOTAL(...) across >= 2 cells.
        sum_cols = [
            c for c in range(c1, c2 + 1)
            if (rec := sheet.cell(r, c)) is not None and _is_vertical_sum_formula(rec.formula)
        ]
        if sum_cols:
            lvl: SummaryLevel = "total" if r == r2 else "group"
            first_str = next(
                (
                    rec.value.strip()
                    for c in range(c1, min(sum_cols[0], c2 + 1))
                    if (rec := sheet.cell(r, c)) is not None and isinstance(rec.value, str) and rec.value.strip()
                ),
                None,
            )
            out.append(SummaryRowRef(row=r, level=lvl, label=first_str))
    return out


# ---------------------------------------------------------------------------
# Public Sheet Map builder
# ---------------------------------------------------------------------------


def _discover_fast_path_sheet(sheet: SheetData) -> SheetMap:
    fp = sheet.fast_path
    assert fp is not None
    regions: list[TableRegion] = []
    if fp.max_row > 0 and fp.max_col > 0:
        head_rows, _ = fp.fetch_page(1, min(fp.max_row, 20), min_col=1, max_col=fp.max_col, limit=20)
        header_rows: list[int] = [head_rows[0][0]] if head_rows else [1]
        tail_start = max(header_rows[-1] + 1, fp.max_row - 5)
        tail_rows, _ = fp.fetch_page(tail_start, fp.max_row, min_col=1, max_col=fp.max_col, limit=10)
        summary_rows: list[SummaryRowRef] = []
        for rnum, recs in tail_rows:
            for rec in recs[:3]:
                if isinstance(rec.value, str):
                    lvl = classify_summary_label(rec.value)
                    if lvl is not None:
                        summary_rows.append(SummaryRowRef(row=rnum, level=lvl, label=rec.value.strip()))
                        break
        regions.append(
            TableRegion(
                region_id=f"{sheet.name}!R1",
                range=range_ref(1, 1, fp.max_row, fp.max_col),
                header_rows=header_rows,
                title_rows=[],
                summary_rows=summary_rows,
                footnote_rows=[],
            )
        )

    return SheetMap(
        name=sheet.name,
        index=sheet.index,
        state=sheet.state,  # type: ignore[arg-type]
        dimensions=sheet.dimensions,
        max_row=sheet.max_row,
        max_col=sheet.max_col,
        hidden_rows=len(sheet.hidden_rows),
        hidden_cols=len(sheet.hidden_cols),
        filtered_rows=len(sheet.filtered_rows),
        merged_ranges=0,
        formula_errors=len(fp.error_cells),
        uncached_formulas=0,
        comments=0,
        regions=regions,
        context_notes=[],
    )


def discover_sheet(sheet: SheetData) -> SheetMap:
    """Segment one :class:`SheetData` into a compact :class:`SheetMap`."""
    if sheet.fast_path is not None:
        return _discover_fast_path_sheet(sheet)

    grid = _GridIndex.build(sheet)
    bounds = grid.tight_bounds(1, 1, sheet.max_row, sheet.max_col) if sheet.max_row and sheet.max_col else None
    regions: list[TableRegion] = []
    if bounds is not None:
        boxes = _split_bands(grid, *bounds)
        boxes = _attach_standalone_banners_and_footnotes(grid, boxes)
        boxes.sort(key=lambda b: (b.r1, b.c1))
        for idx, b in enumerate(boxes, start=1):
            headers = detect_header_rows(grid, b.r1, b.c1, b.r2, b.c2)
            summaries = detect_summary_rows(sheet, b.r1, b.c1, b.r2, b.c2, headers)
            regions.append(
                TableRegion(
                    region_id=f"{sheet.name}!R{idx}",
                    range=range_ref(b.r1, b.c1, b.r2, b.c2),
                    header_rows=headers,
                    title_rows=b.title_rows,
                    summary_rows=summaries,
                    footnote_rows=b.footnote_rows,
                )
            )

    context_notes = _extract_sheet_context_notes(sheet, regions)

    return SheetMap(
        name=sheet.name,
        index=sheet.index,
        state=sheet.state,  # type: ignore[arg-type]
        dimensions=sheet.dimensions,
        max_row=sheet.max_row,
        max_col=sheet.max_col,
        hidden_rows=len(sheet.hidden_rows),
        hidden_cols=len(sheet.hidden_cols),
        filtered_rows=len(sheet.filtered_rows),
        merged_ranges=len(sheet.merged_ranges),
        formula_errors=len(sheet.formula_error_cells),
        uncached_formulas=len(sheet.uncached_formula_cells),
        comments=len(sheet.comments),
        regions=regions,
        context_notes=context_notes,
    )


def _extract_sheet_context_notes(sheet: SheetData, regions: list[TableRegion]) -> list[str]:
    """Collect compact banner, footnote, and tiny note-sheet text lines (max 6 lines)."""
    rows_to_read: list[int] = []
    for reg in regions:
        rows_to_read.extend(reg.title_rows)
        rows_to_read.extend(reg.footnote_rows)
    if sheet.max_row <= 8 and sheet.max_col <= 3:
        rows_to_read.extend(range(1, sheet.max_row + 1))

    seen: set[str] = set()
    notes: list[str] = []
    for r in sorted(set(rows_to_read)):
        parts: list[str] = []
        for c in range(1, min(sheet.max_col, 12) + 1):
            rec = sheet.cell(r, c)
            if rec is None or rec.value in (None, ""):
                continue
            m = sheet.merge_at(r, c)
            if m is not None and (r != m.min_row or c != m.min_col):
                continue
            txt = str(rec.value).strip()
            if txt:
                parts.append(txt)
        if not parts:
            continue
        line = f"r{r}: " + " | ".join(parts)
        if len(line) > 140:
            line = line[:137] + "..."
        if line not in seen:
            seen.add(line)
            notes.append(line)
        if len(notes) >= 6:
            break
    return notes


def find_region_for_cell(regions: list[TableRegion], row: int, col: int) -> str | None:
    """Return ``region_id`` whose bounding range (or title/footnote rows) contains ``(row, col)``."""
    from .coords import parse_range

    for reg in regions:
        r1, c1, r2, c2 = parse_range(reg.range)
        if r1 <= row <= r2 and c1 <= col <= c2:
            return reg.region_id
    return None


def resolve_region(sheet_map: SheetMap, region_id: str) -> TableRegion | None:
    for reg in sheet_map.regions:
        if reg.region_id == region_id:
            return reg
    return None


def row_summary_map(sheet: SheetData) -> dict[int, SummaryLevel]:
    """``row -> 'group' | 'total'`` across all detected regions on ``sheet``."""
    smap = discover_sheet(sheet)
    out: dict[int, SummaryLevel] = {}
    for reg in smap.regions:
        for s in reg.summary_rows:
            out[s.row] = s.level
    return out
