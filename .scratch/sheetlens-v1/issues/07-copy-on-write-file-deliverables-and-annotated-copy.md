# 07: Copy-on-Write File Deliverables (`clean_csv`, `clean_xlsx` & Safe `Annotated Copy`)

**What to build:** Deliver non-destructive spreadsheet file outputs via `export_deliverable` so users receive clean, downstream-ready tables and annotated review workbooks while guaranteeing original source cells and formulas are never mutated in place. This slice implements `clean_csv`, `clean_xlsx` (with a mechanically rendered Audit Summary sheet fed from the runtime-injected `AuditLedgerSnapshot`), and B-lite **Annotated Copy** `.xlsx` (with automatic ZIP inspection for charts, pivot tables, and VBA macros—and `.csv` source handling—safely falling back to a standalone Audit & Canonical workbook).

**Blocked by:** 05: Hierarchical Summary Reconciliation, Unit Gate & Table-Level Analytical Traps (Gates #2/#5)

**Status:** ready-for-agent

- [ ] `export_deliverable` establishes a clean format dispatcher supporting `clean_csv`, `clean_xlsx`, and `annotated_copy` (with an extensible hook for Ticket 08's `html_report`) and never modifies the original source workbook on disk.
- [ ] `clean_csv` exports verified **Canonical Tables** (excluding internal `__src_*` columns) alongside a companion normalization audit summary artifact; `clean_xlsx` writes clean **Canonical Table** sheets plus a mechanically generated `Audit Summary` sheet populated strictly from `AuditLedgerSnapshot` (never from LLM-authored audit text).
- [ ] `annotated_copy` inspects the source `.xlsx` ZIP archive for `xl/charts/`, `xl/pivotTables/`, or `vbaProject.bin`:
  - When none are present, it copies the source workbook, leaves every original data cell value and existing formula completely untouched, applies yellow highlight fills and cell comments to flagged anomaly cells, and appends clean **Canonical Table** and `Audit Summary` sheets.
  - When charts, pivot tables, or VBA macros are detected (or when the source workbook is `.csv`), it leaves the source untouched, generates a standalone Audit & Canonical `.xlsx` workbook listing all flagged coordinates/messages and clean tables, and explicitly reports `degraded_reason`.
- [ ] `pytest` tests through `handle_request` verify byte-for-byte immutability of source files, clean CSV/XLSX contents, untouched source cell values/formulas + yellow highlights/comments in normal `annotated_copy`, and automatic fallback with `degraded_reason` on both chart/pivot-bearing `.xlsx` and `.csv` fixtures.
