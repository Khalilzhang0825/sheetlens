"""Business-grade ``Workbook Diff`` engine for SheetLens Derived Workbooks.

Produces both structural deltas (added/removed/modified sheets, row/column
deltas, capped cell-level samples) and business-grade summaries (grouped Excel
formula patterns like ``SUMIFS × 24`` / ``XLOOKUP × 18``, source-caliber vs
Derived Workbook headline total comparisons, and optional attached 4-bucket
``Reconciliation Summary``).
"""

from __future__ import annotations

import csv
import datetime as dt
import decimal
import json
import math
import re
from collections import defaultdict
from pathlib import Path
from typing import Any

import openpyxl
from openpyxl.utils import get_column_letter

from .contracts import (
    CaliberComparison,
    ChangedCellSample,
    ErrorCode,
    FormulaTemplateGroup,
    JsonScalar,
    PostWriteGateResult,
    ReconciliationSummaryData,
    SheetDimensionDelta,
    TransformExpectedCheck,
    WorkbookDiffStub,
    WorkbookEntryInfo,
)
from .errors import EngineError
from .reconciliation import reconcile_canonical_tables
from .session import SessionContext

__all__ = [
    "build_workbook_diff",
    "classify_formula_pattern",
    "diff_sidecar_path",
    "load_workbook_diff_sidecar",
    "reconcile_canonical_tables",
    "resolve_deliverable_for_diff",
    "save_workbook_diff_sidecar",
]

DEFAULT_MAX_CELL_SAMPLES = 50
_MAX_FORMULA_SAMPLE_CELLS = 5

_TOP_FUNC_RE = re.compile(r"^[=+\s@]*(?:_[a-zA-Z0-9]+\.)*([A-Za-z][A-Za-z0-9_.]+)\s*\(")
_XL_PREFIX_RE = re.compile(r"(?:_xlfn|_xlws|_xlpm)\.", re.IGNORECASE)
_REL_ROW_REF_RE = re.compile(r"(?<![A-Za-z0-9_$])(\$?[A-Za-z]{1,3})(\d+)\b")
_CHECKSUM_MSG_NAME_RE = re.compile(r"(?:Checksum|Expected check)\s+'([^']+)'")


def _to_json_scalar(val: Any) -> JsonScalar:
    if val is None or isinstance(val, (bool, int, str)):
        return val
    if isinstance(val, float):
        if math.isnan(val) or math.isinf(val):
            return str(val)
        return val
    if isinstance(val, decimal.Decimal):
        return float(val)
    if isinstance(val, (dt.datetime, dt.date, dt.time)):
        return val.isoformat()
    return str(val)


def _values_equal(a: Any, b: Any) -> bool:
    if a is None and b is None:
        return True
    if a is None or b is None:
        return False
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    if isinstance(a, (int, float, decimal.Decimal)) and isinstance(b, (int, float, decimal.Decimal)):
        fa, fb = float(a), float(b)
        if math.isnan(fa) and math.isnan(fb):
            return True
        return abs(fa - fb) <= 1e-9
    return _to_json_scalar(a) == _to_json_scalar(b)


def classify_formula_pattern(formula: str) -> tuple[str, str]:
    """Return ``(pattern_name, normalized_template)`` for an Excel formula string."""
    cleaned = _XL_PREFIX_RE.sub("", formula.strip())
    m = _TOP_FUNC_RE.match(cleaned)
    if m:
        raw_fn = m.group(1)
        # Strip any residual dotted prefix (e.g. _xlfn.STDEV.S -> STDEV.S)
        pattern = raw_fn.upper()
    else:
        pattern = "ARITHMETIC"

    # Normalize relative row numbers (e.g. A2 -> A{r}) while preserving absolute $2 refs
    template = _REL_ROW_REF_RE.sub(lambda mm: f"{mm.group(1)}{{r}}", cleaned)
    return pattern, template


def _read_xlsx_snapshot(
    xlsx_path: Path,
) -> tuple[
    list[str],
    dict[str, tuple[int, int]],
    dict[str, dict[str, Any]],
    dict[str, dict[str, Any]],
    dict[str, dict[str, str]],
]:
    """Read sheet order, (max_row, max_col), raw cells, cached value cells, and formulas."""
    wb_f = openpyxl.load_workbook(xlsx_path, read_only=True, data_only=False)
    wb_v = openpyxl.load_workbook(xlsx_path, read_only=True, data_only=True)
    try:
        sheet_names = list(wb_f.sheetnames)
        dims: dict[str, tuple[int, int]] = {}
        raw_cells: dict[str, dict[str, Any]] = {}
        val_cells: dict[str, dict[str, Any]] = {}
        formulas: dict[str, dict[str, str]] = {}

        for name in sheet_names:
            ws_f = wb_f[name]
            ws_v = wb_v[name]
            max_r = 0
            max_c = 0
            s_raw: dict[str, Any] = {}
            s_val: dict[str, Any] = {}
            s_form: dict[str, str] = {}

            for r_idx, row in enumerate(ws_f.iter_rows(values_only=True), start=1):
                for c_idx, cell_val in enumerate(row, start=1):
                    if cell_val is None:
                        continue
                    if r_idx > max_r:
                        max_r = r_idx
                    if c_idx > max_c:
                        max_c = c_idx
                    coord = f"{get_column_letter(c_idx)}{r_idx}"
                    s_raw[coord] = cell_val
                    if isinstance(cell_val, str) and cell_val.startswith("="):
                        s_form[coord] = cell_val

            for r_idx, row in enumerate(ws_v.iter_rows(values_only=True), start=1):
                for c_idx, cell_val in enumerate(row, start=1):
                    if cell_val is None:
                        continue
                    coord = f"{get_column_letter(c_idx)}{r_idx}"
                    s_val[coord] = cell_val

            dims[name] = (max_r, max_c)
            raw_cells[name] = s_raw
            val_cells[name] = s_val
            formulas[name] = s_form

        return sheet_names, dims, raw_cells, val_cells, formulas
    finally:
        wb_f.close()
        wb_v.close()


def _read_csv_snapshot(
    csv_path: Path,
    sheet_name: str,
) -> tuple[list[str], dict[str, tuple[int, int]], dict[str, dict[str, Any]]]:
    s_raw: dict[str, Any] = {}
    max_r = 0
    max_c = 0
    with csv_path.open("r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.reader(fh)
        for r_idx, row in enumerate(reader, start=1):
            if r_idx > 20_000:
                break
            for c_idx, val in enumerate(row, start=1):
                if val == "":
                    continue
                if r_idx > max_r:
                    max_r = r_idx
                if c_idx > max_c:
                    max_c = c_idx
                s_raw[f"{get_column_letter(c_idx)}{r_idx}"] = val
    return [sheet_name], {sheet_name: (max_r, max_c)}, {sheet_name: s_raw}


def _coord_sort_key(coord: str) -> tuple[int, int]:
    m = re.match(r"^([A-Za-z]+)(\d+)$", coord)
    if not m:
        return (0, 0)
    col_str, row_str = m.group(1), m.group(2)
    col_num = 0
    for ch in col_str.upper():
        col_num = col_num * 26 + (ord(ch) - ord("A") + 1)
    return (int(row_str), col_num)


def _extract_caliber_comparisons(
    *,
    gate_result: PostWriteGateResult | None,
    expected_checks: list[TransformExpectedCheck] | None,
    derived_sheets: list[str],
    derived_vals: dict[str, dict[str, Any]],
    derived_raw: dict[str, dict[str, Any]],
    ctx: SessionContext | None,
) -> list[CaliberComparison]:
    comparisons: list[CaliberComparison] = []
    seen_labels: set[str] = set()

    # 1. Explicit expected_checks / CHECK_EXPECTED_CHECKSUMS outcomes
    check_by_cell: dict[str, TransformExpectedCheck] = {}
    for chk in expected_checks or []:
        check_by_cell[f"{chk.sheet}!{chk.cell}"] = chk

    if gate_result is not None:
        for item in gate_result.checks:
            if item.check_id != "CHECK_EXPECTED_CHECKSUMS":
                continue
            cell_ref = item.cells[0] if item.cells else None
            chk = check_by_cell.get(cell_ref or "")
            m_name = _CHECKSUM_MSG_NAME_RE.search(item.message)
            label = (chk.name if chk else None) or (m_name.group(1) if m_name else cell_ref or "checksum")
            if label in seen_labels:
                continue
            exp_v = item.details.get("expected")
            act_v = item.details.get("actual")
            tol = float(item.details.get("tolerance") or (chk.tolerance if chk else 1e-2))
            src_num = float(exp_v) if isinstance(exp_v, (int, float)) and not isinstance(exp_v, bool) else None
            der_num = float(act_v) if isinstance(act_v, (int, float)) and not isinstance(act_v, bool) else None
            delta = round(der_num - src_num, 6) if (src_num is not None and der_num is not None) else None
            matched = item.status == "PASS"
            seen_labels.add(label)
            comparisons.append(
                CaliberComparison(
                    label=label,
                    source_value=src_num,
                    derived_value=der_num,
                    delta=delta,
                    matched=matched,
                    source_ref=(chk.sql if chk and chk.sql else "expected_check"),
                    derived_ref=cell_ref,
                    tolerance=tol,
                )
            )

    # 2. Automatic headline numeric column comparison against active DuckDB Canonical Tables
    # when no explicit expected_checks were provided.
    if not comparisons and ctx is not None and ctx.db_attached:
        active_tables = [
            t for t in ctx.db.list_canonical_tables(active_only=True) if t.status in ("query_ready", "overridden")
        ]
        # Aggregate source numeric column totals across active tables by normalized column name
        src_col_totals: dict[str, tuple[float, list[str]]] = {}
        for tbl in active_tables:
            if not ctx.db.table_exists(tbl.table_id):
                continue
            for col in tbl.columns:
                col_name = str(col.get("name") or "")
                inferred = str(col.get("inferred_type") or "")
                if not col_name or inferred not in ("integer", "float"):
                    continue
                try:
                    rows = ctx.db.fetchall(f'SELECT SUM("{col_name.replace(chr(34), chr(34) * 2)}") FROM "{tbl.table_id}"')
                    val = rows[0][0] if rows and rows[0] else None
                except Exception:
                    val = None
                if isinstance(val, (int, float, decimal.Decimal)) and not isinstance(val, bool):
                    norm = col_name.strip().lower()
                    prev_total, prev_refs = src_col_totals.get(norm, (0.0, []))
                    src_col_totals[norm] = (prev_total + float(val), [*prev_refs, f"{tbl.table_id}.{col_name}"])

        if src_col_totals:
            # Scan derived sheets for matching column headers in row 1
            for sheet in derived_sheets:
                s_raw = derived_raw.get(sheet, {})
                s_val = derived_vals.get(sheet, {})
                header_cols: dict[str, str] = {}
                for coord, raw_v in s_raw.items():
                    m = re.match(r"^([A-Za-z]+)1$", coord)
                    if m and isinstance(raw_v, str):
                        header_cols[raw_v.strip().lower()] = m.group(1)
                for norm_col, (src_sum, src_refs) in src_col_totals.items():
                    col_letter = header_cols.get(norm_col)
                    if not col_letter:
                        continue
                    label = f"{sheet}.{norm_col}_total"
                    if label in seen_labels:
                        continue
                    # Sum non-summary numeric values in rows >= 2
                    col_sum = 0.0
                    found_any = False
                    for coord, v in s_val.items():
                        m = re.match(rf"^{col_letter}(\d+)$", coord)
                        if not m:
                            continue
                        row_i = int(m.group(1))
                        if row_i < 2:
                            continue
                        # Skip rows labeled Total/Grand Total/合计/总计 in column A
                        a_label = str(s_raw.get(f"A{row_i}") or "").strip().lower()
                        if any(tok in a_label for tok in ("total", "subtotal", "合计", "总计", "小计", "checksum")):
                            continue
                        if isinstance(v, (int, float, decimal.Decimal)) and not isinstance(v, bool):
                            col_sum += float(v)
                            found_any = True
                    if found_any:
                        delta = round(col_sum - src_sum, 6)
                        seen_labels.add(label)
                        comparisons.append(
                            CaliberComparison(
                                label=label,
                                source_value=round(src_sum, 6),
                                derived_value=round(col_sum, 6),
                                delta=delta,
                                matched=abs(delta) <= 1e-2,
                                source_ref=" + ".join(src_refs),
                                derived_ref=f"{sheet}!{col_letter}:{col_letter}",
                                tolerance=1e-2,
                            )
                        )

    return comparisons


def build_workbook_diff(
    output_path: Path,
    base_entry: WorkbookEntryInfo | None = None,
    source_workbook_ids: list[str] | None = None,
    formula_cells_count: int | None = None,
    *,
    ctx: SessionContext | None = None,
    gate_result: PostWriteGateResult | None = None,
    expected_checks: list[TransformExpectedCheck] | None = None,
    reconciliation_summary: ReconciliationSummaryData | None = None,
    max_cell_samples: int = DEFAULT_MAX_CELL_SAMPLES,
) -> WorkbookDiffStub:
    """Compute a complete business-grade ``Workbook Diff`` for ``output_path``."""
    out_sheets, out_dims, out_raw, out_vals, out_forms = _read_xlsx_snapshot(output_path)

    base_sheets: list[str] = []
    base_dims: dict[str, tuple[int, int]] = {}
    base_raw: dict[str, dict[str, Any]] = {}
    if base_entry is not None:
        base_path = Path(base_entry.path)
        if base_path.exists():
            if base_entry.format == "xlsx":
                base_sheets, base_dims, base_raw, _, _ = _read_xlsx_snapshot(base_path)
            else:
                default_sheet = base_entry.sheet_names[0] if base_entry.sheet_names else base_path.stem
                base_sheets, base_dims, base_raw = _read_csv_snapshot(base_path, default_sheet)
        else:
            base_sheets = list(base_entry.sheet_names)
            for s in base_sheets:
                base_dims[s] = (
                    int(base_entry.row_counts.get(s, 0)),
                    int(base_entry.col_counts.get(s, 0)),
                )

    base_set = set(base_sheets)
    out_set = set(out_sheets)
    added_sheets = [s for s in out_sheets if s not in base_set]
    removed_sheets = [s for s in base_sheets if s not in out_set]
    retained_sheets = [s for s in out_sheets if s in base_set]

    # Row & column deltas across all sheets (base + derived)
    all_sheets_ordered = list(dict.fromkeys([*out_sheets, *base_sheets]))
    row_deltas: dict[str, SheetDimensionDelta] = {}
    col_deltas: dict[str, SheetDimensionDelta] = {}
    output_sheet_rows: dict[str, int] = {}

    for s in all_sheets_ordered:
        br, bc = base_dims.get(s, (0, 0))
        ar, ac = out_dims.get(s, (0, 0))
        row_deltas[s] = SheetDimensionDelta(before=br, after=ar, delta=ar - br)
        col_deltas[s] = SheetDimensionDelta(before=bc, after=ac, delta=ac - bc)
        if s in out_set:
            output_sheet_rows[s] = ar

    # Formula template grouping across all sheets in the Derived Workbook
    pattern_counts: dict[str, int] = defaultdict(int)
    pattern_samples: dict[str, list[str]] = defaultdict(list)
    pattern_first_formula: dict[str, str] = {}
    pattern_first_template: dict[str, str] = {}
    total_formulas = 0

    for s in out_sheets:
        s_forms = out_forms.get(s, {})
        for coord in sorted(s_forms, key=_coord_sort_key):
            formula = s_forms[coord]
            total_formulas += 1
            pattern, template = classify_formula_pattern(formula)
            pattern_counts[pattern] += 1
            if pattern not in pattern_first_formula:
                pattern_first_formula[pattern] = formula
                pattern_first_template[pattern] = template
            if len(pattern_samples[pattern]) < _MAX_FORMULA_SAMPLE_CELLS:
                pattern_samples[pattern].append(f"{s}!{coord}")

    formula_template_groups = [
        FormulaTemplateGroup(
            pattern=pat,
            label=f"{pat} × {cnt}",
            count=cnt,
            template=pattern_first_template[pat],
            sample_formula=pattern_first_formula[pat],
            sample_cells=pattern_samples[pat],
        )
        for pat, cnt in sorted(pattern_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]

    # Cell-level change detection & modified_sheets
    modified_sheets: list[str] = []
    changed_samples: list[ChangedCellSample] = []
    changed_total = 0

    for s in retained_sheets:
        b_cells = base_raw.get(s, {})
        a_cells = out_raw.get(s, {})
        a_forms = out_forms.get(s, {})
        all_coords = sorted(set(b_cells) | set(a_cells), key=_coord_sort_key)
        sheet_changed = False
        for coord in all_coords:
            in_b = coord in b_cells
            in_a = coord in a_cells
            b_val = b_cells.get(coord)
            a_val = a_cells.get(coord)
            if in_b and in_a and _values_equal(b_val, a_val):
                continue
            sheet_changed = True
            changed_total += 1
            if len(changed_samples) < max_cell_samples:
                change_type: Any = "modified" if (in_b and in_a) else ("added" if in_a else "removed")
                changed_samples.append(
                    ChangedCellSample(
                        sheet=s,
                        cell=coord,
                        change_type=change_type,
                        before=_to_json_scalar(b_val),
                        after=_to_json_scalar(a_val),
                        formula=a_forms.get(coord),
                    )
                )
        if sheet_changed or row_deltas[s].delta != 0 or col_deltas[s].delta != 0:
            modified_sheets.append(s)

    # Also sample cells from added sheets so newly built workbooks have rich cell samples
    for s in added_sheets:
        a_cells = out_raw.get(s, {})
        a_forms = out_forms.get(s, {})
        coords = sorted(a_cells, key=_coord_sort_key)
        changed_total += len(coords)
        if len(changed_samples) < max_cell_samples:
            # Prioritize formula cells first, then regular cells
            prioritized = [c for c in coords if c in a_forms] + [c for c in coords if c not in a_forms]
            for coord in prioritized:
                if len(changed_samples) >= max_cell_samples:
                    break
                changed_samples.append(
                    ChangedCellSample(
                        sheet=s,
                        cell=coord,
                        change_type="added",
                        before=None,
                        after=_to_json_scalar(a_cells.get(coord)),
                        formula=a_forms.get(coord),
                    )
                )

    caliber_comparisons = _extract_caliber_comparisons(
        gate_result=gate_result,
        expected_checks=expected_checks,
        derived_sheets=out_sheets,
        derived_vals=out_vals,
        derived_raw=out_raw,
        ctx=ctx,
    )

    effective_formula_count = total_formulas if formula_cells_count is None else max(total_formulas, formula_cells_count)
    formula_desc = ", ".join(g.label for g in formula_template_groups[:4]) or "none"
    caliber_desc = ""
    if caliber_comparisons:
        matched_cnt = sum(1 for c in caliber_comparisons if c.matched)
        caliber_desc = f"; calibers={matched_cnt}/{len(caliber_comparisons)} matched"

    summary = (
        f"Derived Workbook has {len(out_sheets)} sheet(s) "
        f"(added={added_sheets}, modified={modified_sheets}, removed={removed_sheets}); "
        f"{changed_total} changed/added cell(s); "
        f"{effective_formula_count} formula cell(s) [{formula_desc}]{caliber_desc}."
    )

    return WorkbookDiffStub(
        status="computed",
        base_workbook_id=base_entry.workbook_id if base_entry is not None else None,
        source_workbook_ids=list(source_workbook_ids or []),
        sheets_added=added_sheets,
        sheets_removed=removed_sheets,
        sheets_retained=retained_sheets,
        added_sheets=added_sheets,
        removed_sheets=removed_sheets,
        modified_sheets=modified_sheets,
        output_sheet_rows=output_sheet_rows,
        row_deltas=row_deltas,
        col_deltas=col_deltas,
        formula_cells_count=effective_formula_count,
        formula_template_groups=formula_template_groups,
        changed_cell_samples=changed_samples,
        changed_cells_total=changed_total,
        changed_cells_truncated=changed_total > len(changed_samples),
        caliber_comparisons=caliber_comparisons,
        reconciliation_summary=reconciliation_summary,
        summary=summary,
    )


def diff_sidecar_path(deliverable_path: Path) -> Path:
    """Return the canonical sidecar diff JSON path next to a deliverable workbook."""
    return deliverable_path.with_name(f"{deliverable_path.name}.diff.json")


def save_workbook_diff_sidecar(deliverable_path: Path, diff: WorkbookDiffStub) -> Path:
    """Atomically write ``<deliverable>.diff.json`` next to the deliverable."""
    sidecar = diff_sidecar_path(deliverable_path)
    sidecar.parent.mkdir(parents=True, exist_ok=True)
    tmp = sidecar.with_name(f"{sidecar.name}.tmp")
    tmp.write_text(json.dumps(diff.model_dump(mode="json"), ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(sidecar)
    return sidecar


def load_workbook_diff_sidecar(deliverable_path: Path) -> WorkbookDiffStub | None:
    """Load persisted ``<deliverable>.diff.json`` if present and valid."""
    sidecar = diff_sidecar_path(deliverable_path)
    if not sidecar.exists() or not sidecar.is_file() or sidecar.is_symlink():
        return None
    try:
        raw = json.loads(sidecar.read_text(encoding="utf-8"))
        return WorkbookDiffStub.model_validate(raw)
    except Exception:
        return None


def resolve_deliverable_for_diff(ctx: SessionContext, filename: str) -> Path:
    """Confine ``filename`` strictly inside ``<session_dir>/deliverables/``."""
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
    if resolved.suffix.lower() not in (".xlsx", ".xlsm"):
        raise EngineError(
            ErrorCode.UNSUPPORTED_FORMAT,
            f"workbook diff only supports .xlsx/.xlsm deliverables, got {resolved.suffix!r}",
        )
    return resolved
