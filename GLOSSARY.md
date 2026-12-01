# SheetLens

Domain vocabulary for auditing, normalizing, transforming, and reporting on messy, non-tabular enterprise spreadsheets with cell-level provenance.

## Language

**Workbook Workspace**:
A session-scoped working area holding one or more source workbooks, their derived Canonical Tables, and newly generated outputs without mutating any original uploaded file.
_Avoid_: upload folder, project dir, file bucket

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
_Avoid_: linter, validator, single-check rule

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

**Derived Workbook**:
A newly generated, ready-to-use spreadsheet produced by transforming, merging, or augmenting one or more source workbooks—complete with live formulas, business layout, and a cell-level change summary—verified before delivery without overwriting source files.
_Avoid_: patched file, dump xlsx, raw export

**Workbook Diff**:
A structured comparison between a Derived Workbook and its source workbooks or Canonical Tables summarizing added sheets, modified cells, new formulas, and reconciliation deltas prior to acceptance.
_Avoid_: file diff, changelog

**Reconciliation Summary**:
A structured four-bucket cross-table discrepancy breakdown—left-only rows, right-only rows, matched-key value deltas, and suspected key-format collisions—linked directly to source cell coordinates.
_Avoid_: diff table, mismatch list

**Table Recipe**:
A reusable, session-exported specification capturing confirmed business calibers, structural overrides, column mappings, gate policies, and report visual tokens so recurring periodic workbooks can be re-run consistently with schema-drift detection.
_Avoid_: macro, workflow script, saved prompt

**Post-Write Gate**:
A deterministic verification pass run automatically on every newly generated workbook or report before delivery, catching formula evaluation errors, clipped row heights, narrow-column truncation, or unverified headline figures.
_Avoid_: post-check, linter, final script

**Verified Data Bundle**:
The compact package of cached query results, Cell Provenance metadata, Analytical Traps, audit disclosures, and user style preferences passed from the main investigation loop to the Report Designer.
_Avoid_: report prompt, raw context dump

**Evidence Report**:
A self-contained, offline, publication-grade HTML deliverable tailored to the reader and dataset—presenting conclusion-first narrative, baseline context, and custom charts whose headline figures are mechanically verified against query outputs and linked to Cell Provenance, with audit disclosures tucked into a collapsible appendix.
_Avoid_: dashboard, fixed template, audit log page

**Report Designer**:
An isolated specialist subagent responsible for planning visual tokens, layout, and charts and authoring an Evidence Report from verified query outputs without polluting the main investigation context.
_Avoid_: HTML generator, template engine

**Domain Playbook**:
An on-demand spreadsheet methodology—such as dirty-table audit, multi-workbook consolidation, reconciliation, formula workbook crafting, or report design—loaded dynamically only when the task calls for it.
_Avoid_: global prompt, static checklist, plugin script
