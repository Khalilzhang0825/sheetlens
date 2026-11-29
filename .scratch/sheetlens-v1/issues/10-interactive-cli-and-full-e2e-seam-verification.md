# 10: Interactive Local CLI, `package.json` Scripts & Full 7-Primitive E2E Seam Verification

**What to build:** Deliver the runnable local interactive CLI for SheetLens, declare all unified project scripts (`cli`, `eval`, `web`, `test`, `typecheck`) in `package.json` to keep downstream parallel tickets conflict-free, and lock down the complete seven-primitive end-to-end Seam 1 regression suite over real dirty workbooks, real Python/DuckDB workers, and real deliverables.

**Blocked by:** 08: Handle-Bound Offline HTML `Evidence Report` Deliverable; 09: Runtime-Native Independent Critic (`--verify`) & Bounded Retry Loop

**Status:** ready-for-agent

- [ ] Interactive local CLI accepts a workbook path (`.xlsx` or `.csv`), user question, output directory, `--verify` flag, and `--mode interactive | eval` flag; in interactive mode it pauses cleanly via `readline` on `request_clarification` and prints streaming tool progress, the verified answer, generated deliverable paths, and the mechanical Audit Trailer.
- [ ] `package.json` declares clean, conflict-free entry scripts for CLI investigation, Eval harness execution, Web viewport startup, Vitest suite, and TypeScript typechecking (`tsc --noEmit` covering source and tests).
- [ ] Full Seam 1 Vitest E2E suite (scripted `streamFn` + fake `ClarificationHandler` + real Python 3.12 Worker + real DuckDB + real dirty `.xlsx`/`.csv` fixtures) verifies:
  - Full autonomous multi-step investigation across all 7 primitives (`inspect_workbook` -> `search_workbook` / `peek_region` -> `normalize_region` -> `query_canonical` -> `request_clarification` -> `export_deliverable`),
  - Localized formula-error answer without SQL mechanically producing `unverified_by_sql: true` plus touched-region hazard metadata,
  - Worker crash mid-session followed by automatic respawn, `.duckdb` re-attach, and successful `query_canonical` + `html_report` export reusing previously created tables and `query_id`s,
  - Real `clean_csv`, `annotated_copy` (including chart-bearing fallback), and handle-bound `html_report` outputs with mechanically scoped Audit Trailers and unknown-`query_id` rejection.
