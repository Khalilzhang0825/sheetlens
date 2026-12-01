# 06: Scale-Aware HTML `Post-Write Gate`, Versioned Snapshots (`v1/v2/v3`), Surgical Revision & SVG-to-PNG (v2-M2)

**What to build:** Implement the deterministic, scale-aware HTML **Post-Write Gate** (`verify_report_html`) that reconciles custom LLM-authored **Evidence Reports** against `SessionLedger` without false-failing standard unit scaling (`6,700 万` / `0.67 亿` / `23.5%`), persist immutable report snapshots (`v1`, `v2`, `v3`) with one-click rollback, inject safe offline provenance + `postMessage` + SVG-to-PNG scripts, and support multi-turn surgical report edits (`revise_report`).

**Blocked by:** 05

**Status:** resolved

- [x] Implement `python/sheetlens_engine/post_write_html.py` (wired into `verify_report_html`) enforcing:
  - 100% offline self-containment (zero `http://`/`https://` script, stylesheet, font, or image links);
  - **Scale-aware numeric, unit-bound & KPI-coverage reconciliation**: verify every `data-query-ref` references a real `SessionLedger` `query_id`, every `data-raw-value` (or `data-cell-ref`) matches cached query values, AND displayed text matches `data-raw-value` with strict sign parity + **unit-token-bound scaling** (`1e4` only when `万`/`W`/`10k` is present in element or adjacent unit label, `1e8` only with `亿`, `1e3` only with `K`/`千`, `×100` only with `%`/`pp`) + rounding tolerance; enforce KPI coverage so all `.kpi-value` / `[data-kpi]` / headline metric cards carry valid bindings and every report has `>= 1` valid ledger binding (blocking unbound fabricated KPIs or missing-unit 10,000× errors);
  - Structural & SVG honesty checks (valid `<svg viewBox>`, zero-baseline check on bar charts, absence of `undefined`/`NaN`/`None` text, presence of collapsible `<details>` Audit Appendix);
  - Optional Playwright headless visual overflow/overlap pass when installed (auto-skipped with explicit disclosure when absent).
- [x] Auto-inject into verified HTML reports: (1) standalone offline Provenance Drawer, (2) strict whitelisted `postMessage` bridge compatible with `sandbox="allow-scripts"` (`sheetlens:jump_query` with `/^q_\d+$/`, plus `sheetlens:export_chart_png` relaying rendered PNG Data URL to the parent workbench since sandboxed iframes block `<a download>` and clipboard writes; auto-falling back to local `<a download>` when opened standalone offline with `window.self === window.top`), and (3) a shared helper for script-free Print PDF (stripping `<script>` tags and `on*` event attributes before parent printing).
- [x] Persist immutable version snapshots (`report_v1.html`, `report_v2.html`, …) with metadata (timestamp, revision prompt, gate verdict) and expose rollback to any prior snapshot without re-running the LLM.
- [x] Implement `revise_report` invoking `Report Designer` directly on the latest HTML snapshot via `read_report_html` + `patch_report_html` + `verify_report_html` (running extra SQL only if new data slices are requested).
- [x] Add unit/integration tests verifying fabricated KPI rejection, valid Chinese/English unit scaling acceptance (`67000000` ↔ `6,700 万` / `0.67 亿`), external CDN rejection, snapshot rollback, and surgical multi-turn revision.

## Comments

- **2026-12-01 (Verified & Closed on `feat/sheetlens-v2`)**:
  - Merged commit `173cfca` (`ticket/06-html-gate-and-revisions`) into `feat/sheetlens-v2`.
  - Delivered `python/sheetlens_engine/post_write_html.py`, `_verify_report_html` worker RPC, `src/runtime/report-postprocess.ts` (Provenance Drawer + `sandbox="allow-scripts"` `postMessage` bridge + SVG-to-PNG + `sanitizeHtmlForPrint`), `src/runtime/report-versions.ts` (`ReportVersionStore` immutable `v1/v2/v3` snapshots & zero-LLM rollback), `revise_report` surgical revision tool, plus 14 Python tests (`tests/python/test_post_write_html.py`) and 5 TS tests (`tests/ts/html-gate-and-revisions.test.ts`).
  - Verified on `feat/sheetlens-v2`: `npm run typecheck` PASS, `npm test` 17/17 files (91/91 tests PASS), `npm run web:build` PASS (501ms), `.venv/bin/pytest -q` 157 passed, 1 skipped.
