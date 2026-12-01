"""Tests for the internal ``_deliverable_grid`` RPC (Ticket 08)."""

from __future__ import annotations

import os
from pathlib import Path

import openpyxl
import pytest

from sheetlens_engine import contracts as c
from sheetlens_engine.session import SessionContext
from sheetlens_engine.worker import handle_request


def _make_source_xlsx(path: Path) -> Path:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Source"
    ws.append(["Region", "Sales"])
    ws.append(["East", 100])
    ws.append(["West", 200])
    wb.save(path)
    return path


def _make_deliverable_with_uncached_formulas(path: Path) -> Path:
    wb = openpyxl.Workbook()
    ws1 = wb.active
    ws1.title = "Detail"
    ws1.append(["Region", "Sales", "Share"])
    ws1.append(["East", 100, "=B2/$B$4"])
    ws1.append(["West", 200, "=B3/$B$4"])
    ws1.append(["Total", "=SUM(B2:B3)", "=SUM(C2:C3)"])
    ws1["B2"].number_format = "#,##0"
    ws1["B3"].number_format = "#,##0"
    ws1["B4"].number_format = "#,##0"
    ws1["C2"].number_format = "0.0%"
    ws1["C3"].number_format = "0.0%"
    ws1["C4"].number_format = "0.0%"

    ws2 = wb.create_sheet("Summary")
    ws2.append(["Metric", "Value"])
    for idx in range(1, 16):
        ws2.append([f"Item {idx}", idx * 10])
    wb.save(path)
    return path


def _inject_cached_formula_values(xlsx_path: Path, cached_map: dict[str, str]) -> None:
    """Inject cached ``<v>`` tags into sheet1.xml so openpyxl formulas appear LibreOffice-recalculated."""
    import xml.etree.ElementTree as ET
    import zipfile

    ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
    ET.register_namespace("", ns)

    tmp_path = xlsx_path.with_suffix(".cached.xlsx")
    with zipfile.ZipFile(xlsx_path, "r") as zin, zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            raw = zin.read(item.filename)
            if item.filename == "xl/worksheets/sheet1.xml":
                root = ET.fromstring(raw)
                for c_el in root.iter(f"{{{ns}}}c"):
                    ref = c_el.attrib.get("r")
                    if ref in cached_map:
                        v_el = c_el.find(f"{{{ns}}}v")
                        if v_el is None:
                            v_el = ET.SubElement(c_el, f"{{{ns}}}v")
                        v_el.text = cached_map[ref]
                raw = ET.tostring(root, encoding="utf-8", xml_declaration=True)
            zout.writestr(item, raw)
    tmp_path.replace(xlsx_path)


def test_deliverable_grid_extracts_uncached_formulas_and_pagination(tmp_path: Path):
    src = _make_source_xlsx(tmp_path / "src.xlsx")
    session_dir = tmp_path / "session"
    deliverables = session_dir / "deliverables"
    deliverables.mkdir(parents=True)
    _make_deliverable_with_uncached_formulas(deliverables / "derived_uncached.xlsx")

    ctx = SessionContext(session_dir, src)
    try:
        res = handle_request(
            {
                "id": "g1",
                "method": "_deliverable_grid",
                "params": {"filename": "derived_uncached.xlsx", "offset": 0, "limit": 10},
            },
            ctx,
        )["result"]
        assert res["status"] == "ok", res
        data = res["data"]
        assert data["filename"] == "derived_uncached.xlsx"
        assert data["sheets"] == ["Detail", "Summary"]
        assert data["active_sheet"] == "Detail"
        assert data["offset"] == 0
        assert data["limit"] == 10
        assert data["total_rows"] == 4
        assert data["has_more"] is False
        assert data["recalc_status"] == "static_only_uncached"

        # Inspect Row 4 Total formula cell B4
        row4 = next(r for r in data["rows"] if r["row"] == 4)
        b4 = next(cell for cell in row4["cells"] if cell["coord"] == "B4")
        assert b4["is_formula"] is True
        assert b4["formula"] == "=SUM(B2:B3)"
        assert b4["cached_value"] is None
        assert b4["number_format"] == "#,##0"
        assert b4["recalc_status"] == "static_only_uncached"

        # Non-formula cell B2
        row2 = next(r for r in data["rows"] if r["row"] == 2)
        b2 = next(cell for cell in row2["cells"] if cell["coord"] == "B2")
        assert b2["is_formula"] is False
        assert b2["formula"] is None
        assert b2["cached_value"] == 100
        assert b2["display_value"] == "100"
        assert b2["recalc_status"] == "not_applicable"

        # Pagination on Summary sheet (16 rows total)
        page1 = handle_request(
            {
                "id": "g2",
                "method": "_deliverable_grid",
                "params": {"filename": "derived_uncached.xlsx", "sheet": "Summary", "offset": 0, "limit": 5},
            },
            ctx,
        )["result"]
        assert page1["status"] == "ok"
        p1_data = page1["data"]
        assert p1_data["active_sheet"] == "Summary"
        assert p1_data["total_rows"] == 16
        assert p1_data["has_more"] is True
        assert [r["row"] for r in p1_data["rows"]] == [1, 2, 3, 4, 5]

        page2 = handle_request(
            {
                "id": "g3",
                "method": "_deliverable_grid",
                "params": {"filename": "derived_uncached.xlsx", "sheet": "Summary", "offset": 12, "limit": 10},
            },
            ctx,
        )["result"]
        assert page2["status"] == "ok"
        p2_data = page2["data"]
        assert p2_data["has_more"] is False
        assert [r["row"] for r in p2_data["rows"]] == [13, 14, 15, 16]
    finally:
        ctx.close()


def test_deliverable_grid_reports_recalculated_verified_when_all_formulas_cached(tmp_path: Path):
    src = _make_source_xlsx(tmp_path / "src.xlsx")
    session_dir = tmp_path / "session"
    deliverables = session_dir / "deliverables"
    deliverables.mkdir(parents=True)
    target = _make_deliverable_with_uncached_formulas(deliverables / "derived_cached.xlsx")
    _inject_cached_formula_values(
        target,
        {
            "B4": "300",
            "C2": "0.3333333333",
            "C3": "0.6666666667",
            "C4": "1.0",
        },
    )

    ctx = SessionContext(session_dir, src)
    try:
        res = handle_request(
            {
                "id": "g-cached",
                "method": "_deliverable_grid",
                "params": {"filename": "derived_cached.xlsx"},
            },
            ctx,
        )["result"]
        assert res["status"] == "ok", res
        data = res["data"]
        assert data["recalc_status"] == "recalculated_verified"

        row4 = next(r for r in data["rows"] if r["row"] == 4)
        b4 = next(cell for cell in row4["cells"] if cell["coord"] == "B4")
        assert b4["is_formula"] is True
        assert b4["formula"] == "=SUM(B2:B3)"
        assert b4["cached_value"] == 300
        assert b4["display_value"] == "300"
        assert b4["recalc_status"] == "recalculated_verified"

        row2 = next(r for r in data["rows"] if r["row"] == 2)
        c2 = next(cell for cell in row2["cells"] if cell["coord"] == "C2")
        assert c2["is_formula"] is True
        assert c2["display_value"] == "33.3%"
        assert c2["recalc_status"] == "recalculated_verified"
    finally:
        ctx.close()


def test_deliverable_grid_enforces_path_confinement_and_rejects_symlinks(tmp_path: Path):
    src = _make_source_xlsx(tmp_path / "src.xlsx")
    outside = _make_source_xlsx(tmp_path / "outside.xlsx")
    session_dir = tmp_path / "session"
    deliverables = session_dir / "deliverables"
    deliverables.mkdir(parents=True)
    symlink_path = deliverables / "escape.xlsx"
    os.symlink(outside, symlink_path)

    ctx = SessionContext(session_dir, src)
    try:
        for bad_name in ("../outside.xlsx", str(outside), "sub/evil.xlsx", "escape.xlsx"):
            res = handle_request(
                {
                    "id": f"bad-{bad_name}",
                    "method": "_deliverable_grid",
                    "params": {"filename": bad_name},
                },
                ctx,
            )["result"]
            assert res["status"] == "error", f"expected error for {bad_name}, got {res}"
            assert res["error_code"] == c.ErrorCode.INVALID_PARAMS

        missing = handle_request(
            {
                "id": "missing",
                "method": "_deliverable_grid",
                "params": {"filename": "does_not_exist.xlsx"},
            },
            ctx,
        )["result"]
        assert missing["status"] == "error"
        assert missing["error_code"] == c.ErrorCode.WORKBOOK_NOT_FOUND
    finally:
        ctx.close()


def test_primitive_tools_parity_untouched():
    assert "_deliverable_grid" not in c.PRIMITIVE_TOOLS
    assert set(c.INTERNAL_RPCS) == {"_viewport_slice", "_ping"}
