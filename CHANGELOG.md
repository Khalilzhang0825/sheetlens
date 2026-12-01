# Changelog

All notable changes to SheetLens are documented in this file.

## [v0.1.0] - 2026-12-01

Initial v1 baseline release (private repository for ongoing v0.2+ iteration).

### Highlights
- **Runtime Protocol & 7 Orthogonal Spreadsheet Primitives** (`src/runtime/`, `src/contracts.ts`):
  - Autonomous Pi 1.7.0 (`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`) runtime enforcing `SessionLedger`, `beforeToolCall` guards, `transformContext` sliding-window folding, `finishTurn` turn caps, and Mechanical Audit Trailers.
  - 7 primitives: `inspect_workbook`, `search_workbook`, `peek_region`, `normalize_region`, `query_canonical`, `export_deliverable`, and `request_clarification` (unified `ClarificationHandler` across Eval / CLI / Web).
- **Persistent Python 3.12 Dirty-Spreadsheet Engine** (`python/sheetlens_engine/`):
  - Hardened `os.dup(1)` stdio NDJSON worker with per-session on-disk DuckDB (1 GB / 15 s limits, auto-reattach on crash) and `sqlglot` read-only AST enforcement.
  - Hybrid OOXML/CSV reader (`python-calamine` + sparse XML `iterparse` + `openpyxl`), 5 calibrated Verification Gates (`G1_STRUCTURE` through `G5_UNIT_SCALE`), table- and query-level Analytical Traps, and 3-tier Cell Provenance (`row_exact`, `group_compressed`, `query_scoped`).
  - Copy-on-Write deliverables (`clean_csv`, `clean_xlsx`, chart-safe `annotated_copy`, and 100% offline handle-bound editorial `html_report` with CJK-aware inline SVG charts and Print/PDF styles).
- **Zero-Prior Independent Critic (`--verify`)**:
  - Read-only verification sub-loop (`max_steps=5`, 1-retry cap) with `verifyPolicy: "always" | "smart"`, language-matched plain-speech `summary`/`detail`/`action` findings, automatic background repair for real numeric mismatches, and non-nitpick calibration.
- **Warm Editorial Web Evidence Workbench & Interactive CLI** (`src/web/`, `src/cli/`):
  - Zero-CDN local HTTP/SSE workbench (`npm run web`) with automatic `.env` loading, multi-turn DuckDB session reuse, sticky-bottom streaming, bounded collapsible thinking & tool rails, GFM Markdown tables with Excel TSV copy, clickable `[q_XX]` multi-column source sheet highlighting, plain-Chinese 3-part Risk Cards, and offline HTML preview.
  - Interactive multi-turn CLI REPL (`npm run cli`) with `/open`, `/plan`, `/verify`, `/thinking`, `/compact`, `/remember`, `/export`, `/resume`, and `/web` handoff.
- **3-Arm (+ Critic) Ablation Harness & Benchmarks** (`src/eval/`, `eval/`):
  - Controlled evaluation harness across Track 1 (`synthetic`: 10 Chinese enterprise dirty workbooks, 44 tasks), Track 2 (`mimotable`: 40 curated official tasks + offline smoke fixture), and Track 3 (`hitab`: hierarchical tables).
  - Published full 44-task × 4-arm = 176 live run ablation results in `README.md` and `FAILURE_ANALYSIS.md` (`0.0%` silent error rate, `97.7%` provenance accuracy, `73.3%` Open-Ended accuracy for `Arm C + Critic`).
