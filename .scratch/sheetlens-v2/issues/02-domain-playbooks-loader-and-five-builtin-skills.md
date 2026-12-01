# 02: On-Demand Domain Playbooks Loader & Five Built-In Spreadsheet Skills (v2-M1)

**What to build:** Implement a Claude Code–inspired on-demand **Domain Playbook** loader so SheetLens keeps its base system prompt lean and prompt-cache-friendly while dynamically loading deep spreadsheet methodology when triggered by the agent or user quick-action buttons, plus five core built-in playbooks and a custom enterprise directory extension hook.

**Blocked by:** None

**Status:** ready-for-agent

- [ ] Create `playbooks/` directory and Markdown+YAML frontmatter parser (`name`, `description`, `triggers`, `version`) with optional custom playbook discovery via `SHEETLENS_PLAYBOOKS_DIR`.
- [ ] Inject only compact playbook catalog entries (`name` + 1-line trigger description) into the stable TS system prompt, and register a `load_playbook` tool (plus pre-load support from Web/CLI quick-action chips) so full playbook text enters context only when needed.
- [ ] Author the 5 core built-in spreadsheet playbooks grounded in SheetLens invariants and `huashu-excel` craft:
  - `dirty-table-audit.md` (dirty intake, multi-level headers, subtotals, hidden rows, formula traps, explore-first clarification)
  - `multi-table-consolidate.md` (multi-sheet/multi-workbook schema mapping, key collision checks, master table synthesis)
  - `reconciliation-check.md` (cross-table/cross-period reconciliation, denominator/caliber checks before arithmetic errors, 4-bucket discrepancy breakdown: left-only / right-only / value delta / suspected key collision)
  - `excel-craft-builder.md` (explicitly distinguishing two safe write modes—**Copy-and-Augment** for plain styled templates with `has_complex_objects = false` vs **Clean Rebuild** when `has_complex_objects = true`—plus report sheet vs data sheet rules, live Excel formulas, explicit wrapped-merge row height calculation, column width, numeric formats, `smooth = False` charts)
  - `executive-report-design.md` (Outline-First confirmation, 5-token Design Plan, conclusion-first + baseline layer + honest inline SVG charts + `data-query-ref`/`data-raw-value` binding + collapsible audit appendix + distilled client style mimicry)
- [ ] Add unit tests verifying catalog discovery, custom directory override, `load_playbook` tool execution, and prompt-prefix stability.
