"""Deterministic Track 4 .xlsx evaluator invoked by src/eval/track4-scorer.ts.

Reads a generated Derived Workbook and returns:
  1. Formula error count (`#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`, `#N/A`, `#NUM!`, `#NULL!`)
  2. Real `verify_xlsx` layout hygiene verdict (`post_write_xlsx.run_post_write_gate`)
  3. Extracted target cell values & formula presence (reading cached values or evaluating
     standard Excel formulas deterministically when LibreOffice is absent on the host)
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any

import openpyxl

from .post_write_xlsx import run_post_write_xlsx_gate

_ERROR_TOKENS = ("#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#N/A", "#NUM!", "#NULL!")
_CELL_REF_RE = re.compile(r"(?:'([^']+)'|([A-Za-z0-9_]+))!([A-Z]+\d+)|([A-Z]+\d+)")
_SUM_RE = re.compile(r"^=SUM\((?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?([A-Z]+\d+):([A-Z]+\d+)\)$", re.I)
_SUMIF_RE = re.compile(
    r"^=SUMIFS?\((?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?([A-Z]+\d+):([A-Z]+\d+),\s*"
    r"(?:(?:'([^']+)'|([A-Za-z0-9_]+))!)?([A-Z]+\d+):([A-Z]+\d+),\s*(.+)\)$",
    re.I,
)
_IFERROR_RE = re.compile(r"^=IFERROR\((.+),\s*([^,]+)\)$", re.I)


def _eval_simple_formula(wb: openpyxl.Workbook, ws_name: str, formula: str, depth: int = 0) -> float | str | None:
    if depth > 8 or not isinstance(formula, str) or not formula.startswith("="):
        return None
    f = formula.strip()

    # Unwrap IFERROR(inner, fallback)
    m_ife = _IFERROR_RE.match(f)
    if m_ife:
        inner_val = _eval_simple_formula(wb, ws_name, "=" + m_ife.group(1).strip(), depth + 1)
        if inner_val is None or (isinstance(inner_val, str) and inner_val in _ERROR_TOKENS):
            try:
                return float(m_ife.group(2).strip())
            except ValueError:
                return m_ife.group(2).strip().strip('"')
        return inner_val

    # SUM(Sheet!A1:A10) or SUM(A1:A10)
    m_sum = _SUM_RE.match(f)
    if m_sum:
        target_sheet = m_sum.group(1) or m_sum.group(2) or ws_name
        if target_sheet not in wb.sheetnames:
            return "#REF!"
        tws = wb[target_sheet]
        total = 0.0
        for row in tws[f"{m_sum.group(3)}:{m_sum.group(4)}"]:
            for cell in row:
                v = _resolve_cell_value(wb, target_sheet, cell.coordinate, depth + 1)
                if isinstance(v, (int, float)):
                    total += float(v)
        return total

    # SUMIFS(sum_range, crit_range, crit) or SUMIF(crit_range, crit, sum_range)
    if f.upper().startswith("=SUMIFS("):
        m = _SUMIF_RE.match(f)
        if m:
            s_sheet = m.group(1) or m.group(2) or ws_name
            c_sheet = m.group(5) or m.group(6) or ws_name
            if s_sheet not in wb.sheetnames or c_sheet not in wb.sheetnames:
                return "#REF!"
            sum_cells = [c for row in wb[s_sheet][f"{m.group(3)}:{m.group(4)}"] for c in row]
            crit_cells = [c for row in wb[c_sheet][f"{m.group(7)}:{m.group(8)}"] for c in row]
            crit_expr = m.group(9).strip()
            if crit_expr.startswith('"') and crit_expr.endswith('"'):
                crit_val: Any = crit_expr[1:-1]
            else:
                crit_val = _resolve_cell_value(wb, ws_name, crit_expr, depth + 1)
            total = 0.0
            for sc, cc in zip(sum_cells, crit_cells):
                cv = _resolve_cell_value(wb, c_sheet, cc.coordinate, depth + 1)
                if str(cv).strip() == str(crit_val).strip():
                    sv = _resolve_cell_value(wb, s_sheet, sc.coordinate, depth + 1)
                    if isinstance(sv, (int, float)):
                        total += float(sv)
            return total

    # Simple arithmetic expression over cell refs: =(B3-C3)/B3, =B3/C3, =B3+C3, =B3*C3, =B2-B3
    expr = f[1:].strip()

    def _replace_ref(match: re.Match[str]) -> str:
        sh = match.group(1) or match.group(2) or ws_name
        coord = match.group(3) or match.group(4)
        val = _resolve_cell_value(wb, sh, coord, depth + 1)
        if isinstance(val, (int, float)):
            return str(float(val))
        return "0.0"

    substituted = _CELL_REF_RE.sub(_replace_ref, expr)
    if re.fullmatch(r"[0-9eE.+\-*/()\s]+", substituted):
        try:
            return float(eval(substituted, {"__builtins__": {}}, {}))  # noqa: S307
        except ZeroDivisionError:
            return "#DIV/0!"
        except Exception:
            return None
    return None


def _resolve_cell_value(wb: openpyxl.Workbook, ws_name: str, coord: str, depth: int = 0) -> Any:
    if ws_name not in wb.sheetnames:
        return "#REF!"
    val = wb[ws_name][coord].value
    if isinstance(val, str) and val.startswith("="):
        return _eval_simple_formula(wb, ws_name, val, depth + 1)
    return val


def inspect_deliverable(xlsx_path: Path, target_cells: list[dict[str, Any]]) -> dict[str, Any]:
    if not xlsx_path.exists():
        return {
            "exists": False,
            "formula_error_count": 1,
            "formula_errors": ["DELIVERABLE_MISSING"],
            "layout_hygiene_pass": False,
            "layout_failures": ["DELIVERABLE_MISSING"],
            "recalc_status": "missing",
            "target_results": [],
        }

    gate, recalc_status = run_post_write_xlsx_gate(xlsx_path, expected_checks=None)
    formula_errors: list[str] = []
    target_results: list[dict[str, Any]] = []

    wb_formulas = openpyxl.load_workbook(xlsx_path, data_only=False)
    wb_values = openpyxl.load_workbook(xlsx_path, data_only=True)
    try:
        for sname in wb_values.sheetnames:
            ws_v = wb_values[sname]
            ws_f = wb_formulas[sname]
            for row in ws_v.iter_rows():
                for cell in row:
                    val = cell.value
                    fval = ws_f[cell.coordinate].value
                    if isinstance(val, str) and any(tok in val for tok in _ERROR_TOKENS):
                        formula_errors.append(f"{sname}!{cell.coordinate}={val}")
                    elif isinstance(fval, str) and fval.startswith("="):
                        eval_val = _eval_simple_formula(wb_formulas, sname, fval)
                        if isinstance(eval_val, str) and any(tok in eval_val for tok in _ERROR_TOKENS):
                            formula_errors.append(f"{sname}!{cell.coordinate}={eval_val}")

        for tc in target_cells:
            sname = tc["sheet"]
            coord = tc["cell"]
            expected = tc["expected_value"]
            tol = float(tc.get("tolerance", 0.01))
            require_formula = bool(tc.get("require_formula", False))
            if sname not in wb_formulas.sheetnames:
                target_results.append(
                    {
                        "sheet": sname,
                        "cell": coord,
                        "expected": expected,
                        "actual": None,
                        "has_formula": False,
                        "matched": False,
                        "reason": f"missing sheet {sname}",
                    }
                )
                continue
            raw_f = wb_formulas[sname][coord].value
            cached_v = wb_values[sname][coord].value
            has_formula = isinstance(raw_f, str) and raw_f.startswith("=")
            actual = cached_v
            if actual is None and has_formula:
                actual = _eval_simple_formula(wb_formulas, sname, raw_f)
            elif actual is None:
                actual = raw_f

            val_ok = False
            if isinstance(expected, (int, float)) and isinstance(actual, (int, float)):
                val_ok = abs(float(actual) - float(expected)) <= tol
            else:
                val_ok = str(actual) == str(expected)

            matched = val_ok and (has_formula if require_formula else True)
            target_results.append(
                {
                    "sheet": sname,
                    "cell": coord,
                    "expected": expected,
                    "actual": actual,
                    "has_formula": has_formula,
                    "matched": matched,
                }
            )
    finally:
        wb_formulas.close()
        wb_values.close()

    layout_failures = [c.message for c in gate.checks if c.status == "FAIL"]
    return {
        "exists": True,
        "formula_error_count": len(formula_errors),
        "formula_errors": formula_errors,
        "layout_hygiene_pass": gate.status != "FAIL",
        "layout_status": gate.status,
        "layout_failures": layout_failures,
        "recalc_status": recalc_status,
        "target_results": target_results,
    }


def main() -> int:
    payload = json.loads(sys.stdin.read())
    res = inspect_deliverable(Path(payload["xlsx_path"]), payload.get("target_cells", []))
    print(json.dumps(res, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
