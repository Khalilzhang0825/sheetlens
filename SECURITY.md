# Security Policy

SheetLens v2 is designed for safe public BYOK (Bring Your Own Key) deployment and sensitive enterprise spreadsheet analysis.

## Built-In Security Boundaries

1. **Stateless Zero-Storage BYOK**:
   - User-provided API keys (`apiKey`, `reportApiKey`) stay in the browser (`sessionStorage` by default for shared computers, optional `localStorage`).
   - Keys are forwarded per request to the user's chosen LLM provider and are **never written to disk, DuckDB, session logs, rollout JSONL, or error messages** (all error paths pass through secret redaction).
   - Users can wipe all browser-stored keys in one click (**Clear All Keys** in Settings).
2. **Connect-Time SSRF Defense**:
   - Custom `baseUrl` endpoints are validated at connect time (DNS resolution + IP range checks + redirect re-validation) to block `localhost`, RFC1918 private subnets, link-local addresses, and cloud metadata endpoints (`169.254.169.254`).
   - Controlled by `SHEETLENS_ALLOW_PRIVATE_BASE_URL=false` (default in Docker production).
3. **Strict Report Preview Sandboxing**:
   - Offline HTML Evidence Reports render inside `<iframe sandbox="allow-scripts">` **without** `allow-same-origin`, preventing report scripts from reading `sessionStorage`, `localStorage`, cookies, or parent DOM state.
   - `postMessage` clicks from reports verify exact `event.source === iframe.contentWindow` and strict message schemas.
4. **Source Workbook Immutability & Isolated Write Sandbox**:
   - Uploaded workbooks are never modified in place (SHA-256 verified).
   - `transform_workbook` executes inside a short-lived isolated child subprocess with read-only mounts, traversal/symlink rejection, and strict output filename validation.
5. **Optional Shared Access Gate & Rate Limiting**:
   - Set `SHEETLENS_ACCESS_TOKEN` to require bearer authentication on all `/api/*` routes (except `/api/health`).
   - Upload size limits (`SHEETLENS_MAX_UPLOAD_MB`, default 30 MB) and per-IP concurrency/rate guards protect public instances.

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities. Report them privately via GitHub Security Advisories or contact the repository maintainers directly with reproduction details.
