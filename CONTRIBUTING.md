# Contributing to SheetLens

Thank you for your interest in contributing to **SheetLens**!

## Development Setup

```bash
# 1. Install Node.js (>= 22) dependencies for runtime + React workbench
npm install
npm --prefix web install

# 2. Install Python 3.12 engine dependencies via uv
uv sync

# 3. Copy example environment config (optional — you can also configure BYOK in the UI)
cp .env.example .env

# 4. Build the React workbench & start the local server
npm run web:build
npm run web
# Open http://127.0.0.1:3456
```

## Verification Checklist Before Opening a PR

All pull requests must pass the full TypeScript + Python verification suite:

```bash
npm run web:build
npm run typecheck
npm test
.venv/bin/pytest -q
```

If your change touches multi-workbook transforms, write gates, or security boundaries, also run:

```bash
npm run eval:track4
```

## Core Architectural Invariants (Do Not Break)

1. **Zero In-Place Source Mutation**: Uploaded workbooks are strictly read-only.
2. **Protocol-Enforced Guardrails**: Keep deterministic gates (`G1`–`G5`), SQL AST checks, Excel Post-Write Gates, and scale-aware HTML verification enforced in code rather than prompt-only reminders.
3. **Strict Report Isolation**: Never add `allow-same-origin` to the report preview `<iframe>` sandbox.
4. **Zero Secret Persistence**: Never log or persist BYOK `apiKey` values on the server.
5. **v1 Backward Compatibility**: Keep existing v1 single-workbook CLI, API, and eval contracts green.
