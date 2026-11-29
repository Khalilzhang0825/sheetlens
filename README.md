# SheetLens

**Autonomous Non-1D Dirty-Spreadsheet Investigation & Verifiable Analysis Agent**

SheetLens is an open-source autonomous spreadsheet investigation runtime built on [`@earendil-works/pi-agent-core`](https://www.npmjs.com/package/@earendil-works/pi-agent-core) and [`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai) (TypeScript) paired with a session-scoped persistent **Python 3.12** sheet engine (`python-calamine` + sparse OOXML `iterparse` + `openpyxl` + per-session on-disk **DuckDB** + `sqlglot`).

It generalizes the **"Protocol-Level Deterministic Guardrails + Clean Baseline Ablation"** (*Boring Harness*) methodology from coding agents to enterprise data and spreadsheet analysis.

---

## 1. Why SheetLens? (The Dirty Enterprise Spreadsheet Problem)

Real-world enterprise `.xlsx` workbooks rarely arrive as clean, one-dimensional relational tables. Finance, sales, and operations workbooks routinely mix:

- **Multi-row title banners & multi-level merged headers** (`经营指标(万元) -> 营业收入 / 营业成本 / 毛利`) plus left-column vertical merges (`华东 / 华南 / 华北`).
- **Side-by-side or vertically stacked Table Regions** on the same worksheet plus trailing adjustment footnotes.
- **Hierarchical Summary Rows** (`group`-level regional subtotals and `total`-level grand totals) interleaved with detail rows, plus horizontal summary columns (`Q3合计`).
- **Hidden rows, hidden columns, and AutoFilter-hidden legacy rows** that still sit inside cell ranges.
- **Mixed units & unit-bearing text** (`"15.2万"`, `"1,200元"`) inside numeric columns, mixed date formats, and `>= 12`-digit numeric identifiers or leading-zero store codes vulnerable to float truncation.
- **Formula errors (`#REF!`, `#DIV/0!`, `#VALUE!`, `#N/A`, `#NAME?`) and uncached formula cells (`<f>` without `<v>`)**.

When these workbooks are handed to general-purpose coding agents (`run_python` / `pandas.read_excel()`), ChatBI tools, or prompt-only spreadsheet skills:

1. **Silent Double-Counting (>100% Inflation)**: `pandas.read_excel()` flattens merged hierarchy and sums detail rows together with `group` subtotals and `total` grand totals with zero errors.
2. **Prompt Self-Discipline Decay**: Prompt-only skills rely on the LLM remembering a long checklist; over multi-step investigations, unrestricted Python scripts silently skip reconciliation checks, sum hidden rows, or hand-type unverified numbers into reports.
3. **Rigid Workflows Fail Open-Ended Investigations**: Fixed linear pipelines (`parse -> clean -> SQL`) cannot handle investigative questions (*"Why did South China Q3 profit drop, and do the subtotals reconcile?"*) that require cross-sheet searching, backtracking, and human-in-the-loop clarification.

---

## 2. System Architecture

SheetLens replaces open-ended `run_python` and rigid linear chains with a **protocol-enforced agentic runtime loop** over **7 orthogonal spreadsheet primitives**, **5 deterministic Verification Gates**, **layered Analytical Traps**, **3-tier Cell Provenance**, an optional **zero-prior Independent Critic (`--verify`)**, and **3 non-destructive Copy-on-Write deliverables**.

```mermaid
flowchart TB
  subgraph Client["CLI / 3-Arm Eval / Lightweight Web Evidence Viewport (SSE)"]
    UI["CLI Runner · Eval Harness · Local HTTP/SSE Web Viewport"]
  end

  subgraph TS["TypeScript Pi 1.7.0 Runtime (src/runtime/)"]
    Agent["Pi Agent Loop (toolExecution: 'sequential')"]
    Hooks["Protocol Hooks: beforeToolCall · afterToolCall · transformContext · finishTurn"]
    Ledger["Authoritative SessionLedger & Mechanical Audit Trailer"]
    Clarify["Unified ClarificationHandler (EvalAuto · CLI Readline · Web Deferred)"]
    Critic["Zero-Prior Independent Critic (--verify, max_steps=5, 1-Retry Cap)"]
  end

  subgraph PY["Persistent Python 3.12 Session Worker (python/sheetlens_engine/)"]
    Proto["Hardened os.dup(1) stdio NDJSON Dispatcher (handle_request)"]
    Reader["Hybrid OOXML/CSV Reader (calamine + sparse XML iterparse + openpyxl)"]
    Gates["5 Calibrated Verification Gates & Layered Analytical Traps"]
    DB["Per-Session On-Disk DuckDB (1GB limit, 15s timeout, auto-reattach) + sqlglot AST"]
    Deliv["Copy-on-Write Exporters (Clean CSV/XLSX · B-lite Annotated Copy · Handle-Bound HTML Report)"]
  end

  UI --> Agent
  Agent --> Hooks
  Hooks --> Ledger
  Hooks --> Clarify
  Agent --> Critic
  Hooks <-->|"os.dup(1) NDJSON"| Proto
  Critic <-->|"Read-Only Primitives"| Proto
  Proto --> Reader
  Proto --> Gates
  Proto --> DB
  Proto --> Deliv
```

### The 7 Orthogonal Spreadsheet Primitives

Every primitive declares strict JSON Schema input `parameters` and `outputSchema` in TypeScript mirrored by frozen Pydantic `extra="forbid"` models in Python, returning compact model-facing text plus a machine-readable `ToolEnvelope` (`status`, `error_code`, `data`, `gates_and_traps`, `ledger_ref`, `next_actions`):

| # | Primitive | Role & Protocol Invariants |
|---|---|---|
| 1 | `inspect_workbook` | Builds a compact **Sheet Map**: format (`.xlsx`/`.csv`), `has_complex_objects` (`charts`, `pivot_tables`, `vba`), per-sheet dimensions, segmented `TableRegion[]` candidates (`header_rows`, `summary_rows` tagged `group` vs `total`, `footnote_rows`), hidden row/col counts, formula error & uncached formula counts, and comment count. |
| 2 | `search_workbook` | Cross-sheet `substring` or `regex` search across `values`, `formulas`, `comments`, or `all` (default limit 30, hard cap 100). |
| 3 | `peek_region` | Bounded cell-grid zoom (default 25 rows, **hard cap 40 rows**) returning raw values, data types, formulas, number formats, merge anchors, hidden flags, comments, hazard tags, and inline region hazard counts. Folded by `transformContext` after 4 turns to preserve context budget. |
| 4 | `normalize_region` | Deterministic conversion of a `TableRegion` into a 1D **Canonical Table** in session DuckDB (`__src_sheet`, `__src_row`, `__src_col` provenance columns). Supports explicit structural overrides (`header_rows`, `data_range`, `transpose`, `row_header_cols`, `hierarchy_col`, `summary_row_strategy`, `exclude_rows`, `include_hidden_rows`, `unit_map`, `unpivot`, `override_gates`), Tukey 5-number + IQR profiling, table-level Analytical Trap scanning, and all **5 Verification Gates**. |
| 5 | `query_canonical` | Read-only DuckDB SQL over verified/overridden Canonical Tables (enforced via `beforeToolCall` CTE-aware table check + Python `sqlglot` AST check blocking DDL/DML/`COPY`/`ATTACH`/file-reading functions). Mints and caches `query_id` (`q_01`, `q_02`, ...), caps preview to 25 rows, computes **3-tier Cell Provenance**, and scans query-level Analytical Traps. |
| 6 | `export_deliverable` | Non-destructive Copy-on-Write deliverables (`clean_csv`, `clean_xlsx`, `annotated_copy`, `html_report`). Never mutates the source workbook on disk. |
| 7 | `request_clarification` | Runtime-enforced Human-in-the-Loop clarification (`metric_caliber`, `unit_conflict`, `reconciliation_mismatch`, `hidden_rows`, `scope`). Blocked by `beforeToolCall` if `exploreCallCount === 0` (forces explore-first with concrete findings) and blocks sibling tool calls in the same turn. |

### 5 Calibrated Verification Gates & Escape Valve

1. **`G1_STRUCTURE` (Structure & Multi-Level Headers — `SOFT_BLOCK`)**: Segments stacked/side-by-side tables and footnotes, flattens multi-level headers and vertical left-column merges, and blocks unresolved `Unnamed` or duplicate column names unless corrected via structural parameters.
2. **`G2_SUMMARY_RECONCILIATION` (Hierarchical Summary Isolation & Reconciliation — `SOFT_BLOCK` / `CLARIFY`)**: Isolates `group` subtotals and `total` grand totals from detail rows, flags horizontal `is_summary_column` columns, and recomputes detail sums against each summary level (`1e-6` relative / `0.01` absolute tolerance). Flags any **Reconciliation Mismatch** with exact cell coordinates and sets `verification_basis` to `"reconciled"`, `"mismatch"`, or `"no_source_checksum"`.
3. **`G3_HIDDEN_FILTER` (Hidden Rows/Cols & AutoFilter — `WARN` / `CLARIFY`)**: Detects hidden rows, hidden columns, and AutoFilter-excluded rows, excludes hidden rows by default, and discloses exact skipped counts.
4. **`G4_FORMULA_FIDELITY` (Formula Errors, Uncached Formulas & Date/ID Protection — `HARD_BLOCK`)**: Hybrid OOXML reader pairs `python-calamine` cached values with sparse XML `iterparse` over `<f>`/`<v>`. Triggers an **unbypassable `HARD_BLOCK`** (no DuckDB table created) on formula errors (`#REF!`, `#DIV/0!`, `#VALUE!`, `#N/A`, `#NAME?`) or uncached formulas (`<f>` without `<v>`), while passing valid empty-string formulas (`<c t="str"><f>...</f><v></v></c>`) with zero false positives. Protects `>= 12`-digit numeric IDs and leading-zero codes as `TEXT`.
5. **`G5_UNIT_SCALE` (Unit & Scale Conflicts — `SOFT_BLOCK` / `WARN`)**: Flags mixed units or unit-bearing strings (`"15.2万"`, `"1,200元"`) within a single column as `SOFT_BLOCK` (fixable via `unit_map` or reasoned `override_gates`), while calibrating header-unit vs large-magnitude suspicion on clean billion-RMB enterprise tables as non-blocking `WARN`.

### Layered Analytical Traps & 3-Tier Cell Provenance

- **Table-Level Traps** (scanned once in `normalize_region`):
  - `TRAP_GHOST_GROUP`: `NFKC + strip + lower` string collisions (e.g., `"华东"` vs `"华东 "` trailing space).
  - `TRAP_TIME_SERIES_GAP`: Missing periods in monthly/date sequences.
  - `TRAP_INCOMPLETE_TRAILING_PERIOD`: Partial final period markers or mid-period cutoffs.
  - `TRAP_TABLE_SKEW`: Extreme numeric skew surfaced alongside Tukey 5-number (`min`, `Q1`, `median`, `Q3`, `max`) + `IQR` summaries.
- **Query-Level Traps** (scanned in `query_canonical`):
  - `TRAP_SMALL_BASE`: Percentage/rate columns computed over small denominators (`N < 30`).
  - `TRAP_TOP1_CONCENTRATION`: Top-1 row accounts for `> 60%` of a grouped metric total.
  - `TRAP_WHERE_GHOST_GROUP`: `sqlglot` AST check linking `WHERE` predicates on a ghost-group column to colliding variant values that may be silently missed.
- **3-Tier Cell Provenance**:
  - `row_exact`: Exact cell coordinates (`Sheet!C7`) when `<= 20` source rows contribute.
  - `group_compressed`: Contiguous source `row_ranges` (`[10, 11]`), `excluded_summary_rows` (`group`/`total`), and sample cells for whitelisted single-table aggregations via `sqlglot` companion query.
  - `query_scoped`: Filter-scoped source row ranges and excluded summary rows for complex CTE/JOIN/window queries (with automatic zero-error fallback from `group_compressed`).

---

## 3. Quickstart

### Prerequisites & Installation

- **Node.js** `>= 22` and **npm**
- **Python** `3.12` (managed via `uv` or `.venv`)

```bash
# 1. Install TypeScript runtime dependencies
npm install

# 2. Sync Python 3.12 environment & dependencies (calamine, openpyxl, duckdb, sqlglot, pydantic, pytest)
uv sync
```

### Interactive CLI (`npm run cli`)

Run an autonomous investigation from the terminal (supports interactive `readline` clarification, `--verify` Independent Critic mode, `--mode eval` headless auto-assumption, and `--trace-replay` / `--export-html-trace` offline HTML trace replay):

```bash
# Show CLI help
npm run cli -- --help

# Interactive CLI investigation with Independent Critic (--verify)
npm run cli -- \
  --workbook eval/synthetic/workbooks/01_finance_pnl_q3.xlsx \
  --question "请核实三季度各事业部营业收入合计，检查报表小计是否勾稽相符，并导出取证报告。" \
  --verify \
  --out ./out/demo-pnl

# Headless eval mode + standalone offline HTML Evidence & Trace Replay report (M4 Schedule Valve)
npm run cli -- \
  --workbook eval/synthetic/workbooks/01_finance_pnl_q3.xlsx \
  --question "按产品线明细重算各事业部营业收入合计并导出 HTML 报告" \
  --mode eval \
  --verify \
  --trace-replay \
  --export-html-trace ./out/demo-pnl/portable_evidence_trace.html
```

### Lightweight Read-Only Web Evidence Viewport (`npm run web`)

Start the zero-CDN local Node HTTP + SSE Web Evidence Viewport:

```bash
PORT=3456 npm run web
# Listening on http://127.0.0.1:3456
```

Open `http://127.0.0.1:3456` in your browser to:
- Drag-and-drop any `.xlsx` or `.csv` workbook and toggle `--verify` (Independent Critic).
- Watch live SSE streaming of Pi `AgentEvent` tool calls, **Verification Gate** cards, and **Independent Critic** verdicts.
- Resolve **Human-in-the-Loop Clarification** modals (`POST /api/sessions/:id/clarify`) with concrete findings and option impacts.
- Click `[q_01]` citation handles to highlight **Participating Source Rows** (`row_ranges` / `exact_cells`) in green vs **Excluded Summary Rows** (`group` subtotals in amber, `total` grand totals in orange) and **Hidden Rows** in the paginated read-only sheet viewport (`/api/sessions/:id/sheet-window`).
- Preview or download **Clean CSV/XLSX**, **Annotated Copy**, and the handle-bound **HTML Evidence Report** in one click.

### Running Tests & Typechecking

```bash
# 1. TypeScript strict typecheck (src/ and tests/ts/)
npm run typecheck

# 2. TypeScript Vitest suite (contracts, SQL guard, worker supervisor, Pi runtime, Critic, CLI, E2E seam, Web Viewport, Eval harness)
npm test

# 3. Python pytest regression suite (Hybrid OOXML reader, Sheet Map, 5 Gates, Traps, DuckDB 3-tier provenance, Deliverables, HTML Report, Eval manifests)
.venv/bin/pytest tests/ -q
```

---

## 4. Reproducible 3-Arm Ablation Evaluation

SheetLens includes a controlled **3-Arm (+ Critic) Ablation Harness** (`src/eval/`) comparing four configurations under identical experimental parity (same model, `temperature = 0`, `max_turns = 15`, shared Python 3.12 `.venv`, and fresh `0o444` read-only temporary workbook copies verified untouched via SHA-256):

- **Arm A (`arm_a`)**: Bare Pi (`@earendil-works/pi-agent-core`) + unrestricted `run_python` tool + minimal prompt.
- **Arm B (`arm_b`)**: Bare Pi + `run_python` + **equivalent anti-error Checklist Prompt** covering all 5 Verification Gates, reconciliation rules, analytical traps, and provenance rules (simulating a prompt-only Skill without Runtime protocol enforcement).
- **Arm C (`arm_c`)**: **SheetLens** (7 orthogonal primitives + 5 Verification Gates + layered traps + 3-tier provenance, `mode: "eval"`).
- **Arm C + Critic (`arm_c_critic`)**: **SheetLens + Independent Critic (`--verify`)**.

### Two Strictly Separated Evaluation Tracks

Tracks are scored and reported **strictly separately** (never blended) and bucketed by **`Clean` / `Messy` / `Open-Ended`** across 5 deterministic metrics (**Exact/Tolerance Accuracy**, **Silent Error Rate**, **Cell Provenance Accuracy**, **Ambiguity Detection F1**, and **Token/Latency Cost**):

1. **Track 1 — Synthetic Chinese Enterprise Investigative Dirty Workbooks (`eval/synthetic/`)**:
   - 10 deterministic `.xlsx` workbooks (`01_finance_pnl_q3.xlsx` through `10_multi_sheet_erp_reconciliation.xlsx`, 100% fictional anonymized data) + `eval/synthetic/manifest.json` (44 tasks across `Clean`, `Messy`, and `Open-Ended`, including ambiguity tasks).
   ```bash
   # Regenerate & validate the 10 synthetic dirty workbooks and manifest
   .venv/bin/python eval/synthetic/generate_all.py
   .venv/bin/pytest tests/eval/test_synthetic_suite.py -q
   ```

2. **Track 2 — Curated `MiMoTable` Official Read-Only Analysis Subset (`eval/mimotable/`)**:
   - 40 curated read-only tasks (`20 zh + 20 en`, balanced across `Lookup / Compare / Calculate / Reasoning` x `Clean / Messy`) pinned to upstream `jasonNLP/MiMoTable@96ff0bc` (`eval/mimotable/manifest.json`), plus a committed 3-task offline smoke fixture (`eval/mimotable/smoke_fixture/`).
   ```bash
   # Verify or fetch the 40 pinned official MiMoTable workbooks into eval/mimotable/.cache/
   .venv/bin/python eval/mimotable/fetch_mimotable.py
   .venv/bin/pytest tests/eval/test_mimotable_adapter.py -q
   ```

### Running the Evaluation Harness

```bash
# Inspect eval CLI options
npm run eval -- --help

# Zero-API offline dry-run verification across both tracks (using the committed MiMoTable smoke fixture)
npm run eval -- --dry-run --track both --mimotable-smoke --out ./out/eval-dry-run

# Live 3-Arm Ablation run (generates run_log.json, comparison.md, and FAILURE_ANALYSIS.md)
npm run eval -- \
  --track both \
  --arms arm_a,arm_b,arm_c,arm_c_critic \
  --provider anthropic \
  --model claude-sonnet-4-5 \
  --out ./out/eval-live
```

> **Note on Benchmark Numbers**: Live benchmark runs and empirical failure taxonomy tables are generated directly by `npm run eval` into `run_log.json`, `comparison.md`, and `FAILURE_ANALYSIS.md` (Ticket 15 live evaluation gate). SheetLens never fabricates hardcoded benchmark figures.

---

## 5. 2-Minute Interview Demo Script

Use this script to showcase SheetLens's end-to-end guardrails in 2 minutes using `eval/synthetic/workbooks/01_finance_pnl_q3.xlsx` (and `09_chart_embedded_product_report.xlsx` for chart-safe fallback):

1. **0:00–0:25 — Launch Web Viewport & Upload Dirty P&L Workbook**:
   - Run `npm run web` and open `http://127.0.0.1:3456`.
   - Drag and drop `eval/synthetic/workbooks/01_finance_pnl_q3.xlsx`, enable **`--verify` (Independent Critic)**, and ask:
     > *"请核实三季度各事业部营业收入合计，检查报表小计是否勾稽相符、是否存在隐藏行干扰，并导出干净 CSV、批注副本与 HTML 取证报告。"*
2. **0:25–0:55 — Sheet Map Discovery, Gate #2 Reconciliation Mismatch & Interactive Clarification**:
   - Point out `inspect_workbook` in the live SSE timeline: it detects a 2-level merged header (`R4:R5`), left-column vertical merges (`华东`/`华南`/`华北`), **1 hidden row (Row 8)**, **3 `group` subtotals (`R9`, `R12`, `R15`)**, **1 `total` grand total (`R16`)**, and a trailing footnote (`R18`).
   - Show the **Human-in-the-Loop Clarification Modal** popping up automatically (`Explore-First` invariant enforced by `beforeToolCall`): SheetLens reports that **South China (`华南小计` at `利润表!C12`) records `6,820 万元`, whereas its detail rows (`R10:R11`) sum to `6,700 万元` (+120 tampering mismatch)**, and asks whether to recompute from detail rows excluding hidden Row 8 (`-180 万元` unapproved draft adjustment).
   - Select **"按明细重算并排除隐藏行"** and click **Confirm & Resume Investigation**.
3. **0:55–1:30 — Reasoned Gate Override, DuckDB SQL & Clickable Cell Provenance**:
   - Watch `normalize_region` record a reasoned **Gate Override** on `G2_SUMMARY_RECONCILIATION` (`verification_basis: "mismatch"`) while isolating `R9`, `R12`, `R15` (`group`) and `R16` (`total`) plus hidden `R8` from the DuckDB table `pnl_q3`.
   - Watch `query_canonical` execute read-only DuckDB SQL and mint handle `[q_01]` (`华东 = 7,300 万元`, `华南 = 6,700 万元`, `华北 = 3,700 万元`).
   - Click the **`[q_01]` citation badge** in the verified answer: the read-only Sheet Evidence Viewport switches to `利润表`, highlights participating detail rows (`R6:R7`, `R10:R11`, `R13:R14`) in green, shades excluded `group` subtotals (`R9`, `R12`, `R15`) in amber and `total` grand total (`R16`) in orange, and marks hidden Row 8 in grey.
4. **1:30–2:00 — Independent Critic (`--verify`) & Handle-Bound Deliverables**:
   - Point out the **Independent Critic** card (`PASS`): a fresh zero-prior Pi agent with read-only tools verified the claims against `SessionLedger` SQL.
   - Click **Preview** on `pnl_evidence.html` to open the **100% offline handle-bound HTML Evidence Report**: click any KPI badge or zero-baseline Okabe-Ito bar chart badge to open the **Cell Provenance Inspector** drawer, scroll to the **Mechanical Audit & Disclosures** panel (showing the verbatim Gate Override and Reconciliation Mismatch), and step through the embedded **Interactive Trace Replay**.
   - *(Bonus)* Show `09_chart_embedded_product_report.xlsx` with `annotated_copy`: SheetLens detects `xl/charts/chart1.xml` inside the OOXML ZIP archive and automatically degrades to a standalone Audit & Canonical `.xlsx` (`degraded_reason` disclosed) so embedded Excel charts are never stripped.
