# Embed @earendil-works/pi-agent-core (TS) with a Persistent Python 3.12 Sheet Worker

Status: accepted

We embed `@earendil-works/pi-agent-core` + `@earendil-works/pi-ai` in TypeScript as a standalone autonomous Agent runtime (powering a CLI 3-Arm eval runner and a lightweight read-only evidence viewport Web UI) while delegating `.xlsx`/`.csv` structural inspection, normalization, analytical queries, and Annotated Copy generation to a session-scoped persistent Python 3.12 worker (`uv`-managed) communicating over stdio NDJSON.

## Considered Options

- **TypeScript `@earendil-works/pi-agent-core` + persistent Python 3.12 worker (chosen)**: Uses the active Pi package scope (replacing deprecated `@mariozechner/*`), isolates from macOS EOL Python 3.9.6 so modern `duckdb`/`pandas` wheels work cleanly, keeps parsed workbook state warm in a per-session `.duckdb` file to prevent lock contention and repeated 50k-row reloads, and enables fair 3-Arm ablation against bare-Pi `run_python`.
- **Per-call ephemeral Python subprocess**: Drops in-memory DuckDB state between turns and repeatedly re-parses large `.xlsx` files, hurting latency and complicating multi-turn investigation.
- **Pi CLI extension only / Pure TypeScript stack**: Either traps the product inside a terminal REPL or gives up Python's mature spreadsheet/DuckDB ecosystem and clean bare-Python baseline parity.

## Consequences

- Requires Node.js and `uv`-managed Python `>= 3.11` (3.12 recommended); avoids LibreOffice and Playwright by forbidding destructive in-place formula edits and rendering HTML Evidence Reports deterministically from cached `query_id` handles.
- **Hybrid OOXML reading** (never hand-rolling a full XML value parser): cached values and Excel dates are read via `python-calamine` (or `openpyxl read_only=True, data_only=True`), while streaming XML `iterparse` scans `sheet*.xml` sparsely for merged ranges, hidden rows/cols, autoFilter, ZIP charts/pivots/VBA, and `<f>` formula nodes (`has_f` + `v_elem is None` → `UNCACHED_FORMULA` `HARD_BLOCK`; `t="e"` → `FORMULA_ERROR` `HARD_BLOCK`; `t="str"` with `<v></v>` → valid empty string).
- **Hardened Python Worker protocol**: at startup the worker redirects `sys.stdout` to `sys.stderr` and writes NDJSON frames exclusively to `os.dup(1)`; DuckDB enforces `memory_limit='1GB'` and a 15s query timeout (`interrupt()`), and the TS Runtime auto-restarts crashed workers and re-attaches the per-session `.duckdb` file.
- **TS Runtime as single source of truth (`SessionLedger`)**: TS owns `normalizedTables`, `executedQueries` (cached `query_id`), `clarifications`, and `gateOverrides`; Python remains a stateless-per-request executor over the session's DuckDB/file cache.
- **Unified HITL (`ClarificationHandler`)**: CLI (`readline`), Web (`ClarificationDeferred` with `AbortSignal`/timeout + `POST /api/sessions/:id/clarify`), and Eval (enforces `>= 1` explore call first, logs `default_assumption`, returns immediately) share one injected interface; `beforeToolCall` blocks sibling tool calls queued behind a pending clarification in the same turn.
- **M4 scope valve**: Web UI is strictly a thin read-only evidence viewer (trace + highlighted HTML table / embedded HTML Evidence Report); if M3 ablation tuning runs long, M4 cleanly degrades to CLI-generated offline HTML Evidence Report with interactive trace replay so frontend work never blocks v1 release.
