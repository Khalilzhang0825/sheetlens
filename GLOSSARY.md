# SheetLens

Domain vocabulary for understanding, normalizing, and analyzing messy, non-tabular enterprise spreadsheets with cell-level provenance.

## Language

**Sheet Map**:
A compact structural overview of a worksheet's visual layout—identifying title blocks, multi-level headers, separate Table Regions, Summary Rows, and footnotes—produced before any analysis begins.
_Avoid_: raw dump, sheet summary, schema

**Table Region**:
A single logical table occupying a contiguous bounding box within a worksheet, separated from titles, footnotes, or other side-by-side tables on the same sheet.
_Avoid_: sheet, block, chunk

**Summary Row**:
A row inside a Table Region (such as a subtotal or grand total) whose values aggregate other detail rows and must be isolated so it is never double-counted.
_Avoid_: total line, footer row

**Canonical Table**:
A clean, one-dimensional relational table derived from a messy Table Region by flattening multi-level headers, propagating merged cells, and excluding Summary Rows, where every cell retains a link to its original coordinates.
_Avoid_: clean CSV, flat table, output sheet

**Cell Provenance**:
Structured evidence tracing a derived value or analytical claim back to its source workbook at an explicit granularity level—exact cell coordinates for small detail results, compressed row ranges plus excluded Summary Rows for simple aggregations, or filter-scoped source ranges for complex multi-table queries.
_Avoid_: citation, lineage log

**Verification Gate**:
A deterministic check applied to a Table Region or Canonical Table that enforces either an unbypassable hard block for corrupted data or an auditable soft block, clarification, or warning for structural, aggregation, or unit hazards.
_Avoid_: linter, validator, guardrail

**Gate Override**:
An explicit, reasoned exception recorded when bypassing a heuristic Verification Gate after inspecting source evidence, mechanically disclosed in the final audit output.
_Avoid_: ignore warning, silent bypass

**Analytical Trap**:
A deterministic statistical or grouping pitfall—such as ghost groups from trailing whitespace, small-base percentages, time-series gaps, or extreme skew—where arithmetic is accurate but naive conclusions mislead.
_Avoid_: data bug, anomaly, warning

**Independent Critic**:
A zero-prior, fresh-context verifier spawned after the main analysis to independently re-check numerical claims, executed scope definitions, and cross-claim sample overlap directly against source workbook primitives.
_Avoid_: self-check, second pass, QA prompt

**Ambiguity Point**:
An unresolved business or structural uncertainty in a workbook—such as competing metric definitions, mixed units, or a Reconciliation Mismatch—that pauses for human confirmation after initial data profiling in interactive mode or records an explicit assumption in evaluation mode.
_Avoid_: error, warning, edge case

**Reconciliation Mismatch**:
A discrepancy between a Summary Row's recorded value in the source workbook (distinguishing group-level subtotals from total-level grand totals) and the recomputed sum of its underlying detail rows.
_Avoid_: sum error, subtotal bug

**Annotated Copy**:
A newly written workbook copy that leaves all original source data cells untouched while highlighting flagged anomalies with comments and appending clean Canonical Tables or analytical summary sheets, falling back to a standalone audit workbook when the source contains charts, pivot tables, or macros.
_Avoid_: edited original, write-back file, patched sheet

**Evidence Report**:
A self-contained, offline single-file HTML deliverable rendered deterministically from verified query outputs, honest inline charts, Cell Provenance references, and audit disclosures—never hand-typed prose disconnected from computed numbers.
_Avoid_: dashboard, web template, slide deck
