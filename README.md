# SheetLens v2

[![License: MIT](https://img.shields.io/badge/License-MIT-stone.svg)](./LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org)
[![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB.svg)](https://www.python.org)
[![Docker Ready](https://img.shields.io/badge/Docker-Single--Container%20BYOK-2496ED.svg)](./docs/DEPLOY_PUBLIC_BYOK.md)

**面向真实企业“非一维脏表格”的智能表格工作台（审 · 算 · 改 · 报一体化 — Audit · Compute · Transform · Report）**

> 把一堆合并表头、隐藏作废行、手算错账、跨单位对账的乱表格直接拖进来，用一句大白话完成**脏表排雷、多表交叉对账、生成带真 Excel 公式的新表、输出断网可看的咨询级 HTML 报告**——支持零服务器成本的 **公开 BYOK 在线站部署**（每位用户自带 API Key，绝不落盘，多访客匿名隔离）。

### 🎯 4 种使用方式，按需任选（Choose Your Mode）

| 使用方式 | 适用人群 | 数据位置 | 启动 / 入口 |
| --- | --- | --- | --- |
| **1. 🇨🇳 国内免 VPN 在线体验（魔搭 ModelScope 创空间）** | 国内朋友、运营/财务直接尝鲜，零安装（免费 2 核 8GB + LibreOffice） | 访客隔离云端（Key 仅存浏览器，关页即焚） | 👉 **[立即在线体验](https://modelscope.cn/studios/Khalilzhang0825/sheetlens)** · 同步脚本 [`scripts/deploy-space.sh`](./scripts/deploy-space.sh) |
| **2. 🌍 海外在线部署（Hugging Face Spaces / Render / Fly.io）** | 全球开发者、自建公网 BYOK 站（注：HF Docker Space 需 PRO，Render/Fly.io 开箱即用） | 访客隔离云端（Key 仅存浏览器，关页即焚） | 一键配置 [`deploy/huggingface/README.md`](./deploy/huggingface/README.md) · [`render.yaml`](./render.yaml) · [`fly.toml`](./fly.toml) |
| **3. 💻 本地桌面端应用（数据 100% 不出本机）** | 企业财务/敏感数据岗位，完全免 VPN | **100% 本地硬盘**（`~/.sheetlens/sessions`） | 下载仓库后 **macOS 双击 [`Start-SheetLens.command`](./Start-SheetLens.command)** / **Windows 双击 [`Start-SheetLens.bat`](./Start-SheetLens.bat)**，或运行 `npm run desktop`（独立无边框桌面窗口启动） |
| **4. 🐳 Docker 一键自托管 / 开发者源码模式** | 团队内网部署、二次开发、CLI 批处理 | 自有服务器 / 本机 | `docker compose up --build -d`（自带 LibreOffice + Noto 中文字体），或 `npm run web` / `npm run cli` |

- 🚀 **在线站部署总指南（ModelScope / Hugging Face / Render / Fly.io / VPS）**：[`docs/DEPLOY_PUBLIC_BYOK.md`](./docs/DEPLOY_PUBLIC_BYOK.md)
- 🛡️ **安全架构、访客隔离与零落盘 BYOK 承诺**：[`SECURITY.md`](./SECURITY.md)
- 🤝 **开源贡献指南**：[`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`LICENSE (MIT)`](./LICENSE)

SheetLens v2 upgrades the v1 read-only dirty-spreadsheet auditor into a full **Enterprise Spreadsheet Workbench** built on [`@earendil-works/pi-agent-core`](https://www.npmjs.com/package/@earendil-works/pi-agent-core) + [`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai) (TypeScript), a **React 19 + Vite + Tailwind** consumer-friendly **Tri-Linked Live Canvas**, and a persistent **Python 3.12** sheet engine (`python-calamine` + sparse OOXML `iterparse` + `openpyxl` + per-session on-disk **DuckDB** + `sqlglot` + isolated-subprocess write sandbox + LibreOffice Headless).

### What Makes SheetLens v2 Different From `Codex / Claude Code + Skills`?
1. **Tri-Linked Live Canvas**: Click/drag rows or flagged anomalies on the **Source Grid** directly into chat; inspect generated **Derived Workbooks** in an interactive grid with a **Formula + LibreOffice Recalculated Value Inspector**; click any KPI or SVG bar inside the strictly sandboxed **Evidence Report** to jump straight to highlighted detail/excluded-subtotal/hidden rows on the Source Grid; promote verified outputs back into the workspace (`wb_N`).
2. **Protocol-Enforced Unbypassable Guardrails**: 5 intake gates (`G1`–`G5`), 100k-row DuckDB fast-path OOM protection, isolated short-lived child subprocess `transform_workbook` sandbox, tiered Excel `Post-Write Gate` (`verify_xlsx` + LibreOffice recalculation with honest `recalculated_verified` vs `static_only_uncached` badges), and scale-aware unit-bound HTML verification (`6,700 万` / `0.67 亿` / `23.5%`).
3. **Recurring-Task Memory (`Table Recipe`) & 4-Bucket Reconciliation**: Save confirmed calibers, structural overrides, column mappings, and 5-token report design plans into portable `recipe.json` files with automatic schema-drift detection on next month's files, plus closed-bridge 4-bucket cross-workbook reconciliation (`left_only`, `right_only`, `value_delta`, `suspected_key_collision`).
4. **Zero-Setup Single-Container Delivery & Hardened BYOK**: One `docker compose up` bundles Node 22 + Python 3.12 + React SPA + `libreoffice-calc` + `fonts-noto-cjk`, with arbitrary custom `modelId` BYOK (`sessionStorage` tab-only mode + Clear Keys), connect-time `undici` SSRF defense, and `sandbox="allow-scripts"` report isolation.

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
| 1 | `inspect_workbook` | Builds a compact **Sheet Map**: format (`.xlsx`/`.csv`), `has_complex_objects` (`charts`, `pivot_tables`, `vba`), per-sheet dimensions, segmented `TableRegion[]` candidates (`header_rows`, `summary_rows` tagged `group` vs `total`, `footnote_rows`), hidden row/col counts, formula error & uncached formula counts, comment count, and bounded `context_notes` (auto-extracted title banners, unit/cutoff declarations, footnotes, and small note sheets like `备注`). |
| 2 | `search_workbook` | Cross-sheet `substring` or `regex` search across `values`, `formulas`, `comments`, or `all` (default limit 30, hard cap 100). |
| 3 | `peek_region` | Bounded cell-grid zoom (default 25 rows, **hard cap 40 rows**) returning raw values, data types, formulas, number formats, merge anchors, hidden flags, comments, hazard tags, and inline region hazard counts. Folded by `transformContext` after 4 turns to preserve context budget. |
| 4 | `normalize_region` | Deterministic conversion of a `TableRegion` into a 1D **Canonical Table** in session DuckDB (`__src_sheet`, `__src_row`, `__src_col` provenance columns). Supports explicit structural overrides (`header_rows`, `data_range`, `transpose`, `row_header_cols`, `hierarchy_col`, `summary_row_strategy`, `exclude_rows`, `include_hidden_rows`, `unit_map`, `unpivot`, `override_gates`), Tukey 5-number + IQR profiling, table-level Analytical Trap scanning, deterministic **Reconciliation Totals & Mismatches**, **Hidden-Row Dual-Caliber Numeric Impact** (`visible_only` vs `incl_hidden`), and all **5 Verification Gates**. |
| 5 | `query_canonical` | Read-only DuckDB SQL over verified/overridden Canonical Tables (enforced via `beforeToolCall` CTE-aware table check + Python `sqlglot` AST check blocking DDL/DML/`COPY`/`ATTACH`/file-reading functions). Mints and caches `query_id` (`q_01`, `q_02`, ...), caps preview to 25 rows, computes **3-tier Cell Provenance**, and scans query-level Analytical Traps. |
| 6 | `export_deliverable` | Non-destructive Copy-on-Write deliverables (`clean_csv`, `clean_xlsx`, `annotated_copy`, `html_report`). Never mutates the source workbook on disk. |
| 7 | `request_clarification` | Runtime-enforced Human-in-the-Loop clarification (`metric_caliber`, `unit_conflict`, `reconciliation_mismatch`, `hidden_rows`, `scope`). Blocked by `beforeToolCall` if `exploreCallCount === 0` (forces explore-first with concrete findings) and blocks sibling tool calls in the same turn. |

### 5 Calibrated Verification Gates & Escape Valve

1. **`G1_STRUCTURE` (Structure & Multi-Level Headers — `SOFT_BLOCK`)**: Segments stacked/side-by-side tables and footnotes, flattens multi-level headers and vertical left-column merges, and blocks unresolved `Unnamed` or duplicate column names unless corrected via structural parameters.
2. **`G2_SUMMARY_RECONCILIATION` (Hierarchical Summary Isolation & Reconciliation — `SOFT_BLOCK` / `CLARIFY`)**: Isolates `group` subtotals and `total` grand totals from detail rows, flags horizontal `is_summary_column` columns, and recomputes detail sums against each summary level (`1e-6` relative / `0.01` absolute tolerance). Flags any **Reconciliation Mismatch** with exact cell coordinates and sets `verification_basis` to `"reconciled"`, `"mismatch"`, or `"no_source_checksum"`.
3. **`G3_HIDDEN_FILTER` (Hidden Rows/Cols & AutoFilter — `WARN` / `CLARIFY`)**: Detects hidden rows, hidden columns, and AutoFilter-excluded rows, excludes hidden rows by default, and deterministically computes exact dual-caliber numeric impact (`visible_sum` vs `incl_hidden_sum` and `hidden_delta`) on summable columns so hidden-row adjustments never rely on LLM mental arithmetic.
4. **`G4_FORMULA_FIDELITY` (Formula Errors, Uncached Formulas & Date/ID Protection — `HARD_BLOCK`)**: Hybrid OOXML reader pairs `python-calamine` cached values with sparse XML `iterparse` over `<f>`/`<v>`. Triggers an **unbypassable `HARD_BLOCK`** (no DuckDB table created) on formula errors (`#REF!`, `#DIV/0!`, `#VALUE!`, `#N/A`, `#NAME?`) or uncached formulas (`<f>` without `<v>`), while passing valid empty-string formulas (`<c t="str"><f>...</f><v></v></c>`) with zero false positives. When broken cells are isolated to derived formula columns, automatically computes the clean source column `data_range` recovery action so valid rows are never dropped. Protects `>= 12`-digit numeric IDs and leading-zero codes as `TEXT`.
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

# 3. Configure local model credentials once (`.env` is gitignored and auto-loaded by web / cli / eval)
cp .env.example .env
# Edit .env to set DEEPSEEK_API_KEY (or ANTHROPIC_API_KEY / OPENAI_API_KEY) + SHEETLENS_PROVIDER + SHEETLENS_MODEL
```

### Interactive CLI & Multi-Turn REPL (`npm run cli`)

Run either a one-shot CLI investigation or an interactive multi-turn REPL (with `/open`, `/plan`, `/verify`, `/thinking`, `/compact`, `/remember`, `/export`, `/resume`, and `/web` zero-reupload browser handoff):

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

### Warm Editorial Web Evidence Workbench (`npm run web`)

Start the zero-CDN local Node HTTP + SSE Web Workbench (auto-loads `.env`, default `zh-CN` with `EN / 中文` switch):

```bash
npm run web
# Listening on http://127.0.0.1:3456
```

Open `http://127.0.0.1:3456` in your browser to:
- Drag-and-drop any `.xlsx` or `.csv` workbook with multi-turn DuckDB session reuse, collapsible left history sidebar, and smart on-demand **Independent Critic** verification (`verifyPolicy: "smart"`, auto-fixing real numeric discrepancies silently in the background and skipping redundant re-checks on pure export turns).
- Inspect live **Thinking Traces** and **Investigation Steps** inside bounded, auto-collapsing accordions with sticky-bottom scroll (scrolling up never fights streaming) and explicit `max_turns` one-click continuation.
- Read plain-language structured answers with **GFM Markdown tables**, one-click **Copy Answer**, **Copy Table (TSV for Excel)**, **Download Report (.md)**, and language-matched plain-speech **Critic Risk Cards** (*What was found / Details / Recommended action* + one-click fix for actionable risks, or calm collapsible notes for minor caveats).
- Click `[q_01]` citation badges to jump straight to participating source rows in the multi-column read-only **Source Sheet**, inspect calculation preview tables & collapsible SQL, review 3-part plain-language **Risk Cards** (*What's risky / Business impact / Recommended action*), and preview or print-to-PDF the **100% offline editorial HTML Evidence Report** (zero-hallucination `{{q_01[0].col}}` handle binding + CJK-aware SVG charts).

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

### Three Strictly Separated Evaluation Tracks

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

3. **Track 3 — Microsoft `HiTab` Hierarchical Tables (`eval/hitab/`, ACL 2022)**:
   - Curated hierarchical multi-header statistical tables converted to `.xlsx` via `eval/hitab/build_hitab.py` (`--track hitab` or `--track all`). Cached `.xlsx` artifacts stay under gitignored `eval/hitab/.cache/`.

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
  --concurrency 3 \
  --provider anthropic \
  --model claude-sonnet-4-5 \
  --out ./out/eval-live
```

### Verified Live Benchmark Results (Track 1: Full 44-Task Synthetic Enterprise Dirty Suite)

Measured on commit `0a5db15` (`deepseek/deepseek-flash`, `temperature = 0`, `max_turns = 15`, 10 dirty enterprise workbooks × 44 tasks × 4 arms = **176 live runs**; full failure taxonomy in [`FAILURE_ANALYSIS.md`](./FAILURE_ANALYSIS.md)):

| Arm | Overall Acc (n=44) | Clean (n=9) | Messy (n=20) | Open-Ended (n=15) | Silent Error Rate | Provenance Acc | Ambiguity F1 | Tasks w/ Failures | Mean Latency | Mean Tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Arm A (Bare Pi + `run_python`) | 79.5% (35/44) | 100.0% | 85.0% | 60.0% | 13.6% (6/44; **26.7%** Open-Ended) | 54.5% | 90.9% | 25 / 44 | 6.97s | 7,020 |
| Arm B (Bare Pi + Anti-Error Checklist Prompt) | 88.6% (39/44) | 100.0% | 100.0% | 66.7% | 0.0% (0/44) | 70.5% | 100.0% | 16 / 44 | 12.61s | 16,383 |
| **Arm C (SheetLens)** | 86.4% (38/44) | **100.0%** | 95.0% | 66.7% | **0.0% (0/44)** | **93.2%** | **100.0%** | 8 / 44 | **9.42s** | 28,132 |
| **Arm C + Critic (`--verify`)** | **88.6% (39/44)** | **100.0%** | 95.0% | **73.3%** | **0.0% (0/44)** | **97.7% (43/44)** | 90.9% | **6 / 44** | **11.29s** | 31,561 |

**Key Takeaways**:
- **Decisive Open-Ended Investigative Advantage (`73.3%` vs `60.0%` / `66.7%`)**: On the hardest open-ended enterprise dirty-table investigations (`n=15`), `Arm C + Critic` outperforms bare Python (Arm A) by **+13.3 pp** and prompt-engineered Python (Arm B) by **+6.6 pp**, while cutting total tasks with any failure by **76%** vs Arm A (`25 → 6`) and **62.5%** vs Arm B (`16 → 6`).
- **0.0% Silent Error Rate Across Both SheetLens Arms**: Bare coding agent (Arm A) silently returned wrong numbers without flagging hazards on **13.6%** of all tasks (**26.7%** on Open-Ended). Both `Arm C` and `Arm C + Critic` achieved **0/44 silent errors**.
- **+43.2 pp Provenance Advantage Over Bare Python (`97.7%` vs `54.5%`) & +27.2 pp Over Checklist Prompting (`70.5%`)**: Even with an explicit anti-error prompt, Arm B still missed sheet/row citations on ~30% of tasks (`40%` on Open-Ended); deterministic `SessionLedger` provenance achieved **100%** on Clean & Messy and **93.3%** on Open-Ended.
- **Faster Than Checklist Prompting (`9.42s` / `11.29s` vs `12.61s`)**: Compact tool envelopes, deterministic upfront hazard/reconciliation ledgers, and compact Critic verification packets make both `Arm C` and `Arm C + Critic` faster than Arm B end-to-end. See [`FAILURE_ANALYSIS.md`](./FAILURE_ANALYSIS.md) for the complete failure taxonomy and trade-off boundaries.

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

---

## 6. SheetLens v2 Deployment, Track 4 Benchmark & 3-Minute Tri-Linked Live Canvas Demo

### Single-Container Production Docker Deployment (with LibreOffice + `fonts-noto-cjk`)

```bash
# Build & start the single-container workbench (Node 22 + Python 3.12 uv + React SPA + LibreOffice + Noto CJK)
docker compose up --build -d

# Verify health tier (recalculated_verified + CJK fonts) and run containerized Chinese .xlsx smoke check
curl -s http://127.0.0.1:3000/api/health | jq .
./scripts/docker-smoke-cjk.sh
```

Local development (without Docker):
```bash
npm install && uv sync && npm --prefix web install
npm run web:build
npm run web            # Serves React SPA + App-Server on http://127.0.0.1:3456
npm run eval:track4    # Runs all 16 Track 4 multi-workbook & transform comparison tasks
```

### Verified Track 4 Results (16-Task Multi-Workbook & Write-Transform Suite)

Full breakdown and failure taxonomy in [`FAILURE_ANALYSIS_V2.md`](./FAILURE_ANALYSIS_V2.md):

| Arm | Tasks | Formula Zero-Error | Target Cell Exactness | `verify_xlsx` Layout Hygiene | Source Zero-Mutation | Complex-Object Disclosure |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Bare `run_python` | 16 | 75.0% | 31.3% | 62.5% | 75.0% | 75.0% |
| **SheetLens v2** | **16** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** |

### Hell-Mode 3-Workbook Full-Chain & Vague-Prompt Stress Test (`eval/stress-test/`)

Reproducible 8-trap dirty suite ([`build_hell_fixtures.py`](./eval/stress-test/build_hell_fixtures.py): 3-row merged headers, hidden 500-万 voided row, manual +18.5-万 subtotal error, `#DIV/0!`, dirty text cost, same-sheet rebate subtable, 10,000× `万元` vs `元` ERP unit mismatch, leading-zero `00102`↔`102` collisions, and CSV budget targets):
- **Vague 1-Sentence Prompt (`"帮我看看这三张表有什么问题，对一下账，算算完成得怎么样"`, zero Playbook hints, live `deepseek-chat`)**: completed in **41s (16 turns)** with **11 / 11 (100%)** exact Ground-Truth match, proactive 3-option HITL caliber clarification, **17 clickable `[q_XX]` badges**, and **Independent Critic `PASS` on attempt #1**.
- **Full-Chain Deliverables**: generated 3-sheet **51-formula** Derived Workbook (`0` errors, `100%` SHA-256 source zero-mutation) + **100% offline** executive HTML report (`sandbox="allow-scripts"`, `66` `data-query-ref` bindings, 0-baseline SVG charts) + portable `recipe.json` + one-click `bundle.zip`.

### Hosting a Public BYOK Online Site

See [`docs/DEPLOY_PUBLIC_BYOK.md`](./docs/DEPLOY_PUBLIC_BYOK.md) for zero-LLM-cost public deployment on **Render** (`render.yaml`), **Fly.io** (`fly.toml`), **Railway / Zeabur**, or **VPS + Docker Compose + Nginx**. Leave server-side API keys empty so every visitor configures their own key in the browser (stored in `sessionStorage` by default, never persisted or logged on the server).

### 3-Minute Tri-Linked Live Canvas Demo Script (v2.0)

1. **0:00–0:35 — Zero-Setup BYOK & Multi-Workbook Workspace**:
   - Open `http://127.0.0.1:3000` (Docker) or `http://127.0.0.1:3456` (local), open **Settings**, pick a preset (`DeepSeek` / `OpenAI` / `Anthropic` / `Custom OpenAI-Compatible`), enter any custom `modelId`, choose `sessionStorage` (tab-only), and click **测试连通** (SSRF-hardened).
   - Drag and drop two dirty workbooks (e.g. `eval/transform/fixtures/t4_13/left.xlsx` and `right.xlsx`) into the left **Workbook Workspace** (`wb_01`, `wb_02`).
2. **0:35–1:15 — Grid-to-Chat Selection & 4-Bucket Reconciliation**:
   - Switch to Right Tab 1 (`源表网格`), drag across suspicious rows or click a flagged anomaly cell, and click the floating **`询问选区` / `核对此异常`** pill to insert exact coordinates into the composer; click the **`交叉对账`** Playbook chip (`reconciliation-check` loads on demand).
   - Watch SheetLens normalize both workbooks into unified DuckDB (`__src_workbook`), compute the closed-bridge **4-Bucket Reconciliation Summary** (`左表独有` / `右表独有` / `数值差异` / `疑似键格式碰撞` catching `"00102"` vs `"102"`), and generate `《双向对账底稿.xlsx》` inside the isolated subprocess sandbox.
3. **1:15–2:05 — Derived Workbook Live Grid, Formula Inspector & Promote to Workspace**:
   - Open Right Tab 2 (`成品表与差异`): inspect the live online grid of `《双向对账底稿.xlsx》`, click any `fx` formula cell to view the raw formula (`=SUM(...)` / `=B2-B3`), cached recalculated value, and honest badge (`recalculated_verified` green in Docker vs `static_only_uncached` amber warning when LibreOffice is absent).
   - Click any row in the **4-Bucket Reconciliation Summary** to jump directly to the offending source row in Tab 1, or click **Promote to Workspace (`wb_03`)** for chained follow-up analysis.
4. **2:05–3:00 — Outline-First Isolated Report Designer, Tri-Linked Provenance & Periodic Recipe Replay**:
   - Click the **`定制分析报告`** chip: approve the 3-second **Outline & Visual Plan**, watch the isolated **Report Designer** generate a 100% offline HTML **Evidence Report** verified by scale-aware `post_write_html.py` (`6,700 万` / `0.67 亿` / `23.5%`).
   - In Right Tab 3 (`报告预览`, strictly `sandbox="allow-scripts"`), click any KPI or SVG chart bar to jump straight to highlighted detail/subtotal/hidden rows on Tab 1; ask for a surgical title/palette tweak (`revise_report` → `v2`), test one-click rollback to `v1`, export a chart PNG, click **保存为周期模板 (`recipe.json`)** in the left rail (to replay on next month's files with schema-drift detection), and download the one-click **`.zip` Deliverable Bundle**.
