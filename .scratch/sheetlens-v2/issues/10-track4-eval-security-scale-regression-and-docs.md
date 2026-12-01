# 10: Track 4 Multi-Workbook & Write-Transform Eval, Security/Scale Regression, HTML Smoke & v2 Release Docs (v2-M4)

**What to build:** Quantitatively prove SheetLens v2's vertical moat over bare Python / Codex agents across multi-workbook consolidation, formula-bearing `.xlsx` authoring, and custom offline HTML report generation; lock down production reliability with 100k-row performance and security escape regressions; feed failure trajectories back into Playbooks/Gates; and ship v2 release documentation and demo scripts.

**Blocked by:** 04, 06, 09

**Status:** ready-for-agent

- [ ] Create **Track 4 — Enterprise Multi-Workbook & Spreadsheet Transform Suite (`eval/transform/`)**: 15–20 deterministic tasks covering multi-file consolidation with mismatched headers/hidden rows/subtotals, template copy-and-augment with live formula columns, complex-object safe rebuild, and 4-bucket cross-workbook reconciliation deliverables.
- [ ] Build automated Track 4 scorers in `src/eval/` measuring 4 hard metrics (comparing bare `run_python` vs SheetLens v2):
  - **Formula Eval Zero-Error Rate** (`0` `#REF!`/`#DIV/0!`/`#VALUE!`/`#NAME?`/`#N/A`/`#NUM!`);
  - **Target Cell Value Exactness** against deterministic ground truth;
  - **`verify_xlsx` Layout Hygiene Pass Rate** (`0` row-height clipping / `####` / invalid formatting fails);
  - **Source Zero-Mutation Rate** (SHA-256 unchanged).
- [ ] Add an **HTML Report Quality Smoke Suite** verifying 100% scale-aware ledger numeric fidelity (`data-query-ref` + `data-raw-value` including Chinese 万/亿 scaling), 0 external CDN/URLs, 0 SVG geometry/baseline errors, conclusion-first + baseline layer + collapsible `<details>` appendix presence, snapshot rollback, and surgical revision pass rate.
- [ ] Add **Production Scale & Security Regression Suite**:
  - **100,000-row flat `.xlsx`/`.csv` memory & latency smoke test** verifying fast-path DuckDB loading stays well within worker memory bounds;
  - **Prompt Injection sandbox escape regression** verifying `transform_workbook` child subprocess cannot read host `env`, escape `deliverables/` (including symlink escape attempts), or access sibling session files;
  - **Hardened SSRF & Iframe XSS regression** verifying private/metadata `baseUrl` rejection (including HTTP 302 redirects to private IPs, `::ffff:127.0.0.1`, and Alibaba Cloud metadata `100.100.100.200`), strict `sandbox="allow-scripts"` (no `allow-same-origin`), `postMessage` origin `"null"` + `event.source` verification, and script-free Print PDF sanitization.
- [ ] Run full regression (`npm run typecheck`, `npm test`, `.venv/bin/pytest`, v1 3-Arm read-only regression check, Track 4 live comparison), capture `FAILURE_ANALYSIS_V2.md`, refine Playbooks/Gates for top failure modes, and update `README.md` + `CHANGELOG.md` with the v2 Docker deployment & 3-minute Tri-Linked Live Canvas demo script.
