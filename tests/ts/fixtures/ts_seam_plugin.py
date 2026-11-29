"""TS Seam 1 test plugin for the real Python 3.12 Worker.

Registers internal test tools (timeout simulator) and conditionally registers
any contract primitives that are not yet built into ``sheetlens_engine.tools``
in this workspace (so tests pass cleanly whether Ticket 02/04/05/06/07/08
have landed or not). All responses are validated against ``contracts.py``
and write/query real DuckDB tables in ``session.duckdb``.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict

from sheetlens_engine import registry
from sheetlens_engine.contracts import (
    GATE_SUMMARY_RECONCILIATION,
    ErrorCode,
    GateOverrideRecord,
    GateVerdict,
    NormalizeRegionParams,
    QueryCanonicalParams,
    ExportDeliverableParams,
    InspectWorkbookParams,
    PeekRegionParams,
    SearchWorkbookParams,
    RuntimeContext,
)
from sheetlens_engine.envelope import envelope, error, ok
from sheetlens_engine.session import SessionContext
from sheetlens_engine.session_db import CanonicalTableRecord


class SleepParams(BaseModel):
    model_config = ConfigDict(extra="forbid")
    seconds: float = 0.2


@registry.tool("_test_sleep", params_model=SleepParams)
def _test_sleep(params: SleepParams, ctx: SessionContext, runtime: RuntimeContext):
    time.sleep(params.seconds)
    return ok({"slept": params.seconds})


if registry.get_tool("inspect_workbook") is None:

    @registry.tool("inspect_workbook")
    def _seam_inspect_workbook(params: InspectWorkbookParams, ctx: SessionContext, runtime: RuntimeContext):
        wb = ctx.workbook()
        sheets_out = []
        for idx, s in enumerate(wb.sheets):
            if params.sheets and s.name not in params.sheets:
                continue
            ferrs = sum(1 for c in s.iter_cells() if c.formula_state == "error")
            uncached = sum(1 for c in s.iter_cells() if c.formula_state == "uncached")
            comments = sum(1 for c in s.iter_cells() if c.comment)
            sheets_out.append(
                {
                    "name": s.name,
                    "index": idx,
                    "state": s.state,
                    "dimensions": s.dimensions,
                    "max_row": s.max_row,
                    "max_col": s.max_col,
                    "hidden_rows": len(s.hidden_rows),
                    "hidden_cols": len(s.hidden_cols),
                    "filtered_rows": len(s.filtered_rows),
                    "merged_ranges": len(s.merged_ranges),
                    "formula_errors": ferrs,
                    "uncached_formulas": uncached,
                    "comments": comments,
                    "regions": [
                        {
                            "region_id": f"{s.name}!R1",
                            "range": s.dimensions or "A1:E9",
                            "header_rows": [2, 3],
                            "title_rows": [1],
                            "summary_rows": [{"row": 8, "level": "group", "label": "小计"}],
                            "footnote_rows": [],
                        }
                    ],
                }
            )
        return ok(
            {
                "format": wb.format,
                "workbook_name": ctx.workbook_path.name if ctx.workbook_path else "unknown",
                "has_complex_objects": wb.complex_objects.model_dump(),
                "sheets": sheets_out,
            }
        )


if registry.get_tool("search_workbook") is None:

    @registry.tool("search_workbook")
    def _seam_search_workbook(params: SearchWorkbookParams, ctx: SessionContext, runtime: RuntimeContext):
        wb = ctx.workbook()
        matches = []
        for s in wb.sheets:
            if params.sheets and s.name not in params.sheets:
                continue
            for c in s.iter_cells():
                val_str = "" if c.value is None else str(c.value)
                if params.query in val_str:
                    matches.append(
                        {
                            "sheet": s.name,
                            "cell": c.coord,
                            "match_in": "values",
                            "value": c.value if isinstance(c.value, (str, int, float, bool)) or c.value is None else str(c.value),
                            "formula": c.formula,
                            "comment": c.comment,
                            "region_id": f"{s.name}!R1",
                            "row_preview": f"{c.coord}={val_str}",
                        }
                    )
        return ok({"total_matches": len(matches), "truncated": False, "matches": matches[: params.limit]})


if registry.get_tool("peek_region") is None:

    @registry.tool("peek_region")
    def _seam_peek_region(params: PeekRegionParams, ctx: SessionContext, runtime: RuntimeContext):
        wb = ctx.workbook()
        s = wb.sheet(params.sheet)
        rows = []
        ferrs = 0
        uncached = 0
        for r in range(1, min(s.max_row, params.max_rows) + 1):
            row_cells = []
            for c in s.iter_cells():
                if c.row == r:
                    ht = None
                    if c.formula_state == "error":
                        ht = "formula_error"
                        ferrs += 1
                    elif c.formula_state == "uncached":
                        ht = "uncached_formula"
                        uncached += 1
                    row_cells.append(
                        {
                            "coord": c.coord,
                            "value": c.value if isinstance(c.value, (str, int, float, bool)) or c.value is None else str(c.value),
                            "data_type": c.data_type,
                            "formula": c.formula,
                            "number_format": c.number_format,
                            "merge_anchor": None,
                            "is_hidden_row": r in s.hidden_rows,
                            "is_hidden_col": c.col in s.hidden_cols,
                            "comment": c.comment,
                            "hazard_tag": ht,
                        }
                    )
            rows.append({"row": r, "is_hidden": r in s.hidden_rows, "cells": row_cells})
        return ok(
            {
                "sheet": s.name,
                "requested_range": params.range,
                "range": params.range,
                "rows_returned": len(rows),
                "truncated": False,
                "rows": rows,
                "hazards": {
                    "hidden_rows": len(s.hidden_rows),
                    "formula_errors": ferrs,
                    "uncached_formulas": uncached,
                },
            }
        )


if registry.get_tool("normalize_region") is None:

    @registry.tool("normalize_region")
    def _seam_normalize_region(params: NormalizeRegionParams, ctx: SessionContext, runtime: RuntimeContext):
        # Simulate G2_SUMMARY_RECONCILIATION soft_block unless header_rows=[2,3] or override_gates supplied.
        has_override = bool(
            params.override_gates and any(o.gate_id == GATE_SUMMARY_RECONCILIATION for o in params.override_gates)
        )
        is_soft_blocked = params.summary_row_strategy == "auto" and not has_override and params.table_name == "sales_gated"

        # Simulate HARD_BLOCK on formula error when table_name == "broken_formulas"
        if params.table_name == "broken_formulas":
            return envelope(
                "hard_blocked",
                {
                    "sheet": params.sheet,
                    "source_range": params.data_range or "A1:E9",
                    "affected_cells": [f"{params.sheet}!E8"],
                },
                gates_and_traps=[
                    {
                        "kind": "gate",
                        "id": "G4_FORMULA_FIDELITY",
                        "severity": "HARD_BLOCK",
                        "message": "Formula error #DIV/0! at E8",
                        "cells": [f"{params.sheet}!E8"],
                        "overridable": False,
                    }
                ],
            )

        db = ctx.db
        table_id = params.table_name
        cols = [
            ("region", "VARCHAR"),
            ("amount", "DOUBLE"),
            ("__src_sheet", "VARCHAR"),
            ("__src_row", "INTEGER"),
        ]
        sample_rows = [
            ("North", 100.0, params.sheet, 4),
            ("South", 250.0, params.sheet, 5),
            ("East", 150.0, params.sheet, 6),
        ]
        if not is_soft_blocked:
            db.create_table_from_rows(table_id, cols, sample_rows)

        overrides = [
            GateOverrideRecord(table_id=table_id, gate_id=o.gate_id, reason=o.reason).model_dump()
            for o in (params.override_gates or [])
        ]
        verdicts = [
            GateVerdict(
                gate_id=GATE_SUMMARY_RECONCILIATION,
                verdict="SOFT_BLOCK" if is_soft_blocked else ("WARN" if has_override else "PASS"),
                message="Subtotal mismatch on row 8" if is_soft_blocked else "Reconciled or overridden",
                cells=[f"{params.sheet}!C8"],
                overridden=has_override,
                override_reason=overrides[0]["reason"] if overrides else None,
            ).model_dump()
        ]
        status_str = "soft_blocked" if is_soft_blocked else ("overridden" if overrides else "query_ready")
        version = db.register_canonical_table(
            CanonicalTableRecord(
                table_id=table_id,
                table_name=table_id,
                sheet=params.sheet,
                source_range=params.data_range or "A2:E7",
                region_id=params.region_id,
                status=status_str,
                verification_basis="mismatch" if (is_soft_blocked or has_override) else "reconciled",
                row_count=len(sample_rows),
                excluded_summary_rows=[{"row": 8, "level": "group", "label": "小计"}],
                excluded_hidden_rows=[6],
                gate_verdicts=verdicts,
                gate_overrides=overrides,
            )
        )
        data = {
            "table_id": table_id,
            "table_name": table_id,
            "version": version,
            "sheet": params.sheet,
            "source_range": params.data_range or "A2:E7",
            "query_ready": not is_soft_blocked,
            "row_count": len(sample_rows),
            "columns": [
                {"name": "region", "source_column": "B", "header_cells": ["B2"], "inferred_type": "string", "is_summary_column": False, "null_count": 0},
                {"name": "amount", "source_column": "C", "header_cells": ["C3"], "inferred_type": "float", "is_summary_column": False, "null_count": 0},
            ],
            "excluded_summary_rows": [{"row": 8, "level": "group", "label": "小计"}],
            "excluded_hidden_rows": [6],
            "excluded_rows": [],
            "verification_basis": "mismatch" if (is_soft_blocked or has_override) else "reconciled",
            "reconciliation_checks": (
                [{"summary_row": 8, "level": "group", "column": "amount", "recorded": 520.0, "recomputed": 500.0, "delta": 20.0, "ok": False, "cells": [f"{params.sheet}!C8"]}]
                if (is_soft_blocked or has_override)
                else []
            ),
            "gate_verdicts": verdicts,
            "table_traps": [],
            "gate_overrides": overrides,
        }
        return envelope(
            "soft_blocked" if is_soft_blocked else "ok",
            data,
            ledger_ref={"table_id": table_id},
        )


if registry.get_tool("query_canonical") is None:

    @registry.tool("query_canonical")
    def _seam_query_canonical(params: QueryCanonicalParams, ctx: SessionContext, runtime: RuntimeContext):
        # Enforce runtime.allowed_tables defense-in-depth in Python too
        allowed = set(runtime.allowed_tables or [])
        if not allowed:
            return error(ErrorCode.TABLE_NOT_ALLOWED, "no allowed_tables in runtime context")
        db = ctx.db
        cur = db.execute(params.sql)
        col_names = [d[0] for d in (cur.description or [])]
        raw_rows = cur.fetchall()
        preview = [{col_names[i]: row[i] for i in range(len(col_names))} for row in raw_rows[: params.preview_limit]]
        referenced = [t for t in allowed if t.lower() in params.sql.lower()]
        q = db.cache_query(params.sql, table_ids=referenced or list(allowed))
        return ok(
            {
                "query_id": q.query_id,
                "columns": [{"name": c, "type": "VARCHAR"} for c in col_names],
                "total_rows": len(raw_rows),
                "preview_rows": preview,
                "truncated": len(raw_rows) > params.preview_limit,
                "provenance": {
                    "granularity": "query_scoped",
                    "tables": referenced or list(allowed),
                    "excluded_summary_rows": [],
                    "sample_cells": [f"华南销售!C4"],
                },
                "query_traps": [],
            },
            ledger_ref={"query_id": q.query_id},
        )


if registry.get_tool("export_deliverable") is None:

    @registry.tool("export_deliverable")
    def _seam_export_deliverable(params: ExportDeliverableParams, ctx: SessionContext, runtime: RuntimeContext):
        out_name = params.output_name or f"deliverable.{params.format}"
        out_path = Path(ctx.session_dir) / out_name
        snap = runtime.audit_ledger_snapshot
        out_path.write_text(
            f"format={params.format}\nsession={snap.session_id if snap else ''}\ntables={[t.table_id for t in snap.tables] if snap else []}\n",
            encoding="utf-8",
        )
        return ok(
            {
                "format": params.format,
                "artifact_path": str(out_path),
                "artifacts": [str(out_path)],
                "table_ids": params.table_ids or ([t.table_id for t in snap.tables if t.active] if snap else []),
                "degraded_reason": None,
                "source_unmodified": True,
                "annotations_applied": 0,
            },
            ledger_ref={"artifact_path": str(out_path)},
        )
