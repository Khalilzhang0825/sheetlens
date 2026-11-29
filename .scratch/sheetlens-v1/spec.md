# SheetLens v1 Specification

Status: ready-for-agent

## Problem Statement

Real-world enterprise spreadsheets rarely arrive as clean, one-dimensional relational tables. Finance, sales, and operations teams routinely exchange `.xlsx` workbooks containing multi-row title banners, multi-level merged headers, side-by-side or stacked Table Regions on the same worksheet, nested group-level and total-level Summary Rows mixed inside detail rows, hidden/filtered legacy rows, mixed units or formatted numbers stored as text, formula errors or uncached formula cells, and scattered footnotes.

When users hand these workbooks to general-purpose AI coding agents, ChatBI tools, or prompt-only spreadsheet skills:
- Calling `pandas.read_excel()` destroys merged-cell hierarchy, cell formats, formulas, and hidden-row metadata on load, silently double-counting Summary Rows (often inflating totals by >100% with zero errors or warnings).
- Prompt-only skills rely on LLM self-discipline; under long investigative tasks or weaker models, the agent retains unrestricted shell access and silently skips reconciliation, ignores hidden rows, or hand-types mismatched numbers into reports.
- Users cannot verify where a derived number came from, whether a subtotal actually reconciles with its underlying detail rows, or whether a compelling percentage hides a statistical Analytical Trap (such as ghost groups from trailing whitespace or tiny sample sizes).
- Conversely, rigid linear workflows (`parse -> clean -> SQL`) fail completely on open-ended investigative questions ("Why did South China profit drop in September, and are the report numbers trustworthy?") that require dynamic backtracking, cross-sheet searching, and human clarification.

## Solution

**SheetLens** is an autonomous, non-destructive messy-spreadsheet investigation and verifiable analysis Agent built on a protocol-enforced Runtime Harness (`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` in TypeScript) backed by a session-scoped persistent Python 3.12 sheet engine.

Instead of a hardcoded linear workflow or an unrestricted Python shell, SheetLens gives the LLM full path autonomy over **seven orthogonal, strictly typed spreadsheet primitives** guarded by **five high-ROI deterministic Verification Gates**, **layered Analytical Trap scanning**, **three-tier Cell Provenance**, an **auditable Gate Override escape valve**, an optional runtime-native **Independent Critic (`--verify`)**, and **three safe copy-on-write deliverables** (clean CSV/XLSX Canonical Tables, B-lite Annotated Copy, and handle-bound offline HTML Evidence Report). A local CLI powers both interactive investigation and reproducible **3-Arm Ablation Evaluation** (Bare `run_python` vs Checklist-Prompted `run_python` vs SheetLens), and a lightweight read-only Web Evidence Viewport provides visual cell-provenance highlighting and interactive clarification for live demos.

## User Stories

### Workbook Discovery & Autonomous Investigation
1. As a business analyst, I want to upload an unfamiliar multi-sheet `.xlsx` or `.csv` workbook and inspect a compact Sheet Map before any calculation begins, so that the Agent understands titles, merged headers, separate Table Regions, Summary Rows, hidden rows/columns, and formula hazards without blowing up context tokens.
2. As a business analyst, I want the Agent to search across all sheets (values, formulas, and comments) by substring or regex, so that it can quickly locate specific stores, SKUs, or adjustment notes inside large multi-sheet workbooks without blind scrolling.
3. As a business analyst, I want the Agent to zoom into a bounded region (capped at 40 rows per call) to inspect raw cell values, formula text, number formats, merge anchors, hidden flags, comments, and immediate hazard counts, so that it can diagnose formula bugs or verify layout boundaries directly.
4. As a business analyst, I want the Agent to choose its own investigation path based on my question—answering a localized `#VALUE!` error in 3 steps without unnecessary SQL, or dynamically backtracking across sheets when a Reconciliation Mismatch surfaces during an open-ended root-cause investigation—so that it behaves like an autonomous investigator rather than a rigid script.

### Canonicalization, Verification Gates & Escape Valve
5. As a business analyst, I want messy Table Regions converted deterministically into clean one-dimensional Canonical Tables—supporting multi-level header flattening, left-column vertical merge propagation, row-hierarchy indentation, transpose, wide-to-long unpivot, and explicit structural override parameters (`header_rows`, `data_range`, `transpose`, `summary_row_strategy`, `exclude_rows`, `unit_map`)—so that heuristic layout mistakes can always be inspected and corrected without deadlocking.
6. As a finance reviewer, I want group-level Summary Rows (e.g., regional subtotals) and total-level Summary Rows (grand totals) isolated hierarchically from detail rows, and horizontal total columns flagged (`is_summary_column`), so that aggregations never double-count totals.
7. As a finance reviewer, I want the system to automatically recompute detail sums against original hierarchical Summary Rows and flag any Reconciliation Mismatch (or honestly report `no_source_checksum` when the source sheet has no summary rows), so that manual tampering or missing rows are surfaced immediately.
8. As a finance reviewer, I want hidden rows, hidden columns, and AutoFilter-hidden rows explicitly detected, excluded by default, and transparently disclosed with exact counts, so that discarded legacy rows are never silently summed.
9. As a finance reviewer, I want objective data corruption—Excel formula errors (`#REF!`, `#DIV/0!`, `#VALUE!`, `#N/A`, `#NAME?`) and uncached formula cells (`<f>` present without `<v>`)—to trigger an unbypassable `HARD_BLOCK` where no DuckDB table is created, while legitimate empty-string formulas (`<c t="str"><f>...</f><v></v></c>`) are never falsely flagged.
10. As a business analyst, I want mixed date representations and long numeric identifiers (order IDs, store codes, zip codes) protected from float/scientific-notation truncation during canonicalization, so that joins and group-bys never silently corrupt keys.
11. As a finance reviewer, I want mixed units or unit-bearing text values within a numeric column (e.g., `"15.2万"` mixed with raw numbers) flagged as `SOFT_BLOCK` or `CLARIFY`, while header-unit vs magnitude suspicions on large enterprise numbers surface as non-blocking `WARN`, so that real unit bugs are caught without false-blocking valid billion-RMB reports.
12. As a power user, I want the Agent to bypass heuristic `SOFT_BLOCK` gates only by supplying explicit, reasoned Gate Override entries after inspecting source evidence, and I want the Runtime to mechanically inject every active Gate Override into the final audit disclosure so nothing can ever be hidden.

### Verifiable Computation, Analytical Traps & Cell Provenance
13. As a business analyst, I want all analytical calculations executed via read-only DuckDB SQL over verified Canonical Tables (supporting multi-sheet `JOIN`, cross-month `UNION ALL`, window YoY/MoM, `UNPIVOT`, and quantiles), with the Runtime blocking queries against unverified or un-overridden tables and flagging `unverified_by_sql: true` if an answer bypassed SQL entirely.
14. As a business analyst, I want numeric columns profiled with Tukey five-number summaries (`min`, `Q1`, `median`, `Q3`, `max`, and `IQR`) during normalization, so that skewed business distributions are not misrepresented by averages alone.
15. As a business analyst, I want table-level Analytical Traps—ghost groups from whitespace/case/full-width differences, time-series gaps, incomplete trailing periods, and extreme skew—scanned once during normalization, so that hidden data-quality pitfalls are known upfront without redundant noise.
16. As a business analyst, I want query-level Analytical Traps—small-base percentages (`N < 30`), top-1 concentration (`> 60%`), and `WHERE`-clause filters hitting columns with known ghost groups (warning of missed variant rows)—surfaced automatically alongside query results, so that accurate arithmetic never leads to misleading conclusions.
17. As a reviewer, I want every query result to carry explicit three-tier Cell Provenance—`row_exact` exact cell coordinates when `<= 20` rows contribute, `group_compressed` row ranges plus `excluded_summary_rows` and sample cells for whitelisted single-table aggregations, or `query_scoped` source-table filter ranges for complex nested CTE/JOIN queries—so that provenance is always fast, compact, and 100% honest about its granularity.
18. As a developer, I want long 8–12 step investigations to remain within token budgets by capping tool previews (`peek_region <= 40` rows, `query_canonical <= 25` rows) and sliding-window folding stale `peek_region` and superseded `normalize_region` payloads in context without altering the underlying audit ledger.

### Human-in-the-Loop Clarification & Independent Critic
19. As a business user with a vague prompt ("help me analyze this sheet"), I want the Agent to explore and profile the data first and then pause via `request_clarification` with concrete findings, anomalies, and clear options—never asking blank questions before reading the file.
20. As a benchmark runner, I want the same Agent runtime to switch cleanly to `--mode eval`, where `request_clarification` enforces that at least one exploration tool already ran, logs the Ambiguity Point and explicit `default_option_id` assumption to the session ledger, and returns immediately without stalling headless runs.
21. As a high-stakes decision maker, I want an optional `--verify` deep mode where the Runtime spawns a zero-prior, fresh-context Independent Critic with read-only workbook and DuckDB query tools (`max_steps = 5`) to attack the final claims against executed SQL (`VerificationPacket`), retrying the main Agent at most once on `FAIL` and mechanically disclosing `CRITIC_UNRESOLVED_CONFLICT` if a discrepancy remains unresolved.

### Safe Non-Destructive Deliverables
22. As a data consumer, I want to export verified Canonical Tables as clean `.csv` or `.xlsx` files accompanied by a normalization audit summary, without modifying my original file.
23. As an operations manager, I want an `Annotated Copy` `.xlsx` deliverable that keeps all original source data cells untouched while highlighting flagged anomaly cells in yellow with comments and appending clean Canonical Table and analytical summary sheets—and automatically detects charts, pivot tables, or VBA macros in the source ZIP archive to safely fall back to a standalone Audit & Canonical workbook so complex visual objects are never silently stripped.
24. As an executive or interviewer, I want an offline, single-file HTML `Evidence Report` whose KPI cards, tables, honest inline SVG charts (Bar and Line only—zero-based bar axes, colorblind-safe palette, dashed incomplete trailing periods), and interpolated inline numbers (`{{q_01[0].col}}`) are mechanically bound to cached `query_id` handles and clickable Cell Provenance badges, with the Audit & Disclosures section rendered directly from the session ledger so the LLM can never mistype a verified number or omit a warning.

### CLI, Lightweight Web Viewport & 3-Arm Ablation Eval
25. As an AI Product Manager / FDE candidate demoing SheetLens in an interview, I want a lightweight local Web Evidence Viewport that lets me drag-and-drop an `.xlsx` file, watch live streaming autonomous investigation steps and gate cards, answer interactive clarification prompts without hanging the backend, click cited numbers to highlight participating source rows vs excluded Summary Rows in a read-only HTML viewport table, and download the HTML Evidence Report, clean CSV/XLSX, or Annotated Copy in one click.
26. As an Agent / Eval engineer, I want a reproducible CLI 3-Arm Ablation harness comparing Arm A (Bare Pi + `run_python`), Arm B (Bare Pi + `run_python` + equivalent anti-error Checklist Prompt), Arm C (`SheetLens`), and Arm C + Critic under identical model, temperature (`0`), turn cap (`15`), Python venv, and read-only workbook copies across both a curated `MiMoTable` read-only analysis subset (30–50 tasks) and 10 synthetic Chinese enterprise investigative dirty workbooks—reported strictly separately and bucketed by `Clean / Messy / Open-Ended` with accuracy, silent-error rate, provenance accuracy, and token/latency cost.

## Implementation Decisions

### 1. System Topology & Process Lifecycle
- **Dual-runtime split**: TypeScript (`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`) owns the autonomous Agent loop, `SessionLedger`, `ClarificationHandler`, Critic orchestration, CLI/Eval runner, and local HTTP/SSE Web server. Python 3.12 (`uv`-managed, `requires-python >= 3.11`) runs as a **session-scoped persistent Worker** executing spreadsheet I/O, deterministic Verification Gates, Analytical Trap scans, DuckDB queries, and deliverable generation.
- **Hardened stdio NDJSON protocol**: At startup, the Python Worker redirects `sys.stdout` to `sys.stderr` and reserves the original `os.dup(1)` file descriptor exclusively for framed JSON-RPC/NDJSON messages so third-party library warnings or print statements can never corrupt framing.
- **Per-session DuckDB & resilience**: Each session mounts an isolated on-disk `.duckdb` database file under a session working directory with `memory_limit = '1GB'` and a 15-second query timeout via `interrupt()`. If the Python Worker crashes or times out, the TS Runtime respawns the worker and re-attaches the existing session `.duckdb` file cleanly.

### 2. Authoritative `SessionLedger` & Pi 1.7.0 Runtime Enforcement
- **Single source of truth**: TS Runtime owns `SessionLedger` per session, tracking:
  - `workbookMeta` (sheets, hazard summary, `hasComplexObjects` flag for charts/pivots/VBA),
  - `exploreCallCount` (used to enforce explore-first clarification),
  - `normalizedTables[table_id]` (versioned per region so superseded normalizations are marked inactive, storing schema, provenance column map, gate verdicts, table-level traps, and active `GateOverride[]`),
  - `executedQueries[query_id]` (minted IDs `q_01..q_NN`, SQL, referenced `table_id`s, cached full result metadata, provenance payload, query-level traps),
  - `clarifications[]` (asked/resolved Ambiguity Points and assumptions),
  - `deliverables[]` and `criticVerdicts[]`.
- **Protocol enforcement via native Pi 1.7.0 hooks**:
  - `toolExecution: "sequential"` (and per-tool `executionMode: "sequential"` on `request_clarification` and `normalize_region`) prevents same-turn tool races.
  - `beforeToolCall` enforces: (a) if a `request_clarification` is pending in the current turn, block subsequent sibling tool calls with an explicit reason so `tool_use`/`tool_result` pairing stays valid; (b) `request_clarification` is blocked if `exploreCallCount === 0`; (c) `query_canonical` parses referenced table names and blocks execution if any table is missing from `SessionLedger` or has unresolved `HARD_BLOCK`/`SOFT_BLOCK` status; (d) `export_deliverable(format="html_report")` rejects any report spec referencing unknown `query_id`s.
  - `afterToolCall` updates `SessionLedger` atomically from each tool's machine-readable `structuredContent` (declared via Pi's `AgentTool.outputSchema`).
  - `transformContext` performs lossless sliding-window folding for the LLM view without mutating stored audit messages: collapses `peek_region` tool outputs older than 4 turns and superseded `normalize_region` outputs into 1-line summaries while preserving active table schemas, gates, and traps.
  - **Mechanical Audit Trailer**: After the main loop (and optional Critic) settles, TS Runtime mechanically constructs and appends the Audit Trailer scoped strictly to `table_id`s actually referenced by `executedQueries` or `export_deliverable`. If no `query_canonical` executed, Runtime mechanically sets `unverified_by_sql: true` and attaches hazard metadata from touched regions. The LLM never authors or edits the Audit Trailer.

### 3. Unified Structured Tool Calling I/O Contract (7 Orthogonal Primitives)
Every tool declares strict JSON Schema input `parameters` and `outputSchema` in TypeScript mirrored by Pydantic models in Python. Every tool returns compact model-facing text in `content` AND a unified `structuredContent` envelope:

```json
{
  "status": "ok | hard_blocked | soft_blocked | clarification_required | error",
  "error_code": "string | null",
  "data": {},
  "gates_and_traps": [],
  "ledger_ref": { "table_id": null, "query_id": null, "artifact_path": null },
  "next_actions": []
}
```

1. **`inspect_workbook`**:
   - Input: `{ sheets?: string[] }`.
   - Output `data`: workbook format (`.xlsx` vs `.csv`), `has_complex_objects` (`charts`, `pivot_tables`, `vba`), per-sheet dimensions, detected `TableRegion[]` candidates (`region_id`, bounding range, candidate `header_rows`, candidate `summary_rows` tagged `group` vs `total`, footnote rows), hidden row/col counts, formula error & uncached formula counts, comment count.
2. **`search_workbook`**:
   - Input: `{ query: string, mode?: "substring" | "regex", scope?: "values" | "formulas" | "comments" | "all", sheets?: string[], limit?: number (default 30, max 100) }`.
   - Output `data`: `{ total_matches, truncated, matches: [{ sheet, cell, match_in, value, formula?, region_id?, row_preview }] }`.
3. **`peek_region`**:
   - Input: `{ sheet: string, range: string, max_rows?: number (default 25, hard cap 40), include_hidden?: boolean (default true) }`.
   - Output `data`: bounded cell grid (`coord`, `value`, `data_type`, `formula?`, `number_format?`, `merge_anchor?`, `is_hidden_row`, `is_hidden_col`, `comment?`, `hazard_tag?`) plus lightweight region hazard counts (`hidden_rows`, `formula_errors`, `uncached_formulas`).
4. **`normalize_region`**:
   - Input: `{ sheet: string, region_id?: string, data_range?: string, table_name: string, header_rows?: number[], transpose?: boolean, row_header_cols?: number[], hierarchy_col?: number, summary_row_strategy?: "auto" | "explicit" | "none", exclude_rows?: number[], include_hidden_rows?: boolean (default false), unit_map?: Record<string, string>, unpivot?: { id_cols: string[], value_cols: string[], var_name: string, val_name: string }, override_gates?: [{ gate_id: string, reason: string }] }`.
   - Behavior & Output: On `HARD_BLOCK`, Python does **not** materialize the DuckDB table and returns `status: "hard_blocked"` with exact affected cells and `next_actions`. On `SOFT_BLOCK` without matching `override_gates`, table is not marked query-ready and returns `status: "soft_blocked"` with exact gate details and suggested override/parameter fixes. On success (`status: "ok"`), writes Canonical Table into session DuckDB with hidden `__src_sheet`, `__src_row` (and `__src_col` if unpivoted) columns, returning `table_id`, `row_count`, `excluded_summary_rows` (`group`/`total`), `excluded_hidden_rows`, `verification_basis` (`"reconciled" | "mismatch" | "no_source_checksum"`), column profiles (normalized name, source Excel column & header cells, inferred type, declared unit, `is_summary_column`, Tukey 5-number summary + IQR for numeric columns), gate verdicts, and table-level Analytical Traps.
5. **`query_canonical`**:
   - Input: `{ sql: string, preview_limit?: number (default 25, hard cap 25) }`.
   - Behavior & Output: Read-only DuckDB execution (rejects DDL/DML/COPY/ATTACH via `sqlglot` AST check + DuckDB read-only query mode). Mints and caches `query_id` (`q_01`, ...), returns `columns`, `total_rows`, `preview_rows` (`<= 25`), `truncated`, `provenance` (`{ granularity: "row_exact" | "group_compressed" | "query_scoped", tables: [...], exact_cells?, group_ranges?, excluded_summary_rows, sample_cells }`), and query-level Analytical Traps (small base `N < 30`, top-1 skew `> 60%`, `WHERE` filter hitting a registered ghost-group column).
6. **`export_deliverable`**:
   - Input: `{ format: "clean_csv" | "clean_xlsx" | "annotated_copy" | "html_report", output_name?: string, table_ids?: string[], annotations?: [{ sheet, cell, message, severity }], report_spec?: { title, subtitle?, executive_summary_template, kpi_cards: [{ label, query_id, row, column, format? }], sections: [{ heading, body_template, tables?: [{ title, query_id, max_rows? }], charts?: [{ type: "bar" | "line", title, query_id, x_col, y_col, incomplete_last_period?: boolean }] }] } }`.
   - Behavior:
     - `clean_csv` / `clean_xlsx`: exports verified Canonical Tables + Audit Summary sheet.
     - `annotated_copy`: checks source `.xlsx` ZIP for `xl/charts/`, `xl/pivotTables/`, `vbaProject.bin`. If absent, copies workbook, applies yellow fills + comments on flagged anomaly cells without altering any source cell value or formula, and appends clean/summary sheets. If present, leaves source untouched, writes a standalone Audit & Canonical `.xlsx`, and returns `degraded_reason`.
     - `html_report`: strictly forbids raw numeric arrays or LLM-authored audit text; resolves all KPI cards, tables, Bar/Line inline SVG charts (honest rules: bar y-axis from 0, colorblind-safe palette, dashed trailing incomplete period, horizontal share bars for `<= 3` categories—no Pie charts), and `{{q_01[0].col}}` narrative template slots directly from cached DuckDB query results as clickable Cell Provenance badges, and renders the Audit & Disclosures panel mechanically from `SessionLedger`. Zero CDN/external assets.
7. **`request_clarification`**:
   - Input: `{ ambiguity_type: "metric_caliber" | "unit_conflict" | "reconciliation_mismatch" | "hidden_rows" | "scope", summary_with_findings: string, options: [{ id: string, label: string, impact: string }], default_option_id: string }`.
   - Behavior: Routed through injected `ClarificationHandler`. Eval mode logs the Ambiguity Point and returns `default_option_id` immediately (`mode: "eval_auto"`). CLI uses async `readline`. Web uses `ClarificationDeferred` with `AbortSignal` + timeout resolved via `POST /api/sessions/:id/clarify`.

### 4. Hybrid OOXML Reader, 5 Calibrated Verification Gates & Layered Traps
- **Hybrid OOXML reading (`.xlsx` first-class; `.csv` runs applicable gate subset)**:
  - Cached cell values and Excel dates are read via `python-calamine` (fallback `openpyxl(read_only=True, data_only=True)`)—never hand-parsing `sharedStrings.xml` or `styles.xml`.
  - Streaming XML `iterparse` scans `sheet*.xml` sparsely for merged ranges, hidden rows/columns, autoFilter ranges, ZIP complex objects (`xl/charts/`, `xl/pivotTables/`, `vbaProject.bin`), and `<f>` formula nodes (`has_f`, `f_type`, `f_text`, `has_v_tag`, `t_attr`).
  - Exact formula rules: `<f>` present (including `shared` dependents) and `v_elem is None` → `UNCACHED_FORMULA` (`HARD_BLOCK`); `<f>` present and `t="e"` → `FORMULA_ERROR` (`HARD_BLOCK`); `<f>` present and `t="str"` with `<v></v>` → valid empty string (never flagged).
- **Five high-ROI Verification Gates**:
  1. **Structure & Multi-Level Header Gate** (`SOFT_BLOCK` / param-correctable): isolates multi-table regions and footnotes, flattens multi-level headers and vertical left-column merges, blocks unresolved `Unnamed` or duplicate column names.
  2. **Hierarchical Summary Row & Reconciliation Gate** (`SOFT_BLOCK` / `CLARIFY`): classifies `group`-level subtotals vs `total`-level grand totals and horizontal `is_summary_column` columns; recomputes detail sums against each level within floating-point tolerance (`1e-6` relative / `0.01` absolute); flags `Reconciliation Mismatch` or explicitly records `no_source_checksum`.
  3. **Hidden Row/Column & Filter Gate** (`WARN` / `CLARIFY`): detects hidden/filtered rows and columns, excludes them by default, and discloses exact skipped counts.
  4. **Formula Fidelity & Date/ID Protection Gate** (`HARD_BLOCK` for formula errors & uncached formulas; deterministic preservation for mixed dates and long numeric IDs `>= 12` digits or leading-zero codes).
  5. **Unit & Scale Conflict Gate** (`SOFT_BLOCK` / `CLARIFY` for mixed units or unit-bearing text inside a single column; `WARN` only for declared header-unit vs magnitude suspicion to prevent false-blocking large enterprise figures).
- **Layered Analytical Traps**:
  - Table-level (computed once in `normalize_region`): Ghost Groups (`NFKC + strip + lower` collision detection), Time-Series Gaps, Incomplete Trailing Period, and Tukey 5-number + IQR / table skew.
  - Query-level (computed in `query_canonical`): Small Base (`N < 30` with percentages), Top-1 Concentration (`> 60%`), and `WHERE`-clause filter hits on known Ghost-Group columns.
- **Three-tier Provenance Implementation**:
  - `row_exact`: when `<= 20` contributing rows.
  - `group_compressed`: strictly whitelisted for single-table aggregations without JOINs, CTEs, subqueries, or window functions via `sqlglot(read="duckdb")` extracting `FROM + WHERE + GROUP BY` to run a companion `MIN/MAX(__src_row)` / range-compression query; any AST parse/rewrite failure silently degrades with zero error to `query_scoped`.
  - `query_scoped`: filter-scoped participating source row ranges per referenced Canonical Table plus all excluded Summary Rows.

### 5. Bounded Independent Critic (`--verify` Mode)
- Triggered by TS Runtime after the main Analyst loop finishes when `--verify` is enabled.
- TS Runtime assembles a compact `VerificationPacket` containing the main answer text (with lightweight `[q_01]` citation handles), active `SessionLedger` query records (`query_id -> { sql, columns, preview_rows, provenance, traps }`), and active gate/override disclosures.
- Spawns a fresh, zero-prior Pi `Agent` instance granted only `{ inspect_workbook, search_workbook, peek_region, query_canonical (read-only) }` with hard step budget `max_steps = 5`.
- Critic must output strict JSON Verdict: `{ status: "PASS" | "WARN" | "FAIL", findings: [{ kind: "claim_sql_mismatch" | "unexecuted_caliber" | "sample_overlap" | "derived_or_window_bias", severity, detail, evidence_query_id? }] }`.
- State transition: `PASS` / `WARN` attaches directly to the mechanical Audit Trailer. `FAIL` sends the findings back to the main Analyst for **at most 1 retry (`max_critic_retries = 1`)** followed by one re-check; if the re-check still returns `FAIL`, the loop terminates and Runtime mechanically appends a `CRITIC_UNRESOLVED_CONFLICT` disclosure block.

### 6. 3-Arm Ablation Eval & Lightweight Web Evidence Viewport
- **3-Arm Ablation CLI**:
  - Arm A: Bare Pi (`@earendil-works/pi-agent-core`) + single `run_python` tool (minimal prompt).
  - Arm B: Bare Pi + `run_python` + equivalent anti-error Checklist Prompt (simulating a prompt-driven Skill without Runtime enforcement).
  - Arm C: SheetLens (7 primitives + 5 gates + layered traps + 3-tier provenance), plus Arm C + Critic (`--verify`).
  - Controlled parity: identical model, `temperature = 0`, `max_turns = 15`, shared `uv` Python 3.12 venv, read-only temporary workbook copies.
  - Tracks reported strictly separately: (1) Curated `MiMoTable` official read-only analysis subset (30–50 tasks filtered from `Lookup / Compare / Calculate / Reasoning`), and (2) 10 synthetic open-ended Chinese enterprise investigative workbooks (100% fictional anonymized data). Results bucketed by `Clean / Messy / Open-Ended` reporting Exact/Tolerance Accuracy, Silent Error Rate, Provenance Accuracy, Ambiguity Detection F1 (on ambiguity tasks), and Token/Latency cost.
- **Lightweight Web Evidence Viewport (M4)**:
  - Local Node HTTP + SSE server streaming Pi `AgentEvent` updates (`turn_start`, `message_update`, `tool_execution_start/end`, `turn_end`, `agent_end`) directly to a thin single-page UI: file upload, live investigation trace, interactive clarification modal wired to `POST /api/sessions/:id/clarify`, read-only HTML table viewport highlighting participating `row_ranges` vs excluded Summary Rows on citation click, gate/Critic audit cards, and one-click download/preview for Clean CSV/XLSX, Annotated Copy, and HTML Evidence Report.
  - Schedule valve: if M3 ablation tuning runs long, M4 cleanly degrades to CLI-generated offline HTML Evidence Report with embedded interactive trace replay so frontend work never blocks v1 release.

## Testing Decisions

### What Makes a Good Test
- Tests verify **external observable behavior and protocol invariants** only—never private helper internals or brittle AST/formatting trivia.
- Tests execute against **real `.xlsx` and `.csv` fixtures, real Hybrid OOXML parsing, real Python 3.12 Worker processes, and real DuckDB databases**—never mocking DuckDB, `openpyxl`, `python-calamine`, or `sqlglot`.
- Every deterministic Verification Gate, Analytical Trap, provenance tier, and deliverable safety fallback is locked down by dedicated realistic dirty-spreadsheet fixtures.

### High-Level Test Seams (2 Seams Total)
1. **Primary End-to-End Seam — `SheetLensRuntime` (`streamFn` + `ClarificationHandler`)**:
   - Located at the single top-level TypeScript session runner shared by CLI, Web server, and Eval runner.
   - Injects a deterministic scripted `streamFn` (simulating multi-step tool calls, backtrack retries, bad SQL attempts, Critic `PASS/FAIL` verdicts, and parallel tool calls) plus a fake `ClarificationHandler` (testing both interactive pause/resume and eval auto-assume modes).
   - Exercises the entire real stack end-to-end: Pi 1.7.0 loop, `SessionLedger`, `beforeToolCall`, `afterToolCall`, `transformContext` sliding-window folding, Critic 1-retry cap + `CRITIC_UNRESOLVED_CONFLICT`, persistent Python 3.12 Worker over `os.dup(1)` NDJSON (including worker crash-recovery re-attach), real DuckDB queries, mechanical Audit Trailer injection, and real generated deliverables (`clean_csv`, `annotated_copy` chart-fallback, handle-bound `html_report`).
2. **Engine Boundary Seam — Python Worker Protocol Entry (`handle_request`)**:
   - Located at the Python Worker's single JSON request/response dispatcher (identical contract to the NDJSON wire protocol).
   - Used in M1 with `pytest` over a comprehensive dirty-workbook fixture suite to rapidly test Hybrid OOXML `<f>`/`<v>` classification (shared formulas, uncached formulas, empty-string formulas, formula errors), multi-region Sheet Maps, hierarchical `group`/`total` reconciliation & `no_source_checksum`, hidden/filtered rows, unit/date/ID gates, layered Analytical Traps (including `WHERE` ghost-group linkage), 3-tier provenance degradation, and deliverable outputs without Node startup overhead.

### Live Evaluation Gate (M3)
- Unmocked live runs through `@earendil-works/pi-ai` on the curated `MiMoTable` read-only subset and 10 synthetic Chinese enterprise workbooks across Arm A, Arm B, Arm C, and Arm C+Critic to produce reproducible benchmark reports and a documented failure analysis.

## Out of Scope

- **In-place mutation of original `.xlsx` data cells or existing formulas** (protected by ADR-0001; avoids LibreOffice recalculation engine dependency and avoids overlapping prior OOXML template-filling work).
- **Legacy `.xls` binary format, password-encrypted workbooks, scanned PDFs / OCR / image tables**.
- **Word (`.docx`), PowerPoint / slide deck generation, Playwright browser visual verification, and polar Pie charts**.
- **Online web search for external industry benchmarks** (would break offline benchmark reproducibility).
- **`RealHiTBench` integration** (explicitly deferred to v1.1 to keep v1 within 2–4 weeks).
- **Full spreadsheet editor UI, multi-user authentication, cloud database, or SaaS deployment**.

## Further Notes

### Milestone Execution Plan (2–4 Weeks)
- **M1 (Days 1–6)**: Python 3.12 sheet engine (`handle_request` + `os.dup(1)` NDJSON worker), Hybrid OOXML reader, Sheet Map + multi-region detection, 5 calibrated Verification Gates, layered Analytical Traps, per-session DuckDB + 3-tier provenance, Clean/Annotated/HTML deliverables, and full `pytest` dirty-fixture regression suite.
- **M2 (Days 7–11)**: TypeScript `@earendil-works/pi-agent-core` runtime, 7 strongly typed `AgentTool` schemas (`parameters` + `outputSchema`), `SessionLedger`, `beforeToolCall`/`afterToolCall`/`transformContext`, unified `ClarificationHandler`, bounded Independent Critic (`--verify`, 1-retry cap), CLI interactive runner, and Vitest end-to-end seam suite via scripted `streamFn`.
- **M3 (Days 12–16)**: 3-Arm Ablation harness (Arm A / B / C / C+Critic), curated `MiMoTable` read-only subset (30–50 tasks) + 10 synthetic Chinese enterprise investigative workbooks, bucketed metrics report, and `FAILURE_ANALYSIS.md`.
- **M4 (Days 17–21)**: Lightweight read-only Web Evidence Viewport (SSE streaming trace + clickable provenance highlighting + interactive clarification + deliverable downloads; degradable to CLI-generated offline interactive HTML Report with trace replay if M3 needs extra tuning), README, architecture diagram, and 2-minute demo recording.
