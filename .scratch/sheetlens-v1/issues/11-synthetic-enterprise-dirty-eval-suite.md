# 11: Synthetic 10-Workbook Enterprise Dirty Eval Suite & Ground-Truth Rubric

**What to build:** Create a 100% offline, deterministic generator and benchmark dataset of 10 anonymized, realistic Chinese enterprise dirty spreadsheets covering real-world finance, sales, and operations pitfalls—complete with open-ended investigative prompts, machine-gradable ground-truth answers, expected **Cell Provenance** coordinates, and **Ambiguity Point** rubrics for reproducible ablation evaluation.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Deterministic Python fixture generator produces 10 fictional, anonymized `.xlsx` enterprise workbooks (finance P&L, multi-region sales, store KPI, inventory/cost, multi-month rollups) exercising all five **Verification Gates** and layered **Analytical Traps**: multi-row title banners & multi-level merged headers, multi-table sheets, hierarchical `group`/`total` **Summary Rows** (including deliberate **Reconciliation Mismatch** tampering and a summary-free control sheet), hidden/AutoFilter rows, `#VALUE!`/`#DIV/0!` and uncached `<f>` formulas alongside valid empty-string formulas, mixed units (`"15.2万"` + raw numbers) vs large-magnitude clean columns, long order/store IDs, ghost groups (trailing spaces/full-width/case), time-series gaps, incomplete trailing periods, small-base percentages, and a workbook with embedded charts/pivot metadata.
- [ ] Structured ground-truth manifest defines realistic investigative tasks across `Clean`, `Messy`, and `Open-Ended` buckets (including dedicated **Ambiguity Point** detection tasks), specifying exact/tolerance expected values, expected source cell/row provenance coordinates, expected hazards/traps to disclose, and unambiguous scoring rubrics.
- [ ] Verification test confirms the generator runs cleanly offline, produces valid `.xlsx` files deterministically, and matches every manifest entry's expected sheets, anomalies, and rubric fields.
