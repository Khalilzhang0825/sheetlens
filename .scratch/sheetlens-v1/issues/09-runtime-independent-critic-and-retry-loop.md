# 09: Runtime-Native Independent Critic (`--verify`) & Bounded Retry Loop

**What to build:** Add high-stakes quality assurance via the optional `--verify` mode, where the TypeScript Runtime spawns a fresh, zero-prior **Independent Critic** Pi sub-loop to independently attack the Analyst's claims against executed SQL and source workbook primitives—retrying the main Analyst at most once on `FAIL` and mechanically disclosing `CRITIC_UNRESOLVED_CONFLICT` if a discrepancy remains.

**Blocked by:** 03: TS Pi 1.7.0 Runtime Spine, Worker Supervisor, `SessionLedger`, 7 Typed Tools & `ClarificationHandler`; 06: Read-Only `query_canonical`, Persistent `query_id` Cache, 3-Tier Cell Provenance & Query Traps

**Status:** ready-for-agent

- [ ] When `--verify` is enabled, after the main Analyst loop settles, TS Runtime mechanically builds a compact `VerificationPacket` containing the Analyst's answer text (including `[q_01]` citation handles), active `SessionLedger` query records (`query_id -> { sql, columns, preview_rows, provenance, traps }`), and active gate/override disclosures.
- [ ] Runtime spawns a fresh, zero-prior Pi `Agent` instance granted strictly read-only primitives (`inspect_workbook`, `search_workbook`, `peek_region`, read-only `query_canonical`) with a hard `max_steps = 5` cap enforced via `finishTurn`.
- [ ] Critic is required to output a strictly validated JSON Verdict: `{ status: "PASS" | "WARN" | "FAIL", findings: [{ kind: "claim_sql_mismatch" | "unexecuted_caliber" | "sample_overlap" | "derived_or_window_bias", severity, detail, evidence_query_id? }] }`; malformed verdicts are handled safely without crashing the session.
- [ ] State transitions enforce bounded retries: `PASS` or `WARN` attaches directly to `SessionLedger.criticVerdicts` and the mechanical Audit Trailer; `FAIL` returns structured findings to the main Analyst for **at most 1 retry (`max_critic_retries = 1`)** followed by one Critic re-check; if the re-check still returns `FAIL`, execution halts and Runtime mechanically appends a `CRITIC_UNRESOLVED_CONFLICT` disclosure block (and when an HTML report is finalized under `--verify`, Critic verdict state is reflected in the final audit disclosure).
- [ ] Vitest Seam 1 end-to-end tests (scripted `streamFn` + real Python worker & DuckDB) prove all three paths: direct `PASS`/`WARN`, `FAIL -> main retry fixes -> PASS`, and `FAIL -> main retry still wrong -> FAIL -> CRITIC_UNRESOLVED_CONFLICT` with zero infinite loops.
