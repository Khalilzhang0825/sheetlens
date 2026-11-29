from __future__ import annotations

import time

import duckdb
import pytest

from sheetlens_engine.errors import EngineError, QueryTimeoutError
from sheetlens_engine.session_db import DB_FILENAME, METADATA_TABLES, CanonicalTableRecord, SessionDB


def _record(**kw) -> CanonicalTableRecord:
    base = dict(
        table_id="sales",
        table_name="sales",
        sheet="华南销售",
        source_range="A3:E9",
        status="query_ready",
        verification_basis="reconciled",
        row_count=3,
        source_coordinates={"row_ranges": [[4, 7]], "column_map": {"revenue": "C"}},
        excluded_summary_rows=[{"row": 8, "level": "group", "label": "小计"}, {"row": 9, "level": "total", "label": "总计"}],
        excluded_hidden_rows=[6],
        gate_verdicts=[{"gate_id": "G3_HIDDEN_FILTER", "verdict": "WARN", "message": "1 hidden row excluded"}],
        table_traps=[{"kind": "trap", "id": "TRAP_GHOST_GROUP", "severity": "WARN", "message": "ghost", "details": {"column": "region"}}],
    )
    base.update(kw)
    return CanonicalTableRecord(**base)


def _seed(db: SessionDB) -> None:
    db.create_table_from_rows(
        "sales",
        [("region", "VARCHAR"), ("revenue", "DOUBLE"), ("__src_sheet", "VARCHAR"), ("__src_row", "INTEGER")],
        [("广州", 1200.5, "华南销售", 4), ("深圳", 1500.0, "华南销售", 7), ("广州 ", 900.0, "华南销售", 5)],
    )


def test_fresh_db_settings_and_metadata_tables(tmp_path):
    with SessionDB(tmp_path) as db:
        assert db.path == tmp_path / DB_FILENAME and db.path.exists()
        assert db.reattached is False
        limit = db.setting("memory_limit")
        assert limit in {"953.6 MiB", "1.0 GB", "1GB", "1000.0 MB"}, limit
        for t in METADATA_TABLES:
            assert db.table_exists(t), t
        assert db.counts() == (0, 0)


def test_canonical_table_versioning_and_metadata_roundtrip(tmp_path):
    with SessionDB(tmp_path) as db:
        _seed(db)
        assert db.register_canonical_table(_record()) == 1
        assert db.register_canonical_table(_record(verification_basis="mismatch", status="overridden")) == 2
        active = db.get_canonical_table("sales")
        assert active is not None and active.version == 2 and active.active and active.status == "overridden"
        old = db.get_canonical_table("sales", version=1)
        assert old is not None and not old.active and old.verification_basis == "reconciled"
        assert active.excluded_summary_rows[1] == {"row": 9, "level": "total", "label": "总计"}
        assert active.excluded_hidden_rows == [6]
        assert active.source_coordinates["column_map"] == {"revenue": "C"}
        assert active.table_traps[0]["id"] == "TRAP_GHOST_GROUP"
        assert [t.version for t in db.list_canonical_tables(active_only=False)] == [1, 2]
        assert db.counts() == (1, 0)


def test_rejects_unsafe_identifiers(tmp_path):
    with SessionDB(tmp_path) as db:
        for bad in ("drop table x", "_sl_query_cache", "1abc"):
            with pytest.raises(EngineError):
                db.create_table_from_rows(bad, [("a", "INTEGER")], [])


def test_query_cache_mints_ids_and_persists_full_results(tmp_path):
    with SessionDB(tmp_path) as db:
        _seed(db)
        q1 = db.cache_query("SELECT region, revenue FROM sales ORDER BY revenue DESC;", table_ids=["sales"])
        q2 = db.cache_query("SELECT sum(revenue) AS total FROM sales", table_ids=["sales"], provenance={"granularity": "row_exact"})
        assert (q1.query_id, q2.query_id) == ("q_01", "q_02")
        assert q1.total_rows == 3 and [c["name"] for c in q1.columns] == ["region", "revenue"]
        assert db.fetch_cached_rows("q_01", limit=1) == [{"region": "深圳", "revenue": 1500.0}]
        assert db.fetch_cached_rows("q_02") == [{"total": 3600.5}]
        db.update_query_metadata("q_01", query_traps=[{"id": "TRAP_SMALL_BASE"}])
        assert db.get_query("q_01").query_traps == [{"id": "TRAP_SMALL_BASE"}]
        assert db.get_query("q_02").provenance == {"granularity": "row_exact"}
        with pytest.raises(EngineError) as ei:
            db.fetch_cached_rows("q_99")
        assert ei.value.error_code == "UNKNOWN_QUERY_ID"


def test_state_reattaches_after_reopen(tmp_path):
    db = SessionDB(tmp_path)
    limit = db.setting("memory_limit")
    _seed(db)
    db.register_canonical_table(_record())
    db.cache_query("SELECT * FROM sales", table_ids=["sales"])
    db.close()

    with SessionDB(tmp_path) as again:
        assert again.reattached is True
        assert again.counts() == (1, 1)
        assert again.get_canonical_table("sales").excluded_hidden_rows == [6]
        assert len(again.fetch_cached_rows("q_01")) == 3
        assert again.mint_query_id() == ("q_02", 2)
        assert again.setting("memory_limit") == limit  # limit re-applied on re-attach


def test_query_timeout_interrupts_long_query(tmp_path):
    with SessionDB(tmp_path) as db:
        t0 = time.monotonic()
        with pytest.raises(QueryTimeoutError) as ei:
            db.fetchall("SELECT count(*) FROM range(1000000000) a, range(1000000000) b WHERE a.range + b.range = -1", timeout_s=0.5)
        assert ei.value.error_code == "QUERY_TIMEOUT"
        assert time.monotonic() - t0 < 10
        # connection stays usable after the interrupt
        assert db.fetchall("SELECT 42")[0][0] == 42


def test_sql_errors_become_engine_errors(tmp_path):
    with SessionDB(tmp_path) as db:
        with pytest.raises(EngineError) as ei:
            db.fetchall("SELECT * FROM no_such_table")
        assert ei.value.error_code == "SQL_ERROR"
        assert not isinstance(ei.value.__cause__, duckdb.InterruptException)
