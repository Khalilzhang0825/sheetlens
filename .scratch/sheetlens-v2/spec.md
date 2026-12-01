# SheetLens v2 Specification — Enterprise Spreadsheet Workbench (审 · 算 · 改 · 报一体化)

## 1. Strategic Context & North Star

SheetLens v1 proved that a protocol-enforced agent runtime over dirty `.xlsx`/`.csv` workbooks achieves **0.0% silent error rate** and **97.7% Cell Provenance accuracy** compared to bare Python coding agents. However, v1 was deliberately restricted to read-only auditing (`ADR-0001`, `ADR-0003`) and a fixed-schema HTML evidence template (`html_report.py`), leaving critical gaps that prevented daily adoption over general coding agents (`Codex` / `Claude Code + huashu-excel`):

1. **Read-Only Ceiling**: Real users need multi-workbook consolidation, template-preserving augmentation, live Excel formulas, and formatted `.xlsx` deliverables—not only anomaly audits.
2. **Rigid HTML Reports**: v1's fixed-schema JSON template produces an "audit log page" rather than a publication-grade, reader-tailored consulting report that adapts to client requirements across turns.
3. **Why Not Just `Codex + Skills`?**: Any pure "prompt + Python script" capability can be copied by general coding agents in seconds. SheetLens v2's **insurmountable vertical moat** rests on **four structural advantages** that terminal coding agents do not build:
   - **Tri-Linked Live Canvas**: Click/drag rows or flagged anomalies on the **Source Grid** directly into chat; preview generated **Derived Workbooks** as a live interactive grid with **Formula + Recalculated Value inspection**; click any KPI or chart bar inside the **Evidence Report** to jump straight to highlighted contributing detail rows and excluded subtotals/hidden rows on the Source Grid; promote any Derived Workbook back into the workspace (`wb_N`) for chained workflows.
   - **Protocol-Enforced Unbypassable Guardrails**: Deterministic intake gates (`G1`–`G5`), isolated-subprocess write sandboxing, tiered `verify_xlsx` + LibreOffice recalculation gates with honest `recalculated_verified` vs `static_only_uncached` badges, and scale-aware `data-query-ref` + `data-raw-value` report verification.
   - **Recurring-Task Caliber & Style Memory (`Table Recipe`)**: Export confirmed business calibers, structural overrides, mappings, and 5-token report design specs as a lightweight `recipe.json` so recurring weekly/monthly workbooks re-run consistently with automatic schema-drift detection.
   - **First-Class Enterprise Reconciliation & Zero-Setup Web Delivery**: Structured 4-bucket **Reconciliation Summary** (left-only, right-only, value delta, suspected key-format collision) + single-container browser workbench usable by non-technical finance, ops, and business analysts (plus full SQL/provenance transparency for analysts).

---

## 2. Core Architectural Decisions

- **[ADR-0004](../../docs/adr/0004-hybrid-guarded-write-engine-and-post-write-gates.md)**: Hybrid Guarded Spreadsheet Engine, Multi-Workbook Workspace (with large-table OOM protection & promotion), Isolated-Subprocess Write Sandbox, Tiered Post-Write Gates, Business Diff & Table Recipe Replay (supersedes `ADR-0001` read-only ceiling and `ADR-0003` 7-tool ceiling).
- **[ADR-0005](../../docs/adr/0005-isolated-report-designer-subagent-and-verified-custom-html.md)**: Outline-First Isolated `Report Designer` Subagent, Scale-Aware Ledger Verification, Versioned Snapshots & Sandboxed Iframe Preview (supersedes `ADR-0001` fixed-schema HTML template).
- **[ADR-0006](../../docs/adr/0006-single-container-react-workbench-and-stateless-byok.md)**: Single-Container React/Vite + TS App-Server Workbench with Hardened Stateless BYOK (Custom Model IDs + SSRF Defense), Tri-Linked Live Canvas, and CJK-Font LibreOffice Packaging.

### Non-Negotiable Security & Reliability Invariants

1. **100% Backwards Compatibility with v1**: All v1 single-workbook tool parameters default `workbook_id = "wb_01"`; existing Python `pytest`, TS `vitest`, and v1 44-task 3-Arm eval suites stay green throughout v2.
2. **Zero In-Place Mutation of Source Workbooks**: Uploaded source workbooks remain read-only; all `.xlsx` outputs are Copy-on-Write **Derived Workbooks** written into session `deliverables/`.
3. **Isolated-Subprocess Write Execution (No In-Process AST Blacklist)**: `transform_workbook` scripts run in a fresh short-lived child Python subprocess (`start_new_session=True` + process-group kill on timeout, stripped host `env`, `RLIMIT_CPU` + permissive Linux `RLIMIT_AS` + RSS polling); parent exports needed Canonical Tables to per-call read-only Parquet staging files (zero DuckDB lock contention), and returned files are verified non-symlinks with `.xlsx` ZIP magic bytes before moving to `<session_dir>/deliverables/`.
4. **Strict Iframe Sandboxing & Safe Export/Print**: Report preview renders strictly inside `sandbox="allow-scripts"` (**never `allow-same-origin`**). Parent `postMessage` handlers verify BOTH `event.source === iframeRef.current?.contentWindow` AND `event.origin === "null"` against a strict whitelist (`sheetlens:jump_query` `/^q_\d+$/`, `sheetlens:export_chart_png`). Export PNG relays rendered PNG data to the parent workbench (local `<a download>` fallback when opened standalone offline); Print PDF strips all `<script>` tags and `on*` handlers before opening a script-free print document so BYOK storage is never exposed.
5. **Hardened SSRF Defense on BYOK `baseUrl`**: A shared Node 22 `undici` `Agent` custom `connect.lookup` hook protects BOTH `/api/providers/test` and `@earendil-works/pi-ai` live requests: enforces `http:`/`https:`, rejects redirects (`redirect: "error"`), unwraps IPv6-mapped IPv4 (`::ffff:0:0/96`), and blocks all restricted CIDRs (`0.0.0.0/8`, `10/8`, `100.64/10` including Alibaba metadata `100.100.100.200`, `127/8`, `169.254/16`, `172.16/12`, `192.168/16`, `::/128`, `::1`, `fc00::/7`, `fe80::/10`) at connect time (preventing DNS rebinding) unless `SHEETLENS_ALLOW_PRIVATE_BASE_URL=true`.
6. **Large-Table OOM Protection**: Enforce configurable upload size limits (default 30 MB per file). Large flat `.csv` files load natively via DuckDB `read_csv`; large flat `.xlsx` sheets (above row threshold after lightweight XML pre-scan confirming empty `<mergeCells>` and checking `<f>` presence so `G4` is never bypassed) stream in batches via `python-calamine` / `openpyxl(read_only=True, data_only=True)` into DuckDB with `LIMIT/OFFSET` paged preview instead of materializing millions of in-memory `CellRecord` objects.
7. **Honest Formula Recalculation & Complex-Object Disclosure**: Clearly stamp formula-bearing outputs as `recalculated_verified` (LibreOffice recalculated & cached `<v>`) vs `static_only_uncached` (warning that formulas are uncached until opened/saved in desktop Excel). Plain workbooks (`has_complex_objects = false`) support copy-and-augment; workbooks with charts/pivots/VBA (`has_complex_objects = true`) disclose explicitly and generate clean newly built workbooks.
8. **v2.0 Explicit Scope Boundary**: Focus strictly on `.xlsx`, `.csv`, and offline HTML reports. Dual-mode Voice Input (`/api/stt/transcribe` + Web Speech API) and interactive CLI REPL commands are deferred to v2.1.

---

## 3. System Design Overview

### 3.1 Multi-Workbook `Workbook Workspace`, Isolated `transform_workbook` & `Table Recipe`
- **Multi-Workbook Registry & Promotion**: Session tracks `workbooks: Record<string, WorkbookEntry>` (`wb_01`, `wb_02`, …) with filename, SHA-256, sheet names, row/col counts, `fast_path` flag, and `has_complex_objects`. Any verified **Derived Workbook** can be promoted back into the workspace as `wb_N`.
- **Unified Session DuckDB**: `normalize_region` writes Canonical Tables from any `workbook_id` into the same `.duckdb` file, tracking `__src_workbook`, `__src_sheet`, `__src_row`, `__src_col` for cross-workbook SQL (`JOIN`, `UNION ALL`, 4-bucket reconciliation) with full 3-tier provenance.
- **Isolated-Subprocess `transform_workbook`**:
  - Supports two modes: (a) Copy-and-augment for plain styled templates (`has_complex_objects = false`), or (b) Clean rebuild for multi-workbook consolidation / complex-object workbooks (`has_complex_objects = true`).
  - Automatically runs the **Excel `Post-Write Gate`**:
    1. `verify_xlsx` layout hygiene (CJK/Latin visual-width row height check on wrapped merged cells, column width vs `####`, numeric formats, line chart `smooth = False`, frozen panes on data sheets, static formula/ref syntax, DuckDB checksum assertions).
    2. Formula recalculation tiering: auto-detects `soffice` → full LibreOffice Headless recalculation + XML `<v>` verification (`0` `#REF!`/`#DIV/0!`/`#VALUE!`/`#NAME?`/`#N/A`/`#NUM!`) → `recalculated_verified`; when `soffice` is absent → `static_only_uncached` warning badge.
    3. Business-grade **`Workbook Diff`** (source caliber vs output caliber deltas, formula template groups, sheet/row/cell summary) and optional 4-bucket **`Reconciliation Summary`**.
  - On `FAIL`, returns structured diagnostics for agent self-repair (capped at `max_write_retries = 2`).
- **`Table Recipe` (`recipe.json`)**: Exportable/importable lightweight JSON capturing confirmed calibers (clarifications), structural overrides, column mappings, gate policies, and report 5-token visual design plan; on replay with new periodic files, automatically flags schema drift (added/removed/renamed columns) before execution.

### 3.2 On-Demand `Domain Playbook` Loader
- Markdown + YAML frontmatter files in `playbooks/` plus optional `SHEETLENS_PLAYBOOKS_DIR` enterprise override.
- Only compact catalog entries (`name` + 1-line trigger) enter the stable system prompt; full instructions load via `load_playbook` or user scenario chips:
  1. `dirty-table-audit`
  2. `multi-table-consolidate`
  3. `reconciliation-check`
  4. `excel-craft-builder`
  5. `executive-report-design`

### 3.3 Outline-First Isolated `Report Designer` & Scale-Aware HTML Gate
- **Outline-First Confirmation**: For open-ended report requests, presents a fast 3-second **Outline & Visual Plan** (audience, 3 headline conclusions, planned chart list, 5-token style direction) via `request_clarification` before spending 10K+ output tokens.
- **`Verified Data Bundle` & Reference Distillation**: Packs cached queries, 3-tier provenance, gate overrides, traps, mismatches, and a distilled 5-token style summary of any uploaded reference HTML/text/screenshot description (never stuffing raw 200KB HTML into the prompt).
- **Isolated `Report Designer` Subagent**: Fresh-context Pi loop (`max_steps = 8`) with optional dedicated high-capability model override, truncation detection/continuation, and immutable report snapshots (`v1`, `v2`, `v3`, …) with one-click rollback.
- **Scale-Aware HTML `Post-Write Gate` (`verify_report_html`)**:
  - 100% offline self-containment (`0` external URLs);
  - Structured metric & KPI coverage verification: every `.kpi-value` / `[data-kpi]` / headline metric carries `data-query-ref` + `data-raw-value` (or `data-cell-ref`) with `>= 1` valid ledger binding per report; Gate verifies `raw` exists in `SessionLedger` AND displayed text matches with strict sign parity + unit-token-bound scaling (`1e4` only with `万`/`W`/`10k`, `1e8` only with `亿`, `1e3` only with `K`/`千`, `×100` only with `%`/`pp`) + rounding tolerance;
  - Inline `<svg viewBox>`, zero-baseline bar honesty, zero `undefined`/`NaN`/`None`, collapsible `<details>` Audit Appendix, plus auto-injected offline Provenance Drawer + `postMessage` bridge (`sheetlens:jump_query`, `sheetlens:export_chart_png`) + script-free parent Print PDF support.

### 3.4 Production Web Workbench (`web/`) & Hardened TS App-Server (`src/web/`)
- **App-Server (phased cleanly across Tickets 07 → 08 → 09)**:
  - *Ticket 07 (M2 parallel core)*: `POST /api/providers/test` (SSRF-protected), `POST /api/sessions`, `POST /api/sessions/:id/workbooks` (size-capped multi-file upload/append), `POST /api/sessions/:id/workbooks/promote` (promote Derived Workbook to `wb_N`, guarding `static_only_uncached`), `POST /api/sessions/:id/chat` (SSE streaming with per-request BYOK config, custom `modelId`, provider dialect adapter, reasoning effort, verify policy, optional Report Designer model override), `POST /api/sessions/:id/clarify`, `GET /api/sessions/:id/artifacts/*`, `GET /api/health`, optional `SHEETLENS_ACCESS_TOKEN`, TTL cleanup, static serving of `web/dist/`.
  - *Ticket 08 (M3 Tri-Linked Canvas APIs)*: `GET /api/sessions/:id/deliverables/:filename/grid?sheet=&offset=&limit=` (returns `formula`, `cached_value`, `display_value`, `is_formula`, `recalc_status`), `GET /api/sessions/:id/deliverables/:filename/diff` (returns `Workbook Diff` + 4-bucket `Reconciliation Summary`), `POST /api/sessions/:id/reports/:version/rollback`, `POST /api/sessions/:id/reference-style`.
  - *Ticket 09 (M3 Recipes & Bundle APIs)*: `POST /api/sessions/:id/recipe/export`, `POST /api/sessions/:id/recipe/apply`, `GET /api/sessions/:id/bundle.zip`.
- **React 19 + Vite + Tailwind Three-Pane Workbench (`web/`)** (minimal shell starts in **v2-M2** for live Report Designer iteration, completed in **v2-M3**):
  - **Left Rail**: Threads, active `Workbook Workspace` (multi-file drag-and-drop, promote Derived Workbook, reference style upload, Save/Apply **Table Recipe**), Settings button.
  - **Center Chat & Composer**: Streaming markdown + GFM tables, bounded Thinking/Tool/Playbook accordions, Outline Confirmation & HITL Clarification cards, Artifact/Diff cards; Composer with `+` upload, lightweight `@file`/`@sheet` picker, Grid-to-Chat selection chip, 5 Playbook scenario chips, and bottom Model Switcher + Reasoning Effort + Verify Policy.
  - **Right 4-Tab Tri-Linked Inspector**:
    1. `源表网格` (multi-workbook/multi-sheet paged grid, **click/drag selection → Ask Selection**, `[q_01]` provenance row highlight);
    2. `成品表与差异` (**live Derived Workbook grid preview** with **formula + recalculated value inspector**, recalculation badge, business **Workbook Diff**, 4-bucket **Reconciliation Summary**, Promote to Workspace, download `.xlsx`);
    3. `报告预览` (strict `sandbox="allow-scripts"` iframe, click `[q_01]` or chart bar → highlight Source Grid, version selector + rollback, Export PNG per chart, download `.html`, Print PDF);
    4. `审计与风险` (plain-language risk cards, Independent Critic verdict, one-click `.zip` bundle download).
  - **Settings Modal**: `sessionStorage` (tab-only) or `localStorage` + Clear Key; OpenAI / Anthropic / DeepSeek / Google Gemini / OpenRouter / Custom OpenAI-Compatible with arbitrary custom `modelId` + optional dedicated Report Designer model + `测试连通` + UI language (`中文 / EN`).

---

## 4. Re-Sequenced Milestones & Issue Map

### Milestone v2-M1: Multi-Workbook Core, OOM Fast-Path, Playbooks, Isolated-Subprocess Write Engine & Table Recipe
- `01-multi-workbook-workspace-and-duckdb-provenance.md`
- `02-domain-playbooks-loader-and-five-builtin-skills.md`
- `03-sandboxed-transform-workbook-and-tiered-post-write-gate.md`
- `04-workbook-diff-reconciliation-recipe-and-cli.md`

### Milestone v2-M2: Outline-First Report Designer, Scale-Aware HTML Gate & Early React Workbench Shell (Live Browser Iteration)
- `05-verified-data-bundle-and-report-designer-subagent.md`
- `06-html-post-write-gate-and-surgical-report-revision.md`
- `07-app-server-byok-ssrf-and-early-react-shell.md` *(starts in parallel with 05/06 once 01 completes)*

### Milestone v2-M3: Tri-Linked Live Canvas, Derived Grid Preview, Recipes UI & CJK-Font Docker
- `08-tri-linked-workbench-derived-grid-and-settings-ui.md`
- `09-recipes-export-bundle-and-cjk-dockerfile.md`

### Milestone v2-M4: Track 4 Eval, Security/Large-Table Regression, Trajectory Tuning & Release Docs
- `10-track4-eval-security-scale-regression-and-docs.md`
