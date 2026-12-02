"""Built-in ``_ping`` health RPC: session, workbook and DuckDB status."""

from __future__ import annotations

import os

from .. import ENGINE_VERSION, PROTOCOL_VERSION
from ..contracts import DuckDBStatus, PingData, PingParams, RuntimeContext
from ..envelope import ok
from ..registry import registered_tools, tool
from ..session import SessionContext


@tool("_ping")
def ping(params: PingParams, ctx: SessionContext, runtime: RuntimeContext):
    db = ctx.db  # attaching (or re-attaching) the session DB is part of the health check
    tables, queries = db.counts()
    return ok(
        PingData(
            protocol_version=PROTOCOL_VERSION,
            engine_version=ENGINE_VERSION,
            worker_pid=os.getpid(),
            session_dir=str(ctx.session_dir),
            workbook_path=str(ctx.workbook_path) if ctx.workbook_path else None,
            workbook_loaded=ctx.workbook_loaded,
            workbooks=ctx.workbook_ids(),
            duckdb=DuckDBStatus(
                path=str(db.path),
                attached=True,
                reattached=db.reattached,
                memory_limit=db.setting("memory_limit"),
                canonical_table_count=tables,
                cached_query_count=queries,
            ),
            registered_tools=registered_tools(),
        )
    )
