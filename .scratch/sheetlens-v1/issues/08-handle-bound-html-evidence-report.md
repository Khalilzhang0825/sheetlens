# 08: Handle-Bound Offline HTML `Evidence Report` Deliverable

**What to build:** Deliver the offline, single-file HTML **Evidence Report** (`export_deliverable(format="html_report")`) whose KPI cards, data tables, honest inline SVG charts, and narrative figures are mechanically bound to persisted DuckDB `query_id` handles so the LLM can never mistype a verified number or silently omit an audit warning.

**Blocked by:** 06: Read-Only `query_canonical`, Persistent `query_id` Cache, 3-Tier Cell Provenance & Query Traps; 07: Copy-on-Write File Deliverables (`clean_csv`, `clean_xlsx` & Safe `Annotated Copy`)

**Status:** ready-for-agent

- [ ] `export_deliverable(format="html_report")` strictly rejects raw numeric arrays or LLM-authored audit sections; every KPI card, table, chart, and inline narrative slot (`{{q_01[0].col}}`) resolves exclusively from persisted session `.duckdb` `query_id` results, returning a clear structured error on any unknown `query_id`, out-of-range row index, or missing column (never silently rendering `undefined` or blank values).
- [ ] Resolved KPI values, table cells, and `{{q_01[0].col}}` narrative tokens render as interactive clickable **Cell Provenance** badges revealing exact granularity (`row_exact` / `group_compressed` / `query_scoped`), source sheet/row coordinates, and excluded **Summary Rows**.
- [ ] Honest inline SVG charts support Bar and Line charts only (no polar Pie charts): bar charts strictly start their y-axis at `0`, line charts render dashed segments when `incomplete_last_period` is true, small share comparisons (`<= 3` categories) render as horizontal stacked/share bars, and palettes are colorblind-safe.
- [ ] The Audit & Disclosures panel is rendered mechanically from the runtime-injected `AuditLedgerSnapshot` (active **Verification Gates**, **Gate Overrides**, **Reconciliation Mismatches**, **Analytical Traps**, **Ambiguity Points**, and **Independent Critic** verdicts if present).
- [ ] Generated `.html` output is 100% self-contained and offline (zero external CDN scripts, stylesheets, or font URLs) and opens cleanly in any local browser.
- [ ] `pytest` tests through `handle_request` verify valid handle resolution, rejection of invalid `query_id` or malformed `{{...}}` slots, honest SVG zero-baseline/dashed-period/no-pie invariants, mechanical audit panel rendering, and zero external asset URLs.
