"""Tests for Ticket 01: Multi-Workbook Workspace, Large-Table Fast-Path, Promotion & DuckDB Provenance."""

from __future__ import annotations

import hashlib
from pathlib import Path

import openpyxl
import pytest

from sheetlens_engine.contracts import ToolEnvelope
from sheetlens_engine.session import SessionContext
from sheetlens_engine.worker import handle_request


def _call(ctx: SessionContext, method: str, params: dict | None = None, runtime: dict | None = None) -> dict:
    req: dict = {"id": 1, "method": method, "params": params or {}}
    if runtime is not None:
        req["runtime"] = runtime
    frame = handle_request(req, ctx)
    ToolEnvelope.model_validate(frame["result"])
    return frame["result"]


def _make_sales_wb(path: Path, *, sheet_name: str, rows: list[list], total_val: float) -> Path:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = sheet_name
    ws.append(["region", "sku", "amount"])
    for r in rows:
        ws.append(r)
    ws.append(["合计", None, total_val])
    wb.save(path)
    return path


def _make_targets_wb(path: Path) -> Path:
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Targets"
    ws.append(["region", "target", "owner"])
    ws.append(["East", 500, "Alice"])
    ws.append(["West", 300, "Bob"])
    ws.append(["North", 200, "Carol"])
    wb.save(path)
    return path


# ---------------------------------------------------------------------------
# Slice 1: Multi-Workbook Registry, RPCs, Inspect/Search/Peek/Viewport
# ---------------------------------------------------------------------------


def test_workspace_register_list_remove_and_reopen_persistence(tmp_path):
    wb1 = _make_sales_wb(
        tmp_path / "q1_sales.xlsx",
        sheet_name="Q1",
        rows=[["East", "SKU-A", 120], ["West", "SKU-B", 80]],
        total_val=200,
    )
    wb2 = _make_targets_wb(tmp_path / "targets.xlsx")
    sess = tmp_path / "sess"

    expected_sha1 = hashlib.sha256(wb1.read_bytes()).hexdigest()
    expected_sha2 = hashlib.sha256(wb2.read_bytes()).hexdigest()

    with SessionContext(sess, wb1) as ctx:
        # Initially wb_01 is registered
        listed1 = _call(ctx, "_list_workbooks")
        assert listed1["status"] == "ok"
        assert len(listed1["data"]["workbooks"]) == 1
        e1 = listed1["data"]["workbooks"][0]
        assert e1["workbook_id"] == "wb_01"
        assert e1["filename"] == "q1_sales.xlsx"
        assert e1["sha256"] == expected_sha1
        assert e1["sheet_names"] == ["Q1"]
        assert e1["row_counts"] == {"Q1": 4}
        assert e1["col_counts"] == {"Q1": 3}
        assert e1["fast_path"] is False
        assert e1["has_complex_objects"] == {"charts": False, "pivot_tables": False, "vba": False}

        # Add wb_02 mid-session
        added = _call(ctx, "_add_workbook", {"path": str(wb2), "filename": "annual_targets.xlsx"})
        assert added["status"] == "ok"
        e2 = added["data"]["workbook"]
        assert e2["workbook_id"] == "wb_02"
        assert e2["filename"] == "annual_targets.xlsx"
        assert e2["sha256"] == expected_sha2
        assert e2["sheet_names"] == ["Targets"]
        assert e2["row_counts"] == {"Targets": 4}
        assert e2["col_counts"] == {"Targets": 3}
        assert len(added["data"]["workbooks"]) == 2

        # inspect_workbook defaults to wb_01 and includes compact workbooks overview when >1 loaded
        insp1 = _call(ctx, "inspect_workbook")
        assert insp1["status"] == "ok"
        assert insp1["data"]["workbook_id"] == "wb_01"
        assert insp1["data"]["workbook_name"] == "q1_sales.xlsx"
        assert len(insp1["data"]["workbooks"]) == 2
        assert [w["workbook_id"] for w in insp1["data"]["workbooks"]] == ["wb_01", "wb_02"]

        # inspect_workbook on wb_02
        insp2 = _call(ctx, "inspect_workbook", {"workbook_id": "wb_02"})
        assert insp2["status"] == "ok"
        assert insp2["data"]["workbook_id"] == "wb_02"
        assert insp2["data"]["workbook_name"] == "annual_targets.xlsx"
        assert [s["name"] for s in insp2["data"]["sheets"]] == ["Targets"]

        # Unknown workbook_id returns WORKBOOK_NOT_FOUND
        bad = _call(ctx, "inspect_workbook", {"workbook_id": "wb_99"})
        assert bad["status"] == "error" and bad["error_code"] == "WORKBOOK_NOT_FOUND"

    # Reopen session (simulating worker restart): both wb_01 and wb_02 survive in session.duckdb
    with SessionContext(sess, wb1) as ctx2:
        listed_after = _call(ctx2, "_list_workbooks")
        assert listed_after["status"] == "ok"
        assert [w["workbook_id"] for w in listed_after["data"]["workbooks"]] == ["wb_01", "wb_02"]

        # Remove wb_02
        removed = _call(ctx2, "_remove_workbook", {"workbook_id": "wb_02"})
        assert removed["status"] == "ok"
        assert removed["data"]["removed_workbook_id"] == "wb_02"
        assert [w["workbook_id"] for w in removed["data"]["workbooks"]] == ["wb_01"]

        # Removing again fails with WORKBOOK_NOT_FOUND
        rem_again = _call(ctx2, "_remove_workbook", {"workbook_id": "wb_02"})
        assert rem_again["status"] == "error" and rem_again["error_code"] == "WORKBOOK_NOT_FOUND"


def test_cross_workbook_search_peek_and_viewport_slice(tmp_path):
    wb1 = _make_sales_wb(
        tmp_path / "sales_east.xlsx",
        sheet_name="Sales",
        rows=[["East", "SKU-100", 250], ["West", "SKU-200", 150]],
        total_val=400,
    )
    wb2 = _make_targets_wb(tmp_path / "targets.xlsx")

    with SessionContext(tmp_path / "sess", wb1) as ctx:
        assert _call(ctx, "_add_workbook", {"path": str(wb2)})["status"] == "ok"

        # Default search_workbook searches wb_01 only
        s1 = _call(ctx, "search_workbook", {"query": "East"})
        assert s1["status"] == "ok"
        assert s1["data"]["workbook_id"] == "wb_01"
        assert s1["data"]["total_matches"] == 1
        assert s1["data"]["matches"][0]["workbook_id"] == "wb_01"

        # Targeted search on wb_02
        s2 = _call(ctx, "search_workbook", {"workbook_id": "wb_02", "query": "Alice"})
        assert s2["status"] == "ok"
        assert s2["data"]["workbook_id"] == "wb_02"
        assert s2["data"]["total_matches"] == 1
        assert s2["data"]["matches"][0]["workbook_id"] == "wb_02"
        assert s2["data"]["matches"][0]["sheet"] == "Targets"

        # Cross-workbook search with workbook_id="all"
        s_all = _call(ctx, "search_workbook", {"workbook_id": "all", "query": "East"})
        assert s_all["status"] == "ok"
        assert s_all["data"]["workbook_id"] == "all"
        assert s_all["data"]["total_matches"] == 2
        assert [(m["workbook_id"], m["sheet"]) for m in s_all["data"]["matches"]] == [
            ("wb_01", "Sales"),
            ("wb_02", "Targets"),
        ]

        # peek_region on wb_02
        pk2 = _call(ctx, "peek_region", {"workbook_id": "wb_02", "sheet": "Targets", "range": "A1:C4"})
        assert pk2["status"] == "ok"
        assert pk2["data"]["workbook_id"] == "wb_02"
        assert pk2["data"]["rows_returned"] == 4
        assert pk2["data"]["rows"][1]["cells"][2]["value"] == "Alice"

        # _viewport_slice on wb_02
        vp2 = _call(ctx, "_viewport_slice", {"workbook_id": "wb_02", "sheet": "Targets", "start_row": 1, "end_row": 4})
        assert vp2["status"] == "ok"
        assert vp2["data"]["workbook_id"] == "wb_02"
        assert vp2["data"]["total_rows"] == 4
        assert vp2["data"]["rows"][2]["cells"][2]["value"] == "Bob"


# ---------------------------------------------------------------------------
# Slice 2: Multi-File Normalization, __src_workbook & 3-Tier Provenance
# ---------------------------------------------------------------------------


def test_multi_workbook_normalize_src_workbook_and_cross_workbook_sql_provenance(tmp_path):
    wb1 = _make_sales_wb(
        tmp_path / "q1_sales.xlsx",
        sheet_name="Sales",
        rows=[["East", "SKU-1", 100], ["West", "SKU-2", 60]],
        total_val=160,
    )
    wb2 = _make_sales_wb(
        tmp_path / "q2_sales.xlsx",
        sheet_name="Sales",
        rows=[["East", "SKU-1", 150], ["West", "SKU-2", 90]],
        total_val=240,
    )
    wb3 = _make_targets_wb(tmp_path / "targets.xlsx")

    # Build a larger wb4 (>20 detail rows) for group_compressed multi-workbook provenance check
    wb4_path = tmp_path / "bulk_sales.xlsx"
    wb4 = openpyxl.Workbook()
    ws4 = wb4.active
    ws4.title = "Bulk"
    ws4.append(["region", "amount"])
    for i in range(25):
        ws4.append(["East" if i < 15 else "West", 10])
    ws4.append(["合计", 250])
    wb4.save(wb4_path)

    with SessionContext(tmp_path / "sess", wb1) as ctx:
        assert _call(ctx, "_add_workbook", {"path": str(wb2)})["status"] == "ok"
        assert _call(ctx, "_add_workbook", {"path": str(wb3)})["status"] == "ok"
        assert _call(ctx, "_add_workbook", {"path": str(wb4_path)})["status"] == "ok"

        n1 = _call(ctx, "normalize_region", {"workbook_id": "wb_01", "sheet": "Sales", "region_id": "Sales!R1", "table_name": "sales_q1"})
        assert n1["status"] == "ok"
        assert n1["data"]["workbook_id"] == "wb_01"

        n2 = _call(ctx, "normalize_region", {"workbook_id": "wb_02", "sheet": "Sales", "region_id": "Sales!R1", "table_name": "sales_q2"})
        assert n2["status"] == "ok"
        assert n2["data"]["workbook_id"] == "wb_02"

        n3 = _call(ctx, "normalize_region", {"workbook_id": "wb_03", "sheet": "Targets", "region_id": "Targets!R1", "table_name": "targets"})
        assert n3["status"] == "ok"
        assert n3["data"]["workbook_id"] == "wb_03"

        n4 = _call(ctx, "normalize_region", {"workbook_id": "wb_04", "sheet": "Bulk", "region_id": "Bulk!R1", "table_name": "bulk_sales"})
        assert n4["status"] == "ok"
        assert n4["data"]["workbook_id"] == "wb_04"

        # 1. Physical DuckDB table persists __src_workbook, and SELECT * hides it unless requested
        star = _call(ctx, "query_canonical", {"sql": "SELECT * FROM sales_q2 ORDER BY region"})
        assert star["status"] == "ok"
        assert [c["name"] for c in star["data"]["columns"]] == ["region", "sku", "amount"]

        explicit = _call(ctx, "query_canonical", {"sql": "SELECT region, __src_workbook, __src_sheet, __src_row FROM sales_q2 ORDER BY __src_row"})
        assert explicit["status"] == "ok"
        assert explicit["data"]["preview_rows"] == [
            {"region": "East", "__src_workbook": "wb_02", "__src_sheet": "Sales", "__src_row": 2},
            {"region": "West", "__src_workbook": "wb_02", "__src_sheet": "Sales", "__src_row": 3},
        ]

        # 2. row_exact provenance in multi-workbook session carries workbook_id
        p_exact = explicit["data"]["provenance"]
        assert p_exact["granularity"] == "row_exact"
        assert p_exact["workbooks"] == {"sales_q2": "wb_02"}
        assert p_exact["exact_cells"][0]["workbook_id"] == "wb_02"
        assert p_exact["group_ranges"][0]["workbook_id"] == "wb_02"
        assert p_exact["excluded_summary_rows"][0]["workbook_id"] == "wb_02"

        # 3. group_compressed provenance in multi-workbook session carries workbook_id
        q_grp = _call(ctx, "query_canonical", {"sql": "SELECT region, sum(amount) AS total FROM bulk_sales GROUP BY region ORDER BY region"})
        assert q_grp["status"] == "ok"
        p_grp = q_grp["data"]["provenance"]
        assert p_grp["granularity"] == "group_compressed"
        assert p_grp["workbooks"] == {"bulk_sales": "wb_04"}
        assert all(gr["workbook_id"] == "wb_04" for gr in p_grp["group_ranges"])
        assert p_grp["excluded_summary_rows"][0]["workbook_id"] == "wb_04"

        # 4. Cross-workbook JOIN provenance (query_scoped) attributes both wb_01 and wb_03
        q_join = _call(
            ctx,
            "query_canonical",
            {
                "sql": (
                    "SELECT s.region, s.amount, t.target, t.owner "
                    "FROM sales_q1 s JOIN targets t ON s.region = t.region ORDER BY s.region"
                )
            },
        )
        assert q_join["status"] == "ok"
        assert q_join["data"]["preview_rows"] == [
            {"region": "East", "amount": 100, "target": 500, "owner": "Alice"},
            {"region": "West", "amount": 60, "target": 300, "owner": "Bob"},
        ]
        p_join = q_join["data"]["provenance"]
        assert p_join["granularity"] == "query_scoped"
        assert p_join["tables"] == ["sales_q1", "targets"]
        assert p_join["workbooks"] == {"sales_q1": "wb_01", "targets": "wb_03"}
        assert {(gr["table_id"], gr["workbook_id"]) for gr in p_join["group_ranges"]} == {
            ("sales_q1", "wb_01"),
            ("targets", "wb_03"),
        }
        assert p_join["excluded_summary_rows"] == [
            {"table_id": "sales_q1", "sheet": "Sales", "row": 4, "level": "total", "workbook_id": "wb_01"}
        ]

        # 5. Cross-workbook UNION ALL provenance attributes both wb_01 and wb_02
        q_union = _call(
            ctx,
            "query_canonical",
            {
                "sql": (
                    "SELECT region, sum(amount) AS total_h1 FROM ("
                    "SELECT region, amount FROM sales_q1 "
                    "UNION ALL "
                    "SELECT region, amount FROM sales_q2"
                    ") combined GROUP BY region ORDER BY region"
                )
            },
        )
        assert q_union["status"] == "ok"
        assert q_union["data"]["preview_rows"] == [
            {"region": "East", "total_h1": 250},
            {"region": "West", "total_h1": 150},
        ]
        p_union = q_union["data"]["provenance"]
        assert p_union["granularity"] == "query_scoped"
        assert p_union["tables"] == ["sales_q1", "sales_q2"]
        assert p_union["workbooks"] == {"sales_q1": "wb_01", "sales_q2": "wb_02"}
        assert {(gr["table_id"], gr["workbook_id"]) for gr in p_union["group_ranges"]} == {
            ("sales_q1", "wb_01"),
            ("sales_q2", "wb_02"),
        }
        assert len(p_union["excluded_summary_rows"]) == 2

        # 6. Export clean_csv strips __src_workbook too
        exp = _call(ctx, "export_deliverable", {"format": "clean_csv", "table_ids": ["sales_q2"]})
        assert exp["status"] == "ok"
        csv_text = Path(exp["data"]["artifact_path"]).read_text(encoding="utf-8")
        assert "__src_workbook" not in csv_text
        assert "__src_sheet" not in csv_text


# ---------------------------------------------------------------------------
# Slice 3: Large-Table OOM Protection & DuckDB Direct-Load Fast-Path
# ---------------------------------------------------------------------------


def test_per_file_size_limit_enforced_via_env_and_param(tmp_path, monkeypatch):
    # Create a ~150KB CSV
    csv_path = tmp_path / "sized.csv"
    lines = ["id,region,amount"] + [f"ORD-{i:06d},East,{i * 10}" for i in range(5000)]
    csv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    # Enforce 0.05 MB (~50 KB) via env var
    monkeypatch.setenv("SHEETLENS_MAX_UPLOAD_MB", "0.05")
    with SessionContext(tmp_path / "sess_env", csv_path) as ctx:
        res = _call(ctx, "inspect_workbook")
        assert res["status"] == "error"
        assert res["error_code"] == "FILE_TOO_LARGE"

    # Also enforced via _add_workbook explicit max_upload_mb
    monkeypatch.delenv("SHEETLENS_MAX_UPLOAD_MB", raising=False)
    small_wb = _make_targets_wb(tmp_path / "small.xlsx")
    with SessionContext(tmp_path / "sess_param", small_wb) as ctx:
        res = _call(ctx, "_add_workbook", {"path": str(csv_path), "max_upload_mb": 0.05})
        assert res["status"] == "error"
        assert res["error_code"] == "FILE_TOO_LARGE"


def test_large_flat_csv_streams_via_duckdb_fast_path_without_cell_dict(tmp_path, monkeypatch):
    monkeypatch.setenv("SHEETLENS_FAST_PATH_ROW_THRESHOLD", "100")
    csv_path = tmp_path / "big_orders.csv"
    lines = ["order_id,region,amount"]
    for i in range(1, 351):
        reg = "East" if i % 2 == 0 else "West"
        lines.append(f"000{i:06d},{reg},{i * 10}")
    csv_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    with SessionContext(tmp_path / "sess", csv_path) as ctx:
        insp = _call(ctx, "inspect_workbook")
        assert insp["status"] == "ok"
        assert insp["data"]["fast_path"] is True
        sh_map = insp["data"]["sheets"][0]
        assert sh_map["max_row"] == 351
        assert sh_map["max_col"] == 3
        assert sh_map["dimensions"] == "A1:C351"

        # Zero CellRecord dict materialization!
        wb = ctx.workbook("wb_01")
        assert wb.fast_path is True
        assert len(wb.sheets[0].cells) == 0

        # Paged peek_region via DuckDB LIMIT/OFFSET
        pk = _call(ctx, "peek_region", {"sheet": "big_orders", "range": "A200:C220", "max_rows": 10})
        assert pk["status"] == "ok"
        assert pk["data"]["rows_returned"] == 10
        assert pk["data"]["truncated"] is True
        assert pk["data"]["rows"][0]["row"] == 200
        assert pk["data"]["rows"][0]["cells"][0]["value"] == "000000199"

        # Paged _viewport_slice via DuckDB
        vp = _call(ctx, "_viewport_slice", {"sheet": "big_orders", "start_row": 340, "end_row": 351})
        assert vp["status"] == "ok"
        assert vp["data"]["total_rows"] == 351
        assert vp["data"]["rows"][-1]["row"] == 351
        assert vp["data"]["has_more"] is False

        # search_workbook on fast-path CSV
        srch = _call(ctx, "search_workbook", {"query": "000000250"})
        assert srch["status"] == "ok"
        assert srch["data"]["total_matches"] == 1
        assert srch["data"]["matches"][0]["cell"] == "A251"

        # normalize_region + query_canonical on fast-path CSV preserves leading zeros & __src_workbook
        norm = _call(ctx, "normalize_region", {"sheet": "big_orders", "region_id": "big_orders!R1", "table_name": "big_orders"})
        assert norm["status"] == "ok", norm
        assert norm["data"]["row_count"] == 350

        q = _call(ctx, "query_canonical", {"sql": "SELECT region, count(*) AS cnt, sum(amount) AS total FROM big_orders GROUP BY region ORDER BY region"})
        assert q["status"] == "ok"
        assert q["data"]["preview_rows"][0]["cnt"] == 175
        assert q["data"]["preview_rows"][1]["cnt"] == 175
        assert q["data"]["provenance"]["workbooks"] == {"big_orders": "wb_01"}


def test_large_flat_xlsx_fast_path_and_formula_merge_guards(tmp_path, monkeypatch):
    monkeypatch.setenv("SHEETLENS_FAST_PATH_ROW_THRESHOLD", "100")

    # 1. Pure flat .xlsx (6,000 rows -> exercises multi-batch 5,000-row streaming!) with no merges, no formulas
    flat_path = tmp_path / "flat_6k.xlsx"
    wb = openpyxl.Workbook(write_only=True)
    ws = wb.create_sheet("Data")
    ws.append(["id", "region", "amount"])
    for i in range(1, 6001):
        ws.append([f"ID-{i:05d}", "North" if i % 3 == 0 else "South", i])
    wb.save(flat_path)

    with SessionContext(tmp_path / "sess_flat", flat_path) as ctx:
        insp = _call(ctx, "inspect_workbook")
        assert insp["status"] == "ok"
        assert insp["data"]["fast_path"] is True
        assert insp["data"]["sheets"][0]["max_row"] == 6001
        assert len(ctx.workbook("wb_01").sheets[0].cells) == 0

        pk = _call(ctx, "peek_region", {"sheet": "Data", "range": "A5995:C6001", "max_rows": 10})
        assert pk["status"] == "ok"
        assert pk["data"]["rows"][-1]["row"] == 6001
        assert pk["data"]["rows"][-1]["cells"][0]["value"] == "ID-06000"

        norm = _call(ctx, "normalize_region", {"sheet": "Data", "region_id": "Data!R1", "table_name": "flat_data"})
        assert norm["status"] == "ok", norm
        assert norm["data"]["row_count"] == 6000
        q = _call(ctx, "query_canonical", {"sql": "SELECT count(*) AS n, sum(amount) AS s FROM flat_data"})
        assert q["status"] == "ok"
        assert q["data"]["preview_rows"] == [{"n": 6000, "s": 6000 * 6001 // 2}]

    # 2. Large flat .xlsx WITH an uncached formula (<f> present): pre-scan guard MUST NOT bypass G4_FORMULA_FIDELITY!
    formula_path = tmp_path / "large_with_formula.xlsx"
    wb_f = openpyxl.Workbook()
    ws_f = wb_f.active
    ws_f.title = "Calc"
    ws_f.append(["region", "a", "b", "total"])
    for i in range(2, 130):
        ws_f.append(["East", i, i * 2, f"=B{i}+C{i}"])  # openpyxl writes uncached <f> without <v>!
    wb_f.save(formula_path)

    with SessionContext(tmp_path / "sess_formula", formula_path) as ctx:
        insp_f = _call(ctx, "inspect_workbook")
        assert insp_f["status"] == "ok"
        assert insp_f["data"]["fast_path"] is False
        assert insp_f["data"]["sheets"][0]["uncached_formulas"] == 128

        blocked = _call(ctx, "normalize_region", {"sheet": "Calc", "region_id": "Calc!R1", "table_name": "calc"})
        assert blocked["status"] == "hard_blocked"
        assert blocked["error_code"] == "UNCACHED_FORMULA"

    # 3. Large .xlsx WITH merged cells (<mergeCells> non-empty): pre-scan guard disables fast-path
    merged_path = tmp_path / "large_merged.xlsx"
    wb_m = openpyxl.Workbook()
    ws_m = wb_m.active
    ws_m.title = "Merged"
    ws_m["A1"] = "Banner"
    ws_m.merge_cells("A1:C1")
    ws_m.append(["k", "v", "note"])
    for i in range(130):
        ws_m.append([f"K{i}", i, "ok"])
    wb_m.save(merged_path)

    with SessionContext(tmp_path / "sess_merged", merged_path) as ctx:
        insp_m = _call(ctx, "inspect_workbook")
        assert insp_m["status"] == "ok"
        assert insp_m["data"]["fast_path"] is False
        assert insp_m["data"]["sheets"][0]["merged_ranges"] == 1

    # 4. Large flat .xlsx with formula error token literal (#DIV/0!) is caught by fast-path error scanner -> G4 HARD_BLOCK
    err_path = tmp_path / "flat_err_token.xlsx"
    wb_e = openpyxl.Workbook(write_only=True)
    ws_e = wb_e.create_sheet("ErrData")
    ws_e.append(["region", "amount"])
    for i in range(1, 130):
        ws_e.append(["East", "#DIV/0!" if i == 50 else i * 10])
    wb_e.save(err_path)

    with SessionContext(tmp_path / "sess_err", err_path) as ctx:
        insp_e = _call(ctx, "inspect_workbook")
        assert insp_e["status"] == "ok"
        assert insp_e["data"]["fast_path"] is True
        assert insp_e["data"]["sheets"][0]["formula_errors"] == 1

        blocked_e = _call(ctx, "normalize_region", {"sheet": "ErrData", "region_id": "ErrData!R1", "table_name": "err_data"})
        assert blocked_e["status"] == "hard_blocked"
        assert blocked_e["error_code"] == "FORMULA_ERROR"


# ---------------------------------------------------------------------------
# Slice 4: Promote Verified Derived Workbook (with static_only_uncached guard)
# ---------------------------------------------------------------------------


def test_promote_derived_workbook_preserves_duckdb_and_guards_static_only_uncached(tmp_path):
    wb1 = _make_sales_wb(
        tmp_path / "source_q1.xlsx",
        sheet_name="Sales",
        rows=[["East", "SKU-1", 100], ["West", "SKU-2", 200]],
        total_val=300,
    )
    sess = tmp_path / "sess"

    with SessionContext(sess, wb1) as ctx:
        # 1. Normalize wb_01 and run a query so session DuckDB has canonical tables & q_01
        assert _call(ctx, "normalize_region", {"sheet": "Sales", "region_id": "Sales!R1", "table_name": "src_sales"})["status"] == "ok"
        q1 = _call(ctx, "query_canonical", {"sql": "SELECT region, amount FROM src_sales ORDER BY region"})
        assert q1["status"] == "ok" and q1["data"]["query_id"] == "q_01"

        # 2. Export a clean_xlsx deliverable (no uncached formulas) into deliverables/
        exp = _call(ctx, "export_deliverable", {"format": "clean_xlsx", "table_ids": ["src_sales"], "output_name": "derived_clean.xlsx"})
        assert exp["status"] == "ok"
        derived_clean_path = Path(exp["data"]["artifact_path"])
        assert derived_clean_path.exists()

        # 3. Promote clean Derived Workbook into workspace as wb_02
        prom1 = _call(ctx, "_promote_workbook", {"artifact_path": str(derived_clean_path)})
        assert prom1["status"] == "ok", prom1
        assert prom1["data"]["promoted"] is True
        wb2 = prom1["data"]["workbook"]
        assert wb2["workbook_id"] == "wb_02"
        assert wb2["source_kind"] == "promoted_derived"
        # Promoted copy is stored read-only (0o444) inside session source/
        promoted_disk_path = Path(wb2["path"])
        assert promoted_disk_path.exists()
        assert (promoted_disk_path.stat().st_mode & 0o222) == 0

        # Prior Canonical Table & cached query q_01 are 100% preserved without DuckDB restart!
        assert ctx.db.get_canonical_table("src_sales") is not None
        assert ctx.db.get_query("q_01") is not None
        assert len(ctx.db.fetch_cached_rows("q_01")) == 2

        # We can immediately inspect & normalize promoted wb_02 and JOIN with wb_01!
        insp2 = _call(ctx, "inspect_workbook", {"workbook_id": "wb_02"})
        assert insp2["status"] == "ok"
        assert "src_sales" in [s["name"] for s in insp2["data"]["sheets"]]

        # 4. Create a Derived Workbook in deliverables/ with uncached formulas (static_only_uncached)
        uncached_path = sess / "deliverables" / "derived_uncached.xlsx"
        wb_u = openpyxl.Workbook()
        ws_u = wb_u.active
        ws_u.title = "Summary"
        ws_u.append(["region", "a", "b", "total"])
        ws_u.append(["East", 10, 20, "=B2+C2"])
        wb_u.save(uncached_path)

        # Blind promotion without allow_uncached_formulas is guarded (soft_blocked)!
        guarded = _call(ctx, "_promote_workbook", {"artifact_path": "derived_uncached.xlsx"})
        assert guarded["status"] == "soft_blocked", guarded
        assert guarded["error_code"] == "UNCACHED_FORMULA"
        assert guarded["data"]["promoted"] is False
        assert guarded["data"]["recalc_status"] == "static_only_uncached"
        assert guarded["data"]["uncached_formulas"] == 1
        assert any(g["id"] == "G4_FORMULA_FIDELITY" and g["overridable"] is True for g in guarded["gates_and_traps"])
        # Workspace still has only wb_01 and wb_02
        assert [w["workbook_id"] for w in _call(ctx, "_list_workbooks")["data"]["workbooks"]] == ["wb_01", "wb_02"]

        # Explicit recalc_status="static_only_uncached" on a value-only workbook is ALSO guarded unless overridden
        guarded_explicit = _call(
            ctx,
            "_promote_workbook",
            {"artifact_path": str(derived_clean_path), "recalc_status": "static_only_uncached"},
        )
        assert guarded_explicit["status"] == "soft_blocked"
        assert guarded_explicit["error_code"] == "UNCACHED_FORMULA"

        # With allow_uncached_formulas=True, promotion succeeds as wb_03 with an explicit WARN!
        overridden = _call(
            ctx,
            "_promote_workbook",
            {"artifact_path": "derived_uncached.xlsx", "allow_uncached_formulas": True},
        )
        assert overridden["status"] == "ok", overridden
        assert overridden["data"]["promoted"] is True
        assert overridden["data"]["workbook"]["workbook_id"] == "wb_03"
        assert overridden["data"]["workbook"]["recalc_status"] == "static_only_uncached"
        assert any(g["id"] == "G4_FORMULA_FIDELITY" and g["severity"] == "WARN" for g in overridden["gates_and_traps"])

        # 5. Path traversal outside deliverables/ is rejected
        escape = _call(ctx, "_promote_workbook", {"artifact_path": "../../etc/passwd"})
        assert escape["status"] == "error"
        assert escape["error_code"] == "INVALID_PARAMS"


