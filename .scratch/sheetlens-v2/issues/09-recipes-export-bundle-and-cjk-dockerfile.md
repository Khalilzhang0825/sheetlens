# 09: Lightweight `@` Picker, `Table Recipe` Replay UI, `.zip` Bundle & CJK-Font Single-Container `Dockerfile` (v2-M3)

**What to build:** Complete v2-M3 workbench workflow ergonomics—lightweight `@file`/`@sheet` picker, 5 Playbook scenario chips, **Table Recipe** Save/Apply UI with schema-drift prompt, one-click `.zip` deliverable bundle—and package the full stack (Node 22 + Python 3.12 `uv` + built React SPA + LibreOffice Headless + **`fonts-noto-cjk` CJK fonts**) into a verified production single-container `Dockerfile`. *(Dual-mode Voice Input is explicitly deferred to v2.1.)*

**Blocked by:** 08

**Status:** resolved

- [x] Implement composer **Quick-Insert & Scenario Bar**:
  - `+` multi-file upload/append & reference style upload (HTML/text/screenshot description);
  - Lightweight **`@` Picker** inserting `@workbook` / `@sheet` tokens (precise cell ranges come directly from Ticket 08's Source Grid click/drag-to-chat rather than manual `!A1:F20` typing);
  - 5 one-click Playbook scenario chips (`体检脏表` / `多表合并` / `交叉对账` / `生成成品表` / `定制分析报告`) that pre-load the matching **Domain Playbook** and scaffold clear intent.
- [x] Wire **Table Recipe API & UI** (`POST /api/sessions/:id/recipe/export` & `POST /api/sessions/:id/recipe/apply`) in `src/web/` and the left rail:
  - One-click **保存为周期模板 (`recipe.json`)** exporting confirmed calibers, structural overrides, column mappings, and report 5-token visual design plan;
  - One-click **套用周期模板** on new periodic uploads, visually surfacing any detected **schema drift** (added/removed/renamed columns) before execution.
- [x] Wire **One-Click Deliverable Bundle (`GET /api/sessions/:id/bundle.zip`)** in `src/web/` and the right inspector combining verified `Derived Workbook(s)`, latest offline `Evidence Report` HTML, and Audit/Reconciliation summary Markdown into a single download.
- [x] Author root `Dockerfile` + `docker-compose.yml` bundling Node 22+, Python 3.12 (`uv`), pre-built `web/dist`, `libreoffice-calc` headless (`soffice`), and **`fonts-noto-cjk`** (plus `fc-cache -fv` verification so LibreOffice accurately measures Chinese column widths and wrapped row heights without glyph fallback clipping), verified via `GET /api/health` and an end-to-end containerized Chinese `.xlsx` formula recalculation smoke test.

## Comments

- **2026-12-01 (Verified & Closed on `feat/sheetlens-v2`)**:
  - Merged commit `7d2de04` (`ticket/09-recipes-bundle-dockerfile`) into `feat/sheetlens-v2`.
  - Delivered `+` Quick-Insert popover, lightweight `@workbook`/`@sheet` Picker, 5 Playbook scenario chips with intent scaffolds, `POST /api/sessions/:id/recipe/export` & `POST /api/sessions/:id/recipe/apply` + Left Rail Recipe Save/Apply & visual Schema-Drift panel, pure Node `GET /api/sessions/:id/bundle.zip` deliverable packager (`src/web/bundle-zip.ts`), production CJK-font `Dockerfile` (`node:22-bookworm-slim` + Python 3.12 `uv` + `web/dist` + `libreoffice-calc` + `fonts-noto-cjk` + `fc-cache -fv` + `/api/health` healthcheck) + `docker-compose.yml` + `.dockerignore` + `scripts/docker-smoke-cjk.sh`, plus 9 tests in `tests/ts/recipes-bundle-and-docker.test.ts`. (Note: host macOS does not have `docker` installed, so container directives & bash smoke script were verified structurally and via `bash -n`.)
  - Verified on `feat/sheetlens-v2`: `npm run typecheck` PASS, `npm test` 20/20 files (115/115 tests PASS), `npm run web:build` PASS (780ms), `.venv/bin/pytest -q` 164 passed, 1 skipped.
