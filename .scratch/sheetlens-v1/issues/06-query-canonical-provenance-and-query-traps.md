# 06: Read-Only `query_canonical`, Persistent `query_id` Cache, 3-Tier Cell Provenance & Query Traps

**What to build:** Enable safe, verifiable analytical SQL over DuckDB **Canonical Tables** with durable query-result handles, honest three-tier **Cell Provenance**, and query-level **Analytical Trap** warnings. This slice delivers `query_canonical`—enforcing read-only SQL via `sqlglot` AST checks and defense-in-depth `allowed_tables` verification, 15-second query interruption, persisting cached results under minted `query_id`s (`q_01..q_NN`) inside the session `.duckdb` so handles survive worker restarts, returning compact `<= 25`-row previews, attaching `row_exact` / `group_compressed` / `query_scoped` provenance, and surfacing small-base, concentration, and `WHERE`-clause ghost-group alerts.

**Blocked by:** 05: Hierarchical Summary Reconciliation, Unit Gate & Table-Level Analytical Traps (Gates #2/#5)

**Status:** ready-for-agent

- [ ] `query_canonical` parses incoming SQL with `sqlglot(read="duckdb")` to reject any non-read-only statement (DDL, DML, `COPY`, `ATTACH`, `PRAGMA`, file-reading table functions), verifies every referenced physical table against runtime-supplied `allowed_tables` (without blocking CTE aliases), and enforces a 15-second execution timeout via DuckDB `interrupt()`.
- [ ] Multi-sheet `JOIN`, cross-month `UNION ALL`, window YoY/MoM, `UNPIVOT`, and quantile SQL execute cleanly against verified **Canonical Tables**; each successful query mints an incremental `query_id` (`q_01`, `q_02`, ...), persists its full result set and metadata in the session `.duckdb` (surviving worker restart), and returns `columns`, `total_rows`, `preview_rows` (capped at `preview_limit <= 25`), and `truncated`.
- [ ] Three-tier **Cell Provenance** attaches honestly to every query result:
  - `row_exact` with exact source cell coordinates when `<= 20` source rows contribute;
  - `group_compressed` (compressed row ranges + `excluded_summary_rows` + sample cells) strictly whitelisted for single-table aggregations without `JOIN`, CTE, subquery, or window functions via companion `MIN/MAX(__src_row)` / range-compression queries, silently degrading with zero error to `query_scoped` on any rewrite miss;
  - `query_scoped` with filter-scoped participating source row ranges per referenced **Canonical Table** plus excluded **Summary Rows** for complex CTE/JOIN/window queries.
- [ ] Query-level **Analytical Traps** run on every result: Small Base (`N < 30` alongside percentages/ratios), Top-1 Concentration (`> 60%` share), and `WHERE`-clause filter predicates hitting a column with registered table-level Ghost Groups (explicitly warning which variant strings were excluded by the filter).
- [ ] `pytest` tests through `handle_request` verify DDL/DML/unverified-table rejection, `query_id` persistence across simulated worker restart, all three **Cell Provenance** tiers (including silent `group_compressed -> query_scoped` fallback on complex SQL), and all three query-level **Analytical Traps**.
