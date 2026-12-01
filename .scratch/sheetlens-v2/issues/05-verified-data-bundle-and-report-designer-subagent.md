# 05: Outline-First `Verified Data Bundle` & Isolated `Report Designer` Subagent (v2-M2)

**What to build:** Replace v1's rigid fixed-schema HTML report path with an Outline-First workflow and an isolated **Report Designer** Pi subagent that receives a compact **Verified Data Bundle** from `SessionLedger` (including a distilled 5-token summary of any uploaded reference style) and authors publication-grade, reader-tailored offline HTML **Evidence Reports** with truncation resilience and optional dedicated model selection.

**Blocked by:** 01, 02

**Status:** ready-for-agent

- [ ] Implement **Outline-First Confirmation** before invoking full HTML generation on open-ended requests: quickly present audience, 3 headline conclusions, planned chart list, and 5-token visual direction via `request_clarification` (skipped when the user already supplied an explicit brief or when an optional `activeRecipe?.reportDesignPlan` hook is attached in runtime context).
- [ ] Implement `VerifiedDataBundle` builder (`src/runtime/report-bundle.ts`) packing referenced cached queries (`query_id`, columns, rows, 3-tier provenance), gate overrides, Analytical Traps, Reconciliation Mismatches, user brief/audience/style preferences, and a **distilled 5-token style summary** of any uploaded reference HTML/text/screenshot description (never stuffing raw 200KB HTML into context).
- [ ] Build the isolated `Report Designer` subagent (`src/runtime/report-designer.ts`) running a bounded fresh-context Pi loop (`max_steps = 8`) equipped with `executive-report-design` playbook instructions, report-only tools (`write_report_html`, `read_report_html`, `patch_report_html`, `verify_report_html`), **truncation detection + continuation**, staged SSE progress events (`outline` → `design_plan` → `drafting` → `verifying`), and optional dedicated high-capability model override from Settings.
- [ ] Expose `generate_report` to the main SheetLens agent (preserving `export_deliverable` backwards compatibility for v1 tests) requiring every generated HTML report to include: 5-token Design Plan (`/* Design Plan ... */` + CSS variables), conclusion-first hero, baseline context layer, custom inline SVG charts, structured `data-query-ref` + `data-raw-value` (or `data-cell-ref`) metric bindings, print-to-PDF `@media print` rules, and a collapsible `<details>` Audit Appendix.
- [ ] Add TS unit/integration tests verifying Outline-First gating, context isolation, reference-style distillation, truncation continuation, and end-to-end custom HTML generation.
