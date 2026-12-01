# 07: App-Server Hardened BYOK (Custom Models + SSRF Defense) & Early Minimal React Shell for M2 Live Preview (v2-M2)

**What to build:** Bring the App-Server BYOK upgrade and a minimal Vite + React 19 + Tailwind three-pane shell with strictly sandboxed Report Preview forward into **v2-M2** (running in parallel with Tickets 05–06) so Report Designer typography, inline SVG charts, `postMessage` provenance jumps, and surgical revisions are validated live in a real browser from day one—while enforcing production BYOK, SSRF, and iframe security invariants.

**Blocked by:** 01

**Status:** resolved

- [x] Build `src/runtime/provider-resolver.ts` decoupling BYOK from v1's static `builtinModels()` whitelist:
  - Support arbitrary user-entered `modelId`s and provider dialect adapters across `openai | anthropic | deepseek | google | openrouter | custom` (handling DeepSeek Reasoner tool/reasoning fields, Anthropic thinking params, OpenAI-compatible proxies like Bailian/Ark/SiliconFlow);
  - Never mutate `process.env`, log client API keys, or write client keys to disk; support optional dedicated Report Designer model override.
- [x] Enforce **hardened SSRF defense** on all user-supplied `baseUrl`s via a shared Node 22 `undici` `Agent` custom `connect.lookup` hook wired into BOTH `POST /api/providers/test` and `@earendil-works/pi-ai` live completions:
  - Enforce `http:` / `https:` schemes only and disable automatic redirect following (`redirect: "error"`);
  - Perform single connect-time `dns.lookup(host, { all: true })` (preventing DNS rebinding TOCTOU), unwrap IPv6-mapped IPv4 (`::ffff:0:0/96`), and block all restricted CIDRs (`0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` including Alibaba metadata `100.100.100.200`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `::/128`, `::1/128`, `fc00::/7`, `fe80::/10`) before binding socket (preserving `Host`/TLS SNI), unless `SHEETLENS_ALLOW_PRIVATE_BASE_URL=true`.
- [x] Upgrade `src/web/` App-Server **M2 core routes** (strictly scoped to Ticket 01 prerequisites; M3 routes live in Tickets 08–09):
  - `POST /api/providers/test`, `POST /api/sessions`, `POST /api/sessions/:id/workbooks` (multi-file upload with configurable 30 MB size limit + basic rate/concurrency guard), `POST /api/sessions/:id/workbooks/promote` (guarding `static_only_uncached`), `POST /api/sessions/:id/chat`, `POST /api/sessions/:id/clarify`, `GET /api/sessions/:id/artifacts/*`, `GET /api/health` (reporting LibreOffice / CJK fonts / Playwright tier status);
  - Optional `SHEETLENS_ACCESS_TOKEN` gate + TTL workspace cleanup + static serving of `web/dist/`. *(Voice/STT proxy is explicitly deferred to v2.1.)*
- [x] Scaffold `web/` (Vite + React 19 + TypeScript + Tailwind CSS + root npm scripts `web:dev`, `web:build`, `web`) with the **early minimal three-pane shell**: thread sidebar, multi-file upload, SSE chat stream + inline Outline/Clarification cards, and strictly isolated Report Preview iframe (`sandbox="allow-scripts"`, **never `allow-same-origin`**) whose parent `postMessage` listener verifies BOTH `event.source === iframeRef.current?.contentWindow` AND `event.origin === "null"` against a strict message whitelist (`sheetlens:jump_query`, `sheetlens:export_chart_png`) plus script-free Print PDF helper.
- [x] Add `vitest` API security & integration tests verifying BYOK zero-leakage, arbitrary custom `modelId` construction, hardened SSRF blocking (including 302 redirects, `::ffff:127.0.0.1`, `100.100.100.200`, and explicit opt-in override), upload size limits, access-token protection, and `web:build` green compilation.

## Comments

- **2026-12-01 (Verified & Closed on `feat/sheetlens-v2`)**:
  - Merged commit `ece7e0c` (`ticket/07-app-server-byok-ssrf-and-shell`) into `feat/sheetlens-v2`.
  - Delivered `src/runtime/ssrf-guard.ts`, `src/runtime/provider-resolver.ts`, `src/web/health.ts`, upgraded M2 `src/web/server.ts` & `src/web/session-manager.ts`, scaffolded React 19 / Vite / Tailwind v4 shell under `web/` with strict `sandbox="allow-scripts"` report preview + `sanitizeHtmlForPrint`, and 12 security/integration tests in `tests/ts/byok-ssrf-and-app-server.test.ts`.
  - Verified on `feat/sheetlens-v2`: `npm run typecheck` PASS, `npm test` 16/16 files (86/86 tests PASS), `npm run web:build` PASS (509ms), `.venv/bin/pytest -q` 143 passed, 1 skipped.
