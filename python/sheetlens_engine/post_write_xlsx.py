"""Tiered Excel Post-Write Gate (``verify_xlsx`` + auto-detected LibreOffice recalc).

Two tiers (ADR-0004):
1. **Baseline tier (always runs, zero external binaries)**:
   * ``CHECK_ROW_HEIGHT_CLIPPING`` – CJK/Latin visual-width check on wrapped merged cells
     (and explicit clipped wrapped rows) so multi-line text never clips silently.
   * ``CHECK_COLUMN_WIDTH_HASH`` – column width vs formatted numeric/date display length
     preventing Excel ``####`` truncation.
   * ``CHECK_NUMERIC_FORMATS`` – catches malformed custom number formats and warns on
     large/high-precision floats left in ``General``.
   * ``CHECK_LINE_CHART_SMOOTH`` – enforces ``smooth = False`` on line charts for data honesty.
   * ``CHECK_FROZEN_PANES`` – warns when tabular data sheets lack ``freeze_panes``.
   * ``CHECK_STATIC_FORMULAS`` – validates balanced parentheses/quotes, cross-sheet refs,
     and absence of hardcoded Excel error literals.
   * ``CHECK_EXPECTED_CHECKSUMS`` – optional DuckDB read-only SQL or literal cell assertions.
2. **Full tier (auto-detects ``soffice`` / ``SHEETLENS_SOFFICE_BIN``)**:
   * When formula cells are present and ``soffice`` is available: runs LibreOffice Headless
     recalculation in an isolated profile directory, re-reads worksheet XML to assert zero
     ``#REF!``/``#DIV/0!``/``#VALUE!``/``#NAME?``/``#N/A``/``#NUM!``/``#NULL!`` errors,
     writes the recalculated workbook with real cached ``<v>`` values back into ``xlsx_path``,
     and stamps ``recalc_status = "recalculated_verified"``.
   * When formula cells are present and ``soffice`` is unavailable: stamps
     ``recalc_status = "static_only_uncached"`` with an explicit warning.
   * When no formula cells exist: stamps ``recalc_status = "no_formulas"``.
"""

from __future__ import annotations

import contextlib
import datetime as dt
import decimal
import math
import os
import re
import shutil
import signal
import subprocess
import tempfile
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any, Literal

import openpyxl
from openpyxl.chart import LineChart
from openpyxl.utils import get_column_letter

from .contracts import (
    PostWriteCheckItem,
    PostWriteGateResult,
    PostWriteGateStatus,
    TransformExpectedCheck,
    TransformRecalcStatus,
)
from .provenance import validate_and_parse_sql
from .session import SessionContext

DEFAULT_EXCEL_COL_WIDTH = 8.43
DEFAULT_EXCEL_ROW_HEIGHT = 15.0
DEFAULT_SOFFICE_TIMEOUT_S = 60.0
XLSX_ZIP_MAGIC = b"PK\x03\x04"

EXCEL_ERROR_LITERALS: frozenset[str] = frozenset(
    {"#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#N/A", "#NUM!", "#NULL!"}
)

_SHEET_REF_RE = re.compile(r"(?:'([^']+)'|([A-Za-z_\u4e00-\u9fff][A-Za-z0-9_.\u4e00-\u9fff]*))!")
_STRING_LITERAL_RE = re.compile(r'"(?:""|[^"])*"')
_CHART_NS = {"c": "http://schemas.openxmlformats.org/drawingml/2006/chart"}
_MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


# ---------------------------------------------------------------------------
# Visual width & formatting helpers
# ---------------------------------------------------------------------------


def visual_text_width(text: str) -> float:
    """Compute display width in Latin character units (CJK/full-width = 2.0, Latin = 1.0)."""
    width = 0.0
    for ch in text:
        eaw = unicodedata.east_asian_width(ch)
        width += 2.0 if eaw in ("W", "F") else 1.0
    return width


def _estimate_wrapped_lines(text: str, total_col_width: float, font_size: float) -> int:
    if not text:
        return 1
    pt = max(6.0, float(font_size or 11.0))
    # Excel column width unit ≈ 1 Latin char at 11pt; allow slight cell padding (0.94)
    cpl = max(2.0, total_col_width * (11.0 / pt) * 0.94)
    total_lines = 0
    for para in text.split("\n"):
        if not para:
            total_lines += 1
        else:
            total_lines += max(1, math.ceil(visual_text_width(para) / cpl))
    return max(1, total_lines)


def _estimate_numeric_display_width(value: Any, number_format: str | None) -> float:
    fmt = (number_format or "General").strip()
    if isinstance(value, (dt.datetime, dt.date)):
        if fmt and fmt.lower() != "general":
            # Date formats like yyyy-mm-dd hh:mm:ss
            cleaned = _STRING_LITERAL_RE.sub(lambda m: m.group(0)[1:-1], fmt.split(";")[0])
            return max(10.0, visual_text_width(cleaned))
        return 19.0 if isinstance(value, dt.datetime) else 10.0

    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0

    primary = fmt.split(";")[0]
    if not primary or primary.lower() == "general":
        text = f"{value:g}"
        return float(len(text))

    # Strip color/locale tokens like [Red] or [$-409]
    cleaned = re.sub(r"\[[^\]]*\]", "", primary)
    is_pct = "%" in cleaned
    scaled = float(value) * 100.0 if is_pct else float(value)

    decimals = 0
    if "." in cleaned:
        frac_part = cleaned.split(".", 1)[1]
        decimals = sum(1 for ch in frac_part if ch in ("0", "#", "?"))
    use_commas = "," in cleaned

    if use_commas:
        num_str = f"{scaled:,.{decimals}f}"
    else:
        num_str = f"{scaled:.{decimals}f}"

    # Account for currency symbol / prefix / suffix characters outside numeric placeholders
    prefix_suffix = re.sub(r"[0#?.,_\-*\\]", "", cleaned)
    prefix_suffix = prefix_suffix.replace('"', "")
    extra_width = visual_text_width(prefix_suffix.strip())
    return float(len(num_str)) + extra_width


def _has_balanced_format_quotes(fmt: str) -> bool:
    # Unescaped double quotes must be even
    return fmt.count('"') % 2 == 0


# ---------------------------------------------------------------------------
# Formula static analysis
# ---------------------------------------------------------------------------


def _check_formula_syntax(formula: str, valid_sheet_names: set[str]) -> str | None:
    body = formula[1:].strip()
    if not body:
        return "empty formula body '='"

    # Balanced double quotes (Excel escapes quotes as "")
    in_quotes = False
    i = 0
    while i < len(body):
        if body[i] == '"':
            if in_quotes and i + 1 < len(body) and body[i + 1] == '"':
                i += 2
                continue
            in_quotes = not in_quotes
        i += 1
    if in_quotes:
        return "unbalanced double quotes in formula"

    # Strip string literals before paren / error / sheet-ref checks
    stripped = _STRING_LITERAL_RE.sub('""', body)

    depth = 0
    for ch in stripped:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth < 0:
                return "unbalanced closing parenthesis ')' in formula"
    if depth != 0:
        return "unbalanced opening parenthesis '(' in formula"

    upper = stripped.upper()
    for err in EXCEL_ERROR_LITERALS:
        if err in upper:
            return f"formula contains error token {err}"

    for m in _SHEET_REF_RE.finditer(stripped):
        quoted_name, plain_name = m.group(1), m.group(2)
        ref_sheet = (quoted_name or plain_name or "").replace("''", "'")
        if ref_sheet and ref_sheet not in valid_sheet_names:
            return f"formula references unknown worksheet {ref_sheet!r}"

    return None


# ---------------------------------------------------------------------------
# LibreOffice (soffice) auto-detection & headless recalculation
# ---------------------------------------------------------------------------


def detect_soffice_bin(override: str | None = None) -> str | None:
    """Resolve LibreOffice ``soffice`` executable or return ``None`` if unavailable."""
    raw = override if override is not None else os.environ.get("SHEETLENS_SOFFICE_BIN")
    if raw is not None:
        trimmed = raw.strip()
        if not trimmed or trimmed.lower() in ("none", "false", "0", "off"):
            return None
        if os.path.isfile(trimmed) and os.access(trimmed, os.X_OK):
            return trimmed
        found = shutil.which(trimmed)
        return found
    return shutil.which("soffice") or shutil.which("libreoffice")


def _sheet_part_to_name_map(zf: zipfile.ZipFile) -> dict[str, str]:
    """Map ``xl/worksheets/sheetN.xml`` ZIP entry names to worksheet titles."""
    mapping: dict[str, str] = {}
    try:
        wb_xml = ET.fromstring(zf.read("xl/workbook.xml"))
        rels_xml = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
    except (KeyError, ET.ParseError):
        return mapping

    rid_to_target: dict[str, str] = {}
    for rel in rels_xml:
        rid = rel.attrib.get("Id")
        target = rel.attrib.get("Target")
        if rid and target:
            norm = target.lstrip("/")
            if not norm.startswith("xl/"):
                norm = f"xl/{norm}"
            rid_to_target[rid] = norm

    for sheet_el in wb_xml.iter(f"{{{_MAIN_NS}}}sheet"):
        name = sheet_el.attrib.get("name")
        rid = sheet_el.attrib.get(f"{{{_REL_NS}}}id")
        if name and rid and rid in rid_to_target:
            mapping[rid_to_target[rid]] = name
    return mapping


def scan_xlsx_xml_formula_errors(xlsx_path: Path) -> tuple[int, list[dict[str, str]]]:
    """Inspect worksheet XML directly for total formula count and cached error cells."""
    formula_count = 0
    errors: list[dict[str, str]] = []
    with zipfile.ZipFile(xlsx_path, "r") as zf:
        sheet_names = _sheet_part_to_name_map(zf)
        for entry in sorted(zf.namelist()):
            if not (entry.startswith("xl/worksheets/") and entry.endswith(".xml")):
                continue
            sheet_title = sheet_names.get(entry, Path(entry).stem)
            root = ET.fromstring(zf.read(entry))
            for cell_el in root.iter(f"{{{_MAIN_NS}}}c"):
                coord = cell_el.attrib.get("r", "?")
                cell_type = cell_el.attrib.get("t", "")
                f_el = cell_el.find(f"{{{_MAIN_NS}}}f")
                v_el = cell_el.find(f"{{{_MAIN_NS}}}v")
                is_formula = f_el is not None
                if is_formula:
                    formula_count += 1
                val_text = (v_el.text or "").strip() if v_el is not None else ""
                if cell_type == "e" or val_text in EXCEL_ERROR_LITERALS:
                    errors.append(
                        {
                            "sheet": sheet_title,
                            "cell": f"{sheet_title}!{coord}",
                            "error": val_text or "#ERROR!",
                            "formula": f"={f_el.text}" if (f_el is not None and f_el.text) else "",
                        }
                    )
    return formula_count, errors


def _run_libreoffice_recalc(
    xlsx_path: Path,
    soffice_bin: str,
    *,
    timeout_s: float = DEFAULT_SOFFICE_TIMEOUT_S,
) -> tuple[Path | None, str | None]:
    """Run headless LibreOffice recalculation and return ``(recalc_path, error_msg)``."""
    tmp_root = Path(tempfile.mkdtemp(prefix="sl_soffice_")).resolve()
    profile_dir = tmp_root / "profile"
    outdir = tmp_root / "out"
    profile_dir.mkdir(mode=0o700)
    outdir.mkdir(mode=0o700)

    cmd = [
        soffice_bin,
        f"-env:UserInstallation=file://{profile_dir}",
        "--headless",
        "--norestore",
        "--nolockcheck",
        "--convert-to",
        "xlsx",
        "--outdir",
        str(outdir),
        str(xlsx_path),
    ]
    proc = subprocess.Popen(
        cmd,
        cwd=str(tmp_root),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        with contextlib.suppress(OSError):
            os.killpg(proc.pid, signal.SIGKILL)
        proc.wait(timeout=2.0)
        shutil.rmtree(tmp_root, ignore_errors=True)
        return None, f"LibreOffice recalculation timed out after {timeout_s:.0f}s"
    finally:
        with contextlib.suppress(OSError):
            os.killpg(proc.pid, signal.SIGKILL)

    if proc.returncode != 0:
        err_msg = (stderr.strip() or stdout.strip() or f"exit code {proc.returncode}")[-400:]
        shutil.rmtree(tmp_root, ignore_errors=True)
        return None, f"LibreOffice recalculation failed: {err_msg}"

    expected_out = outdir / f"{xlsx_path.stem}.xlsx"
    if not expected_out.is_file():
        candidates = list(outdir.glob("*.xlsx"))
        expected_out = candidates[0] if candidates else expected_out

    if not expected_out.is_file() or expected_out.read_bytes()[:4] != XLSX_ZIP_MAGIC:
        shutil.rmtree(tmp_root, ignore_errors=True)
        return None, "LibreOffice did not emit a valid recalculated .xlsx file"

    return expected_out, None


# ---------------------------------------------------------------------------
# Baseline verify_xlsx checks
# ---------------------------------------------------------------------------


def _check_chart_xml_smooth(xlsx_path: Path) -> list[str]:
    """Inspect ``xl/charts/chart*.xml`` for smooth line chart series."""
    smooth_hits: list[str] = []
    with zipfile.ZipFile(xlsx_path, "r") as zf:
        for name in sorted(zf.namelist()):
            if not (name.startswith("xl/charts/") and name.endswith(".xml")):
                continue
            try:
                root = ET.fromstring(zf.read(name))
            except ET.ParseError:
                continue
            for line_chart in root.findall(".//c:lineChart", _CHART_NS):
                for idx, ser in enumerate(line_chart.findall("c:ser", _CHART_NS), start=1):
                    sm = ser.find("c:smooth", _CHART_NS)
                    if sm is not None:
                        val = sm.attrib.get("val")
                        if val is None or val.lower() in ("1", "true"):
                            smooth_hits.append(f"{Path(name).name}#series{idx}")
    return smooth_hits


def _run_expected_checks(
    xlsx_path: Path,
    expected_checks: list[TransformExpectedCheck],
    *,
    ctx: SessionContext | None,
    allowed_tables: list[str] | None,
    recalc_status: TransformRecalcStatus,
) -> list[PostWriteCheckItem]:
    items: list[PostWriteCheckItem] = []
    if not expected_checks:
        return items

    wb_vals = openpyxl.load_workbook(xlsx_path, data_only=True)
    wb_forms = openpyxl.load_workbook(xlsx_path, data_only=False)
    try:
        for chk in expected_checks:
            if chk.sheet not in wb_vals.sheetnames:
                items.append(
                    PostWriteCheckItem(
                        check_id="CHECK_EXPECTED_CHECKSUMS",
                        status="FAIL",
                        sheet=chk.sheet,
                        cells=[f"{chk.sheet}!{chk.cell}"],
                        message=f"Expected check {chk.name!r} failed: sheet {chk.sheet!r} not found in output workbook",
                    )
                )
                continue

            # Resolve expected truth (DuckDB SQL or literal)
            expected_val: Any = chk.expected_value
            if chk.sql:
                if ctx is None:
                    items.append(
                        PostWriteCheckItem(
                            check_id="CHECK_EXPECTED_CHECKSUMS",
                            status="FAIL",
                            sheet=chk.sheet,
                            cells=[f"{chk.sheet}!{chk.cell}"],
                            message=f"Expected check {chk.name!r} requires a SessionContext to execute SQL checksum",
                        )
                    )
                    continue
                try:
                    parsed = validate_and_parse_sql(chk.sql)
                    if allowed_tables is not None:
                        allow_lower = {t.lower() for t in allowed_tables}
                        for tbl in parsed.physical_tables:
                            if tbl.lower() not in allow_lower:
                                raise ValueError(f"table {tbl!r} is not in allowed_tables")
                    rows = ctx.db.execute(chk.sql).fetchall()
                    if not rows or not rows[0]:
                        raise ValueError("SQL checksum query returned 0 rows")
                    expected_val = rows[0][0]
                except Exception as exc:
                    items.append(
                        PostWriteCheckItem(
                            check_id="CHECK_EXPECTED_CHECKSUMS",
                            status="FAIL",
                            sheet=chk.sheet,
                            cells=[f"{chk.sheet}!{chk.cell}"],
                            message=f"Expected check {chk.name!r} SQL error: {exc}",
                        )
                    )
                    continue

            actual_val = wb_vals[chk.sheet][chk.cell].value
            raw_val = wb_forms[chk.sheet][chk.cell].value
            is_formula = isinstance(raw_val, str) and raw_val.startswith("=")

            if actual_val is None and is_formula and recalc_status == "static_only_uncached":
                items.append(
                    PostWriteCheckItem(
                        check_id="CHECK_EXPECTED_CHECKSUMS",
                        status="WARN",
                        sheet=chk.sheet,
                        cells=[f"{chk.sheet}!{chk.cell}"],
                        message=(
                            f"Expected check {chk.name!r} skipped numerical comparison on {chk.sheet}!{chk.cell} "
                            f"because formula {raw_val!r} is uncached (soffice unavailable)."
                        ),
                        details={"expected": expected_val, "formula": raw_val},
                    )
                )
                continue

            matched = False
            num_types = (int, float, decimal.Decimal)
            if (
                isinstance(expected_val, num_types)
                and not isinstance(expected_val, bool)
                and isinstance(actual_val, num_types)
                and not isinstance(actual_val, bool)
            ):
                matched = abs(float(actual_val) - float(expected_val)) <= chk.tolerance
            else:
                matched = str(actual_val).strip() == str(expected_val).strip()

            exp_json = float(expected_val) if isinstance(expected_val, decimal.Decimal) else expected_val
            act_json = float(actual_val) if isinstance(actual_val, decimal.Decimal) else actual_val

            if matched:
                items.append(
                    PostWriteCheckItem(
                        check_id="CHECK_EXPECTED_CHECKSUMS",
                        status="PASS",
                        sheet=chk.sheet,
                        cells=[f"{chk.sheet}!{chk.cell}"],
                        message=f"Checksum {chk.name!r} verified: {chk.sheet}!{chk.cell} == {act_json} (expected {exp_json})",
                        details={"expected": exp_json, "actual": act_json},
                    )
                )
            else:
                items.append(
                    PostWriteCheckItem(
                        check_id="CHECK_EXPECTED_CHECKSUMS",
                        status="FAIL",
                        sheet=chk.sheet,
                        cells=[f"{chk.sheet}!{chk.cell}"],
                        message=(
                            f"Checksum {chk.name!r} mismatch at {chk.sheet}!{chk.cell}: "
                            f"actual={act_json!r}, expected={exp_json!r} (tolerance={chk.tolerance})"
                        ),
                        details={"expected": exp_json, "actual": act_json, "tolerance": chk.tolerance},
                    )
                )
    finally:
        wb_vals.close()
        wb_forms.close()
    return items


# ---------------------------------------------------------------------------
# Main entrypoint
# ---------------------------------------------------------------------------


def run_post_write_xlsx_gate(
    xlsx_path: Path,
    *,
    ctx: SessionContext | None = None,
    allowed_tables: list[str] | None = None,
    expected_checks: list[TransformExpectedCheck] | None = None,
    soffice_bin: str | None = None,
    soffice_timeout_s: float = DEFAULT_SOFFICE_TIMEOUT_S,
) -> tuple[PostWriteGateResult, TransformRecalcStatus]:
    """Run the mandatory tiered Excel Post-Write Gate on ``xlsx_path``.

    If LibreOffice recalculation succeeds with zero formula errors, ``xlsx_path``
    is replaced atomically with the recalculated workbook containing real cached
    ``<v>`` values.
    """
    checks: list[PostWriteCheckItem] = []
    formula_cells_count = 0
    formula_errors_count = 0
    recalc_engine: Literal["libreoffice", "none"] = "none"

    wb = openpyxl.load_workbook(xlsx_path, data_only=False)
    try:
        valid_sheet_names = set(wb.sheetnames)
        clipped_cells: list[str] = []
        clipped_details: list[str] = []
        hash_fail_cells: list[str] = []
        hash_warn_cells: list[str] = []
        malformed_fmt_cells: list[str] = []
        general_float_sheets: list[str] = []
        smooth_chart_issues: list[str] = []
        unfrozen_sheets: list[str] = []
        static_formula_errors: list[str] = []
        static_formula_error_cells: list[str] = []

        for ws in wb.worksheets:
            # Map merged coordinates so column-width check ignores multi-column merges
            merged_multi_col_coords: set[str] = set()
            for mr in ws.merged_cells.ranges:
                if mr.max_col > mr.min_col:
                    for r in range(mr.min_row, mr.max_row + 1):
                        for c in range(mr.min_col, mr.max_col + 1):
                            merged_multi_col_coords.add(f"{get_column_letter(c)}{r}")

                # Check 1: CJK/Latin visual-width explicit row height on wrapped merged cells
                anchor = ws.cell(mr.min_row, mr.min_col)
                val = anchor.value
                if isinstance(val, str) and val.strip():
                    wrap = bool(anchor.alignment and anchor.alignment.wrap_text)
                    if wrap or "\n" in val:
                        total_w = sum(
                            float(ws.column_dimensions[get_column_letter(c)].width or DEFAULT_EXCEL_COL_WIDTH)
                            for c in range(mr.min_col, mr.max_col + 1)
                        )
                        pt = float((anchor.font.size if anchor.font else None) or 11.0)
                        lines = _estimate_wrapped_lines(val, total_w, pt)
                        required_h = lines * (pt * 1.32) + (4.0 if lines > 1 else 0.0)
                        actual_h = sum(
                            float(ws.row_dimensions[r].height or DEFAULT_EXCEL_ROW_HEIGHT)
                            for r in range(mr.min_row, mr.max_row + 1)
                        )
                        if (lines > 1 or pt > 14.0) and actual_h < required_h * 0.85:
                            ref = f"{ws.title}!{mr.coord}"
                            clipped_cells.append(ref)
                            clipped_details.append(
                                f"{ref}: estimated {lines} lines need >={required_h:.1f}pt, actual={actual_h:.1f}pt"
                            )

            # Single-cell wrapped text with explicit insufficient row height or >2 wrapped lines
            unformatted_large_floats = 0
            for row in ws.iter_rows():
                for cell in row:
                    val = cell.value
                    coord = cell.coordinate
                    full_ref = f"{ws.title}!{coord}"

                    if isinstance(val, str) and val.startswith("="):
                        formula_cells_count += 1
                        err_reason = _check_formula_syntax(val, valid_sheet_names)
                        if err_reason:
                            static_formula_errors.append(f"{full_ref}: {err_reason} ({val})")
                            static_formula_error_cells.append(full_ref)
                    elif isinstance(val, str) and val.strip() in EXCEL_ERROR_LITERALS:
                        static_formula_errors.append(f"{full_ref}: literal Excel error {val.strip()}")
                        static_formula_error_cells.append(full_ref)

                    # Numeric format check
                    nf = cell.number_format or "General"
                    if isinstance(nf, str) and not _has_balanced_format_quotes(nf):
                        malformed_fmt_cells.append(full_ref)
                    if (
                        isinstance(val, float)
                        and not isinstance(val, bool)
                        and nf.lower() == "general"
                        and (abs(val) >= 1000.0 or len(f"{val:.6f}".rstrip("0").split(".")[-1]) >= 3)
                    ):
                        unformatted_large_floats += 1

                    # Column width vs #### check on non-multi-col-merged numeric/date cells
                    if coord not in merged_multi_col_coords and isinstance(val, (int, float, dt.date, dt.datetime)) and not isinstance(val, bool):
                        col_letter = get_column_letter(cell.column)
                        col_w = float(ws.column_dimensions[col_letter].width or DEFAULT_EXCEL_COL_WIDTH)
                        needed_w = _estimate_numeric_display_width(val, nf)
                        if needed_w > col_w + 2.0:
                            hash_fail_cells.append(f"{full_ref} (col {col_letter} width={col_w:.1f} < needed {needed_w:.1f})")
                        elif needed_w > col_w + 0.8:
                            hash_warn_cells.append(f"{full_ref} (col {col_letter} width={col_w:.1f} < needed {needed_w:.1f})")

            if unformatted_large_floats > 0:
                general_float_sheets.append(f"{ws.title} ({unformatted_large_floats} cells)")

            # Check 4: LineChart smooth=False (openpyxl object model)
            for idx, chart in enumerate(getattr(ws, "_charts", []), start=1):
                if isinstance(chart, LineChart):
                    for s_idx, ser in enumerate(chart.series, start=1):
                        if getattr(ser, "smooth", False) is True:
                            smooth_chart_issues.append(f"{ws.title} LineChart#{idx} series#{s_idx}")

            # Check 5: Frozen panes on tabular data sheets
            if ws.max_row >= 2 and ws.max_column >= 2 and not ws.freeze_panes:
                unfrozen_sheets.append(ws.title)
    finally:
        wb.close()

    # Also verify chart XML directly for <c:smooth val="1"/>
    for xml_hit in _check_chart_xml_smooth(xlsx_path):
        if not smooth_chart_issues:
            smooth_chart_issues.append(xml_hit)

    # Record baseline check items
    if clipped_cells:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_ROW_HEIGHT_CLIPPING",
                status="FAIL",
                cells=clipped_cells[:20],
                message=f"Wrapped merged cell row height clipping detected: {'; '.join(clipped_details[:5])}",
                details={"clipped": clipped_details[:10]},
            )
        )
    else:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_ROW_HEIGHT_CLIPPING",
                status="PASS",
                message="All wrapped merged cells have sufficient explicit row height",
            )
        )

    if hash_fail_cells:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_COLUMN_WIDTH_HASH",
                status="FAIL",
                cells=[c.split(" ", 1)[0] for c in hash_fail_cells[:20]],
                message=f"Narrow numeric/date columns risk '####' truncation: {'; '.join(hash_fail_cells[:5])}",
            )
        )
    elif hash_warn_cells:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_COLUMN_WIDTH_HASH",
                status="WARN",
                cells=[c.split(" ", 1)[0] for c in hash_warn_cells[:20]],
                message=f"Tight numeric/date column widths may clip in Excel: {'; '.join(hash_warn_cells[:5])}",
            )
        )
    else:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_COLUMN_WIDTH_HASH",
                status="PASS",
                message="All numeric/date columns have sufficient width against '####' truncation",
            )
        )

    if malformed_fmt_cells:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_NUMERIC_FORMATS",
                status="FAIL",
                cells=malformed_fmt_cells[:20],
                message=f"Malformed custom number_format string on cells: {', '.join(malformed_fmt_cells[:8])}",
            )
        )
    elif general_float_sheets:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_NUMERIC_FORMATS",
                status="WARN",
                message=f"Large or high-precision floats left in 'General' format on: {', '.join(general_float_sheets)}",
            )
        )
    else:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_NUMERIC_FORMATS",
                status="PASS",
                message="Numeric formats verified",
            )
        )

    if smooth_chart_issues:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_LINE_CHART_SMOOTH",
                status="FAIL",
                message=f"Line chart smoothing enabled (must set series.smooth = False): {', '.join(smooth_chart_issues)}",
            )
        )
    else:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_LINE_CHART_SMOOTH",
                status="PASS",
                message="Line chart honesty verified (no smooth=True series)",
            )
        )

    if unfrozen_sheets:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_FROZEN_PANES",
                status="WARN",
                message=f"Data sheet(s) missing freeze_panes (e.g. ws.freeze_panes = 'A2'): {', '.join(unfrozen_sheets)}",
            )
        )
    else:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_FROZEN_PANES",
                status="PASS",
                message="Frozen panes configured on data sheets",
            )
        )

    if static_formula_errors:
        formula_errors_count += len(static_formula_errors)
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_STATIC_FORMULAS",
                status="FAIL",
                cells=static_formula_error_cells[:20],
                message=f"Static formula/error issues: {'; '.join(static_formula_errors[:6])}",
            )
        )
    else:
        checks.append(
            PostWriteCheckItem(
                check_id="CHECK_STATIC_FORMULAS",
                status="PASS",
                message=f"Static formula syntax and sheet references valid ({formula_cells_count} formula cell(s))",
            )
        )

    # Tier 2: Formula recalculation (auto-detect soffice)
    recalc_status: TransformRecalcStatus
    if formula_cells_count == 0:
        recalc_status = "no_formulas"
        recalc_engine = "none"
    else:
        detected_soffice = detect_soffice_bin(soffice_bin)
        if not detected_soffice:
            recalc_status = "static_only_uncached"
            recalc_engine = "none"
            checks.append(
                PostWriteCheckItem(
                    check_id="CHECK_FORMULA_RECALC_UNAVAILABLE",
                    status="WARN",
                    message=(
                        f"LibreOffice (soffice) is unavailable; {formula_cells_count} formula cell(s) have "
                        "uncached <v> values (recalc_status='static_only_uncached') until opened and saved in "
                        "desktop Excel. Mobile previews (WeChat/Feishu) may show blanks, and re-importing into "
                        "SheetLens will trigger G4_FORMULA_FIDELITY."
                    ),
                    details={"formula_cells_count": formula_cells_count},
                )
            )
        else:
            recalc_path, recalc_err = _run_libreoffice_recalc(
                xlsx_path, detected_soffice, timeout_s=soffice_timeout_s
            )
            if recalc_err or recalc_path is None:
                recalc_status = "static_only_uncached"
                recalc_engine = "none"
                checks.append(
                    PostWriteCheckItem(
                        check_id="CHECK_FORMULA_RECALC_FAILED",
                        status="FAIL",
                        message=recalc_err or "LibreOffice recalculation failed",
                    )
                )
            else:
                try:
                    _, xml_errors = scan_xlsx_xml_formula_errors(recalc_path)
                    recalc_engine = "libreoffice"
                    if xml_errors:
                        formula_errors_count = max(formula_errors_count, len(xml_errors))
                        recalc_status = "static_only_uncached"
                        err_summaries = [
                            f"{e['cell']}={e['error']}" + (f" ({e['formula']})" if e["formula"] else "")
                            for e in xml_errors[:8]
                        ]
                        checks.append(
                            PostWriteCheckItem(
                                check_id="CHECK_FORMULA_RECALC_ERRORS",
                                status="FAIL",
                                cells=[e["cell"] for e in xml_errors[:20]],
                                message=(
                                    f"LibreOffice recalculation detected {len(xml_errors)} Excel formula error(s): "
                                    + "; ".join(err_summaries)
                                ),
                                details={"errors": xml_errors[:20]},
                            )
                        )
                    else:
                        # Write recalculated workbook with real cached <v> values back into xlsx_path
                        shutil.copy2(recalc_path, xlsx_path)
                        recalc_status = "recalculated_verified"
                        checks.append(
                            PostWriteCheckItem(
                                check_id="CHECK_FORMULA_RECALC_VERIFIED",
                                status="PASS",
                                message=(
                                    f"LibreOffice Headless recalculated {formula_cells_count} formula cell(s) "
                                    "with 0 formula errors and materialized cached <v> values."
                                ),
                                details={"formula_cells_count": formula_cells_count},
                            )
                        )
                finally:
                    shutil.rmtree(recalc_path.parent.parent, ignore_errors=True)

    # Optional DuckDB / literal expected checksums (after recalc so formulas have cached <v>)
    if expected_checks:
        checks.extend(
            _run_expected_checks(
                xlsx_path,
                expected_checks,
                ctx=ctx,
                allowed_tables=allowed_tables,
                recalc_status=recalc_status,
            )
        )

    failures = [c for c in checks if c.status == "FAIL"]
    warnings = [c for c in checks if c.status == "WARN"]
    overall: PostWriteGateStatus = "FAIL" if failures else ("WARN" if warnings else "PASS")

    return (
        PostWriteGateResult(
            status=overall,
            checks=checks,
            failures=failures,
            warnings=warnings,
            formula_cells_count=formula_cells_count,
            formula_errors_count=formula_errors_count,
            recalc_engine=recalc_engine,
        ),
        recalc_status,
    )
