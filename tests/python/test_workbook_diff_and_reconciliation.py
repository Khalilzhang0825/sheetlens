"""Tests for Ticket 04: 4-bucket Reconciliation Summary and Business Workbook Diff."""

from __future__ import annotations

import hashlib
from pathlib import Path

import openpyxl
import pytest

from sheetlens_engine.contracts import RuntimeContext
from sheetlens_engine.registry import dispatch
from sheetlens_engine.session import SessionContext


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _make_recon_workbooks(tmp_path: Path) -> tuple[Path, Path]:
    """Create left (ERP) and right (Bank) workbooks covering all 4 reconciliation buckets + exact match."""
    left_path = tmp_path / "erp_orders.xlsx"
    wb_l = openpyxl.Workbook()
    ws_l = wb_l.active
    ws_l.title = "ERP"
    ws_l.append(["order_id", "customer", "amount"])
    # Row 2: Exact match (1-to-1)
    ws_l.append(["ORD-001", "Alpha", 1000.0])
    # Rows 3-4: Pre-aggregated multi-line exact match (400 + 600 = 1000 vs right 1000)
    ws_l.append(["ORD-002", "Beta", 400.0])
    ws_l.append(["ORD-002", "Beta", 600.0])
    # Row 5: Value delta (exact key, left 1250 vs right 1200 => +50)
    ws_l.append(["ORD-003", "Gamma", 1250.0])
    # Row 6: Left-only (350)
    ws_l.append(["ORD-LEFT-ONLY", "Delta", 350.0])
    # Row 7: Key format collision — leading spaces & leading zeros (" 00102 " vs "102", same amount 500)
    ws_l.append([" 00102 ", "Epsilon", 500.0])
    # Row 8: Key format collision — case/dash difference ("INV-007" vs "inv7", left 820 vs right 800 => +20)
    ws_l.append(["INV-007", "Zeta", 820.0])
    # Rows 9-10: Duplicate-key collision (double-posted exact duplicate row: 300 + 300 vs right 300 => +300)
    ws_l.append(["ORD-DUP", "Eta", 300.0])
    ws_l.append(["ORD-DUP", "Eta", 300.0])
    wb_l.save(left_path)
    wb_l.close()

    right_path = tmp_path / "bank_ledger.xlsx"
    wb_r = openpyxl.Workbook()
    ws_r = wb_r.active
    ws_r.title = "Bank"
    ws_r.append(["ref_no", "payer", "settled_amount"])
    # Row 2: Exact match
    ws_r.append(["ORD-001", "Alpha", 1000.0])
    # Row 3: Matches pre-aggregated ORD-002
    ws_r.append(["ORD-002", "Beta", 1000.0])
    # Row 4: Value delta
    ws_r.append(["ORD-003", "Gamma", 1200.0])
    # Row 5: Right-only (275)
    ws_r.append(["ORD-RIGHT-ONLY", "Theta", 275.0])
    # Row 6: Key format collision target for " 00102 "
    ws_r.append(["102", "Epsilon", 500.0])
    # Row 7: Key format collision target for "INV-007"
    ws_r.append(["inv7", "Zeta", 800.0])
    # Row 8: Single posted entry for ORD-DUP
    ws_r.append(["ORD-DUP", "Eta", 300.0])
    wb_r.save(right_path)
    wb_r.close()

    return left_path, right_path


def test_reconciliation_summary_four_buckets_coords_and_bridge_closure(tmp_path: Path):
    """4-bucket Reconciliation Summary partitions all discrepancies exhaustively with exact coordinates and closed bridge."""
    left_path, right_path = _make_recon_workbooks(tmp_path)
    session_dir = tmp_path / "sess_recon"

    ctx = SessionContext(session_dir, workbook_path=left_path)
    try:
        # Register second workbook
        add_env = dispatch("_add_workbook", {"path": str(right_path)}, ctx)
        assert add_env.status == "ok"
        wb2_id = add_env.data["workbook"]["workbook_id"]
        assert wb2_id == "wb_02"

        # Normalize both tables into unified DuckDB
        n1 = dispatch(
            "normalize_region",
            {
                "workbook_id": "wb_01",
                "sheet": "ERP",
                "data_range": "A1:C10",
                "table_name": "erp_orders",
                "header_rows": [1],
            },
            ctx,
        )
        assert n1.status == "ok", n1

        n2 = dispatch(
            "normalize_region",
            {
                "workbook_id": "wb_02",
                "sheet": "Bank",
                "data_range": "A1:C8",
                "table_name": "bank_ledger",
                "header_rows": [1],
            },
            ctx,
        )
        assert n2.status == "ok", n2

        # Run internal _reconcile_tables RPC
        rec_env = dispatch(
            "_reconcile_tables",
            {
                "left_table": "erp_orders",
                "right_table": "bank_ledger",
                "left_key": "order_id",
                "right_key": "ref_no",
                "left_value": "amount",
                "right_value": "settled_amount",
                "tolerance": 0.01,
            },
            ctx,
            RuntimeContext(allowed_tables=["erp_orders", "bank_ledger"]),
        )
        assert rec_env.status == "ok", rec_env
        recon = rec_env.data

        # Exact totals:
        # Left = 1000 + (400+600) + 1250 + 350 + 500 + 820 + (300+300) = 5520
        # Right = 1000 + 1000 + 1200 + 275 + 500 + 800 + 300 = 5075
        # Raw difference = +445
        assert recon["left_total"] == pytest.approx(5520.0)
        assert recon["right_total"] == pytest.approx(5075.0)
        assert recon["raw_difference"] == pytest.approx(445.0)

        # Matched exact: ORD-001 (1000) + ORD-002 pre-aggregated (1000)
        assert recon["matched_exact_count"] == 2
        assert recon["pre_aggregated_keys_count"] >= 1

        # Bucket 1: left_only
        assert recon["left_only"]["count"] == 1
        assert recon["left_only"]["total_amount"] == pytest.approx(350.0)
        lo_sample = recon["left_only"]["samples"][0]
        assert lo_sample["key"] == "ORD-LEFT-ONLY"
        assert lo_sample["coords"][0]["workbook_id"] == "wb_01"
        assert lo_sample["coords"][0]["sheet"] == "ERP"
        assert lo_sample["coords"][0]["row"] == 6

        # Bucket 2: right_only
        assert recon["right_only"]["count"] == 1
        assert recon["right_only"]["total_amount"] == pytest.approx(275.0)
        ro_sample = recon["right_only"]["samples"][0]
        assert ro_sample["key"] == "ORD-RIGHT-ONLY"
        assert ro_sample["coords"][0]["workbook_id"] == "wb_02"
        assert ro_sample["coords"][0]["sheet"] == "Bank"
        assert ro_sample["coords"][0]["row"] == 5

        # Bucket 3: value_delta
        assert recon["value_delta"]["count"] == 1
        assert recon["value_delta"]["net_delta"] == pytest.approx(50.0)
        assert recon["value_delta"]["abs_delta"] == pytest.approx(50.0)
        vd_sample = recon["value_delta"]["samples"][0]
        assert vd_sample["key"] == "ORD-003"
        assert vd_sample["left_coords"][0]["workbook_id"] == "wb_01"
        assert vd_sample["left_coords"][0]["sheet"] == "ERP"
        assert vd_sample["left_coords"][0]["row"] == 5
        assert vd_sample["right_coords"][0]["workbook_id"] == "wb_02"
        assert vd_sample["right_coords"][0]["sheet"] == "Bank"
        assert vd_sample["right_coords"][0]["row"] == 4

        # Bucket 4: suspected_key_collision (2 format mismatches + 1 duplicate key)
        coll = recon["suspected_key_collision"]
        assert coll["count"] == 3
        assert coll["net_delta"] == pytest.approx(320.0)  # 0 + 20 + 300
        coll_by_norm = {item["normalized_key"]: item for item in coll["samples"]}
        assert "102" in coll_by_norm
        assert coll_by_norm["102"]["left_keys"] == [" 00102 "]
        assert coll_by_norm["102"]["right_keys"] == ["102"]
        assert coll_by_norm["102"]["left_coords"][0]["row"] == 7
        assert coll_by_norm["102"]["right_coords"][0]["row"] == 6
        assert "inv7" in coll_by_norm
        assert coll_by_norm["inv7"]["delta"] == pytest.approx(20.0)
        assert "orddup" in coll_by_norm
        assert coll_by_norm["orddup"]["collision_type"] == "duplicate_key"
        assert coll_by_norm["orddup"]["delta"] == pytest.approx(300.0)
        assert sorted(c["row"] for c in coll_by_norm["orddup"]["left_coords"]) == [9, 10]
        assert coll_by_norm["orddup"]["right_coords"][0]["row"] == 8

        # Bridge closure check: 350 - 275 + 50 + 320 == 445
        bridge = recon["bridge"]
        assert bridge["closed"] is True
        assert bridge["explained_difference"] == pytest.approx(445.0)
        assert abs(bridge["residual"]) <= 0.01
    finally:
        ctx.close()


def _make_consolidation_workbooks(tmp_path: Path) -> tuple[Path, Path]:
    """Create two regional sales workbooks for multi-workbook consolidation & Workbook Diff tests."""
    wb1_path = tmp_path / "north_q1.xlsx"
    wb1 = openpyxl.Workbook()
    ws1 = wb1.active
    ws1.title = "Sales"
    ws1.append(["region", "sku", "revenue", "cost"])
    ws1.append(["North", "SKU-A", 1000.0, 600.0])
    ws1.append(["North", "SKU-B", 1500.0, 900.0])
    wb1.save(wb1_path)
    wb1.close()

    wb2_path = tmp_path / "south_q1.xlsx"
    wb2 = openpyxl.Workbook()
    ws2 = wb2.active
    ws2.title = "Sales"
    ws2.append(["region", "sku", "revenue", "cost"])
    ws2.append(["South", "SKU-A", 2000.0, 1100.0])
    ws2.append(["South", "SKU-B", 2500.0, 1400.0])
    wb2.save(wb2_path)
    wb2.close()

    return wb1_path, wb2_path


def test_transform_workbook_emits_business_diff_formula_groups_calibers_and_sidecar(tmp_path: Path):
    """Multi-workbook consolidation -> formula-bearing Derived Workbook -> full business Workbook Diff + sidecar + _workbook_diff RPC."""
    wb1_path, wb2_path = _make_consolidation_workbooks(tmp_path)
    sha1_before = _sha256(wb1_path)
    sha2_before = _sha256(wb2_path)

    session_dir = tmp_path / "sess_diff"
    ctx = SessionContext(session_dir, workbook_path=wb1_path)
    try:
        add_env = dispatch("_add_workbook", {"path": str(wb2_path)}, ctx)
        assert add_env.status == "ok"

        n1 = dispatch(
            "normalize_region",
            {"workbook_id": "wb_01", "sheet": "Sales", "data_range": "A1:D3", "table_name": "north_sales", "header_rows": [1]},
            ctx,
        )
        assert n1.status == "ok", n1
        n2 = dispatch(
            "normalize_region",
            {"workbook_id": "wb_02", "sheet": "Sales", "data_range": "A1:D3", "table_name": "south_sales", "header_rows": [1]},
            ctx,
        )
        assert n2.status == "ok", n2

        script = """
import duckdb
import openpyxl

con = duckdb.connect()
rows = con.execute(
    "SELECT region, sku, revenue, cost FROM read_parquet(?) "
    "UNION ALL SELECT region, sku, revenue, cost FROM read_parquet(?)",
    [TABLES["north_sales"], TABLES["south_sales"]],
).fetchall()

wb = openpyxl.Workbook()
ws_det = wb.active
ws_det.title = "Detail"
ws_det.append(["region", "sku", "revenue", "cost", "margin"])
total_rev = 0.0
for idx, (reg, sku, rev, cost) in enumerate(rows):
    r = idx + 2
    rev_f = float(rev)
    cost_f = float(cost)
    total_rev += rev_f
    ws_det.append([reg, sku, rev_f, cost_f, f"=C{r}-D{r}"])
    ws_det[f"C{r}"].number_format = "#,##0.00"
    ws_det[f"D{r}"].number_format = "#,##0.00"
    ws_det[f"E{r}"].number_format = "#,##0.00"
ws_det.freeze_panes = "A2"
for col in ("A", "B", "C", "D", "E"):
    ws_det.column_dimensions[col].width = 16

ws_map = wb.create_sheet("RateCard")
ws_map.append(["sku", "target_margin_pct"])
ws_map.append(["SKU-A", 0.42])
ws_map.append(["SKU-B", 0.40])
ws_map.freeze_panes = "A2"
ws_map.column_dimensions["A"].width = 14
ws_map.column_dimensions["B"].width = 20

ws_sum = wb.create_sheet("Summary")
ws_sum.append(["region", "sku", "total_revenue", "target_margin_pct"])
combos = [("North", "SKU-A"), ("North", "SKU-B"), ("South", "SKU-A"), ("South", "SKU-B")]
for i, (reg, sku) in enumerate(combos, start=2):
    ws_sum[f"A{i}"] = reg
    ws_sum[f"B{i}"] = sku
    ws_sum[f"C{i}"] = f'=SUMIFS(Detail!$C$2:$C$5, Detail!$A$2:$A$5, A{i}, Detail!$B$2:$B$5, B{i})'
    ws_sum[f"D{i}"] = f'=_xlfn.XLOOKUP(B{i}, RateCard!$A$2:$A$3, RateCard!$B$2:$B$3, 0)'
    ws_sum[f"C{i}"].number_format = "#,##0.00"
    ws_sum[f"D{i}"].number_format = "0.0%"

ws_sum["A6"] = "Grand Total"
ws_sum["C6"] = "=SUM(C2:C5)"
ws_sum["C6"].number_format = "#,##0.00"
ws_sum["D6"] = "=SUM(Detail!D2:D5)"
ws_sum["D6"].number_format = "#,##0.00"
ws_sum["A7"] = "Verified Revenue Checksum"
ws_sum["C7"] = total_rev
ws_sum["C7"].number_format = "#,##0.00"
ws_sum.freeze_panes = "A2"
for col in ("A", "B", "C", "D"):
    ws_sum.column_dimensions[col].width = 24

wb.save(OUTPUT_PATH)
"""
        tx = dispatch(
            "transform_workbook",
            {
                "output_filename": "q1_consolidated.xlsx",
                "write_mode": "clean_rebuild",
                "base_workbook_id": "wb_01",
                "source_workbook_ids": ["wb_01", "wb_02"],
                "python_script": script,
                "expected_checks": [
                    {
                        "name": "grand_total_revenue",
                        "sheet": "Summary",
                        "cell": "C7",
                        "sql": "SELECT (SELECT SUM(revenue) FROM north_sales) + (SELECT SUM(revenue) FROM south_sales)",
                    }
                ],
                "description": "Consolidated Q1 North + South with live SUMIFS/XLOOKUP/SUM formulas",
            },
            ctx,
            RuntimeContext(allowed_tables=["north_sales", "south_sales"]),
        )
        assert tx.status == "ok", tx
        diff = tx.data["workbook_diff"]
        assert diff["status"] == "computed"
        assert set(diff["added_sheets"]) == {"Detail", "RateCard", "Summary"}
        assert diff["removed_sheets"] == ["Sales"]
        assert diff["row_deltas"]["Detail"]["after"] == 5
        assert diff["row_deltas"]["Summary"]["after"] == 7
        assert diff["col_deltas"]["Detail"]["after"] == 5

        # Formula template groups must normalize _xlfn.XLOOKUP -> XLOOKUP and group counts accurately
        groups_by_pattern = {g["pattern"]: g for g in diff["formula_template_groups"]}
        assert groups_by_pattern["SUMIFS"]["count"] == 4
        assert groups_by_pattern["SUMIFS"]["label"] == "SUMIFS × 4"
        assert groups_by_pattern["XLOOKUP"]["count"] == 4
        assert groups_by_pattern["XLOOKUP"]["label"] == "XLOOKUP × 4"
        assert groups_by_pattern["SUM"]["count"] == 2
        assert groups_by_pattern["SUM"]["label"] == "SUM × 2"
        assert groups_by_pattern["ARITHMETIC"]["count"] == 4

        # Changed cell samples present & capped
        assert diff["changed_cells_total"] > 0
        assert len(diff["changed_cell_samples"]) > 0
        assert len(diff["changed_cell_samples"]) <= 50

        # Caliber comparison verified against source DuckDB total (1000+1500+2000+2500 = 7000)
        calibers = {c["label"]: c for c in diff["caliber_comparisons"]}
        assert "grand_total_revenue" in calibers
        assert calibers["grand_total_revenue"]["source_value"] == pytest.approx(7000.0)
        assert calibers["grand_total_revenue"]["derived_value"] == pytest.approx(7000.0)
        assert calibers["grand_total_revenue"]["matched"] is True

        # Sidecar diff JSON persisted next to deliverable
        deliverable_path = Path(tx.data["deliverable_path"])
        sidecar_path = deliverable_path.with_name(f"{deliverable_path.name}.diff.json")
        assert sidecar_path.exists()

        # Internal _workbook_diff RPC loads persisted sidecar and can also attach reconciliation on demand
        rpc_env = dispatch("_workbook_diff", {"filename": deliverable_path.name}, ctx)
        assert rpc_env.status == "ok", rpc_env
        assert rpc_env.data["status"] == "computed"
        assert rpc_env.data["formula_template_groups"] == diff["formula_template_groups"]

        # Recompute with attached 4-bucket reconciliation between north_sales and south_sales on sku
        rpc_recon = dispatch(
            "_workbook_diff",
            {
                "filename": deliverable_path.name,
                "recompute": True,
                "reconciliation": {
                    "left_table": "north_sales",
                    "right_table": "south_sales",
                    "left_key": "sku",
                    "right_key": "sku",
                    "left_value": "revenue",
                    "right_value": "revenue",
                },
            },
            ctx,
            RuntimeContext(allowed_tables=["north_sales", "south_sales"]),
        )
        assert rpc_recon.status == "ok", rpc_recon
        assert rpc_recon.data["reconciliation_summary"] is not None
        assert rpc_recon.data["reconciliation_summary"]["value_delta"]["count"] == 2
        assert rpc_recon.data["reconciliation_summary"]["bridge"]["closed"] is True

        # Path traversal confinement
        bad_env = dispatch("_workbook_diff", {"filename": "../session.duckdb"}, ctx)
        assert bad_env.status == "error"
        assert bad_env.error_code == "INVALID_PARAMS"

        # Zero source mutation
        assert _sha256(wb1_path) == sha1_before
        assert _sha256(wb2_path) == sha2_before
    finally:
        ctx.close()


def test_copy_augment_workbook_diff_tracks_modified_sheets_and_cell_deltas(tmp_path: Path):
    """copy_augment mode tracks modified_sheets, row/col deltas, and before->after cell diffs."""
    wb1_path, _ = _make_consolidation_workbooks(tmp_path)
    sha_before = _sha256(wb1_path)
    session_dir = tmp_path / "sess_copy_diff"

    ctx = SessionContext(session_dir, workbook_path=wb1_path)
    try:
        script = """
import openpyxl
wb = openpyxl.load_workbook(BASE_COPY_PATH)
ws = wb["Sales"]
ws["E1"] = "margin"
ws["E2"] = "=C2-D2"
ws["E3"] = "=C3-D3"
ws["E2"].number_format = "#,##0.00"
ws["E3"].number_format = "#,##0.00"
ws["C2"] = 1100.0
ws["A4"] = "Total"
ws["C4"] = "=SUM(C2:C3)"
ws["C4"].number_format = "#,##0.00"
ws.freeze_panes = "A2"
for col in ("A", "B", "C", "D", "E"):
    ws.column_dimensions[col].width = 16
wb.save(OUTPUT_PATH)
"""
        tx = dispatch(
            "transform_workbook",
            {
                "output_filename": "north_augmented.xlsx",
                "write_mode": "copy_augment",
                "base_workbook_id": "wb_01",
                "python_script": script,
                "description": "Augment Sales with margin column and total row",
            },
            ctx,
        )
        assert tx.status == "ok", tx
        diff = tx.data["workbook_diff"]
        assert diff["status"] == "computed"
        assert diff["added_sheets"] == []
        assert diff["removed_sheets"] == []
        assert diff["modified_sheets"] == ["Sales"]
        assert diff["row_deltas"]["Sales"] == {"before": 3, "after": 4, "delta": 1}
        assert diff["col_deltas"]["Sales"] == {"before": 4, "after": 5, "delta": 1}

        samples_by_cell = {(s["sheet"], s["cell"]): s for s in diff["changed_cell_samples"]}
        assert ("Sales", "C2") in samples_by_cell
        assert samples_by_cell[("Sales", "C2")]["change_type"] == "modified"
        assert samples_by_cell[("Sales", "C2")]["before"] == pytest.approx(1000.0)
        assert samples_by_cell[("Sales", "C2")]["after"] == pytest.approx(1100.0)
        assert ("Sales", "E2") in samples_by_cell
        assert samples_by_cell[("Sales", "E2")]["change_type"] == "added"
        assert samples_by_cell[("Sales", "E2")]["formula"] == "=C2-D2"

        assert _sha256(wb1_path) == sha_before
    finally:
        ctx.close()
