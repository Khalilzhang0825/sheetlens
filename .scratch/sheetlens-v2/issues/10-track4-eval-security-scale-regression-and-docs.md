# 10: Track 4 Multi-Workbook & Write-Transform Eval, Security/Scale Regression, HTML Smoke & v2 Release Docs (v2-M4)

**What to build:** Quantitatively prove SheetLens v2's vertical moat over bare Python / Codex agents across multi-workbook consolidation, formula-bearing `.xlsx` authoring, and custom offline HTML report generation; lock down production reliability with 100k-row performance and security escape regressions; feed failure trajectories back into Playbooks/Gates; and ship v2 release documentation and demo scripts.

**Blocked by:** 04, 06, 09

**Status:** resolved

- [x] Create **Track 4 — Enterprise Multi-Workbook & Spreadsheet Transform Suite (`eval/transform/`)**: 15–20 deterministic tasks covering multi-file consolidation with mismatched headers/hidden rows/subtotals, template copy-and-augment with live formula columns, complex-object safe rebuild, and 4-bucket cross-workbook reconciliation deliverables.
- [x] Build automated Track 4 scorers in `src/eval/` measuring 4 hard metrics (comparing bare `run_python` vs SheetLens v2):
  - **Formula Eval Zero-Error Rate** (`0` `#REF!`/`#DIV/0!`/`#VALUE!`/`#NAME?`/`#N/A`/`#NUM!`);
  - **Target Cell Value Exactness** against deterministic ground truth;
  - **`verify_xlsx` Layout Hygiene Pass Rate** (`0` row-height clipping / `####` / invalid formatting fails);
  - **Source Zero-Mutation Rate** (SHA-256 unchanged).
- [x] Add an **HTML Report Quality Smoke Suite** verifying 100% scale-aware ledger numeric fidelity (`data-query-ref` + `data-raw-value` including Chinese 万/亿 scaling), 0 external CDN/URLs, 0 SVG geometry/baseline errors, conclusion-first + baseline layer + collapsible `<details>` appendix presence, snapshot rollback, and surgical revision pass rate.
- [x] Add **Production Scale & Security Regression Suite**:
  - **100,000-row flat `.xlsx`/`.csv` memory & latency smoke test** verifying fast-path DuckDB loading stays well within worker memory bounds;
  - **Prompt Injection sandbox escape regression** verifying `transform_workbook` child subprocess cannot read host `env`, escape `deliverables/` (including symlink escape attempts), or access sibling session files;
  - **Hardened SSRF & Iframe XSS regression** verifying private/metadata `baseUrl` rejection (including HTTP 302 redirects to private IPs, `::ffff:127.0.0.1`, and Alibaba Cloud metadata `100.100.100.200`), strict `sandbox="allow-scripts"` (no `allow-same-origin`), `postMessage` origin `"null"` + `event.source` verification, and script-free Print PDF sanitization.
- [x] Run full regression (`npm run typecheck`, `npm test`, `.venv/bin/pytest`, v1 3-Arm read-only regression check, Track 4 live comparison), capture `FAILURE_ANALYSIS_V2.md`, refine Playbooks/Gates for top failure modes, and update `README.md` + `CHANGELOG.md` with the v2 Docker deployment & 3-minute Tri-Linked Live Canvas demo script.

## Comments

- **2026-12-01 (Verified & Closed on `feat/sheetlens-v2`)**:
  - Merged commit `09909ef` (`ticket/10-eval-security-scale-docs`) into `feat/sheetlens-v2`.
  - Delivered 16-task deterministic Track 4 suite (`eval/transform/generate_track4_fixtures.py`, `eval/transform/manifest.json`, `eval/transform/fixtures/`), 4-metric Track 4 scorer & runner (`src/eval/track4-scorer.ts`, `src/eval/track4-runner.ts`, `src/eval/track4-cli.ts`, `python/sheetlens_engine/eval_track4_inspect.py`), HTML quality smoke suite (`tests/ts/v2-html-smoke.test.ts`), 100k-row CSV/XLSX fast-path & prompt-injection sandbox escape regression (`tests/python/test_scale_and_security_regression.py`), SSRF/XSS/Track-4 regression (`tests/ts/v2-security-and-track4.test.ts`), upfront traversal rejection hardening in `transform_workbook.py`, `FAILURE_ANALYSIS_V2.md`, and updated `README.md` + `CHANGELOG.md`.
  - Verified on `feat/sheetlens-v2`: `npm run typecheck` PASS, `npm test` 22/22 files (118/118 tests PASS), `npm run web:build` PASS (389ms), `.venv/bin/pytest -q` 166 passed, 1 skipped; Track 4 SheetLens v2 achieved 100.0% across all 4 hard metrics vs bare `run_python` (75.0% / 31.3% / 62.5% / 75.0%).
