# Single-Container React/Vite + TS App-Server Workbench with Stateless BYOK and Tri-Linked Canvas

Status: accepted

SheetLens v2 upgrades its local vanilla-HTML viewport into a deployable, production-grade Web workbench built with **Vite + React 19 + Tailwind CSS** served as static assets by the existing TypeScript App-Server (single Docker container bundling Node 22+, Python 3.12 `uv`, LibreOffice Headless, and CJK fonts), delivering a **Tri-Linked Live Canvas** (Source Grid ↔ Derived Formula Grid ↔ Interactive Report) with a hardened zero-login **BYOK** credential model.

## Considered Options

- **Vite + React 19 + Tailwind SPA served by existing TS App-Server + Stateless BYOK + Tri-Linked Canvas (chosen)**: Delivers the core visual spreadsheet moat that terminal coding agents (Codex / Claude Code) cannot replicate—grid click/drag-to-chat selection, live Derived Workbook formula preview, click-from-report source highlighting, and saved Table Recipe replay—in one deployable container without SaaS account/billing bloat.
- **Next.js + PostgreSQL + OAuth + server-side KMS key vault**: Appropriate for multi-tenant commercial SaaS later, but doubles operational complexity and delays core spreadsheet differentiation in v2.0.
- **Desktop-only Electron/Tauri wrapper**: Blocks instant browser access and zero-install team intranet deployment for non-technical business analysts.
- **Shipping v2-M2 headless before starting the React frontend**: Rejected because Report Designer visual quality, `postMessage` provenance linkage, and surgical multi-turn edits must be verified live in a real browser during M2.

## Consequences

- **Stateless BYOK with arbitrary custom models & SSRF defense**:
  - Provider resolution decouples from v1's static `builtinModels()` whitelist to support arbitrary user-entered `modelId`s and provider dialect adapters across OpenAI, Anthropic, DeepSeek (including Reasoner tool/reasoning semantics), Google Gemini, OpenRouter, and Custom OpenAI-Compatible endpoints (e.g., Bailian/Qwen, Ark, SiliconFlow, enterprise proxies).
  - Client-supplied API keys live in browser `sessionStorage` (tab-only default option) or `localStorage` with one-click Clear Key, pass per-request over HTTPS headers/body, and are never logged, persisted to shared disk, or shared across sessions. Self-hosted teams may configure server `.env` defaults plus an optional `SHEETLENS_ACCESS_TOKEN` gate.
  - All outbound requests to user-supplied `baseUrl`s (both `/api/providers/test` and `@earendil-works/pi-ai` live completions) enforce **hardened SSRF protection** via a shared `undici` `Agent` custom `connect.lookup` hook: only `http:`/`https:` schemes are allowed, redirects are rejected (`redirect: "error"`), and every resolved A/AAAA address (unwrapping IPv6-mapped IPv4 `::ffff:0:0/96`) is validated at connect time against full restricted CIDRs (`0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` including Alibaba Cloud metadata `100.100.100.200`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `::/128`, `::1/128`, `fc00::/7`, `fe80::/10`) before binding the socket (preventing DNS rebinding), unless an intranet administrator explicitly opts in via `SHEETLENS_ALLOW_PRIVATE_BASE_URL=true`.
- **Tri-Linked Live Canvas (the vertical moat over Codex)**:
  - **Source Grid → Chat**: Clicking/selecting rows or flagged anomaly cells directly in the right-hand Source Sheet grid inserts exact context into the composer (replacing cumbersome manual `@wb_01/sheet!A1:F20` range syntax, while keeping lightweight `@file` / `@sheet` autocomplete).
  - **Derived Workbook Grid & Formula Inspector**: Right pane previews generated **Derived Workbooks** directly as an interactive grid alongside business-level **Workbook Diff** and 4-bucket **Reconciliation Summary**; clicking any formula cell displays its Excel formula alongside LibreOffice's recalculated value and recalculation badge (`recalculated_verified` vs `static_only_uncached`).
  - **Report → Source Grid**: Clicking `[q_01]` badges or chart elements inside the strictly sandboxed (`sandbox="allow-scripts"`, no `allow-same-origin`) Report Preview iframe jumps directly to highlighted participating rows and excluded summary/hidden rows in the Source Grid, with one-click SVG-to-PNG copy/download and `.zip` deliverable bundling.
- **Single-container packaging with CJK font fidelity**: Root `Dockerfile` bundles Node 22+, Python 3.12 (`uv`), built `web/dist`, `libreoffice-calc` headless (`soffice`), and **`fonts-noto-cjk`** so LibreOffice accurately calculates Chinese column widths, wrapped row heights, and formula caches.
- **Explicit v2.0 scope discipline**: Minimal React three-pane shell + Report Preview iframe starts alongside **v2-M2** for live visual iteration. Dual-mode Voice Input (`/api/stt/transcribe` + Web Speech API) and interactive CLI REPL subcommands are explicitly deferred to v2.1 to concentrate v2.0 engineering on security hardening and the vertical spreadsheet moat.
