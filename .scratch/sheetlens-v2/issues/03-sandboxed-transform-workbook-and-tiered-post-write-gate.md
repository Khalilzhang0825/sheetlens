# 03: Isolated-Subprocess `transform_workbook` Sandbox & Tiered Excel `Post-Write Gate` (v2-M1)

**What to build:** Implement the guarded spreadsheet authoring primitive `transform_workbook` that executes transformation scripts inside a **short-lived isolated child Python subprocess** (never an in-process AST blacklist) to build formula-bearing, publication-formatted **Derived Workbooks**, enforced by a mandatory tiered **Post-Write Gate** (`verify_xlsx` layout hygiene + honest LibreOffice formula recalculation status) and capped self-repair loop.

**Blocked by:** 01

**Status:** resolved

- [x] Define strict frozen TS/Python contracts for `transform_workbook` (input: `output_filename`, `write_mode`: `copy_augment | clean_rebuild`, `base_workbook_id?`, `python_script`, `source_workbook_ids`, `expected_checks`, `description`; output: deliverable path, `post_write_gate` verdict, `recalc_status`: `recalculated_verified | static_only_uncached | no_formulas`, optional `workbook_diff` stub populated fully by Ticket 04's `workbook_diff.py`, `complex_object_disclosure`, `next_actions`).
- [x] Build the **isolated short-lived child subprocess sandbox** (`python/sheetlens_engine/transform_sandbox.py`):
  - Spawn a fresh Python child process (`start_new_session=True` with `os.killpg` process-group kill on wall-clock timeout) with stripped host `env` (no API keys or host secrets), `cwd` locked to an isolated temp staging dir, `RLIMIT_CPU` + permissive Linux `RLIMIT_AS` (2–4 GB; graceful fallback on macOS) + RSS polling guard;
  - Before spawning, export needed Canonical Tables from session DuckDB via `COPY ... TO ... (FORMAT PARQUET)` into the per-call read-only staging dir (zero DuckDB file-lock contention with the parent worker) alongside read-only source paths; never expose sibling session paths;
  - Before moving the generated artifact into `<session_dir>/deliverables/`, verify `!os.path.islink`, `realpath` containment within staging dir, and valid `.xlsx` ZIP magic bytes (`PK\x03\x04`);
  - Retain lightweight static AST hygiene as defense-in-depth on top of OS process isolation (never as the sole security boundary).
- [x] Enforce the two safe write modes & complex-object honesty:
  - When `write_mode = "copy_augment"` and `base_workbook_id` has `has_complex_objects = false`, copy the source workbook into `deliverables/` first so corporate layout/styling is preserved during incremental fills or formula additions;
  - When any referenced base workbook has `has_complex_objects = true` (charts/pivots/VBA), disclose explicitly and force `clean_rebuild` (recreating native `openpyxl` charts if needed) without touching source files.
- [x] Implement the tiered Excel **Post-Write Gate** (`python/sheetlens_engine/post_write_xlsx.py`):
  - *Baseline tier (always runs, zero external binaries)*: `verify_xlsx` checks (CJK/Latin visual-width explicit row height on merged wrapped cells, column width vs `####`, numeric formats, line chart `smooth = False`, frozen panes on data sheets, static formula/ref syntax, optional DuckDB checksum assertions). If the output contains formula cells and `soffice` is unavailable, stamp `recalc_status = "static_only_uncached"` with a clear warning that cached `<v>` values are absent until saved in desktop Excel (preventing silent empty previews in WeChat/Feishu or `G4` self-block on re-import).
  - *Full tier (auto-detect `soffice`)*: headless LibreOffice recalculation + XML re-read verifying zero `#REF!`/`#DIV/0!`/`#VALUE!`/`#NAME?`/`#N/A`/`#NUM!` errors, writing real cached `<v>` values back into the deliverable, and stamping `recalc_status = "recalculated_verified"`.
- [x] Wire TS runtime auto-repair feedback when `post_write_gate` returns `FAIL` (cap retries at 2; disclose unresolved failures mechanically in the Audit Trailer).
- [x] Add `pytest` and `vitest` suites covering subprocess isolation (env stripping, timeout/memory kill, path escape denial), copy-augment vs complex-object rebuild, `recalculated_verified` vs `static_only_uncached` badges, row-height clipping detection, and formula error catching.

## Comments

- **2026-12-01 (Verified & Closed on `feat/sheetlens-v2`)**:
  - Merged commit `51372f8` (`ticket/03-transform-sandbox-and-gate`) into `feat/sheetlens-v2`.
  - Delivered `python/sheetlens_engine/transform_sandbox.py`, `python/sheetlens_engine/post_write_xlsx.py`, `python/sheetlens_engine/tools/transform_workbook.py`, frozen TS/Python contracts, TS auto-repair & retry cap (`max_write_retries = 2`) + `WRITE_GATE_UNRESOLVED_FAILURE` Audit Trailer disclosure, plus 11 Python tests (`tests/python/test_transform_workbook.py`) and 4 TS tests (`tests/ts/transform-workbook.test.ts`).
  - Verified on `feat/sheetlens-v2`: `npm run typecheck` PASS, `npm test` 15/15 files (74/74 tests PASS), `.venv/bin/pytest -q` 143 passed, 1 skipped.
