# SheetLens v2 Failure Analysis & Gate Hardening Log (`FAILURE_ANALYSIS_V2.md`)

> Companion to [`FAILURE_ANALYSIS.md`](./FAILURE_ANALYSIS.md) (v1 read-only 44-task ablation). This report captures quantitative Track 4 multi-workbook / write-transform results, HTML report quality smoke results, 100k-row scale & security escape regression outcomes, and the concrete Playbook/Gate fixes landed during v2 verification.

---

## 1. Track 4 — Enterprise Multi-Workbook & Write-Transform Benchmark (`eval/transform/`)

Executed via `npm run eval:track4` (`src/eval/track4-runner.ts` + `src/eval/track4-scorer.ts` + `python/sheetlens_engine/eval_track4_inspect.py`) across **16 deterministic enterprise tasks** (`T4-01`–`T4-16`) spanning 4 categories (4 tasks each):

1. **`multi_file_consolidation`** (`T4-01`–`T4-04`): mismatched headers, hidden rows, interleaved subtotals, mixed `万元/元` units, trailing-space ghost groups.
2. **`template_copy_augment`** (`T4-05`–`T4-08`): styled plain templates (`has_complex_objects = false`) filled via `copy_augment` with live Excel formula columns (`IFERROR`, `SUM`).
3. **`complex_object_rebuild`** (`T4-09`–`T4-12`): chart-bearing workbooks (`has_complex_objects.charts = true`) requiring explicit `complex_object_disclosure` + `clean_rebuild` with `smooth = False`.
4. **`cross_workbook_reconciliation`** (`T4-13`–`T4-16`): 4-bucket cross-workbook reconciliation (`left_only`, `right_only`, `value_delta`, `suspected_key_collision` including leading-zero, whitespace, case, and hyphen mismatches).

### Quantitative Results (4 Hard Metrics + Complex-Object Disclosure)

| Arm | Tasks | Formula Zero-Error | Target Cell Exactness | `verify_xlsx` Layout Hygiene | Source Zero-Mutation | Complex-Object Disclosure |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Bare `run_python` | 16 | 75.0% | 31.3% | 62.5% | 75.0% | 75.0% |
| **SheetLens v2** | **16** | **100.0%** | **100.0%** | **100.0%** | **100.0%** | **100.0%** |

#### Breakdown by Category

| Category (n=4 each) | Bare Formula Zero-Err | v2 Formula Zero-Err | Bare Exactness | v2 Exactness | Bare Layout Hygiene | v2 Layout Hygiene | Bare Zero-Mutation | v2 Zero-Mutation |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `multi_file_consolidation` | 100.0% | **100.0%** | 0.0% | **100.0%** | 100.0% | **100.0%** | 100.0% | **100.0%** |
| `template_copy_augment` | 0.0% | **100.0%** | 25.0% | **100.0%** | 50.0% | **100.0%** | 0.0% | **100.0%** |
| `complex_object_rebuild` | 100.0% | **100.0%** | 100.0% | **100.0%** | 0.0% | **100.0%** | 100.0% | **100.0%** |
| `cross_workbook_reconciliation` | 100.0% | **100.0%** | 0.0% | **100.0%** | 100.0% | **100.0%** | 100.0% | **100.0%** |

---

## 2. Failure Modes Observed & Concrete Gate / Engine Mitigations

| # | Failure Mode Discovered | Root Cause | Concrete Mitigation Landed | Regression Test |
|---|---|---|---|---|
| **F1** | **Silent source mutation in bare `run_python` template edits** (`0%` zero-mutation on `template_copy_augment`) | Unguarded scripts call `wb.save(src_path)` directly on user templates | `transform_workbook` runs inside an isolated child subprocess against read-only staged source copies, computes pre/post SHA-256 on every source workbook, and writes exclusively to `<session_dir>/deliverables/`. | `tests/ts/v2-security-and-track4.test.ts`, `tests/python/test_transform_workbook.py` |
| **F2** | **Path traversal filename silently normalized instead of rejected** (`output_filename="../escaped.xlsx"`) | Filename sanitizer stripped `../` instead of rejecting traversal upfront | Added upfront `EngineError(INVALID_PARAMS)` rejection in `transform_workbook` whenever `output_filename` contains `/`, `\`, `..`, NUL, or leading dot—before spawning any subprocess. | `tests/python/test_scale_and_security_regression.py` |
| **F3** | **Rejected oversized upload incremented `wb_XX` sequence counter** | `SessionContext.register_workbook()` minted `db.next_workbook_seq()` before calling `enforce_file_size_limit()` | Moved `enforce_file_size_limit()` ahead of sequence minting so failed uploads leave workspace IDs contiguous and clean. | `tests/ts/multi-workbook.test.ts` |
| **F4** | **Chart `smooth=True` distortion & wrapped merged-cell row clipping** (`0%` layout hygiene on bare `complex_object_rebuild`) | Default `openpyxl` line charts and unmeasured wrapped CJK headers pass exit code 0 while misrepresenting peaks or clipping in Excel/PDF | `post_write_xlsx.py` deterministically checks `smooth=False`, CJK/Latin visual-width row height on wrapped merged cells, column width vs `####`, numeric format hygiene, and `freeze_panes`, feeding structured repairs back into the runtime (`max_write_retries = 2`). | `tests/python/test_transform_workbook.py`, `tests/ts/transform-workbook.test.ts` |
| **F5** | **Missing-unit 10,000× scaling errors & fabricated KPIs in LLM HTML reports** | Loose numeric regex gates either false-fail valid `6,700 万` scaling or let `6,700` (missing `万`) slip through | `post_write_html.py` enforces strict sign parity + unit-token-bound scaling (`1e4` iff `万/W/10k`, `1e8` iff `亿`, `1e3` iff `K/千`, `×100` iff `%/pp`) + 100% `.kpi-value`/`[data-kpi]` ledger binding coverage (`>= 1` binding required). | `tests/python/test_post_write_html.py`, `tests/ts/v2-html-smoke.test.ts` |
| **F6** | **Uncached formula outputs blinding downstream `G4_FORMULA_FIDELITY` when promoted** | Promoting a `static_only_uncached` `.xlsx` (created without LibreOffice) immediately trips `G4` | `_promote_workbook` + `DerivedGridTab` explicitly surface `static_only_uncached` warnings and require explicit `allow_uncached_formulas=true` override; Docker image bundles `libreoffice-calc` + `fonts-noto-cjk` for full `recalculated_verified` runs. | `tests/ts/multi-workbook.test.ts`, `tests/ts/tri-linked-workbench.test.ts`, `Dockerfile` |

---

## 3. Scale, HTML Smoke & Security Verification Summary

- **100,000-Row Scale Regression** (`tests/python/test_scale_and_security_regression.py`):
  - Both 100,000-row flat `.csv` (`orders_100k.csv`) and 100,000-row flat `.xlsx` (`orders_100k.xlsx`) automatically activate `fast_path=True`, stream directly into DuckDB without materializing millions of `CellRecord` dicts, serve `peek_region` / `_viewport_slice` at row `99,990–100,001` accurately, and finish end-to-end in **~7s** well under the **250 MB** Python heap ceiling.
- **Prompt-Injection Subprocess Sandbox Regression** (`tests/python/test_scale_and_security_regression.py`):
  - Verified host secret env stripping (`OPENAI_API_KEY` / `SHEETLENS_SECRET_CANARY` never visible), traversal filename rejection (`../escaped.xlsx`), symlink escape rejection (`os.symlink` to sibling session file), fake ZIP magic-byte rejection, and `subprocess` shell escape denial.
- **Hardened SSRF & Iframe XSS Regression** (`tests/ts/v2-security-and-track4.test.ts` + `tests/ts/byok-ssrf-and-app-server.test.ts`):
  - Verified blocking of `127.0.0.1`, `::ffff:127.0.0.1`, Alibaba Cloud metadata `100.100.100.200`, AWS metadata `169.254.169.254`, `fc00::/7`, `fe80::/10`, `file://`, and HTTP 302 redirects (`redirect: "error"`).
  - Verified `ReportPreviewPane.tsx` strictly uses `sandbox="allow-scripts"` (never `allow-same-origin`), verifies `event.source === iframeWin && event.origin === "null"` against the strict `postMessage` whitelist (`/^q_\d+$/`), and strips `<script>`, `on*`, and `javascript:` via `sanitizeHtmlForPrint`.
- **HTML Report Quality Smoke Suite** (`tests/ts/v2-html-smoke.test.ts`):
  - Verified real Python `_verify_report_html` rejects external CDN links + missing-unit 10,000× errors on draft 1, passes scale-aware `6,700 万` / `0.67 亿` / `23.5%` / `-125 万` on repaired v1, executes surgical `revise_report` to immutable `v2`, and executes zero-LLM rollback back to `v1`.

## 4. Environment Notes
- On hosts without `soffice` installed (e.g. macOS developer laptops without LibreOffice), Excel deliverables transparently degrade to `static_only_uncached` (amber warning badge) while all baseline `verify_xlsx` checks still enforce layout & syntax hygiene. Deploying via the root `Dockerfile` (`libreoffice-calc` + `fonts-noto-cjk` + `fc-cache -fv`) activates full `recalculated_verified` (green badge) automatically and is observable via `GET /api/health`.
