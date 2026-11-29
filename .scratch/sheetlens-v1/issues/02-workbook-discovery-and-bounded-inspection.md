# 02: Workbook Discovery & Bounded Inspection (`inspect_workbook`, `search_workbook`, `peek_region` & `_viewport_slice`)

**What to build:** Give analysts and the autonomous Agent safe, token-bounded visibility into unfamiliar multi-sheet `.xlsx` and `.csv` workbooks before any computation begins. This slice delivers `inspect_workbook` to build a compact multi-region **Sheet Map**, `search_workbook` for cross-sheet substring/regex search across values, formulas, and comments, `peek_region` for bounded cell-level inspection capped at 40 rows with immediate hazard counts, and an internal non-LLM `_viewport_slice` worker RPC that paginates source rows and **Summary Row** flags for the future read-only Web Evidence Viewport.

**Blocked by:** 01: Python Engine Spine, Frozen 7-Tool Contracts, Hardened NDJSON/DuckDB Worker & Hybrid OOXML/CSV Reader

**Status:** ready-for-agent

- [ ] `inspect_workbook` (optional `sheets` filter) returns workbook format (`.xlsx`/`.csv`), `has_complex_objects` (`charts`, `pivot_tables`, `vba`), per-sheet dimensions, detected **Table Region** candidates (`region_id`, bounding range, candidate `header_rows`, candidate **Summary Rows** tagged `group` vs `total`, footnote rows), hidden row/column counts, formula error and uncached formula counts, and comment count.
- [ ] Multi-table worksheets (side-by-side and vertically stacked **Table Regions** separated by blank rows/columns or title banners) are segmented into distinct `region_id` candidates without merging unrelated tables or swallowing trailing footnotes.
- [ ] `search_workbook` supports `substring` and `regex` modes across `values`, `formulas`, `comments`, or `all`, optional `sheets` filtering, and `limit` (default `30`, hard cap `100`), returning `total_matches`, `truncated`, and match records (`sheet`, `cell`, `match_in`, `value`, optional `formula`, `region_id`, compact `row_preview`).
- [ ] `peek_region` enforces `max_rows` (default `25`, hard cap `40`) and `include_hidden` (default `true`), returning a bounded cell grid (`coord`, `value`, `data_type`, `formula`, `number_format`, `merge_anchor`, `is_hidden_row`, `is_hidden_col`, `comment`, `hazard_tag`) plus lightweight inline region hazard counts (`hidden_rows`, `formula_errors`, `uncached_formulas`).
- [ ] Internal worker RPC `_viewport_slice(sheet, start_row, end_row)` (not registered as an LLM-callable primitive) returns paginated read-only cell rows along with detected **Summary Row** tags and hidden-row indicators for UI provenance highlighting.
- [ ] `pytest` tests through `handle_request` verify multi-region **Sheet Maps**, regex/comment/formula search truncation, 40-row `peek_region` hard capping with hazard counts, `.csv` discovery, and `_viewport_slice` pagination against real dirty workbooks.
