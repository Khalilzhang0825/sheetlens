"""Test-only worker plugin (loaded with ``--plugin sl_test_plugin`` or in-process).

Exercises the pluggable registry with internal tools that read the real parsed
workbook, write real DuckDB state, and deliberately spam stdout.
"""

from __future__ import annotations

import os
import sys
from typing import Any

from pydantic import BaseModel, ConfigDict

from sheetlens_engine.envelope import ok
from sheetlens_engine.errors import EngineError
from sheetlens_engine.reader import to_jsonable
from sheetlens_engine.registry import tool
from sheetlens_engine.session_db import CanonicalTableRecord

# Noise at import time must not reach the protocol stream either.
print("sl_test_plugin imported: this line must go to stderr")


class _P(BaseModel):
    model_config = ConfigDict(extra="forbid")


class DigestParams(_P):
    sheet: str | None = None


class NoisyParams(_P):
    lines: int = 3


class WriteTableParams(_P):
    table_id: str = "sales"


class Empty(_P):
    pass


class StrictData(BaseModel):
    model_config = ConfigDict(extra="forbid")
    answer: int


@tool("_test_workbook_digest", params_model=DigestParams)
def workbook_digest(params: DigestParams, ctx, runtime):
    wb = ctx.workbook()
    sheets = [wb.sheet(params.sheet)] if params.sheet else wb.sheets
    out: list[dict[str, Any]] = []
    for s in sheets:
        out.append(
            {
                "name": s.name,
                "state": s.state,
                "dimensions": s.dimensions,
                "hidden_rows": sorted(s.hidden_rows),
                "hidden_cols": sorted(s.hidden_cols),
                "filtered_rows": sorted(s.filtered_rows),
                "merged": [m.ref for m in s.merged_ranges],
                "comments": {c.coord: c.comment for c in s.iter_cells() if c.comment},
                "cells": {
                    c.coord: {
                        "value": to_jsonable(c.value),
                        "data_type": c.data_type,
                        "formula": c.formula,
                        "formula_state": c.formula_state,
                        "number_format": c.number_format,
                        "indent": c.indent,
                    }
                    for c in s.iter_cells()
                },
            }
        )
    return ok(
        {
            "format": wb.format,
            "complex_objects": wb.complex_objects.model_dump(),
            "sheets": out,
        }
    )


@tool("_test_noisy", params_model=NoisyParams)
def noisy(params: NoisyParams, ctx, runtime):
    for i in range(params.lines):
        print(f"noise via print {i}")  # sys.stdout -> stderr
        sys.__stdout__.write(f"noise via sys.__stdout__ {i}\n")  # original object, fd 1 -> stderr
        sys.__stdout__.flush()
        os.write(1, f"noise via os.write(1) {i}\n".encode())  # raw fd 1 (C-level style)
        os.write(1, b'{"id": "forged", "result": {}}\n')  # forged frame-looking noise
    return ok({"lines": params.lines})


@tool("_test_write_table", params_model=WriteTableParams)
def write_table(params: WriteTableParams, ctx, runtime):
    db = ctx.db
    db.create_table_from_rows(
        params.table_id,
        [("region", "VARCHAR"), ("amount", "DOUBLE"), ("__src_sheet", "VARCHAR"), ("__src_row", "INTEGER")],
        [("North", 10.0, "S", 4), ("South", 20.5, "S", 5), ("East", 30.0, "S", 6)],
    )
    version = db.register_canonical_table(
        CanonicalTableRecord(
            table_id=params.table_id,
            table_name=params.table_id,
            sheet="S",
            source_range="A3:B6",
            status="query_ready",
            verification_basis="no_source_checksum",
            row_count=3,
            source_coordinates={"row_ranges": [[4, 6]], "column_map": {"region": "A", "amount": "B"}},
            excluded_summary_rows=[{"row": 7, "level": "total", "label": "合计"}],
        )
    )
    q = db.cache_query(f"SELECT region, amount FROM {params.table_id} ORDER BY amount DESC", table_ids=[params.table_id])
    return ok({"version": version, "query_id": q.query_id, "total_rows": q.total_rows})


@tool("_test_read_state", params_model=Empty)
def read_state(params: Empty, ctx, runtime):
    db = ctx.db
    tables = [
        {"table_id": t.table_id, "version": t.version, "excluded_summary_rows": t.excluded_summary_rows}
        for t in db.list_canonical_tables()
    ]
    queries = [{"query_id": q.query_id, "rows": db.fetch_cached_rows(q.query_id)} for q in db.list_queries()]
    rows = db.fetchall("SELECT region, amount FROM sales ORDER BY __src_row") if db.table_exists("sales") else []
    return ok({"tables": tables, "queries": queries, "sales_rows": [list(r) for r in rows]})


@tool("_test_echo_runtime", params_model=Empty)
def echo_runtime(params: Empty, ctx, runtime):
    snap = runtime.audit_ledger_snapshot
    return ok(
        {
            "allowed_tables": runtime.allowed_tables,
            "snapshot_session": snap.session_id if snap else None,
            "snapshot_tables": [t.table_id for t in snap.tables] if snap else [],
        }
    )


@tool("_test_raise", params_model=Empty)
def raise_bug(params: Empty, ctx, runtime):
    raise RuntimeError("simulated tool bug")


@tool("_test_engine_error", params_model=Empty)
def engine_error(params: Empty, ctx, runtime):
    raise EngineError("UNKNOWN_TABLE", "table foo is not registered")


@tool("_test_bad_data", params_model=Empty, data_model=StrictData)
def bad_data(params: Empty, ctx, runtime):
    return ok({"answer": "not-an-int", "extra": 1})


@tool("_test_good_data", params_model=Empty, data_model=StrictData)
def good_data(params: Empty, ctx, runtime):
    return {"status": "ok", "data": {"answer": 42}}
