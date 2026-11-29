# 14: Lightweight Read-Only Web Evidence Viewport (SSE Trace, Provenance Highlighting, Downloads) & `README.md`

**What to build:** Deliver a lightweight, zero-heavy-dependency local Web Evidence Viewport for live interactive demos—streaming real-time autonomous investigation steps, handling interactive clarifications, highlighting cited source rows vs excluded **Summary Rows** in a read-only table, and providing one-click deliverable downloads—together with the open-source `README.md` and demo walkthrough.

**Blocked by:** 10: Interactive Local CLI, `package.json` Scripts & Full 7-Primitive E2E Seam Verification

**Status:** ready-for-agent

- [ ] Local Node `http` + SSE server (zero heavy frontend build or framework bloat) exposes session upload (`POST /api/sessions`), live SSE streaming of Pi `AgentEvent` updates (`turn_start`, `message_update`, `tool_execution_start/end`, `turn_end`, `agent_end`), interactive clarification resolution (`POST /api/sessions/:id/clarify` wired to `ClarificationDeferred` with `AbortSignal`/timeout), paginated read-only sheet data (`GET /api/sessions/:id/sheet-window` backed by internal `_viewport_slice`), and deliverable download/preview endpoints.
- [ ] Thin single-page read-only Web UI supports drag-and-drop `.xlsx`/`.csv` upload, `--verify` toggle, live autonomous investigation timeline and **Verification Gate** / **Independent Critic** cards, interactive clarification modal that unblocks the backend cleanly, clickable citation badges that scroll to and highlight participating `row_ranges` vs excluded **Summary Rows** in the read-only table viewport, and one-click download/preview of Clean CSV/XLSX, **Annotated Copy**, and HTML **Evidence Report**.
- [ ] Honors the M4 schedule valve cleanly: CLI also supports embedding session trace replay into the offline HTML **Evidence Report** if a standalone portable demo artifact is needed without running the local server.
- [ ] Automated HTTP/SSE integration tests verify session upload, SSE event delivery, interactive clarification pause/resume via `POST /api/sessions/:id/clarify`, `/sheet-window` pagination with summary-row flags, and deliverable download routes.
- [ ] Root `README.md` documents SheetLens positioning, architecture overview, quickstart (CLI + Web Viewport + `--verify`), 3-Arm Ablation reproduction steps, and a 2-minute interview demo script.
