"""Per-session on-disk DuckDB manager.

One ``session.duckdb`` file lives in the session working directory. It holds:

* materialized **Canonical Tables** (one physical table per ``table_id``),
* ``_sl_canonical_tables`` – versioned metadata per Canonical Table (source
  coordinates, excluded Summary Rows, hidden rows, gate verdicts, table-level
  Analytical Traps, Gate Overrides),
* ``_sl_query_cache`` – persisted ``query_id`` handles (``q_01``...) whose full
  result sets live in ``_sl_qr_<query_id>`` tables,
* ``_sl_session_meta`` – key/value session metadata (schema version...).

Opening an existing file is idempotent, so a respawned worker re-attaches the
previous state cleanly (DuckDB WAL replay covers a crashed writer).
"""

from __future__ import annotations

import json
import re
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence

import duckdb

from .contracts import QUERY_TIMEOUT_SECONDS, ErrorCode
from .errors import EngineError, QueryTimeoutError

DB_FILENAME = "session.duckdb"
MEMORY_LIMIT = "1GB"
SCHEMA_VERSION = "1"
QUERY_RESULT_PREFIX = "_sl_qr_"
FAST_PATH_TABLE_PREFIX = "_sl_fp_"
METADATA_TABLES = ("_sl_canonical_tables", "_sl_query_cache", "_sl_session_meta", "_sl_workbooks")
_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,62}$")

_SCHEMA = (
    """
    CREATE TABLE IF NOT EXISTS _sl_session_meta (
        key VARCHAR PRIMARY KEY,
        value VARCHAR
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS _sl_workbooks (
        workbook_id VARCHAR PRIMARY KEY,
        seq INTEGER NOT NULL,
        filename VARCHAR NOT NULL,
        path VARCHAR NOT NULL,
        format VARCHAR NOT NULL,
        sha256 VARCHAR NOT NULL,
        sheet_names JSON,
        row_counts JSON,
        col_counts JSON,
        fast_path BOOLEAN NOT NULL DEFAULT false,
        has_complex_objects JSON,
        source_kind VARCHAR NOT NULL DEFAULT 'uploaded',
        recalc_status VARCHAR,
        size_bytes BIGINT NOT NULL DEFAULT 0,
        extra JSON,
        added_at TIMESTAMP DEFAULT current_timestamp
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS _sl_canonical_tables (
        table_id VARCHAR NOT NULL,
        version INTEGER NOT NULL,
        active BOOLEAN NOT NULL,
        table_name VARCHAR NOT NULL,
        status VARCHAR NOT NULL,
        sheet VARCHAR NOT NULL,
        source_range VARCHAR NOT NULL,
        region_id VARCHAR,
        row_count BIGINT NOT NULL DEFAULT 0,
        verification_basis VARCHAR NOT NULL,
        columns JSON,
        source_coordinates JSON,
        excluded_summary_rows JSON,
        excluded_hidden_rows JSON,
        excluded_rows JSON,
        gate_verdicts JSON,
        table_traps JSON,
        gate_overrides JSON,
        extra JSON,
        workbook_id VARCHAR NOT NULL DEFAULT 'wb_01',
        created_at TIMESTAMP DEFAULT current_timestamp,
        PRIMARY KEY (table_id, version)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS _sl_query_cache (
        query_id VARCHAR PRIMARY KEY,
        seq INTEGER NOT NULL UNIQUE,
        sql VARCHAR NOT NULL,
        table_ids JSON,
        columns JSON,
        total_rows BIGINT NOT NULL DEFAULT 0,
        result_table VARCHAR NOT NULL,
        provenance JSON,
        query_traps JSON,
        extra JSON,
        created_at TIMESTAMP DEFAULT current_timestamp
    )
    """,
)


def quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _dump(v: Any) -> str | None:
    return None if v is None else json.dumps(v, ensure_ascii=False, default=str)


def _load(v: Any) -> Any:
    if v is None or not isinstance(v, str):
        return v
    return json.loads(v)


@dataclass
class WorkbookDBRecord:
    """Persisted metadata row for a workbook registered in the session workspace."""

    workbook_id: str
    seq: int
    filename: str
    path: str
    format: str
    sha256: str
    sheet_names: list[str] = field(default_factory=list)
    row_counts: dict[str, int] = field(default_factory=dict)
    col_counts: dict[str, int] = field(default_factory=dict)
    fast_path: bool = False
    has_complex_objects: dict[str, bool] = field(default_factory=lambda: {"charts": False, "pivot_tables": False, "vba": False})
    source_kind: str = "uploaded"
    recalc_status: str | None = None
    size_bytes: int = 0
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass
class CanonicalTableRecord:
    """Metadata row for one version of a Canonical Table (``table_id`` == physical table)."""

    table_id: str
    table_name: str
    sheet: str
    source_range: str
    status: str  # query_ready | overridden | soft_blocked
    verification_basis: str  # reconciled | mismatch | no_source_checksum
    row_count: int = 0
    region_id: str | None = None
    columns: list[dict[str, Any]] = field(default_factory=list)
    #: e.g. {"__src_workbook": "wb_01", "__src_sheet": "Sales", "row_ranges": [[4, 20]], "column_map": {"amount": "C"}}
    source_coordinates: dict[str, Any] = field(default_factory=dict)
    excluded_summary_rows: list[dict[str, Any]] = field(default_factory=list)
    excluded_hidden_rows: list[int] = field(default_factory=list)
    excluded_rows: list[int] = field(default_factory=list)
    gate_verdicts: list[dict[str, Any]] = field(default_factory=list)
    table_traps: list[dict[str, Any]] = field(default_factory=list)
    gate_overrides: list[dict[str, Any]] = field(default_factory=list)
    extra: dict[str, Any] = field(default_factory=dict)
    workbook_id: str = "wb_01"
    version: int = 0  # assigned by register_canonical_table
    active: bool = True


@dataclass
class CachedQuery:
    query_id: str
    seq: int
    sql: str
    table_ids: list[str]
    columns: list[dict[str, Any]]
    total_rows: int
    result_table: str
    provenance: dict[str, Any] | None
    query_traps: list[dict[str, Any]]
    extra: dict[str, Any]


class SessionDB:
    """Owns the session DuckDB connection (single writer per session)."""

    def __init__(self, session_dir: str | Path, *, memory_limit: str = MEMORY_LIMIT) -> None:
        self.session_dir = Path(session_dir)
        self.session_dir.mkdir(parents=True, exist_ok=True)
        self.path = self.session_dir / DB_FILENAME
        self.reattached = self.path.exists()
        self._lock = threading.RLock()
        self.conn = duckdb.connect(str(self.path))
        self.conn.execute(f"SET memory_limit = '{memory_limit}'")
        with self._lock:
            for ddl in _SCHEMA:
                self.conn.execute(ddl)
            self.conn.execute(
                "ALTER TABLE _sl_canonical_tables ADD COLUMN IF NOT EXISTS workbook_id VARCHAR DEFAULT 'wb_01'"
            )
            self.conn.execute(
                "INSERT INTO _sl_session_meta VALUES ('schema_version', ?) ON CONFLICT (key) DO NOTHING",
                [SCHEMA_VERSION],
            )

    # -- lifecycle ------------------------------------------------------------
    def close(self) -> None:
        try:
            self.conn.close()
        except Exception:  # pragma: no cover
            pass

    def __enter__(self) -> "SessionDB":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    # -- execution ------------------------------------------------------------
    def execute(
        self,
        sql: str,
        params: Sequence[Any] | None = None,
        *,
        timeout_s: float | None = QUERY_TIMEOUT_SECONDS,
    ) -> duckdb.DuckDBPyConnection:
        """Run SQL; a watchdog calls ``conn.interrupt()`` after ``timeout_s`` seconds.

        Raises :class:`QueryTimeoutError` on interruption and ``EngineError(SQL_ERROR)``
        on any other DuckDB error. Fetch results from the returned connection
        before issuing the next statement.
        """
        with self._lock:
            fired = threading.Event()

            def _interrupt() -> None:
                fired.set()
                try:
                    self.conn.interrupt()
                except Exception:  # pragma: no cover
                    pass

            timer = threading.Timer(timeout_s, _interrupt) if timeout_s else None
            if timer:
                timer.daemon = True
                timer.start()
            try:
                return self.conn.execute(sql, params) if params is not None else self.conn.execute(sql)
            except duckdb.InterruptException as exc:
                raise QueryTimeoutError(timeout_s or 0) from exc
            except duckdb.Error as exc:
                if fired.is_set():
                    raise QueryTimeoutError(timeout_s or 0) from exc
                raise EngineError(ErrorCode.SQL_ERROR, str(exc)) from exc
            finally:
                if timer:
                    timer.cancel()

    def fetchall(self, sql: str, params: Sequence[Any] | None = None, *, timeout_s: float | None = QUERY_TIMEOUT_SECONDS) -> list[tuple]:
        with self._lock:
            return self.execute(sql, params, timeout_s=timeout_s).fetchall()

    def setting(self, name: str) -> str:
        return str(self.fetchall("SELECT current_setting(?)", [name])[0][0])

    def table_exists(self, name: str) -> bool:
        rows = self.fetchall(
            "SELECT 1 FROM information_schema.tables WHERE table_schema = 'main' AND table_name = ?",
            [name],
        )
        return bool(rows)

    # -- workbooks ------------------------------------------------------------
    _WB_COLS = (
        "workbook_id, seq, filename, path, format, sha256, sheet_names, row_counts, col_counts, "
        "fast_path, has_complex_objects, source_kind, recalc_status, size_bytes, extra"
    )

    def _wb_from_row(self, r: tuple) -> WorkbookDBRecord:
        return WorkbookDBRecord(
            workbook_id=r[0],
            seq=int(r[1]),
            filename=r[2],
            path=r[3],
            format=r[4],
            sha256=r[5],
            sheet_names=_load(r[6]) or [],
            row_counts=_load(r[7]) or {},
            col_counts=_load(r[8]) or {},
            fast_path=bool(r[9]),
            has_complex_objects=_load(r[10]) or {"charts": False, "pivot_tables": False, "vba": False},
            source_kind=r[11] or "uploaded",
            recalc_status=r[12],
            size_bytes=int(r[13] or 0),
            extra=_load(r[14]) or {},
        )

    def next_workbook_seq(self) -> int:
        with self._lock:
            row = self.fetchall("SELECT value FROM _sl_session_meta WHERE key = 'workbook_seq'")
            meta_seq = int(row[0][0]) if row else 0
            max_seq = int(self.fetchall("SELECT coalesce(max(seq), 0) FROM _sl_workbooks")[0][0])
            nxt = max(meta_seq, max_seq) + 1
            self.execute(
                "INSERT INTO _sl_session_meta VALUES ('workbook_seq', ?) "
                "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                [str(nxt)],
            )
            return nxt

    def bump_workbook_seq(self, seq: int) -> None:
        with self._lock:
            row = self.fetchall("SELECT value FROM _sl_session_meta WHERE key = 'workbook_seq'")
            cur = int(row[0][0]) if row else 0
            if seq > cur:
                self.execute(
                    "INSERT INTO _sl_session_meta VALUES ('workbook_seq', ?) "
                    "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
                    [str(seq)],
                )

    def upsert_workbook(self, rec: WorkbookDBRecord) -> None:
        with self._lock:
            self.execute(
                """
                INSERT INTO _sl_workbooks (
                    workbook_id, seq, filename, path, format, sha256, sheet_names, row_counts, col_counts,
                    fast_path, has_complex_objects, source_kind, recalc_status, size_bytes, extra
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (workbook_id) DO UPDATE SET
                    seq = excluded.seq,
                    filename = excluded.filename,
                    path = excluded.path,
                    format = excluded.format,
                    sha256 = excluded.sha256,
                    sheet_names = excluded.sheet_names,
                    row_counts = excluded.row_counts,
                    col_counts = excluded.col_counts,
                    fast_path = excluded.fast_path,
                    has_complex_objects = excluded.has_complex_objects,
                    source_kind = excluded.source_kind,
                    recalc_status = excluded.recalc_status,
                    size_bytes = excluded.size_bytes,
                    extra = excluded.extra
                """,
                [
                    rec.workbook_id,
                    rec.seq,
                    rec.filename,
                    rec.path,
                    rec.format,
                    rec.sha256,
                    _dump(rec.sheet_names),
                    _dump(rec.row_counts),
                    _dump(rec.col_counts),
                    rec.fast_path,
                    _dump(rec.has_complex_objects),
                    rec.source_kind,
                    rec.recalc_status,
                    rec.size_bytes,
                    _dump(rec.extra),
                ],
            )
            self.bump_workbook_seq(rec.seq)

    def delete_workbook(self, workbook_id: str) -> bool:
        with self._lock:
            exists = self.get_workbook(workbook_id) is not None
            if exists:
                self.execute("DELETE FROM _sl_workbooks WHERE workbook_id = ?", [workbook_id])
            self.drop_fast_path_tables(workbook_id)
            return exists

    def get_workbook(self, workbook_id: str) -> WorkbookDBRecord | None:
        rows = self.fetchall(f"SELECT {self._WB_COLS} FROM _sl_workbooks WHERE workbook_id = ?", [workbook_id])
        return self._wb_from_row(rows[0]) if rows else None

    def list_workbooks(self) -> list[WorkbookDBRecord]:
        rows = self.fetchall(f"SELECT {self._WB_COLS} FROM _sl_workbooks ORDER BY seq, workbook_id")
        return [self._wb_from_row(r) for r in rows]

    def drop_fast_path_tables(self, workbook_id: str) -> None:
        prefix = f"{FAST_PATH_TABLE_PREFIX}{re.sub(r'[^A-Za-z0-9_]', '_', workbook_id)}_"
        with self._lock:
            rows = self.fetchall(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = 'main' AND table_name LIKE ?",
                [prefix + "%"],
            )
            for (tname,) in rows:
                self.execute(f"DROP TABLE IF EXISTS {quote_ident(tname)}")

    # -- canonical tables --------------------------------------------------------
    def create_table_from_rows(
        self,
        table_id: str,
        columns: Sequence[tuple[str, str]],
        rows: Sequence[Sequence[Any]],
    ) -> None:
        """``CREATE OR REPLACE`` a physical table with typed columns and insert rows."""
        _check_ident(table_id)
        cols_sql = ", ".join(f"{quote_ident(n)} {t}" for n, t in columns)
        with self._lock:
            self.execute(f"CREATE OR REPLACE TABLE {quote_ident(table_id)} ({cols_sql})")
            if rows:
                placeholders = ", ".join("?" for _ in columns)
                self.conn.executemany(f"INSERT INTO {quote_ident(table_id)} VALUES ({placeholders})", [list(r) for r in rows])

    def register_canonical_table(self, rec: CanonicalTableRecord) -> int:
        """Insert a new metadata version, deactivating previous versions. Returns the version."""
        _check_ident(rec.table_id)
        with self._lock:
            row = self.fetchall("SELECT coalesce(max(version), 0) FROM _sl_canonical_tables WHERE table_id = ?", [rec.table_id])
            version = int(row[0][0]) + 1
            self.execute("UPDATE _sl_canonical_tables SET active = false WHERE table_id = ?", [rec.table_id])
            self.execute(
                """
                INSERT INTO _sl_canonical_tables (
                    table_id, version, active, table_name, status, sheet, source_range, region_id,
                    row_count, verification_basis, columns, source_coordinates, excluded_summary_rows,
                    excluded_hidden_rows, excluded_rows, gate_verdicts, table_traps, gate_overrides, extra, workbook_id
                ) VALUES (?, ?, true, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    rec.table_id, version, rec.table_name, rec.status, rec.sheet, rec.source_range, rec.region_id,
                    rec.row_count, rec.verification_basis, _dump(rec.columns), _dump(rec.source_coordinates),
                    _dump(rec.excluded_summary_rows), _dump(rec.excluded_hidden_rows), _dump(rec.excluded_rows),
                    _dump(rec.gate_verdicts), _dump(rec.table_traps), _dump(rec.gate_overrides), _dump(rec.extra),
                    rec.workbook_id,
                ],
            )
            rec.version = version
            rec.active = True
            return version

    _CT_COLS = (
        "table_id, version, active, table_name, status, sheet, source_range, region_id, row_count, "
        "verification_basis, columns, source_coordinates, excluded_summary_rows, excluded_hidden_rows, "
        "excluded_rows, gate_verdicts, table_traps, gate_overrides, extra, workbook_id"
    )

    def _ct_from_row(self, r: tuple) -> CanonicalTableRecord:
        return CanonicalTableRecord(
            table_id=r[0], version=r[1], active=r[2], table_name=r[3], status=r[4], sheet=r[5],
            source_range=r[6], region_id=r[7], row_count=r[8], verification_basis=r[9],
            columns=_load(r[10]) or [], source_coordinates=_load(r[11]) or {},
            excluded_summary_rows=_load(r[12]) or [], excluded_hidden_rows=_load(r[13]) or [],
            excluded_rows=_load(r[14]) or [], gate_verdicts=_load(r[15]) or [],
            table_traps=_load(r[16]) or [], gate_overrides=_load(r[17]) or [], extra=_load(r[18]) or {},
            workbook_id=r[19] or "wb_01",
        )

    def get_canonical_table(self, table_id: str, version: int | None = None) -> CanonicalTableRecord | None:
        if version is None:
            rows = self.fetchall(f"SELECT {self._CT_COLS} FROM _sl_canonical_tables WHERE table_id = ? AND active", [table_id])
        else:
            rows = self.fetchall(
                f"SELECT {self._CT_COLS} FROM _sl_canonical_tables WHERE table_id = ? AND version = ?", [table_id, version]
            )
        return self._ct_from_row(rows[0]) if rows else None

    def list_canonical_tables(self, *, active_only: bool = True) -> list[CanonicalTableRecord]:
        where = "WHERE active" if active_only else ""
        rows = self.fetchall(f"SELECT {self._CT_COLS} FROM _sl_canonical_tables {where} ORDER BY table_id, version")
        return [self._ct_from_row(r) for r in rows]

    # -- query cache ---------------------------------------------------------
    def mint_query_id(self) -> tuple[str, int]:
        seq = int(self.fetchall("SELECT coalesce(max(seq), 0) FROM _sl_query_cache")[0][0]) + 1
        return f"q_{seq:02d}", seq

    def cache_query(
        self,
        sql: str,
        *,
        table_ids: Sequence[str] = (),
        provenance: dict[str, Any] | None = None,
        query_traps: Sequence[dict[str, Any]] = (),
        extra: dict[str, Any] | None = None,
        timeout_s: float | None = QUERY_TIMEOUT_SECONDS,
    ) -> CachedQuery:
        """Execute a (pre-validated, read-only) SELECT, persist its full result, mint a ``query_id``."""
        with self._lock:
            query_id, seq = self.mint_query_id()
            result_table = f"{QUERY_RESULT_PREFIX}{query_id}"
            body = sql.strip().rstrip(";")
            self.execute(f"CREATE OR REPLACE TABLE {quote_ident(result_table)} AS SELECT * FROM ({body})", timeout_s=timeout_s)
            desc = self.fetchall(
                "SELECT column_name, data_type FROM information_schema.columns "
                "WHERE table_schema = 'main' AND table_name = ? ORDER BY ordinal_position",
                [result_table],
            )
            columns = [{"name": n, "type": t} for n, t in desc]
            total = int(self.fetchall(f"SELECT count(*) FROM {quote_ident(result_table)}")[0][0])
            self.execute(
                """
                INSERT INTO _sl_query_cache (query_id, seq, sql, table_ids, columns, total_rows, result_table,
                                             provenance, query_traps, extra)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [query_id, seq, sql, _dump(list(table_ids)), _dump(columns), total, result_table,
                 _dump(provenance), _dump(list(query_traps)), _dump(extra or {})],
            )
            return CachedQuery(query_id, seq, sql, list(table_ids), columns, total, result_table,
                               provenance, list(query_traps), extra or {})

    def update_query_metadata(
        self, query_id: str, *, provenance: dict[str, Any] | None = None, query_traps: Sequence[dict[str, Any]] | None = None
    ) -> None:
        if self.get_query(query_id) is None:
            raise EngineError(ErrorCode.UNKNOWN_QUERY_ID, f"unknown query_id {query_id!r}")
        if provenance is not None:
            self.execute("UPDATE _sl_query_cache SET provenance = ? WHERE query_id = ?", [_dump(provenance), query_id])
        if query_traps is not None:
            self.execute("UPDATE _sl_query_cache SET query_traps = ? WHERE query_id = ?", [_dump(list(query_traps)), query_id])

    def get_query(self, query_id: str) -> CachedQuery | None:
        rows = self.fetchall(
            "SELECT query_id, seq, sql, table_ids, columns, total_rows, result_table, provenance, query_traps, extra "
            "FROM _sl_query_cache WHERE query_id = ?",
            [query_id],
        )
        if not rows:
            return None
        r = rows[0]
        return CachedQuery(r[0], r[1], r[2], _load(r[3]) or [], _load(r[4]) or [], r[5], r[6],
                           _load(r[7]), _load(r[8]) or [], _load(r[9]) or {})

    def list_queries(self) -> list[CachedQuery]:
        ids = [r[0] for r in self.fetchall("SELECT query_id FROM _sl_query_cache ORDER BY seq")]
        return [q for q in (self.get_query(i) for i in ids) if q is not None]

    def fetch_cached_rows(self, query_id: str, *, offset: int = 0, limit: int | None = None) -> list[dict[str, Any]]:
        q = self.get_query(query_id)
        if q is None:
            raise EngineError(ErrorCode.UNKNOWN_QUERY_ID, f"unknown query_id {query_id!r}")
        sql = f"SELECT * FROM {quote_ident(q.result_table)}"
        params: list[Any] = []
        if limit is not None:
            sql += " LIMIT ? OFFSET ?"
            params = [limit, offset]
        elif offset:
            sql += " OFFSET ?"
            params = [offset]
        with self._lock:
            cur = self.execute(sql, params or None)
            names = [d[0] for d in cur.description]
            return [dict(zip(names, row)) for row in cur.fetchall()]

    # -- status ----------------------------------------------------------------
    def counts(self) -> tuple[int, int]:
        ct = int(self.fetchall("SELECT count(*) FROM _sl_canonical_tables WHERE active")[0][0])
        q = int(self.fetchall("SELECT count(*) FROM _sl_query_cache")[0][0])
        return ct, q


def _check_ident(name: str) -> None:
    if not _IDENT_RE.match(name) or name.startswith("_sl_"):
        raise EngineError(ErrorCode.INVALID_PARAMS, f"invalid table identifier {name!r}")
