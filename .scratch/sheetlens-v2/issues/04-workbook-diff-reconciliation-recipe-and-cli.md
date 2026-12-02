# 04: Business `Workbook Diff`, 4-Bucket `Reconciliation Summary`, `Table Recipe` & Headless Multi-Workbook CLI (v2-M1)

**What to build:** Complete v2-M1 with business-readable **Workbook Diff** (caliber reconciliation + formula groups + cell summary), structured 4-bucket **Reconciliation Summary**, lightweight **Table Recipe** (`recipe.json`) export/replay with schema-drift detection, and headless multi-workbook CLI flags (explicitly deferring interactive REPL subcommands to v2.1).

**Blocked by:** 01, 02, 03

**Status:** resolved

- [x] Implement `python/sheetlens_engine/workbook_diff.py` producing both structural deltas and business-grade reconciliation summaries:
  - Added/removed sheets, row/column deltas, grouped formula template counts (e.g., `SUMIFS × 24`, `XLOOKUP × 18`), capped changed-cell samples, and source-caliber vs Derived Workbook headline total comparison.
- [x] Implement structured 4-bucket **Reconciliation Summary** support (left-only rows, right-only rows, matched-key value deltas, suspected key-format collisions such as whitespace/leading-zero/case variants) with exact source coordinates for both UI inspection and《双向对账底稿.xlsx》generation.
- [x] Implement lightweight **Table Recipe** export/replay (`src/runtime/recipe.ts`):
  - Export confirmed clarifications/calibers, structural overrides (`header_rows`, `unit_map`, `exclude_rows`), column mappings, gate policies, and report 5-token visual design plan into a portable `recipe.json`;
  - On replay against new periodic workbooks, run deterministic **schema-drift detection** (added/removed/renamed columns or missing sheets) and surface drift upfront before executing.
- [x] Upgrade headless CLI flags (`--workbook` repeatable or comma-separated, `--playbook <name>`, `--recipe <path>`) while keeping all v1 CLI flags 100% backwards-compatible (no new interactive REPL subcommands in v2.0).
- [x] Add TS end-to-end seam tests verifying multi-workbook consolidation → formula-bearing Derived Workbook → `Workbook Diff` → `Table Recipe` export/replay with schema-drift detection and zero source mutation (SHA-256 unchanged).

## Comments

- **2026-12-01 (Verified & Closed on `feat/sheetlens-v2`)**:
  - Merged commit `5335e46` (`ticket/04-diff-recon-recipe-and-cli`) into `feat/sheetlens-v2`.
  - Delivered `python/sheetlens_engine/workbook_diff.py`, `python/sheetlens_engine/reconciliation.py`, `_workbook_diff` & `_reconcile_tables` worker RPCs, `src/runtime/recipe.ts` (export/replay + deterministic schema-drift detection), multi-workbook headless CLI flags (`--workbook`, `--playbook`, `--recipe`), plus `tests/python/test_workbook_diff_and_reconciliation.py` and `tests/ts/diff-recipe-cli.test.ts`.
  - Verified on `feat/sheetlens-v2`: `npm run typecheck` PASS, `npm test` 18/18 files (95/95 tests PASS), `npm run web:build` PASS (476ms), `.venv/bin/pytest -q` 160 passed, 1 skipped.
