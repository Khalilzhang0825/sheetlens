# 08: Tri-Linked Live Canvas, Derived Workbook Grid & Formula Inspector, and Full BYOK Settings UI (v2-M3)

**What to build:** Deliver SheetLens's unmistakable vertical moat over terminal coding agents (`Codex` / `Claude Code`): the **Tri-Linked Live Canvas** connecting **Source Grid (click/drag-to-chat)** ↔ **Derived Workbook Live Grid & Formula Inspector** ↔ **Sandboxed Interactive Report Preview**, plus the 4-bucket **Reconciliation Summary** view and full BYOK Settings modal.

**Blocked by:** 04, 06, 07

**Status:** resolved

- [x] Add M3 Tri-Linked Canvas backend endpoints in `src/web/`:
  - `GET /api/sessions/:id/deliverables/:filename/grid?sheet=&offset=&limit=` (reads Derived Workbook via Python Hybrid OOXML returning `formula`, `cached_value`, `display_value`, `is_formula`, `recalc_status`);
  - `GET /api/sessions/:id/deliverables/:filename/diff` (returns `Workbook Diff` and 4-bucket `Reconciliation Summary` JSON);
  - `POST /api/sessions/:id/reports/:version/rollback` and `POST /api/sessions/:id/reference-style`.
- [x] Build **Right Tab 1 — `源表网格` (Grid-to-Chat Selection & Provenance Highlighting)**:
  - Multi-workbook & multi-sheet switcher with paged rendering compatible with Ticket 01's large-table fast path;
  - **Click row / drag cell range / click red-flagged anomaly cell** → floating action pill (`询问选区` / `核对此异常`) inserting structured coordinates & context directly into the composer;
  - Automatic scroll & color-coded highlight when receiving `[q_01]` badge clicks from either chat or the Report Preview iframe (green participating detail rows, amber excluded subtotals, grey hidden rows).
- [x] Build **Right Tab 2 — `成品表与差异` (Live Derived Workbook Grid, Formula Inspector & Business Reconciliation)**:
  - Interactive online grid preview of any generated **Derived Workbook** highlighting added columns and formula cells;
  - Clicking any formula cell opens the **Formula Inspector bar** showing raw Excel formula (`=SUMIFS(...)`), LibreOffice recalculated value, and honest recalculation status badge (`recalculated_verified` green vs `static_only_uncached` amber warning);
  - Paired with business-grade **Workbook Diff** summary (caliber totals, grouped formula templates), 4-bucket **Reconciliation Summary** (left-only / right-only / value delta / key-format collision with click-to-source navigation), one-click **Promote to Workspace (`wb_N`)** (warning/guarding when `recalc_status === "static_only_uncached"` so uncached formulas do not blindly hit `G4_FORMULA_FIDELITY`), and `.xlsx` download.
- [x] Upgrade **Right Tab 3 — `报告预览`** and **Right Tab 4 — `审计与风险`**:
  - Strictly sandboxed (`sandbox="allow-scripts"`, no `allow-same-origin`) iframe with verified `postMessage` handling (`event.source === iframeRef.current?.contentWindow && event.origin === "null"`), report version dropdown (`v1/v2/v3`) + one-click rollback, fullscreen toggle, Export HTML, **script-free Print PDF** (stripping `<script>` and `on*` handlers before printing), and parent-handled per-chart Export PNG;
  - Plain-language risk cards, Independent Critic verdict, and one-click deliverable downloads.
- [x] Implement the complete **`Settings` Modal** and Composer bottom bar:
  - Storage mode toggle: **`sessionStorage` (tab-only, recommended on shared machines)** vs **`localStorage`** + one-click **Clear All Keys**;
  - Provider presets (`OpenAI`, `Anthropic`, `DeepSeek`, `Google Gemini`, `OpenRouter`, `Custom OpenAI-Compatible`) with Base URL, API Key, arbitrary custom `modelId` input, optional dedicated **Report Designer Model**, and `测试连通` button;
  - Composer bottom bar with mid-thread **Model Switcher**, **Reasoning Effort (`low/medium/high`)**, and **Verify Policy (`off/smart/strict`)**; UI `中文 / EN` switch.
- [x] Add frontend component/state tests and `npm run web:build` verification covering iframe sandbox invariants, `postMessage` linkage, Derived Grid formula display, and Settings key storage/clearing.

## Comments

- **2026-12-01 (Verified & Closed on `feat/sheetlens-v2`)**:
  - Merged commit `ed4943d` (`ticket/08-tri-linked-workbench`) into `feat/sheetlens-v2`.
  - Delivered `_deliverable_grid` Python RPC, M3 Tri-Linked Canvas APIs (`/deliverables/:filename/grid`, `/deliverables/:filename/diff`, `/reports/versions`, `/reports/:version/rollback`, `/reference-style`, `/viewport?workbook_id=`, `/provenance/:queryId`), complete 4-tab React Tri-Linked Inspector (`SourceGridTab`, `DerivedGridTab`, `ReportPreviewPane`, `AuditRiskTab`), full `SettingsModal` (`sessionStorage`/`localStorage`/Clear All Keys, 6 presets, custom `modelId`, dedicated Report Designer model), Composer bottom bar & `中文 / EN` i18n, plus `tests/python/test_deliverable_grid.py` (4 tests) and `tests/ts/tri-linked-workbench.test.ts` (11 tests).
  - Verified on `feat/sheetlens-v2`: `npm run typecheck` PASS, `npm test` 19/19 files (106/106 tests PASS), `npm run web:build` PASS (642ms), `.venv/bin/pytest -q` 164 passed, 1 skipped.
