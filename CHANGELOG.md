# Changelog

All notable changes to SheetLens are documented in this file.

## [v2.0.0] - 2026-12-01

Major upgrade transforming SheetLens from a read-only dirty-spreadsheet auditor into an **Enterprise Spreadsheet Workbench (审 · 算 · 改 · 报一体化)** with a Tri-Linked Live Canvas, isolated-subprocess formula-bearing Excel authoring, Outline-First isolated Report Designer, recurring Table Recipes, hardened BYOK/SSRF security, and single-container CJK-font Docker packaging. All v1 single-workbook contracts and tests remain 100% backwards-compatible.

### Highlights
- **Multi-Workbook `Workbook Workspace`, 100k-Row Fast-Path & Promotion** (`python/sheetlens_engine/`, `src/runtime/`):
  - Multi-workbook session registry (`wb_01`, `wb_02`, …) with cross-workbook `search_workbook(workbook_id="all")`, unified DuckDB `JOIN`/`UNION ALL` with `__src_workbook` 3-tier provenance, configurable 30 MB upload ceiling, and DuckDB direct-load fast path (`fast_path`) for large flat `.csv`/`.xlsx` sheets (verified at 100,000 rows).
  - One-click Derived Workbook promotion back into the workspace (`_promote_workbook`) with explicit `static_only_uncached` guard so uncached formulas never silently trip `G4_FORMULA_FIDELITY`.
- **On-Demand `Domain Playbooks`** (`playbooks/`, `src/runtime/playbooks.ts`):
  - Prompt-cache-stable catalog injection with `load_playbook` tool, `preloadPlaybooks` quick-action chip support, optional `SHEETLENS_PLAYBOOKS_DIR` enterprise override, and 5 built-in playbooks (`dirty-table-audit`, `multi-table-consolidate`, `reconciliation-check`, `excel-craft-builder`, `executive-report-design`).
- **Isolated-Subprocess `transform_workbook` Sandbox, Tiered Excel `Post-Write Gate`, Business Diff, 4-Bucket Reconciliation & `Table Recipe`** (`transform_sandbox.py`, `post_write_xlsx.py`, `workbook_diff.py`, `reconciliation.py`, `src/runtime/recipe.ts`):
  - Short-lived isolated child Python subprocess (`start_new_session=True`, `os.killpg` timeout/RSS kill, stripped host `env`, Parquet staging export, non-symlink/realpath/`PK\x03\x04` verification, traversal filename denial) enforcing Copy-and-Augment (`has_complex_objects=false`) vs Clean Rebuild with explicit disclosure (`has_complex_objects=true`).
  - Tiered `Post-Write Gate` (`verify_xlsx` CJK row-height/width/format/`smooth=False`/frozen-pane checks + automatic LibreOffice Headless recalculation stamping `recalculated_verified` vs `static_only_uncached`) with capped auto-repair (`max_write_retries = 2`).
  - Business-grade `Workbook Diff`, closed-bridge 4-bucket `Reconciliation Summary` (`left_only`, `right_only`, `value_delta`, `suspected_key_collision`), portable `Table Recipe` (`recipe.json`) export/replay with deterministic schema-drift detection, and repeatable/comma-separated multi-workbook CLI (`--workbook`, `--playbook`, `--recipe`).
- **Outline-First Isolated `Report Designer` & Scale-Aware HTML `Post-Write Gate`** (`report-bundle.ts`, `report-designer.ts`, `post_write_html.py`, `report-postprocess.ts`, `report-versions.ts`):
  - 3-second Outline-First confirmation, `VerifiedDataBundle` + 5-token reference style distillation, fresh-context `Report Designer` Pi subagent with truncation continuation and dedicated model override.
  - Scale-aware unit-bound numeric reconciliation (`6,700 万` / `0.67 亿` / `23.5%` with strict sign parity, KPI binding coverage, zero external URLs, zero-baseline SVG checks), immutable `v1/v2/v3` snapshots with zero-LLM rollback, surgical `revise_report`, offline Provenance Drawer + whitelisted `postMessage` SVG-to-PNG bridge, and script-free `sanitizeHtmlForPrint`.
- **Tri-Linked Live Canvas Web Workbench, Hardened BYOK/SSRF & Single-Container CJK Docker** (`web/`, `src/web/`, `src/runtime/ssrf-guard.ts`, `src/runtime/provider-resolver.ts`, `Dockerfile`, `docker-compose.yml`):
  - Vite + React 19 + Tailwind v4 three-pane workbench featuring **Source Grid (click/drag-to-chat + `[q_XX]` highlight) ↔ Derived Workbook Live Grid & Formula Inspector + 4-Bucket Reconciliation ↔ Strictly Sandboxed (`sandbox="allow-scripts"`) Report Preview + Audit & Risk**.
  - Decoupled BYOK supporting arbitrary custom `modelId`s across 6 providers (`sessionStorage` / `localStorage` + Clear All Keys), connect-time `undici` `Agent` SSRF defense (`redirect: "error"`, IPv6-mapped IPv4 & Alibaba/AWS metadata CIDRs blocked), `@workbook`/`@sheet` picker, 5 Playbook chips, Table Recipe Save/Apply UI, one-click `bundle.zip` download, and single-container `Dockerfile` bundling Node 22 + Python 3.12 (`uv`) + `web/dist` + `libreoffice-calc` + `fonts-noto-cjk`.
- **Track 4 Eval, Scale & Security Regression Suite** (`eval/transform/`, `src/eval/track4-*.ts`, `FAILURE_ANALYSIS_V2.md`):
  - 16 deterministic multi-workbook & write-transform tasks scored on 4 hard metrics (`100.0%` vs bare Python `75.0%` formula zero-error / `31.3%` target exactness / `62.5%` layout hygiene / `75.0%` source zero-mutation), 100k-row CSV/XLSX fast-path regression, prompt-injection sandbox escape regression, SSRF/XSS regression, and HTML report smoke suite.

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
