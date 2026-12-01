# Non-Destructive Investigation and Safe Multi-Format Deliverables

Status: superseded by ADR-0004 and ADR-0005

SheetLens never mutates original source data cells or existing formulas in place; v1 focuses on autonomous messy-workbook investigation, canonicalized analysis with Cell Provenance, and three safe copy-on-write deliverables: clean CSV/XLSX Canonical Tables, a B-lite Annotated Copy (with automatic chart/pivot/macro detection fallback), and a deterministic single-file HTML Evidence Report.

## Considered Options

- **Non-destructive analysis + safe deliverables (clean table, B-lite Annotated Copy, data-driven HTML Evidence Report) (chosen)**: Protects original workbooks without needing LibreOffice recalculation or Playwright visual verification, delivers executive-ready offline HTML reports whose numbers and honest inline SVG charts are mechanically bound to verified query outputs and Cell Provenance, and aligns with read-only public benchmarks (`MiMoTable`, `RealHiTBench`).
- **LLM-freehand HTML/CSS + Word/PPT generation (like a report-making Skill)**: High visual-bug risk requiring browser/Playwright verification loops, stretches the 2–4 week v1 window, and shifts positioning away from core Agent Harness engineering toward document design.
- **Full in-place Excel editing / formula write-back**: High formatting-preservation complexity, requires LibreOffice formula recalculation, and overlaps prior OOXML template-filling portfolio work.

## Consequences

- Before generating an Annotated Copy via `openpyxl`, the engine inspects the source `.xlsx` ZIP archive for `xl/charts/`, `xl/pivotTables/`, or `vbaProject.bin`; if present, it explicitly discloses the risk and falls back to writing a standalone Audit & Canonical workbook so source charts/macros are never silently stripped.
- HTML Evidence Reports enforce strict **handle-based data binding** (`query_id` minted by `query_canonical`): KPI cards, tables, inline SVG charts (strictly Bar and Line only—no Pie charts; `<= 3` categories use horizontal share bars), and narrative template slots (`{{q_01[0].col}}`) are rendered mechanically from cached DuckDB results as clickable provenance badges, forbidding LLM-supplied raw numeric arrays; the Audit & Disclosures section is mechanically rendered from `SessionLedger` with zero LLM input.
- HTML Evidence Reports remain strictly offline (zero external CDN or fonts) and enforce deterministic chart honesty rules (bar axes start at zero, colorblind-safe palette, dashed incomplete trailing periods).
- `.docx` and PPT slide generation remain explicitly out of scope for v1.
