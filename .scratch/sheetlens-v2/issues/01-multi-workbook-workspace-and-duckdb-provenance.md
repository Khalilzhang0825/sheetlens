# 01: Multi-Workbook Workspace, Large-Table OOM Fast-Path, Promotion & DuckDB Provenance (v2-M1)

**What to build:** Upgrade both the Python 3.12 sheet worker and the TypeScript runtime to support a multi-workbook **Workbook Workspace** (`wb_01`, `wb_02`, …) in a single session while preserving 100% backwards compatibility for v1 single-workbook calls (defaulting `workbook_id = "wb_01"`). Add configurable upload size/row ceilings with a DuckDB direct-load fast path for large flat tables/CSVs to prevent `CellRecord` dictionary OOM, and allow promoting any verified **Derived Workbook** back into the active workspace as `wb_N`.

**Blocked by:** None

**Status:** resolved

- [x] Extend `SessionContext` in Python and `SessionLedger` / `SheetLensRuntime` in TS to register, list, remove, and resolve multiple workbooks (`workbook_id`, original filename, read-only path, SHA-256, sheet names, row/col counts, `fast_path` flag, `has_complex_objects`).
- [x] Add optional `workbook_id` parameter (defaulting to `"wb_01"`) to `inspect_workbook`, `search_workbook` (supports `"all"` across all loaded workbooks), `peek_region`, and `normalize_region`, plus a compact `workbooks` overview when multiple files are loaded.
- [x] Implement large-table OOM protection in `reader.py`: enforce configurable per-file size limit (default `30 MB`). Large flat `.csv` files stream natively via DuckDB `read_csv`; large flat `.xlsx` sheets (e.g., `> 20,000` rows after a lightweight streaming XML pre-scan confirming empty `<mergeCells>` and checking `<f>` formula presence so `G4_FORMULA_FIDELITY` is never silently bypassed) stream in batches (e.g., 5,000 rows/batch) via `python-calamine` / `openpyxl(read_only=True, data_only=True)` into DuckDB (scanning formula error tokens `#REF!`/`#DIV/0!`/etc.), serving `peek_region` and grid preview via DuckDB `LIMIT/OFFSET` pagination instead of materializing millions of in-memory `CellRecord` objects.
- [x] Persist `__src_workbook` in DuckDB Canonical Tables and 3-tier provenance payloads (`row_exact`, `group_compressed`, `query_scoped`) without breaking existing v1 provenance tests.
- [x] Support adding additional workbooks mid-session and **promoting a verified Derived Workbook** into the active workspace as a new read-only `wb_N` without restarting DuckDB or losing prior Canonical Tables / cached `query_id`s (guarding outputs marked `static_only_uncached` with an explicit warning/override requirement so uncached formulas do not blindly trip `G4_FORMULA_FIDELITY`).
- [x] Add Python `pytest` and TS `vitest` suites verifying cross-workbook search, multi-file normalization, SQL `JOIN` / `UNION ALL` provenance, large-table fast-path memory bounds, Derived Workbook promotion, and 100% v1 single-workbook backwards compatibility.

## Comments

- **2026-12-01 (Verified & Closed on `feat/sheetlens-v2`)**:
  - Merged commit `11e66d5` (`ticket/01-multi-workbook-workspace`) into `feat/sheetlens-v2`.
  - Delivered multi-workbook `SessionContext`/`SessionDB`/`workspace.py` RPCs (`_add_workbook`, `_remove_workbook`, `_list_workbooks`, `_promote_workbook`), large-table DuckDB fast-path with XML pre-scan (`<mergeCells>`/`<f>`) & 30MB size enforcement, `__src_workbook` 3-tier provenance, TS `SessionLedger`/`WorkerSupervisor`/`SheetLensRuntime` workspace methods, plus `tests/python/test_multi_workbook_workspace.py` and `tests/ts/multi-workbook.test.ts`.
  - Verified on `feat/sheetlens-v2`: `npm run typecheck` PASS, `npm test` 13/13 files (60/60 tests PASS), `.venv/bin/pytest -q` 131 passed, 1 skipped.
