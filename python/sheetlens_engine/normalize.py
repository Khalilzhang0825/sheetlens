"""Core ``normalize_region`` extraction, flattening, hierarchy, transpose, unpivot & DuckDB writer."""

from __future__ import annotations

import csv
import os
import re
import tempfile
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .contracts import (
    GATE_STRUCTURE,
    ColumnProfile,
    ErrorCode,
    GateOverrideRecord,
    GateTrapItem,
    GateVerdict,
    LedgerRef,
    NextAction,
    NormalizeRegionData,
    NormalizeRegionParams,
    SummaryRowRef,
    ToolEnvelope,
    VerificationBasis,
)
from .coords import col_letter, coord, parse_range, range_ref
from .discovery import _GridIndex, detect_header_rows, detect_summary_rows, discover_sheet
from .envelope import envelope
from .errors import EngineError
from .gates import (
    apply_gate_overrides,
    convert_unit_value,
    evaluate_gate_1,
    evaluate_gate_2,
    evaluate_gate_3,
    evaluate_gate_4_block,
    evaluate_gate_5,
    extract_banner_unit,
    infer_and_coerce_column,
    is_horizontal_summary_column,
    scan_formula_fidelity,
)
from .reader import SheetData, WorkbookData
from .session import SessionContext
from .session_db import CanonicalTableRecord, quote_ident
from .traps import ColumnSample, compute_tukey_summary, scan_table_traps

_HEADER_SEP_RE = re.compile(r"[\s\(\)（）\[\]【】/\\,:;：；]+")
_UNIT_PAREN_RE = re.compile(r"[（(]([^()（）]{1,12})[)）]\s*$")
_PREFIX_INDENT_RE = re.compile(r"^((?:\t|　| {2}|-\s+|•\s*)+)(.*)$")
_ROW_PREFIX_STEPS_RE = re.compile(r"(?:\t|　| {2}|-\s+|•\s*)")


def _clean_header_token(value: object) -> str:
    if value is None:
        return ""
    s = unicodedata.normalize("NFKC", str(value)).strip()
    return s


def _extract_declared_unit(raw_header: str) -> str | None:
    m = _UNIT_PAREN_RE.search(raw_header)
    if not m:
        return None
    candidate = m.group(1).strip()
    # Ignore date-cutoffs like "截至6/15" or pure numbers unless unit-like.
    if not candidate or candidate.startswith("截至"):
        return None
    return candidate


def _normalize_col_name(raw_parts: list[str]) -> str:
    joined = "_".join(p for p in raw_parts if p)
    if not joined:
        return ""
    s = unicodedata.normalize("NFKC", joined).strip()
    if s == "%":
        return "pct"
    s = s.replace("%", "pct")
    s = _HEADER_SEP_RE.sub("_", s).strip("_")
    s = re.sub(r"_+", "_", s)
    if s.startswith("__src_"):
        s = "col" + s
    return s


def _cell_display_with_merge(sheet: SheetData, r: int, c: int) -> Any:
    rec = sheet.cell(r, c)
    if rec is not None and rec.value not in (None, ""):
        return rec.value
    m = sheet.merge_at(r, c)
    if m is not None:
        return sheet.value(m.min_row, m.min_col)
    return None


def _resolve_target_region(
    wb: WorkbookData, params: NormalizeRegionParams
) -> tuple[SheetData, int, int, int, int, list[int], list[SummaryRowRef], list[str]]:
    sheet = wb.sheet(params.sheet)
    smap = discover_sheet(sheet)
    reg = None
    if params.region_id:
        for cand in smap.regions:
            if cand.region_id == params.region_id or cand.region_id == f"{sheet.name}!{params.region_id}":
                reg = cand
                break
        if reg is None:
            raise EngineError(
                ErrorCode.REGION_NOT_FOUND,
                f"region_id {params.region_id!r} not found on sheet {sheet.name!r}",
            )

    if params.data_range:
        r1, c1, r2, c2 = parse_range(params.data_range)
    elif reg is not None:
        r1, c1, r2, c2 = parse_range(reg.range)
    else:  # pragma: no cover - prevented by validator
        raise EngineError(ErrorCode.INVALID_PARAMS, "either region_id or data_range is required")

    if r2 > sheet.max_row or c2 > sheet.max_col:
        # Clamp only if sheet has content; if completely beyond bounds fail clearly.
        if sheet.max_row == 0 or r1 > sheet.max_row or c1 > sheet.max_col:
            raise EngineError(
                ErrorCode.INVALID_RANGE,
                f"range {range_ref(r1, c1, r2, c2)} falls outside populated sheet bounds ({sheet.dimensions or 'empty'})",
            )
        r2 = min(r2, sheet.max_row)
        c2 = min(c2, sheet.max_col)

    if reg is None:
        for cand in smap.regions:
            cr1, cc1, cr2, cc2 = parse_range(cand.range)
            if cr1 <= r1 <= cr2 and cc1 <= c1 <= cc2:
                reg = cand
                break

    context_rows = sorted(set((reg.title_rows if reg else []) + (reg.footnote_rows if reg else [])))
    context_texts: list[str] = []
    for cr in context_rows:
        for rec in sheet.iter_row(cr):
            if isinstance(rec.value, str) and rec.value.strip():
                context_texts.append(rec.value.strip())

    if params.header_rows is not None:
        for hr in params.header_rows:
            if hr < 1 or hr > sheet.max_row:
                raise EngineError(ErrorCode.INVALID_RANGE, f"header_row {hr} is outside sheet bounds 1..{sheet.max_row}")
        header_rows = sorted(set(params.header_rows))
    elif reg is not None and not params.data_range:
        header_rows = list(reg.header_rows)
    elif sheet.fast_path is not None:
        header_rows = [r1]
    else:
        grid = _GridIndex.build(sheet)
        header_rows = detect_header_rows(grid, r1, c1, r2, c2)

    if params.summary_row_strategy == "auto":
        if reg is not None and not params.data_range and params.header_rows is None:
            auto_summaries = list(reg.summary_rows)
        elif sheet.fast_path is not None:
            auto_summaries = [s for s in (reg.summary_rows if reg else []) if r1 <= s.row <= r2 and s.row not in header_rows]
        else:
            auto_summaries = detect_summary_rows(sheet, r1, c1, r2, c2, header_rows)
    else:
        auto_summaries = []

    return sheet, r1, c1, r2, c2, header_rows, auto_summaries, context_texts


@dataclass(slots=True)
class _RawColumn:
    name: str
    raw_name: str
    source_col: int | None
    header_cells: list[str]
    declared_unit: str | None
    values: list[Any] = field(default_factory=list)


def _deduplicate_column_names(raw_names: list[str]) -> tuple[list[str], list[str], list[str]]:
    """Return ``(final_names, unnamed_cols, duplicate_cols)``."""
    seen: dict[str, int] = {}
    final: list[str] = []
    unnamed: list[str] = []
    duplicates: list[str] = []
    for idx, name in enumerate(raw_names, start=1):
        if not name:
            u = f"Unnamed_{idx}"
            unnamed.append(u)
            base = u
        else:
            base = name
        count = seen.get(base, 0) + 1
        seen[base] = count
        if count == 1:
            final.append(base)
        else:
            if name:
                duplicates.append(base)
            final.append(f"{base}_{count}")
    return final, unnamed, sorted(set(duplicates))


def _indent_level_and_text(sheet: SheetData, r: int, c: int) -> tuple[int, Any]:
    rec = sheet.cell(r, c)
    if rec is None or rec.value in (None, ""):
        v = _cell_display_with_merge(sheet, r, c)
        return 0, v
    if rec.indent > 0:
        text = rec.value.strip() if isinstance(rec.value, str) else rec.value
        return rec.indent, text
    if isinstance(rec.value, str):
        m = _PREFIX_INDENT_RE.match(rec.value)
        if m and m.group(1):
            depth = len(_ROW_PREFIX_STEPS_RE.findall(m.group(1)))
            return depth, m.group(2).strip()
        return 0, rec.value.strip()
    return 0, rec.value


def _extract_standard_table(
    sheet: SheetData,
    r1: int,
    c1: int,
    r2: int,
    c2: int,
    header_rows: list[int],
    auto_summaries: list[SummaryRowRef],
    params: NormalizeRegionParams,
) -> tuple[
    list[_RawColumn],
    list[int],
    list[int],
    dict[int, list[int]],
    list[SummaryRowRef],
    list[int],
    list[int],
    list[str],
    list[str],
    list[str],
]:
    """Extract standard row-oriented table (multi-level headers, merges, hierarchy)."""
    explicit_exclude = set(params.exclude_rows or [])
    header_set = set(header_rows)
    data_start = max(max(header_rows) + 1, r1) if header_rows else r1

    # 1. Build flattened column headers.
    raw_names: list[str] = []
    raw_header_texts: list[str] = []
    col_header_cells: list[list[str]] = []
    all_header_cells: list[str] = []

    for c in range(c1, c2 + 1):
        parts: list[str] = []
        cells_for_col: list[str] = []
        for hr in header_rows:
            m = sheet.merge_at(hr, c)
            ar, ac = (m.min_row, m.min_col) if m is not None else (hr, c)
            val = sheet.value(ar, ac)
            tok = _clean_header_token(val)
            if tok:
                if not parts or parts[-1] != tok:
                    parts.append(tok)
                ac_ref = coord(ar, ac)
                if ac_ref not in cells_for_col:
                    cells_for_col.append(ac_ref)
                if ac_ref not in all_header_cells:
                    all_header_cells.append(ac_ref)
        raw_text = " / ".join(parts)
        raw_header_texts.append(raw_text)
        raw_names.append(_normalize_col_name(parts))
        col_header_cells.append(cells_for_col)

    final_names, unnamed_cols, duplicate_cols = _deduplicate_column_names(raw_names)

    # 2. Identify excluded rows (explicit, hidden, summary).
    summary_by_row: dict[int, SummaryRowRef] = {s.row: s for s in auto_summaries}
    hidden_in_region = [r for r in range(data_start, r2 + 1) if r not in header_set and sheet.is_row_hidden(r)]
    excluded_hidden_rows = [] if params.include_hidden_rows else list(hidden_in_region)
    excluded_hidden_set = set(excluded_hidden_rows)

    row_header_set = set(params.row_header_cols or [])
    if params.hierarchy_col is not None and not (c1 <= params.hierarchy_col <= c2):
        raise EngineError(
            ErrorCode.INVALID_RANGE,
            f"hierarchy_col={params.hierarchy_col} is outside table columns {c1}..{c2}",
        )

    # Scan candidate data rows (excluding explicit_exclude, hidden, summary) AND keep full row order for Gate #2.
    candidate_rows: list[int] = []
    all_source_rows_in_order: list[int] = []
    excluded_summary_rows: list[SummaryRowRef] = []
    excluded_rows_used: list[int] = []

    for r in range(data_start, r2 + 1):
        if r in header_set:
            continue
        if r in explicit_exclude:
            excluded_rows_used.append(r)
            continue
        if all(_cell_display_with_merge(sheet, r, c) in (None, "") for c in range(c1, c2 + 1)):
            continue
        all_source_rows_in_order.append(r)
        if r in excluded_hidden_set:
            continue
        if r in summary_by_row:
            excluded_summary_rows.append(summary_by_row[r])
            continue
        candidate_rows.append(r)

    # 3. Hierarchy handling (`hierarchy_col`) — detect parent rollup rows & ancestor paths.
    hierarchy_levels: dict[int, tuple[int, Any]] = {}
    hierarchy_summary_children: dict[int, list[int]] = {}
    max_h_level = 0
    parent_ancestors: dict[int, list[Any]] = {}
    if params.hierarchy_col is not None and candidate_rows:
        hc = params.hierarchy_col
        for r in candidate_rows:
            lvl, txt = _indent_level_and_text(sheet, r, hc)
            hierarchy_levels[r] = (lvl, txt)
            if lvl > max_h_level:
                max_h_level = lvl

        if max_h_level > 0:
            stack: dict[int, Any] = {}
            parent_row_stack: dict[int, int] = {}
            kept_after_hierarchy: list[int] = []
            for idx, r in enumerate(candidate_rows):
                lvl, txt = hierarchy_levels[r]
                stack[lvl] = txt
                for deeper in list(stack):
                    if deeper > lvl:
                        del stack[deeper]
                for deeper in list(parent_row_stack):
                    if deeper >= lvl:
                        del parent_row_stack[deeper]

                has_children = idx + 1 < len(candidate_rows) and hierarchy_levels[candidate_rows[idx + 1]][0] > lvl
                if has_children:
                    parent_row_stack[lvl] = r
                    if params.summary_row_strategy == "auto":
                        excluded_summary_rows.append(
                            SummaryRowRef(row=r, level="group", label=str(txt) if txt is not None else None)
                        )
                        hierarchy_summary_children[r] = []
                    continue

                for pr in parent_row_stack.values():
                    if pr in hierarchy_summary_children:
                        hierarchy_summary_children[pr].append(r)
                parent_ancestors[r] = [stack.get(k) for k in range(max_h_level)]
                kept_after_hierarchy.append(r)
            candidate_rows = kept_after_hierarchy

    excluded_summary_rows.sort(key=lambda x: x.row)

    # 4. Extract cell values per column (vertical merges + row_header_cols forward-fill).
    unit_map = params.unit_map or {}
    cols: list[_RawColumn] = []
    for idx, c in enumerate(range(c1, c2 + 1)):
        name = final_names[idx]
        letter = col_letter(c)
        unit = unit_map.get(name) or unit_map.get(letter) or _extract_declared_unit(raw_header_texts[idx])
        cols.append(
            _RawColumn(
                name=name,
                raw_name=raw_header_texts[idx],
                source_col=c,
                header_cells=col_header_cells[idx],
                declared_unit=unit,
            )
        )

    last_row_header_val: dict[int, Any] = {}
    for r in candidate_rows:
        for idx, c in enumerate(range(c1, c2 + 1)):
            if params.hierarchy_col is not None and c == params.hierarchy_col:
                val = hierarchy_levels[r][1]
            else:
                val = _cell_display_with_merge(sheet, r, c)
                if c in row_header_set:
                    if val not in (None, ""):
                        last_row_header_val[c] = val
                    else:
                        val = last_row_header_val.get(c)
            cols[idx].values.append(val)

    # Splice parent hierarchy level columns right before the hierarchy_col.
    if params.hierarchy_col is not None and max_h_level > 0:
        h_idx = params.hierarchy_col - c1
        h_col = cols[h_idx]
        extra_cols: list[_RawColumn] = []
        for lvl in range(max_h_level):
            lname = f"{h_col.name}_level_{lvl}"
            extra_cols.append(
                _RawColumn(
                    name=lname,
                    raw_name=lname,
                    source_col=h_col.source_col,
                    header_cells=list(h_col.header_cells),
                    declared_unit=None,
                    values=[parent_ancestors[r][lvl] for r in candidate_rows],
                )
            )
        cols = cols[:h_idx] + extra_cols + cols[h_idx:]

    return (
        cols,
        candidate_rows,
        all_source_rows_in_order,
        hierarchy_summary_children,
        excluded_summary_rows,
        excluded_hidden_rows,
        excluded_rows_used,
        unnamed_cols,
        duplicate_cols,
        all_header_cells,
    )


def _extract_transposed_table(
    sheet: SheetData,
    r1: int,
    c1: int,
    r2: int,
    c2: int,
    header_rows: list[int],
    params: NormalizeRegionParams,
) -> tuple[
    list[_RawColumn],
    list[int],
    list[str],
    list[SummaryRowRef],
    list[int],
    list[int],
    list[str],
    list[str],
    list[str],
]:
    """Transpose a wide matrix (metrics as rows, periods/entities as columns)."""
    explicit_exclude = set(params.exclude_rows or [])
    row_hdr_cols = sorted(set(params.row_header_cols or [c1]))
    for hc in row_hdr_cols:
        if not (c1 <= hc <= c2):
            raise EngineError(ErrorCode.INVALID_RANGE, f"row_header_col={hc} outside table columns {c1}..{c2}")
    row_hdr_set = set(row_hdr_cols)
    hdr_rows = header_rows or [r1]
    hdr_row_set = set(hdr_rows)

    hidden_in_region = [r for r in range(r1, r2 + 1) if r not in hdr_row_set and sheet.is_row_hidden(r)]
    excluded_hidden = [] if params.include_hidden_rows else list(hidden_in_region)
    excluded_hidden_set = set(excluded_hidden)

    metric_rows: list[int] = []
    excluded_rows_used: list[int] = []
    for r in range(r1, r2 + 1):
        if r in hdr_row_set:
            continue
        if r in explicit_exclude:
            excluded_rows_used.append(r)
            continue
        if r in excluded_hidden_set:
            continue
        if all(_cell_display_with_merge(sheet, r, c) in (None, "") for c in range(c1, c2 + 1)):
            continue
        metric_rows.append(r)

    # First output column holds the original column headers (e.g. "2023", "2024").
    raw_names: list[str] = []
    raw_texts: list[str] = []
    header_cells_per_col: list[list[str]] = []
    all_header_cells: list[str] = []

    key_parts: list[str] = []
    key_cells: list[str] = []
    for hr in hdr_rows:
        for hc in row_hdr_cols:
            tok = _clean_header_token(_cell_display_with_merge(sheet, hr, hc))
            if tok and (not key_parts or key_parts[-1] != tok):
                key_parts.append(tok)
            key_cells.append(coord(hr, hc))
    raw_texts.append(" / ".join(key_parts))
    raw_names.append(_normalize_col_name(key_parts) or "period")
    header_cells_per_col.append(key_cells)
    all_header_cells.extend(key_cells)

    for mr in metric_rows:
        parts = [_clean_header_token(_cell_display_with_merge(sheet, mr, hc)) for hc in row_hdr_cols]
        parts = [p for p in parts if p]
        raw_texts.append(" / ".join(parts))
        raw_names.append(_normalize_col_name(parts))
        cells = [coord(mr, hc) for hc in row_hdr_cols]
        header_cells_per_col.append(cells)
        all_header_cells.extend(cells)

    final_names, unnamed_cols, duplicate_cols = _deduplicate_column_names(raw_names)
    unit_map = params.unit_map or {}
    cols: list[_RawColumn] = []
    for idx, name in enumerate(final_names):
        unit = unit_map.get(name) or _extract_declared_unit(raw_texts[idx])
        cols.append(
            _RawColumn(
                name=name,
                raw_name=raw_texts[idx],
                source_col=None,
                header_cells=header_cells_per_col[idx],
                declared_unit=unit,
            )
        )

    data_cols = [c for c in range(c1, c2 + 1) if c not in row_hdr_set]
    src_rows: list[int] = []
    src_cols: list[str] = []
    anchor_row = hdr_rows[0]

    for dc in data_cols:
        if all(_cell_display_with_merge(sheet, r, dc) in (None, "") for r in (*hdr_rows, *metric_rows)):
            continue
        src_rows.append(anchor_row)
        src_cols.append(col_letter(dc))
        key_tokens = [_clean_header_token(_cell_display_with_merge(sheet, hr, dc)) for hr in hdr_rows]
        cols[0].values.append("_".join(p for p in key_tokens if p) or col_letter(dc))
        for m_idx, mr in enumerate(metric_rows):
            cols[1 + m_idx].values.append(_cell_display_with_merge(sheet, mr, dc))

    return (
        cols,
        src_rows,
        src_cols,
        [],
        excluded_hidden,
        excluded_rows_used,
        unnamed_cols,
        duplicate_cols,
        all_header_cells,
    )


def _apply_unpivot(
    cols: list[_RawColumn],
    src_rows: list[int],
    params: NormalizeRegionParams,
) -> tuple[list[_RawColumn], list[int], list[str]]:
    spec = params.unpivot
    assert spec is not None
    by_name = {c.name: c for c in cols}
    missing = [n for n in (*spec.id_cols, *spec.value_cols) if n not in by_name]
    if missing:
        raise EngineError(
            ErrorCode.INVALID_PARAMS,
            f"unpivot column(s) not found: {missing}; available columns: {[c.name for c in cols]}",
        )
    var_name = _normalize_col_name([spec.var_name]) or spec.var_name
    val_name = _normalize_col_name([spec.val_name]) or spec.val_name
    if var_name in spec.id_cols or val_name in spec.id_cols or var_name == val_name:
        raise EngineError(ErrorCode.INVALID_PARAMS, f"unpivot var_name/val_name conflict with id_cols: {var_name!r}, {val_name!r}")

    out_cols: list[_RawColumn] = [
        _RawColumn(
            name=c.name,
            raw_name=c.raw_name,
            source_col=c.source_col,
            header_cells=list(c.header_cells),
            declared_unit=c.declared_unit,
        )
        for c in (by_name[n] for n in spec.id_cols)
    ]
    var_col = _RawColumn(name=var_name, raw_name=spec.var_name, source_col=None, header_cells=[], declared_unit=None)
    val_col = _RawColumn(name=val_name, raw_name=spec.val_name, source_col=None, header_cells=[], declared_unit=None)
    out_src_rows: list[int] = []
    out_src_cols: list[str] = []

    val_sources = [by_name[n] for n in spec.value_cols]
    for r_idx, src_row in enumerate(src_rows):
        for vc in val_sources:
            for i, id_name in enumerate(spec.id_cols):
                out_cols[i].values.append(by_name[id_name].values[r_idx])
            var_col.values.append(vc.raw_name or vc.name)
            val_col.values.append(vc.values[r_idx])
            out_src_rows.append(src_row)
            out_src_cols.append(col_letter(vc.source_col) if vc.source_col else "")

    out_cols.extend([var_col, val_col])
    return out_cols, out_src_rows, out_src_cols


def _compress_row_ranges(rows: list[int]) -> list[list[int]]:
    if not rows:
        return []
    ordered = sorted(set(rows))
    ranges: list[list[int]] = [[ordered[0], ordered[0]]]
    for r in ordered[1:]:
        if r == ranges[-1][1] + 1:
            ranges[-1][1] = r
        else:
            ranges.append([r, r])
    return ranges


def normalize_region_impl(params: NormalizeRegionParams, ctx: SessionContext) -> ToolEnvelope:
    wb_id = ctx.resolve_workbook_id(params.workbook_id)
    wb = ctx.workbook(wb_id)
    sheet, r1, c1, r2, c2, header_rows, auto_summaries, context_texts = _resolve_target_region(wb, params)
    table_id = params.table_name
    source_range = range_ref(r1, c1, r2, c2)
    explicit_exclude = set(params.exclude_rows or [])

    # 1. Gate #4 Formula Fidelity HARD_BLOCK — checked before any DuckDB mutation.
    g4_scan = scan_formula_fidelity(sheet, r1, c1, r2, c2, excluded_rows=explicit_exclude)
    if g4_scan.blocked:
        items, verdicts = evaluate_gate_4_block(sheet, g4_scan, table_id)
        err_code = ErrorCode.FORMULA_ERROR if g4_scan.formula_errors else ErrorCode.UNCACHED_FORMULA
        bad_cells = [*g4_scan.formula_errors, *g4_scan.uncached_formulas]
        bad_cols = sorted({c.col for c in bad_cells})
        bad_rows = sorted({c.row for c in bad_cells})
        bad_col_letters = [col_letter(c) for c in bad_cols]
        hard_actions: list[NextAction] = []
        if bad_cols and bad_cols[0] > c1:
            clean_prefix_range = range_ref(r1, c1, r2, bad_cols[0] - 1)
            suggested_norm: dict[str, Any] = {
                "sheet": sheet.name,
                "data_range": clean_prefix_range,
                "table_name": params.table_name,
                "header_rows": header_rows,
            }
            if params.hierarchy_col is not None:
                suggested_norm["hierarchy_col"] = params.hierarchy_col
            hard_actions.append(
                NextAction(
                    tool="normalize_region",
                    reason=(
                        f"G4_FORMULA_FIDELITY is a non-overridable HARD_BLOCK (override_gates CANNOT bypass it). "
                        f"Flagged cells are in column(s) {bad_col_letters} (rows {bad_rows}). "
                        f"RECOMMENDED: Normalize clean source columns '{clean_prefix_range}' (do NOT drop valid rows via exclude_rows!) "
                        f"and compute derived ratios in DuckDB SQL; inspect & disclose the broken cells via peek_region."
                    ),
                    suggested_params=suggested_norm,
                )
            )
        hard_actions.append(
            NextAction(
                tool="peek_region",
                reason=(
                    f"Inspect the flagged formula error / uncached cells in column(s) {bad_col_letters} (rows {bad_rows}) "
                    "so you can report exact source formulas and never fabricate values."
                ),
                suggested_params={"sheet": sheet.name, "range": source_range},
            )
        )
        return envelope(
            "hard_blocked",
            {
                "workbook_id": wb_id,
                "table_id": table_id,
                "table_name": params.table_name,
                "sheet": sheet.name,
                "source_range": source_range,
                "query_ready": False,
                "gate_verdicts": [v.model_dump(mode="json") for v in verdicts],
                "formula_errors": [f"{sheet.name}!{c.coord}" for c in g4_scan.formula_errors],
                "uncached_formulas": [f"{sheet.name}!{c.coord}" for c in g4_scan.uncached_formulas],
            },
            error_code=err_code,
            gates_and_traps=items,
            ledger_ref=LedgerRef(table_id=table_id),
            next_actions=hard_actions,
        )

    # Fast-path flat sheet streaming normalization (avoids materializing millions of CellRecords).
    if sheet.fast_path is not None:
        return _normalize_fast_path_region(
            wb_id=wb_id,
            sheet=sheet,
            r1=r1,
            c1=c1,
            r2=r2,
            c2=c2,
            header_rows=header_rows,
            auto_summaries=auto_summaries,
            context_texts=context_texts,
            params=params,
            ctx=ctx,
        )

    # 2. Extract rows & columns (standard or transposed, plus optional unpivot).
    src_cols: list[str] | None = None
    all_source_rows_in_order: list[int] = []
    hierarchy_summary_children: dict[int, list[int]] = {}
    if params.transpose:
        (
            cols,
            src_rows,
            src_cols,
            excluded_summary_rows,
            excluded_hidden_rows,
            excluded_rows_used,
            unnamed_cols,
            duplicate_cols,
            all_header_cells,
        ) = _extract_transposed_table(sheet, r1, c1, r2, c2, header_rows, params)
    else:
        (
            cols,
            src_rows,
            all_source_rows_in_order,
            hierarchy_summary_children,
            excluded_summary_rows,
            excluded_hidden_rows,
            excluded_rows_used,
            unnamed_cols,
            duplicate_cols,
            all_header_cells,
        ) = _extract_standard_table(sheet, r1, c1, r2, c2, header_rows, auto_summaries, params)

    # Snapshot pre-unpivot columns for Gate #2 horizontal-summary & vertical reconciliation.
    pre_unpivot_cols = list(cols)
    pre_unpivot_src_rows = list(src_rows)

    if params.unpivot is not None:
        cols, src_rows, src_cols = _apply_unpivot(cols, src_rows, params)

    row_count = len(src_rows)

    # 3. Unit conversion (unit_map) + Type inference + Gate #4 Date/Long-ID + Tukey 5-number summary.
    unit_map = params.unit_map or {}
    profiles: list[ColumnProfile] = []
    duckdb_columns: list[tuple[str, str]] = []
    coerced_cols: list[list[Any]] = []
    raw_values_per_col: list[list[Any]] = []

    def _build_profiles(target_cols: list[_RawColumn], ref_rows: list[int], check_summary_col: bool) -> tuple[list[ColumnProfile], list[tuple[str, str]], list[list[Any]], list[list[Any]]]:
        profs: list[ColumnProfile] = []
        ddb_cols: list[tuple[str, str]] = []
        coerced_list: list[list[Any]] = []
        raw_list: list[list[Any]] = []
        for col in target_cols:
            raw_vals = list(col.values)
            raw_list.append(raw_vals)
            src_letter = col_letter(col.source_col) if col.source_col else None
            target_unit = unit_map.get(col.name) or (unit_map.get(src_letter) if src_letter else None)
            if target_unit is not None:
                converted_vals = [convert_unit_value(v, target_unit)[0] for v in raw_vals]
                declared_unit = target_unit
            else:
                converted_vals = raw_vals
                declared_unit = col.declared_unit

            inferred, sql_type, coerced = infer_and_coerce_column(col.name, converted_vals)
            null_count = sum(1 for v in coerced if v is None)
            tukey = compute_tukey_summary(coerced) if inferred in ("integer", "float") else None
            is_sum_col = (
                is_horizontal_summary_column(sheet, col.name, col.raw_name, col.source_col, ref_rows)
                if check_summary_col
                else False
            )
            profs.append(
                ColumnProfile(
                    name=col.name,
                    source_column=src_letter,
                    header_cells=col.header_cells,
                    inferred_type=inferred,
                    declared_unit=declared_unit,
                    is_summary_column=is_sum_col,
                    null_count=null_count,
                    numeric_summary=tukey,
                )
            )
            ddb_cols.append((col.name, sql_type))
            coerced_list.append(coerced)
        return profs, ddb_cols, coerced_list, raw_list

    profiles, duckdb_columns, coerced_cols, raw_values_per_col = _build_profiles(
        cols, src_rows, check_summary_col=(not params.transpose and params.unpivot is None)
    )

    # 4. Evaluate Gates #1, #2, #3, #4 (PASS), #5 + Table-level Analytical Traps.
    g1_items, g1_verdicts = evaluate_gate_1(
        sheet,
        table_id,
        unnamed_cols=unnamed_cols,
        duplicate_cols=duplicate_cols,
        row_count=row_count,
        header_cells=all_header_cells,
    )

    if not params.transpose:
        if params.unpivot is not None:
            g2_profiles, _, _, _ = _build_profiles(pre_unpivot_cols, pre_unpivot_src_rows, check_summary_col=True)
            g2_cols = pre_unpivot_cols
        else:
            g2_profiles = profiles
            g2_cols = cols
        verification_basis, rec_checks, g2_items, g2_verdicts = evaluate_gate_2(
            sheet,
            table_id,
            excluded_summary_rows=excluded_summary_rows,
            all_source_rows_in_order=all_source_rows_in_order,
            visible_detail_rows_set=set(pre_unpivot_src_rows),
            hierarchy_summary_children=hierarchy_summary_children,
            profiles=g2_profiles,
            raw_headers=[c.raw_name for c in g2_cols],
            source_cols=[c.source_col for c in g2_cols],
            unit_map=params.unit_map,
        )
    else:
        verification_basis = "no_source_checksum"
        rec_checks = []
        g2_items = []
        g2_verdicts = [
            GateVerdict(gate_id="G2_SUMMARY_RECONCILIATION", verdict="PASS", message="Transposed region (no_source_checksum)")
        ]

    hidden_in_region = sorted(
        r for r in range((max(header_rows) + 1) if header_rows else r1, r2 + 1) if sheet.is_row_hidden(r)
    )
    hidden_row_labels: dict[int, str] = {}
    hidden_numeric_impact: list[dict[str, Any]] = []
    if hidden_in_region and not params.transpose:
        summary_row_set = {s.row for s in excluded_summary_rows}
        detail_rows_all = [r for r in all_source_rows_in_order if r not in summary_row_set]
        detail_rows_vis = [r for r in detail_rows_all if not sheet.is_row_hidden(r)]
        for hr in hidden_in_region[:6]:
            for cc in range(c1, min(c2 + 1, c1 + 4)):
                val = sheet.value(hr, cc)
                if isinstance(val, str) and val.strip():
                    hidden_row_labels[hr] = val.strip()[:40]
                    break
        from .gates import _numeric_cell_in_unit, is_summable_column
        for idx, prof in enumerate(g2_profiles):
            sc = g2_cols[idx].source_col
            if sc is None:
                continue
            if not is_summable_column(sheet, prof, g2_cols[idx].raw_name, sc, detail_rows_all):
                continue
            t_unit = (params.unit_map or {}).get(prof.name) or (params.unit_map or {}).get(col_letter(sc)) or prof.declared_unit
            all_vals = [n for r in detail_rows_all if (n := _numeric_cell_in_unit(sheet.value(r, sc), t_unit)) is not None]
            vis_vals = [n for r in detail_rows_vis if (n := _numeric_cell_in_unit(sheet.value(r, sc), t_unit)) is not None]
            if not all_vals:
                continue
            sum_all = round(float(sum(all_vals)), 6)
            sum_vis = round(float(sum(vis_vals)), 6)
            delta = round(sum_all - sum_vis, 6)
            if abs(delta) > 1e-6:
                hidden_numeric_impact.append({
                    "column": prof.name,
                    "visible_sum": sum_vis,
                    "incl_hidden_sum": sum_all,
                    "hidden_delta": delta,
                })

    g3_items, g3_verdicts = evaluate_gate_3(
        sheet,
        table_id,
        c1=c1,
        c2=c2,
        hidden_rows_in_region=hidden_in_region,
        excluded_hidden_rows=excluded_hidden_rows,
        include_hidden_rows=params.include_hidden_rows,
        hidden_row_labels=hidden_row_labels,
        hidden_numeric_impact=hidden_numeric_impact,
    )
    g4_pass = GateVerdict(
        gate_id="G4_FORMULA_FIDELITY",
        verdict="PASS",
        message="No formula errors or uncached formulas in region; dates and long IDs protected",
    )

    banner_unit = extract_banner_unit(context_texts)
    g5_items, g5_verdicts = evaluate_gate_5(
        sheet,
        table_id,
        source_cols=[c.source_col for c in cols],
        raw_columns_values=raw_values_per_col,
        coerced_profiles=profiles,
        unit_map=params.unit_map,
        banner_unit=banner_unit,
        src_rows=src_rows,
    )

    col_samples = [
        ColumnSample(profile=profiles[i], values=coerced_cols[i], raw_header=cols[i].raw_name)
        for i in range(len(cols))
    ]
    table_traps = scan_table_traps(table_id, col_samples, context_texts=context_texts)

    all_gate_items = [*g1_items, *g2_items, *g3_items, *g5_items]
    all_verdicts = [*g1_verdicts, *g2_verdicts, *g3_verdicts, g4_pass, *g5_verdicts]

    # 5. Resolve Gate Overrides for any SOFT_BLOCK / CLARIFY gates.
    all_gate_items, all_verdicts, applied_overrides, remaining_blocks = apply_gate_overrides(
        table_id, all_gate_items, all_verdicts, params.override_gates
    )
    all_items = [*all_gate_items, *table_traps]

    blocked = bool(remaining_blocks)
    status_label = "soft_blocked" if blocked else ("overridden" if applied_overrides else "query_ready")
    query_ready = not blocked

    # 6. Persist to session DuckDB: materialize physical table ONLY when query_ready.
    db = ctx.db
    if query_ready:
        phys_cols = list(duckdb_columns) + [
            ("__src_workbook", "VARCHAR"),
            ("__src_sheet", "VARCHAR"),
            ("__src_row", "INTEGER"),
        ]
        if src_cols is not None:
            phys_cols.append(("__src_col", "VARCHAR"))
        rows_to_insert: list[list[Any]] = []
        for i in range(row_count):
            row_vals = [coerced_cols[c_i][i] for c_i in range(len(cols))]
            row_vals.extend([wb_id, sheet.name, src_rows[i]])
            if src_cols is not None:
                row_vals.append(src_cols[i])
            rows_to_insert.append(row_vals)
        db.create_table_from_rows(table_id, phys_cols, rows_to_insert)

    version = db.register_canonical_table(
        CanonicalTableRecord(
            table_id=table_id,
            table_name=params.table_name,
            sheet=sheet.name,
            source_range=source_range,
            region_id=params.region_id,
            status=status_label,
            verification_basis=verification_basis,
            row_count=row_count,
            columns=[p.model_dump(mode="json") for p in profiles],
            source_coordinates={
                "__src_workbook": wb_id,
                "__src_sheet": sheet.name,
                "row_ranges": _compress_row_ranges(src_rows),
                "column_map": {p.name: p.source_column for p in profiles if p.source_column},
            },
            excluded_summary_rows=[s.model_dump(mode="json") for s in excluded_summary_rows],
            excluded_hidden_rows=excluded_hidden_rows,
            excluded_rows=excluded_rows_used,
            gate_verdicts=[v.model_dump(mode="json") for v in all_verdicts],
            table_traps=[t.model_dump(mode="json") for t in table_traps],
            gate_overrides=[o.model_dump(mode="json") for o in applied_overrides],
            workbook_id=wb_id,
        )
    )

    data = NormalizeRegionData(
        workbook_id=wb_id,
        table_id=table_id,
        table_name=params.table_name,
        version=version,
        sheet=sheet.name,
        source_range=source_range,
        query_ready=query_ready,
        row_count=row_count,
        columns=profiles,
        excluded_summary_rows=excluded_summary_rows,
        excluded_hidden_rows=excluded_hidden_rows,
        excluded_rows=excluded_rows_used,
        verification_basis=verification_basis,
        reconciliation_checks=rec_checks,
        gate_verdicts=all_verdicts,
        table_traps=table_traps,
        gate_overrides=applied_overrides,
    )

    if blocked:
        block_ids = {b.id for b in remaining_blocks}
        block_actions: list[NextAction] = []
        if "G5_UNIT_SCALE" in block_ids:
            block_actions.append(
                NextAction(
                    tool="request_clarification",
                    reason="Mixed units detected; call request_clarification(ambiguity_type='unit_conflict') if the user's question depends on unit interpretation, then retry normalize_region with unit_map or reasoned override_gates",
                    suggested_params={"ambiguity_type": "unit_conflict"},
                )
            )
        if "G2_SUMMARY_RECONCILIATION" in block_ids:
            block_actions.append(
                NextAction(
                    tool="normalize_region",
                    reason="Reconciliation mismatch detected; if the user already specified detail-recompute or audit-only, retry with reasoned override_gates directly. Only call request_clarification(ambiguity_type='reconciliation_mismatch') if the user's question is ambiguous about which figure to trust.",
                    suggested_params={"sheet": sheet.name, "data_range": source_range, "table_name": params.table_name},
                )
            )
        if not block_actions:
            block_actions.extend([
                NextAction(
                    tool="peek_region",
                    reason="Inspect headers/rows/units/summaries to fix parameters or verify source evidence",
                    suggested_params={"sheet": sheet.name, "range": source_range},
                ),
                NextAction(
                    tool="normalize_region",
                    reason="Retry with corrected unit_map/header_rows/data_range or reasoned override_gates",
                    suggested_params={"sheet": sheet.name, "data_range": source_range, "table_name": params.table_name},
                ),
            ])
        return envelope(
            "soft_blocked",
            data,
            error_code=remaining_blocks[0].id or GATE_STRUCTURE,
            gates_and_traps=all_items,
            ledger_ref=LedgerRef(table_id=table_id),
            next_actions=block_actions,
        )

    return envelope(
        "ok",
        data,
        gates_and_traps=all_items,
        ledger_ref=LedgerRef(table_id=table_id),
    )


def _coerce_fast_path_scalar(val: Any, inferred_type: str, target_unit: str | None) -> Any:
    if target_unit is not None and val not in (None, ""):
        val = convert_unit_value(val, target_unit)[0]
    if val is None or val == "":
        return None
    if inferred_type == "integer":
        if isinstance(val, bool):
            return None
        if isinstance(val, int):
            return val
        if isinstance(val, float) and val.is_integer():
            return int(val)
        try:
            f = float(str(val).replace(",", "").strip())
            return int(f) if f.is_integer() else None
        except ValueError:
            return None
    if inferred_type == "float":
        if isinstance(val, bool):
            return None
        if isinstance(val, (int, float)):
            return float(val)
        try:
            return float(str(val).replace(",", "").strip())
        except ValueError:
            return None
    if inferred_type == "boolean":
        if isinstance(val, bool):
            return val
        s = str(val).strip().lower()
        if s == "true":
            return True
        if s == "false":
            return False
        return None
    if inferred_type in ("date", "datetime"):
        from .gates import parse_date_value

        parsed = parse_date_value(val)
        if parsed is None:
            return None
        if inferred_type == "date":
            return parsed.date().isoformat() if hasattr(parsed, "date") and hasattr(parsed, "hour") else parsed.isoformat()
        return parsed.isoformat()
    # id_code / string / empty
    if isinstance(val, float) and val.is_integer():
        return str(int(val))
    return str(val)


def _normalize_fast_path_region(
    *,
    wb_id: str,
    sheet: SheetData,
    r1: int,
    c1: int,
    r2: int,
    c2: int,
    header_rows: list[int],
    auto_summaries: list[SummaryRowRef],
    context_texts: list[str],
    params: NormalizeRegionParams,
    ctx: SessionContext,
) -> ToolEnvelope:
    fp = sheet.fast_path
    assert fp is not None
    table_id = params.table_name
    source_range = range_ref(r1, c1, r2, c2)
    num_cols = c2 - c1 + 1
    header_set = set(header_rows)
    data_start = max(max(header_rows) + 1, r1) if header_rows else r1

    # 1. Read header rows via DuckDB.
    header_grid: dict[tuple[int, int], Any] = {}
    if header_rows:
        hdr_pages, _ = fp.fetch_page(min(header_rows), max(header_rows), min_col=c1, max_col=c2)
        for hr_num, recs in hdr_pages:
            for rec in recs:
                header_grid[(hr_num, rec.col)] = rec.value

    raw_names: list[str] = []
    raw_header_texts: list[str] = []
    col_header_cells: list[list[str]] = []
    all_header_cells: list[str] = []
    for c in range(c1, c2 + 1):
        parts: list[str] = []
        cells_for_col: list[str] = []
        for hr in header_rows:
            tok = _clean_header_token(header_grid.get((hr, c)))
            if tok:
                if not parts or parts[-1] != tok:
                    parts.append(tok)
                ref = coord(hr, c)
                cells_for_col.append(ref)
                all_header_cells.append(ref)
        raw_header_texts.append(" / ".join(parts))
        raw_names.append(_normalize_col_name(parts))
        col_header_cells.append(cells_for_col)

    final_names, unnamed_cols, duplicate_cols = _deduplicate_column_names(raw_names)

    # 2. Exclusions (explicit, hidden, summary).
    explicit_exclude = sorted(r for r in set(params.exclude_rows or []) if data_start <= r <= r2 and r not in header_set)
    hidden_in_region = sorted(r for r in sheet.hidden_rows if data_start <= r <= r2 and r not in header_set)
    excluded_hidden_rows = [] if params.include_hidden_rows else list(hidden_in_region)
    excluded_summary_rows = [
        s for s in auto_summaries if data_start <= s.row <= r2 and s.row not in header_set and s.row not in explicit_exclude
    ]
    exclude_set = set(explicit_exclude) | set(excluded_hidden_rows) | {s.row for s in excluded_summary_rows} | header_set

    # 3. Sample up to 2,000 rows from DuckDB for type inference, unit scale, Tukey summary & traps.
    sample_pages, _ = fp.fetch_page(
        data_start, r2, min_col=c1, max_col=c2, limit=2000, exclude_rows=exclude_set
    )
    sample_src_rows: list[int] = []
    sample_cols_raw: list[list[Any]] = [[] for _ in range(num_cols)]
    for rnum, recs in sample_pages:
        by_col = {rec.col: rec.value for rec in recs}
        if not any(by_col.get(c) not in (None, "") for c in range(c1, c2 + 1)):
            continue
        sample_src_rows.append(rnum)
        for idx, c in enumerate(range(c1, c2 + 1)):
            sample_cols_raw[idx].append(by_col.get(c))

    unit_map = params.unit_map or {}
    profiles: list[ColumnProfile] = []
    duckdb_columns: list[tuple[str, str]] = []
    col_inferred_types: list[str] = []
    col_target_units: list[str | None] = []
    coerced_samples: list[list[Any]] = []

    for idx in range(num_cols):
        src_col = c1 + idx
        src_letter = col_letter(src_col)
        col_name = final_names[idx]
        raw_vals = sample_cols_raw[idx]
        target_unit = unit_map.get(col_name) or unit_map.get(src_letter)
        col_target_units.append(target_unit)
        if target_unit is not None:
            converted = [convert_unit_value(v, target_unit)[0] for v in raw_vals]
            declared_unit = target_unit
        else:
            converted = raw_vals
            declared_unit = _extract_declared_unit(raw_header_texts[idx])
        inferred, sql_type, coerced = infer_and_coerce_column(col_name, converted)
        col_inferred_types.append(inferred)
        coerced_samples.append(coerced)
        tukey = compute_tukey_summary(coerced) if inferred in ("integer", "float") else None
        profiles.append(
            ColumnProfile(
                name=col_name,
                source_column=src_letter,
                header_cells=col_header_cells[idx],
                inferred_type=inferred,
                declared_unit=declared_unit,
                is_summary_column=False,
                null_count=sum(1 for v in coerced if v is None),
                numeric_summary=tukey,
            )
        )
        duckdb_columns.append((col_name, sql_type))

    # Approximate row count prior to materialization (exact count computed when writing physical table).
    est_row_count = max(0, (r2 - data_start + 1) - sum(1 for r in exclude_set if data_start <= r <= r2))

    # 4. Gates G1-G5 + Table Traps.
    g1_items, g1_verdicts = evaluate_gate_1(
        sheet,
        table_id,
        unnamed_cols=unnamed_cols,
        duplicate_cols=duplicate_cols,
        row_count=est_row_count,
        header_cells=all_header_cells,
    )
    verification_basis: VerificationBasis = "no_source_checksum"
    g2_verdicts = [
        GateVerdict(
            gate_id="G2_SUMMARY_RECONCILIATION",
            verdict="PASS",
            message="Fast-path flat table (no_source_checksum)" if not excluded_summary_rows else f"Excluded {len(excluded_summary_rows)} trailing summary row(s)",
        )
    ]
    g3_items, g3_verdicts = evaluate_gate_3(
        sheet,
        table_id,
        c1=c1,
        c2=c2,
        hidden_rows_in_region=hidden_in_region,
        excluded_hidden_rows=excluded_hidden_rows,
        include_hidden_rows=params.include_hidden_rows,
    )
    g4_pass = GateVerdict(
        gate_id="G4_FORMULA_FIDELITY",
        verdict="PASS",
        message="Fast-path verified: zero formula error tokens and zero uncached formulas in region",
    )
    banner_unit = extract_banner_unit(context_texts)
    g5_items, g5_verdicts = evaluate_gate_5(
        sheet,
        table_id,
        source_cols=[c1 + i for i in range(num_cols)],
        raw_columns_values=sample_cols_raw,
        coerced_profiles=profiles,
        unit_map=params.unit_map,
        banner_unit=banner_unit,
        src_rows=sample_src_rows,
    )
    col_samples = [
        ColumnSample(profile=profiles[i], values=coerced_samples[i], raw_header=raw_header_texts[i])
        for i in range(num_cols)
    ]
    table_traps = scan_table_traps(table_id, col_samples, context_texts=context_texts)

    all_gate_items = [*g1_items, *g3_items, *g5_items]
    all_verdicts = [*g1_verdicts, *g2_verdicts, *g3_verdicts, g4_pass, *g5_verdicts]
    all_gate_items, all_verdicts, applied_overrides, remaining_blocks = apply_gate_overrides(
        table_id, all_gate_items, all_verdicts, params.override_gates
    )
    all_items = [*all_gate_items, *table_traps]

    blocked = bool(remaining_blocks)
    status_label = "soft_blocked" if blocked else ("overridden" if applied_overrides else "query_ready")
    query_ready = not blocked

    # 5. Materialize physical DuckDB table in 5,000-row batches (strict O(batch) memory).
    db = ctx.db
    actual_row_count = est_row_count
    row_ranges: list[list[int]] = []
    if query_ready:
        phys_cols = list(duckdb_columns) + [
            ("__src_workbook", "VARCHAR"),
            ("__src_sheet", "VARCHAR"),
            ("__src_row", "INTEGER"),
        ]
        cols_ddl = ", ".join(f"{quote_ident(n)} {t}" for n, t in phys_cols)
        cols_csv_spec = ", ".join(f"'{n.replace(chr(39), chr(39)*2)}': '{t}'" for n, t in phys_cols)
        db.execute(f"CREATE OR REPLACE TABLE {quote_ident(table_id)} ({cols_ddl})")

        actual_row_count = 0
        range_start: int | None = None
        range_prev: int | None = None

        for batch in fp.iter_batches(data_start, r2, min_col=c1, max_col=c2, exclude_rows=exclude_set):
            out_rows: list[list[Any]] = []
            for rnum, raw_vals in batch:
                if not any(v is not None and v != "" for v in raw_vals):
                    continue
                coerced_row = [
                    _coerce_fast_path_scalar(raw_vals[i], col_inferred_types[i], col_target_units[i])
                    for i in range(num_cols)
                ]
                out_rows.append([*coerced_row, wb_id, sheet.name, rnum])
                actual_row_count += 1
                if range_start is None:
                    range_start = rnum
                    range_prev = rnum
                elif range_prev is not None and rnum == range_prev + 1:
                    range_prev = rnum
                else:
                    assert range_prev is not None
                    row_ranges.append([range_start, range_prev])
                    range_start = rnum
                    range_prev = rnum

            if out_rows:
                fd, tmp_name = tempfile.mkstemp(prefix="sl_norm_batch_", suffix=".csv")
                os.close(fd)
                tmp_path = Path(tmp_name)
                try:
                    with tmp_path.open("w", encoding="utf-8", newline="") as fh:
                        writer = csv.writer(fh)
                        for r in out_rows:
                            writer.writerow(["" if v is None else v for v in r])
                    db.execute(
                        f"INSERT INTO {quote_ident(table_id)} "
                        f"SELECT * FROM read_csv(?, header=false, columns={{{cols_csv_spec}}}, nullstr='', strict_mode=false)",
                        [str(tmp_path)],
                    )
                finally:
                    if tmp_path.exists():
                        tmp_path.unlink()

        if range_start is not None and range_prev is not None:
            row_ranges.append([range_start, range_prev])
    else:
        if data_start <= r2:
            row_ranges = [[data_start, r2]]

    version = db.register_canonical_table(
        CanonicalTableRecord(
            table_id=table_id,
            table_name=params.table_name,
            sheet=sheet.name,
            source_range=source_range,
            region_id=params.region_id,
            status=status_label,
            verification_basis=verification_basis,
            row_count=actual_row_count,
            columns=[p.model_dump(mode="json") for p in profiles],
            source_coordinates={
                "__src_workbook": wb_id,
                "__src_sheet": sheet.name,
                "row_ranges": row_ranges,
                "column_map": {p.name: p.source_column for p in profiles if p.source_column},
            },
            excluded_summary_rows=[s.model_dump(mode="json") for s in excluded_summary_rows],
            excluded_hidden_rows=excluded_hidden_rows,
            excluded_rows=explicit_exclude,
            gate_verdicts=[v.model_dump(mode="json") for v in all_verdicts],
            table_traps=[t.model_dump(mode="json") for t in table_traps],
            gate_overrides=[o.model_dump(mode="json") for o in applied_overrides],
            workbook_id=wb_id,
        )
    )

    data = NormalizeRegionData(
        workbook_id=wb_id,
        table_id=table_id,
        table_name=params.table_name,
        version=version,
        sheet=sheet.name,
        source_range=source_range,
        query_ready=query_ready,
        row_count=actual_row_count,
        columns=profiles,
        excluded_summary_rows=excluded_summary_rows,
        excluded_hidden_rows=excluded_hidden_rows,
        excluded_rows=explicit_exclude,
        verification_basis=verification_basis,
        reconciliation_checks=[],
        gate_verdicts=all_verdicts,
        table_traps=table_traps,
        gate_overrides=applied_overrides,
    )

    if blocked:
        return envelope(
            "soft_blocked",
            data,
            error_code=remaining_blocks[0].id or GATE_STRUCTURE,
            gates_and_traps=all_items,
            ledger_ref=LedgerRef(table_id=table_id),
        )

    return envelope(
        "ok",
        data,
        gates_and_traps=all_items,
        ledger_ref=LedgerRef(table_id=table_id),
    )
