# 02: On-Demand Domain Playbooks Loader & Five Built-In Spreadsheet Skills (v2-M1)

**What to build:** Implement a Claude Code–inspired on-demand **Domain Playbook** loader so SheetLens keeps its base system prompt lean and prompt-cache-friendly while dynamically loading deep spreadsheet methodology when triggered by the agent or user quick-action buttons, plus five core built-in playbooks and a custom enterprise directory extension hook.

**Blocked by:** None

**Status:** resolved

- [x] Create `playbooks/` directory and Markdown+YAML frontmatter parser (`name`, `description`, `triggers`, `version`) with optional custom playbook discovery via `SHEETLENS_PLAYBOOKS_DIR`.
- [x] Inject only compact playbook catalog entries (`name` + 1-line trigger description) into the stable TS system prompt, and register a `load_playbook` tool (plus pre-load support from Web/CLI quick-action chips) so full playbook text enters context only when needed.
- [x] Author the 5 core built-in spreadsheet playbooks grounded in SheetLens invariants and `huashu-excel` craft:
  - `dirty-table-audit.md` (dirty intake, multi-level headers, subtotals, hidden rows, formula traps, explore-first clarification)
  - `multi-table-consolidate.md` (multi-sheet/multi-workbook schema mapping, key collision checks, master table synthesis)
  - `reconciliation-check.md` (cross-table/cross-period reconciliation, denominator/caliber checks before arithmetic errors, 4-bucket discrepancy breakdown: left-only / right-only / value delta / suspected key collision)
  - `excel-craft-builder.md` (explicitly distinguishing two safe write modes—**Copy-and-Augment** for plain styled templates with `has_complex_objects = false` vs **Clean Rebuild** when `has_complex_objects = true`—plus report sheet vs data sheet rules, live Excel formulas, explicit wrapped-merge row height calculation, column width, numeric formats, `smooth = False` charts)
  - `executive-report-design.md` (Outline-First confirmation, 5-token Design Plan, conclusion-first + baseline layer + honest inline SVG charts + `data-query-ref`/`data-raw-value` binding + collapsible audit appendix + distilled client style mimicry)
- [x] Add unit tests verifying catalog discovery, custom directory override, `load_playbook` tool execution, and prompt-prefix stability.

## Comments

- **2026-12-01 (Verified & Closed on `feat/sheetlens-v2`)**:
  - Merged commit `28f6f3e` (`ticket/02-domain-playbooks`) into `feat/sheetlens-v2`.
  - Delivered `src/runtime/playbooks.ts`, 5 built-in playbooks under `playbooks/`, `load_playbook` tool + `preloadPlaybooks` + `playbook_loaded` runtime event, and `tests/ts/playbooks.test.ts`.
  - Verified on `feat/sheetlens-v2`: `npm run typecheck` PASS, `npm test` 12/12 files (58/58 tests PASS), `.venv/bin/pytest -q` 124 passed, 1 skipped.
