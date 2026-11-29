"""Tests for Ticket 06: read-only ``query_canonical``, persistent ``query_id`` cache, 3-tier Provenance & Query Traps."""

from __future__ import annotations

from pathlib import Path

import openpyxl
import pytest

from sheetlens_engine.contracts import (
    NOTICE_CAP_CLAMPED,
    QUERY_PREVIEW_CAP,
    TRAP_SMALL_BASE,
    TRAP_TOP1_CONCENTRATION,
    TRAP_WHERE_GHOST_GROUP,
    ToolEnvelope,
)
from sheetlens_engine.session import SessionContext
from sheetlens_engine.worker import handle_request

REPO_ROOT = Path(__file__).resolve().parents[2]
SYNTH_DIR = REPO_ROOT / "eval" / "synthetic" / "workbooks"


def _call(ctx: SessionContext, method: str, params: dict | None = None, runtime: dict | None = None) -> dict:
    req = {"id": 1, "method": method, "params": params or {}}
    if runtime is not None:
        req["runtime"] = runtime
    frame = handle_request(req, ctx)
    ToolEnvelope.model_validate(frame["result"])
    return frame["result"]


def _build_query_fixture(path: Path) -> Path:
    wb = openpyxl.Workbook()

    # 1. Sales: 40 detail rows + subtotal/total rows + ghost groups + skew/concentration
    ws1 = wb.active
    ws1.title = "Sales"
    ws1.append(["region", "month", "amount"])
    for i in range(1, 31):
        ws1.append(["East", f"2024-{(i % 3) + 1:02d}", 100 + i])
    for i in range(1, 11):
        ws1.append(["West", f"2024-{(i % 3) + 1:02d}", 50])
    ws1.append(["合计", None, 3965])

    # 2. Targets: clean small table for JOIN
    ws2 = wb.create_sheet("Targets")
    ws2.append(["region", "target"])
    ws2.append(["East", 3500])
    ws2.append(["West", 600])

    # 3. Monthly: clean 6-month series for window MoM + quantiles + UNPIVOT
    ws3 = wb.create_sheet("Monthly")
    ws3.append(["month", "rev", "cost"])
    for m, rev, cost in [
        ("2024-01", 100, 60),
        ("2024-02", 120, 70),
        ("2024-03", 150, 80),
        ("2024-04", 135, 75),
        ("2024-05", 180, 90),
        ("2024-06", 210, 100),
    ]:
        ws3.append([m, rev, cost])

    # 4. SmallBase & Concentration + GhostGroup
    ws4 = wb.create_sheet("Metrics")
    ws4.append(["dept", "headcount", "leavers", "attrition_rate", "spend"])
    ws4.append(["Eng", 100, 5, 0.05, 8000])
    ws4.append(["Eng ", 50, 2, 0.04, 1000])
    ws4.append(["Design", 8, 3, 0.375, 500])

    # 5. Soft-blocked duplicate header sheet
    ws5 = wb.create_sheet("Blocked")
    ws5.append(["a", "a"])
    ws5.append([1, 2])

    wb.save(path)
    return path


@pytest.fixture(scope="module")
def q_xlsx(tmp_path_factory) -> Path:
    return _build_query_fixture(tmp_path_factory.mktemp("q06") / "query_cases.xlsx")


def _normalize_all(ctx: SessionContext) -> None:
    assert _call(ctx, "normalize_region", {"sheet": "Sales", "region_id": "Sales!R1", "table_name": "sales"})["status"] == "ok"
    assert _call(ctx, "normalize_region", {"sheet": "Targets", "region_id": "Targets!R1", "table_name": "targets"})["status"] == "ok"
    assert _call(ctx, "normalize_region", {"sheet": "Monthly", "region_id": "Monthly!R1", "table_name": "monthly"})["status"] == "ok"
    assert _call(ctx, "normalize_region", {"sheet": "Metrics", "region_id": "Metrics!R1", "table_name": "metrics"})["status"] == "ok"


# ---------------------------------------------------------------------------
# Read-only SQL & defense-in-depth table access enforcement
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_sql, expected_code",
    [
        ("CREATE TABLE evil AS SELECT * FROM sales", "READ_ONLY_VIOLATION"),
        ("DROP TABLE sales", "READ_ONLY_VIOLATION"),
        ("INSERT INTO sales VALUES ('X', '2024-01', 1, 'Sales', 99)", "READ_ONLY_VIOLATION"),
        ("UPDATE sales SET amount = 0", "READ_ONLY_VIOLATION"),
        ("DELETE FROM sales", "READ_ONLY_VIOLATION"),
        ("COPY sales TO '/tmp/out.csv'", "READ_ONLY_VIOLATION"),
        ("ATTACH '/tmp/other.duckdb'", "READ_ONLY_VIOLATION"),
        ("PRAGMA table_info('sales')", "READ_ONLY_VIOLATION"),
        ("SELECT 1 FROM sales; DROP TABLE sales", "READ_ONLY_VIOLATION"),
        ("SELECT * FROM read_csv('secret.csv')", "READ_ONLY_VIOLATION"),
        ("SELECT * FROM read_csv_auto('secret.csv')", "READ_ONLY_VIOLATION"),
        ("SELECT * FROM read_parquet('secret.parquet')", "READ_ONLY_VIOLATION"),
        ("SELECT * FROM read_json_auto('secret.json')", "READ_ONLY_VIOLATION"),
        ("SELECT * FROM read_xlsx('secret.xlsx')", "READ_ONLY_VIOLATION"),
        ("SELECT * FROM glob('*')", "READ_ONLY_VIOLATION"),
        ("SELECT * FROM 'secret.csv'", "READ_ONLY_VIOLATION"),
        ("SELECT * FROM duckdb_tables()", "READ_ONLY_VIOLATION"),
        ("SELECT * FROM _sl_canonical_tables", "TABLE_NOT_ALLOWED"),
        ("SELECT * FROM information_schema.tables", "TABLE_NOT_ALLOWED"),
        ("SELECT * FROM nonexistent_tbl", "UNKNOWN_TABLE"),
        ("WITH sales AS (SELECT * FROM blocked_tbl) SELECT * FROM sales", "TABLE_NOT_ALLOWED"),
        ("WITH blocked_tbl AS (SELECT * FROM blocked_tbl) SELECT * FROM blocked_tbl", "TABLE_NOT_ALLOWED"),
    ],
)
def test_readonly_and_table_access_enforcement(tmp_path, q_xlsx, bad_sql, expected_code):
    with SessionContext(tmp_path / "s", q_xlsx) as ctx:
        _normalize_all(ctx)
        blk = _call(ctx, "normalize_region", {"sheet": "Blocked", "region_id": "Blocked!R1", "table_name": "blocked_tbl"})
        assert blk["status"] == "soft_blocked"

        res = _call(
            ctx,
            "query_canonical",
            {"sql": bad_sql},
            runtime={"allowed_tables": ["sales", "targets", "monthly", "metrics"]},
        )
        assert res["status"] == "error"
        assert res["error_code"] == expected_code


def test_allowed_tables_blocks_unlisted_table_while_allowing_ctes(tmp_path, q_xlsx):
    with SessionContext(tmp_path / "s", q_xlsx) as ctx:
        _normalize_all(ctx)
        blocked = _call(
            ctx,
            "query_canonical",
            {"sql": "SELECT * FROM targets"},
            runtime={"allowed_tables": ["sales"]},
        )
        assert blocked["status"] == "error" and blocked["error_code"] == "TABLE_NOT_ALLOWED"

        ok_cte = _call(
            ctx,
            "query_canonical",
            {"sql": "WITH regional AS (SELECT region, sum(amount) AS total FROM sales GROUP BY region) SELECT * FROM regional ORDER BY total DESC"},
            runtime={"allowed_tables": ["sales"]},
        )
        assert ok_cte["status"] == "ok", ok_cte
        assert ok_cte["data"]["preview_rows"] == [
            {"region": "East", "total": 3465},
            {"region": "West", "total": 500},
        ]


# ---------------------------------------------------------------------------
# Complex analytical SQL + preview cap + persistent query_id cache across restart
# ---------------------------------------------------------------------------


def test_complex_sql_join_union_window_unpivot_quantile_and_src_col_hiding(tmp_path, q_xlsx):
    with SessionContext(tmp_path / "s", q_xlsx) as ctx:
        _normalize_all(ctx)

        # SELECT * strips internal __src_sheet / __src_row automatically
        star = _call(ctx, "query_canonical", {"sql": "SELECT * FROM targets ORDER BY region"})
        assert [c["name"] for c in star["data"]["columns"]] == ["region", "target"]

        # Multi-sheet JOIN
        joined = _call(
            ctx,
            "query_canonical",
            {
                "sql": (
                    "SELECT s.region, sum(s.amount) AS actual, t.target, "
                    "round(sum(s.amount) * 1.0 / t.target, 3) AS ach "
                    "FROM sales s JOIN targets t ON s.region = t.region "
                    "GROUP BY s.region, t.target ORDER BY s.region"
                )
            },
        )
        assert joined["status"] == "ok"
        assert joined["data"]["provenance"]["granularity"] == "query_scoped"
        assert joined["data"]["provenance"]["tables"] == ["sales", "targets"]
        assert len(joined["data"]["preview_rows"]) == 2

        # Window MoM + quantile
        win = _call(
            ctx,
            "query_canonical",
            {
                "sql": (
                    "SELECT month, rev, lag(rev) OVER (ORDER BY month) AS prev_rev, "
                    "rev - lag(rev) OVER (ORDER BY month) AS mom_delta "
                    "FROM monthly ORDER BY month"
                )
            },
        )
        assert win["status"] == "ok" and win["data"]["provenance"]["granularity"] == "query_scoped"
        assert win["data"]["preview_rows"][1]["mom_delta"] == 20

        # Quantile + UNPIVOT
        q_sql = _call(ctx, "query_canonical", {"sql": "SELECT quantile_cont(amount, 0.5) AS p50 FROM sales"})
        assert q_sql["status"] == "ok" and q_sql["data"]["preview_rows"][0]["p50"] > 0

        unpiv = _call(
            ctx,
            "query_canonical",
            {"sql": "SELECT month, metric, val FROM monthly UNPIVOT (val FOR metric IN (rev, cost)) ORDER BY month, metric"},
        )
        assert unpiv["status"] == "ok" and unpiv["data"]["total_rows"] == 12


def test_preview_cap_and_query_id_persists_across_worker_restart(tmp_path, q_xlsx):
    sess = tmp_path / "s"
    with SessionContext(sess, q_xlsx) as ctx1:
        _normalize_all(ctx1)
        res = _call(ctx1, "query_canonical", {"sql": "SELECT region, month, amount FROM sales ORDER BY __src_row", "preview_limit": 50})
        assert res["status"] == "ok"
        d = res["data"]
        assert d["query_id"] == "q_01"
        assert d["total_rows"] == 40
        assert len(d["preview_rows"]) == QUERY_PREVIEW_CAP == 25
        assert d["truncated"] is True
        assert res["gates_and_traps"][0]["id"] == NOTICE_CAP_CLAMPED
        assert res["ledger_ref"]["query_id"] == "q_01"

    # Reopen SessionContext (simulates worker crash/restart re-attaching session.duckdb)
    with SessionContext(sess, q_xlsx) as ctx2:
        assert ctx2.db.reattached is True
        cached = ctx2.db.get_query("q_01")
        assert cached is not None and cached.total_rows == 40
        assert len(ctx2.db.fetch_cached_rows("q_01")) == 40
        next_q = _call(ctx2, "query_canonical", {"sql": "SELECT count(*) AS n FROM targets"})
        assert next_q["data"]["query_id"] == "q_02"


# ---------------------------------------------------------------------------
# 3-Tier Cell Provenance
# ---------------------------------------------------------------------------


def test_three_tier_provenance_and_silent_degradation(tmp_path, q_xlsx):
    with SessionContext(tmp_path / "s", q_xlsx) as ctx:
        _normalize_all(ctx)

        # 1. row_exact (<= 20 contributing rows)
        exact = _call(
            ctx,
            "query_canonical",
            {"sql": "SELECT region, amount FROM sales WHERE region = 'West' ORDER BY __src_row"},
        )
        prov1 = exact["data"]["provenance"]
        assert prov1["granularity"] == "row_exact"
        assert len(prov1["exact_cells"]) == 10
        assert prov1["exact_cells"][0]["cells"] == ["Sales!A32", "Sales!C32"]
        assert prov1["excluded_summary_rows"] == [{"table_id": "sales", "sheet": "Sales", "row": 42, "level": "total"}]

        # 2. group_compressed (> 20 rows, whitelisted single-table GROUP BY)
        grouped = _call(
            ctx,
            "query_canonical",
            {"sql": "SELECT region, sum(amount) AS total FROM sales GROUP BY region ORDER BY region"},
        )
        prov2 = grouped["data"]["provenance"]
        assert prov2["granularity"] == "group_compressed"
        assert prov2["group_ranges"] == [
            {"table_id": "sales", "sheet": "Sales", "group_key": {"region": "East"}, "row_ranges": [[2, 31]]},
            {"table_id": "sales", "sheet": "Sales", "group_key": {"region": "West"}, "row_ranges": [[32, 41]]},
        ]
        assert len(prov2["sample_cells"]) >= 2
        assert prov2["excluded_summary_rows"] == [{"table_id": "sales", "sheet": "Sales", "row": 42, "level": "total"}]

        # 3. query_scoped: silent fallback when GROUP BY uses positional index or HAVING or CTE
        pos_grp = _call(
            ctx,
            "query_canonical",
            {"sql": "SELECT region, sum(amount) AS total FROM sales GROUP BY 1 HAVING sum(amount) > 100"},
        )
        assert pos_grp["status"] == "ok"
        assert pos_grp["data"]["provenance"]["granularity"] == "query_scoped"

        cte_q = _call(
            ctx,
            "query_canonical",
            {"sql": "WITH s AS (SELECT * FROM sales) SELECT region, sum(amount) AS total FROM s GROUP BY region"},
        )
        assert cte_q["status"] == "ok"
        assert cte_q["data"]["provenance"]["granularity"] == "query_scoped"


# ---------------------------------------------------------------------------
# Query-level Analytical Traps (unit + real synthetic workbooks 03, 06, 10)
# ---------------------------------------------------------------------------


def test_query_level_analytical_traps_on_fixture_and_synthetic_workbooks(tmp_path, q_xlsx):
    with SessionContext(tmp_path / "s", q_xlsx) as ctx:
        _normalize_all(ctx)
        res = _call(
            ctx,
            "query_canonical",
            {"sql": "SELECT dept, headcount, attrition_rate, spend FROM metrics WHERE dept = 'Eng' OR dept = 'Design'"},
        )
        trap_ids = {t["id"] for t in res["data"]["query_traps"]}
        assert trap_ids == {TRAP_SMALL_BASE, TRAP_TOP1_CONCENTRATION, TRAP_WHERE_GHOST_GROUP}
        by_id = {t["id"]: t for t in res["data"]["query_traps"]}
        assert by_id[TRAP_SMALL_BASE]["details"]["hits"][0]["base_value"] == 8
        assert by_id[TRAP_TOP1_CONCENTRATION]["details"]["column"] == "spend"
        assert "Eng " in by_id[TRAP_WHERE_GHOST_GROUP]["details"]["potentially_missed_variants"]

    if not SYNTH_DIR.exists():
        pytest.skip("synthetic workbooks not present")

    # 03_store_kpi_dashboard: WHERE 区域 = '华东' triggers ghost-group linkage + 转化率/样本客流_N triggers small base
    with SessionContext(tmp_path / "s3", SYNTH_DIR / "03_store_kpi_dashboard.xlsx") as ctx3:
        assert _call(ctx3, "normalize_region", {"sheet": "门店KPI", "region_id": "门店KPI!R1", "table_name": "kpi"})["status"] == "ok"
        q_ghost = _call(ctx3, "query_canonical", {"sql": "SELECT 门店名称, 区域 FROM kpi WHERE 区域 = '华东'"})
        assert any(t["id"] == TRAP_WHERE_GHOST_GROUP and "华东 " in t["details"]["potentially_missed_variants"] for t in q_ghost["data"]["query_traps"])

        q_small = _call(ctx3, "query_canonical", {"sql": "SELECT 门店名称, 转化_转化率, 转化_样本客流_N FROM kpi ORDER BY 转化_转化率 DESC"})
        assert any(t["id"] == TRAP_SMALL_BASE for t in q_small["data"]["query_traps"])

    # 06_order_ledger_long_ids: WHERE 渠道 = '线上' triggers ghost-group linkage ('线上 ')
    with SessionContext(tmp_path / "s6", SYNTH_DIR / "06_order_ledger_long_ids.xlsx") as ctx6:
        assert _call(ctx6, "normalize_region", {"sheet": "订单明细", "region_id": "订单明细!R1", "table_name": "orders"})["status"] == "ok"
        q_ch = _call(ctx6, "query_canonical", {"sql": "SELECT count(*) AS n, sum(含税金额) AS rev FROM orders WHERE 渠道 = '线上'"})
        assert any(t["id"] == TRAP_WHERE_GHOST_GROUP and "线上 " in t["details"]["potentially_missed_variants"] for t in q_ch["data"]["query_traps"])

    # 10_hr_attrition_payroll: 员工花名册 WHERE 部门 = '研发部' triggers ghost-group linkage ('研发部 ')
    with SessionContext(tmp_path / "s10", SYNTH_DIR / "10_hr_attrition_payroll.xlsx") as ctx10:
        assert _call(ctx10, "normalize_region", {"sheet": "员工花名册", "region_id": "员工花名册!R1", "table_name": "roster"})["status"] == "ok"
        q_hr = _call(ctx10, "query_canonical", {"sql": "SELECT count(*) AS n FROM roster WHERE 部门 = '研发部'"})
        assert any(t["id"] == TRAP_WHERE_GHOST_GROUP and "研发部 " in t["details"]["potentially_missed_variants"] for t in q_hr["data"]["query_traps"])
