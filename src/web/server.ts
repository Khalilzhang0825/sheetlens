import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ERROR_CODES, type RecalcStatus } from "../contracts.js";
import { loadDotEnvIfPresent } from "../cli/model-resolver.js";
import {
  testProviderConnection,
  type ByokModelConfig,
  type ByokSessionConfig,
} from "../runtime/provider-resolver.js";
import type {
  SheetLensVerifyPolicy,
  ThinkingLevelOption,
} from "../runtime/sheetlens-runtime.js";
import { isPrivateBaseUrlAllowed, SsrfBlockedError } from "../runtime/ssrf-guard.js";
import { probeRuntimeHealth } from "./health.js";
import {
  DEFAULT_MAX_UPLOAD_BYTES,
  WebSessionManager,
  type UploadedWorkbookFile,
  type WebSessionManagerOptions,
  type WebSseEvent,
} from "./session-manager.js";
import { renderWebViewportHtml } from "./ui.js";

export interface WebServerOptions extends WebSessionManagerOptions {
  port?: number;
  host?: string;
  accessToken?: string;
  staticDir?: string | null;
  rateLimitPerMinute?: number;
  maxConcurrentMutations?: number;
  cleanupIntervalMs?: number;
}

export interface WebServerInstance {
  readonly server: http.Server;
  readonly manager: WebSessionManager;
  readonly port: number;
  readonly host: string;
  readonly baseUrl: string;
  close(): Promise<void>;
}

const VALID_THINKING_LEVELS = new Set([
  "auto",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

const VALID_VERIFY_POLICIES = new Set(["off", "smart", "always", "strict"]);

class PayloadTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`Request body exceeded limit of ${maxBytes} bytes`);
    this.name = "PayloadTooLargeError";
    this.maxBytes = maxBytes;
  }
}

function parseThinkingLevelOption(raw: unknown): ThinkingLevelOption | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (VALID_THINKING_LEVELS.has(trimmed)) {
    return trimmed as ThinkingLevelOption;
  }
  return undefined;
}

function parseVerifyPolicyOption(raw: unknown): SheetLensVerifyPolicy | "off" | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "strict") {
    return "always";
  }
  if (VALID_VERIFY_POLICIES.has(trimmed)) {
    return trimmed as SheetLensVerifyPolicy | "off";
  }
  return undefined;
}

function parseByokModelConfig(raw: unknown): ByokModelConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const provider = typeof obj.provider === "string" ? obj.provider.trim() : "";
  const modelId =
    typeof obj.modelId === "string"
      ? obj.modelId.trim()
      : typeof obj.model === "string"
        ? obj.model.trim()
        : "";
  if (!provider && !modelId && !obj.baseUrl && !obj.apiKey) {
    return undefined;
  }
  return {
    provider: provider || "openai",
    modelId: modelId || "",
    ...(typeof obj.apiKey === "string" && obj.apiKey.trim() ? { apiKey: obj.apiKey.trim() } : {}),
    ...(typeof obj.baseUrl === "string" && obj.baseUrl.trim() ? { baseUrl: obj.baseUrl.trim() } : {}),
    ...(typeof obj.api === "string" && obj.api.trim() ? { api: obj.api.trim() } : {}),
    ...(typeof obj.reasoning === "boolean" ? { reasoning: obj.reasoning } : {}),
    ...(typeof obj.contextWindow === "number" ? { contextWindow: obj.contextWindow } : {}),
    ...(typeof obj.maxTokens === "number" ? { maxTokens: obj.maxTokens } : {}),
  };
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer | string) => {
      if (rejected) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        rejected = true;
        reject(new PayloadTooLargeError(maxBytes));
        req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (!rejected) resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (!rejected) reject(err);
    });
  });
}

export interface ParsedMultipartFile {
  fieldName: string;
  filename: string;
  content: Buffer;
}

export interface ParsedMultipartUpload {
  filename?: string;
  fileContent?: Buffer;
  files: ParsedMultipartFile[];
  fields: Record<string, string>;
}

/**
 * Pure Buffer-level multipart/form-data parser that preserves exact binary bytes
 * for single or multiple `.xlsx`/`.xlsm`/`.csv` uploads without external dependencies.
 */
export function parseMultipartFormData(body: Buffer, contentType: string): ParsedMultipartUpload {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  const boundary = (match?.[1] ?? match?.[2] ?? "").trim();
  if (!boundary) {
    throw new Error("Missing boundary in multipart/form-data Content-Type");
  }

  const delimiter = Buffer.from(`--${boundary}`, "utf8");
  const fields: Record<string, string> = {};
  const files: ParsedMultipartFile[] = [];

  const positions: number[] = [];
  let searchPos = 0;
  while (searchPos <= body.length - delimiter.length) {
    const idx = body.indexOf(delimiter, searchPos);
    if (idx === -1) break;
    positions.push(idx);
    searchPos = idx + delimiter.length;
  }

  for (let i = 0; i < positions.length - 1; i++) {
    let partStart = positions[i] + delimiter.length;
    let partEnd = positions[i + 1];

    // Check for closing `--`
    if (body[partStart] === 0x2d && body[partStart + 1] === 0x2d) {
      break;
    }

    // Strip leading CRLF or LF after boundary
    if (body[partStart] === 0x0d && body[partStart + 1] === 0x0a) {
      partStart += 2;
    } else if (body[partStart] === 0x0a) {
      partStart += 1;
    }

    // Strip trailing CRLF or LF before next boundary
    if (partEnd >= 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    } else if (partEnd >= 1 && body[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }

    if (partEnd <= partStart) continue;
    const partBuf = body.subarray(partStart, partEnd);

    let headerEnd = partBuf.indexOf(Buffer.from("\r\n\r\n", "utf8"));
    let sepLen = 4;
    if (headerEnd === -1) {
      headerEnd = partBuf.indexOf(Buffer.from("\n\n", "utf8"));
      sepLen = 2;
    }
    if (headerEnd === -1) continue;

    const headerText = partBuf.subarray(0, headerEnd).toString("utf8");
    const contentBuf = partBuf.subarray(headerEnd + sepLen);

    const nameMatch = headerText.match(/name="([^"]+)"/i);
    const filenameMatch = headerText.match(/filename="([^"]*)"/i);
    const fieldName = nameMatch?.[1] ?? "";

    if (
      filenameMatch !== null ||
      fieldName === "file" ||
      fieldName === "files" ||
      fieldName === "workbook" ||
      fieldName === "workbooks"
    ) {
      const parsedName = filenameMatch?.[1] || "workbook.xlsx";
      files.push({
        fieldName: fieldName || "file",
        filename: parsedName,
        content: Buffer.from(contentBuf),
      });
    } else if (fieldName) {
      fields[fieldName] = contentBuf.toString("utf8");
    }
  }

  return {
    filename: files[0]?.filename,
    fileContent: files[0]?.content,
    files,
    fields,
  };
}

function writeSseFrame(res: ServerResponse, evt: WebSseEvent): void {
  res.write(`id: ${evt.seq}\nevent: ${evt.event}\ndata: ${JSON.stringify(evt.data)}\n\n`);
}

function hasRawPathTraversal(rawUrl: string): boolean {
  const pathPart = rawUrl.split("?")[0] ?? "";
  if (/(?:^|\/)\.\.(?:\/|$)/i.test(pathPart)) {
    return true;
  }
  if (/(\.\.%2f|\.\.%5c|%2e%2e)/i.test(pathPart)) {
    return true;
  }
  return false;
}

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function isRequestAuthorized(req: IncomingMessage, requiredToken: string): boolean {
  const authHeader = String(req.headers.authorization ?? "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token && timingSafeTokenEqual(token, requiredToken)) {
      return true;
    }
  }
  const customHeader = String(req.headers["x-sheetlens-token"] ?? "").trim();
  if (customHeader && timingSafeTokenEqual(customHeader, requiredToken)) {
    return true;
  }
  return false;
}

function findRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cur = here;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, "package.json"))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return process.cwd();
}

function resolveStaticDistDir(options: WebServerOptions): string | null {
  if (options.staticDir === null) return null;
  if (typeof options.staticDir === "string") {
    const resolved = path.resolve(options.staticDir);
    return fs.existsSync(path.join(resolved, "index.html")) ? resolved : null;
  }
  const envDir = process.env.SHEETLENS_WEB_DIST?.trim();
  if (envDir) {
    const resolved = path.resolve(envDir);
    return fs.existsSync(path.join(resolved, "index.html")) ? resolved : null;
  }
  // Preserve v1 single-page viewport contract for existing Vitest suites unless explicitly opted in.
  if (process.env.VITEST) {
    return null;
  }
  const defaultDist = path.join(findRepoRoot(), "web", "dist");
  return fs.existsSync(path.join(defaultDist, "index.html")) ? defaultDist : null;
}

function staticMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml; charset=utf-8";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".ico":
      return "image/x-icon";
    case ".woff2":
      return "font/woff2";
    case ".woff":
      return "font/woff";
    default:
      return "application/octet-stream";
  }
}

function extractFilesFromJsonBody(bodyObj: Record<string, unknown>): UploadedWorkbookFile[] {
  const files: UploadedWorkbookFile[] = [];
  if (Array.isArray(bodyObj.files)) {
    for (const item of bodyObj.files) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const name = typeof entry.filename === "string" && entry.filename.trim() ? entry.filename.trim() : "workbook.xlsx";
      const b64 =
        typeof entry.contentBase64 === "string"
          ? entry.contentBase64
          : typeof entry.fileBase64 === "string"
            ? entry.fileBase64
            : undefined;
      if (b64 !== undefined) {
        files.push({ filename: name, content: Buffer.from(b64, "base64") });
      }
    }
  }
  const singleB64 =
    typeof bodyObj.contentBase64 === "string"
      ? bodyObj.contentBase64
      : typeof bodyObj.fileBase64 === "string"
        ? bodyObj.fileBase64
        : undefined;
  if (singleB64 !== undefined) {
    const name =
      typeof bodyObj.filename === "string" && bodyObj.filename.trim()
        ? bodyObj.filename.trim()
        : "workbook.xlsx";
    files.push({ filename: name, content: Buffer.from(singleB64, "base64") });
  }
  return files;
}

class SimpleRateAndConcurrencyGuard {
  private readonly hitsByKey = new Map<string, number[]>();
  private activeMutations = 0;

  constructor(
    private readonly rateLimitPerMinute: number,
    private readonly maxConcurrentMutations: number,
  ) {}

  tryAcquire(clientKey: string): { ok: true; release: () => void } | { ok: false; code: string; error: string } {
    const now = Date.now();
    const windowStart = now - 60_000;
    const prev = (this.hitsByKey.get(clientKey) ?? []).filter((t) => t > windowStart);
    if (prev.length >= this.rateLimitPerMinute) {
      this.hitsByKey.set(clientKey, prev);
      return {
        ok: false,
        code: "RATE_LIMITED",
        error: `Rate limit exceeded (${this.rateLimitPerMinute} requests/min)`,
      };
    }
    if (this.activeMutations >= this.maxConcurrentMutations) {
      return {
        ok: false,
        code: "TOO_MANY_CONCURRENT_REQUESTS",
        error: `Too many concurrent requests (max ${this.maxConcurrentMutations})`,
      };
    }
    prev.push(now);
    this.hitsByKey.set(clientKey, prev);
    this.activeMutations += 1;
    let released = false;
    return {
      ok: true,
      release: () => {
        if (!released) {
          released = true;
          this.activeMutations = Math.max(0, this.activeMutations - 1);
        }
      },
    };
  }
}

export async function createWebServer(options: WebServerOptions = {}): Promise<WebServerInstance> {
  const manager = new WebSessionManager(options);
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  const requiredAccessToken = (options.accessToken ?? process.env.SHEETLENS_ACCESS_TOKEN ?? "").trim();
  const staticDistDir = resolveStaticDistDir(options);
  const maxUploadBytes = manager.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  // Allow room for base64 overhead and multi-file batches on HTTP body read while validating each
  // file strictly against `maxUploadBytes`.
  const maxRequestBodyBytes = Math.max(
    Math.ceil(maxUploadBytes * 1.45) + 2 * 1024 * 1024,
    50 * 1024 * 1024,
  );
  const guard = new SimpleRateAndConcurrencyGuard(
    options.rateLimitPerMinute ?? 120,
    options.maxConcurrentMutations ?? 16,
  );

  const cleanupIntervalMs = options.cleanupIntervalMs ?? 5 * 60 * 1000;
  const cleanupTimer = setInterval(() => {
    void manager.cleanupExpiredSessions().catch((err) => {
      console.warn(
        "[SheetLens] Periodic TTL cleanup failed:",
        err instanceof Error ? err.message : String(err),
      );
    });
  }, cleanupIntervalMs);
  cleanupTimer.unref();

  const server = http.createServer(async (req, res) => {
    let releaseGuard: (() => void) | null = null;
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const rawUrl = req.url ?? "/";

      if (hasRawPathTraversal(rawUrl)) {
        sendJson(res, 403, {
          error: "Path traversal is forbidden",
          code: "PATH_TRAVERSAL_FORBIDDEN",
        });
        return;
      }

      const url = new URL(rawUrl, `http://${req.headers.host ?? "localhost"}`);
      const pathname = url.pathname;

      // 0. GET /api/health -> Always public (even when SHEETLENS_ACCESS_TOKEN is configured)
      if (method === "GET" && pathname === "/api/health") {
        const capabilities = probeRuntimeHealth();
        sendJson(res, 200, {
          status: "ok",
          ...capabilities,
          authRequired: Boolean(requiredAccessToken),
          allowPrivateBaseUrl:
            options.allowPrivateBaseUrl ?? isPrivateBaseUrlAllowed(process.env),
          maxUploadMb: Math.round((maxUploadBytes / (1024 * 1024)) * 100) / 100,
          webUi: staticDistDir ? "react_dist" : "legacy_viewport",
        });
        return;
      }

      // Access token gate for all other /api/* routes when SHEETLENS_ACCESS_TOKEN is set
      if (requiredAccessToken && pathname.startsWith("/api/")) {
        if (!isRequestAuthorized(req, requiredAccessToken)) {
          sendJson(res, 401, {
            error: "Unauthorized: missing or invalid access token",
            code: "UNAUTHORIZED",
          });
          return;
        }
      }

      // Apply basic rate & concurrency guard on mutating API routes
      if (method === "POST" && pathname.startsWith("/api/")) {
        const clientKey = String(req.socket.remoteAddress ?? "local");
        const acquired = guard.tryAcquire(clientKey);
        if (!acquired.ok) {
          sendJson(res, 429, { error: acquired.error, code: acquired.code });
          return;
        }
        releaseGuard = acquired.release;
      }

      // 1. POST /api/providers/test -> SSRF-protected BYOK connectivity check (zero key leakage)
      if (method === "POST" && pathname === "/api/providers/test") {
        const rawBody = await readRequestBody(req, 1024 * 1024);
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(rawBody.toString("utf8") || "{}") as Record<string, unknown>;
        } catch {
          sendJson(res, 400, { error: "Invalid JSON request body", code: ERROR_CODES.INVALID_JSON });
          return;
        }
        const cfg = parseByokModelConfig(payload);
        if (!cfg) {
          sendJson(res, 400, {
            error: "Missing provider configuration",
            code: ERROR_CODES.INVALID_PARAMS,
          });
          return;
        }
        const result = await testProviderConnection(cfg, {
          ssrfOptions: {
            ...(options.allowPrivateBaseUrl !== undefined
              ? { allowPrivateBaseUrl: options.allowPrivateBaseUrl }
              : {}),
          },
        });
        let statusCode = 200;
        if (!result.ok) {
          if (
            result.errorCode === "SSRF_IP_BLOCKED" ||
            result.errorCode === "SSRF_SCHEME_BLOCKED" ||
            result.errorCode === "SSRF_REDIRECT_BLOCKED"
          ) {
            statusCode = 403;
          } else if (
            result.errorCode === "SSRF_INVALID_URL" ||
            result.errorCode === "MISSING_API_KEY" ||
            result.errorCode === "MISSING_BASE_URL"
          ) {
            statusCode = 400;
          } else {
            statusCode = 502;
          }
        }
        sendJson(res, statusCode, result);
        return;
      }

      const clientIdRaw = String(
        req.headers["x-sheetlens-client-id"] ?? url.searchParams.get("client_id") ?? "",
      ).trim();
      const clientId = /^[A-Za-z0-9_-]{8,80}$/.test(clientIdRaw) ? clientIdRaw : undefined;

      // 2. GET /api/sessions -> List active memory sessions + disk-persisted sessions (isolated per browser client)
      if (method === "GET" && pathname === "/api/sessions") {
        sendJson(res, 200, {
          sessions: manager.listSessions(clientId),
        });
        return;
      }

      // 3. POST /api/sessions -> Create empty, single-file (v1), or multi-file (v2) session
      if (method === "POST" && pathname === "/api/sessions") {
        const contentType = String(req.headers["content-type"] ?? "");
        const rawBody = await readRequestBody(req, maxRequestBodyBytes);

        let files: UploadedWorkbookFile[] = [];
        let question = "";
        let title: string | undefined;
        let verify = false;
        let verifyPolicy: SheetLensVerifyPolicy | "off" | undefined;
        let thinkingLevel: ThinkingLevelOption | undefined;
        let locale: string | undefined;
        let byok: ByokSessionConfig | undefined;

        if (contentType.toLowerCase().includes("multipart/form-data")) {
          const parsed = parseMultipartFormData(rawBody, contentType);
          files = parsed.files.map((f) => ({ filename: f.filename, content: f.content }));
          question = (parsed.fields.question ?? "").trim();
          title = parsed.fields.title?.trim() || undefined;
          verify = parsed.fields.verify === "true" || parsed.fields.verify === "1";
          verifyPolicy = parseVerifyPolicyOption(parsed.fields.verifyPolicy);
          thinkingLevel = parseThinkingLevelOption(
            parsed.fields.reasoningEffort ?? parsed.fields.thinkingLevel ?? parsed.fields.thinking,
          );
          locale = parsed.fields.locale;
        } else {
          let bodyObj: Record<string, unknown> = {};
          if (rawBody.length > 0) {
            try {
              bodyObj = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON request body", code: ERROR_CODES.INVALID_JSON });
              return;
            }
          }
          files = extractFilesFromJsonBody(bodyObj);
          question = typeof bodyObj.question === "string" ? bodyObj.question.trim() : "";
          title = typeof bodyObj.title === "string" ? bodyObj.title.trim() : undefined;
          verify = Boolean(bodyObj.verify);
          verifyPolicy = parseVerifyPolicyOption(bodyObj.verifyPolicy);
          thinkingLevel = parseThinkingLevelOption(
            bodyObj.reasoningEffort ?? bodyObj.thinkingLevel ?? bodyObj.thinking,
          );
          if (typeof bodyObj.locale === "string") {
            locale = bodyObj.locale;
          }
          const rawByok = parseByokModelConfig(bodyObj.byok ?? bodyObj);
          const reportModel = parseByokModelConfig(bodyObj.reportModel);
          if (rawByok && rawByok.modelId) {
            byok = {
              ...rawByok,
              ...(reportModel ? { reportModel } : {}),
            };
          }
        }

        for (const f of files) {
          if (f.content.length > maxUploadBytes) {
            sendJson(res, 413, {
              error: `Uploaded file '${f.filename}' (${f.content.length} bytes) exceeds limit of ${maxUploadBytes} bytes`,
              code: "FILE_TOO_LARGE",
              maxUploadBytes,
            });
            return;
          }
        }

        const created = await manager.createSession({
          files,
          question,
          title,
          verify: verifyPolicy === "off" ? false : verify,
          ...(verifyPolicy && verifyPolicy !== "off" ? { verifyPolicy } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(locale ? { locale } : {}),
          ...(byok ? { byok } : {}),
          ...(clientId ? { ownerClientId: clientId } : {}),
        });
        sendJson(res, 201, created);
        return;
      }

      // Routes under /api/sessions/:id
      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(.*))?$/);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const subRoute = sessionMatch[2] ?? "";

        // Enforce anonymous per-browser session isolation on public BYOK instances
        const sessionOwner = manager.getSessionOwnerClientId(sessionId);
        if (sessionOwner && sessionOwner !== clientId) {
          sendJson(res, 403, {
            error: "Forbidden: session belongs to another browser client",
            code: "SESSION_FORBIDDEN",
          });
          return;
        }

        // 4. GET /api/sessions/:id -> Session snapshot
        if (method === "GET" && subRoute === "") {
          const snapshot = manager.getSessionSnapshot(sessionId);
          if (!snapshot) {
            sendJson(res, 404, { error: "Session not found", code: "SESSION_NOT_FOUND" });
            return;
          }
          sendJson(res, 200, snapshot);
          return;
        }

        // 4b. GET /api/sessions/:id/workbooks -> List workspace workbooks
        if (method === "GET" && subRoute === "workbooks") {
          const outcome = await manager.listSessionWorkbooks(sessionId);
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 4c. POST /api/sessions/:id/workbooks -> Multi-file upload/append with size limit
        if (method === "POST" && subRoute === "workbooks") {
          const contentType = String(req.headers["content-type"] ?? "");
          const rawBody = await readRequestBody(req, maxRequestBodyBytes);
          let files: UploadedWorkbookFile[] = [];

          if (contentType.toLowerCase().includes("multipart/form-data")) {
            const parsed = parseMultipartFormData(rawBody, contentType);
            files = parsed.files.map((f) => ({ filename: f.filename, content: f.content }));
          } else {
            let bodyObj: Record<string, unknown>;
            try {
              bodyObj = JSON.parse(rawBody.toString("utf8") || "{}") as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON request body", code: ERROR_CODES.INVALID_JSON });
              return;
            }
            files = extractFilesFromJsonBody(bodyObj);
          }

          const outcome = await manager.addWorkbooks(sessionId, files);
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 4d. POST /api/sessions/:id/workbooks/promote -> Promote Derived Workbook to wb_N
        if (method === "POST" && subRoute === "workbooks/promote") {
          const rawBody = await readRequestBody(req, 1024 * 1024);
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(rawBody.toString("utf8") || "{}") as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body", code: ERROR_CODES.INVALID_JSON });
            return;
          }
          const artifactPath =
            typeof payload.artifact_path === "string"
              ? payload.artifact_path
              : typeof payload.artifactPath === "string"
                ? payload.artifactPath
                : typeof payload.filename === "string"
                  ? payload.filename
                  : "";
          const outcome = await manager.promoteWorkbook(sessionId, {
            artifact_path: artifactPath,
            ...(typeof payload.filename === "string" ? { filename: payload.filename } : {}),
            ...(typeof payload.recalc_status === "string"
              ? { recalc_status: payload.recalc_status as RecalcStatus }
              : {}),
            ...(payload.allow_uncached_formulas !== undefined
              ? { allow_uncached_formulas: Boolean(payload.allow_uncached_formulas) }
              : {}),
          });
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 4e. POST /api/sessions/:id/chat -> Per-request BYOK SSE streaming chat
        if (method === "POST" && subRoute === "chat") {
          const rawBody = await readRequestBody(req, 2 * 1024 * 1024);
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(rawBody.toString("utf8") || "{}") as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body", code: ERROR_CODES.INVALID_JSON });
            return;
          }

          const prompt =
            typeof payload.prompt === "string"
              ? payload.prompt
              : typeof payload.question === "string"
                ? payload.question
                : typeof payload.message === "string"
                  ? payload.message
                  : typeof payload.text === "string"
                    ? payload.text
                    : "";

          const reportModel = parseByokModelConfig(payload.reportModel);
          const nestedByok = parseByokModelConfig(payload.byok);
          const topByok = parseByokModelConfig(payload);
          const byokBase = nestedByok ?? topByok;
          const byok: ByokSessionConfig | undefined = byokBase
            ? {
                ...byokBase,
                ...(reportModel ? { reportModel } : {}),
              }
            : undefined;

          const reasoningEffort = parseThinkingLevelOption(
            payload.reasoningEffort ?? payload.thinkingLevel ?? payload.thinking,
          );
          const verifyPolicy = parseVerifyPolicyOption(payload.verifyPolicy);
          const preloadPlaybooks = Array.isArray(payload.preloadPlaybooks)
            ? payload.preloadPlaybooks.filter((p): p is string => typeof p === "string")
            : undefined;

          const outcome = await manager.sendChatMessage(sessionId, {
            prompt,
            ...(byok ? { byok } : {}),
            ...(reportModel ? { reportModel } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(verifyPolicy ? { verifyPolicy } : {}),
            ...(payload.verify !== undefined ? { verify: Boolean(payload.verify) } : {}),
            ...(typeof payload.locale === "string" ? { locale: payload.locale } : {}),
            ...(preloadPlaybooks ? { preloadPlaybooks } : {}),
          });

          if (!outcome.ok) {
            sendJson(res, outcome.statusCode, outcome.body);
            return;
          }

          const wantsJson =
            payload.stream === false ||
            (String(req.headers.accept ?? "").includes("application/json") &&
              !String(req.headers.accept ?? "").includes("text/event-stream"));

          if (wantsJson) {
            sendJson(res, 200, outcome.body);
            return;
          }

          // Stream SSE frames for this turn directly on POST /api/sessions/:id/chat
          const { session, startSeq } = outcome;
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          });
          res.flushHeaders?.();

          let ended = false;
          const finishStream = () => {
            if (ended) return;
            ended = true;
            session.subscribers.delete(onEvent);
            if (releaseGuard) {
              releaseGuard();
              releaseGuard = null;
            }
            res.end();
          };

          const onEvent = (evt: WebSseEvent) => {
            if (ended || evt.seq <= startSeq) return;
            writeSseFrame(res, evt);
            if (evt.event === "session_complete" || evt.event === "session_error") {
              finishStream();
            }
          };

          // Register subscriber first, then flush any events emitted synchronously after startSeq
          session.subscribers.add(onEvent);
          for (const evt of session.events) {
            if (evt.seq > startSeq) {
              writeSseFrame(res, evt);
              if (evt.event === "session_complete" || evt.event === "session_error") {
                finishStream();
                return;
              }
            }
          }

          req.on("close", () => {
            finishStream();
          });
          // Keep releaseGuard owned by finishStream for the lifetime of this SSE stream
          return;
        }

        // 5. GET /api/sessions/:id/events -> SSE stream with buffered replay
        if (method === "GET" && subRoute === "events") {
          const session =
            manager.getSession(sessionId) ?? (await manager.ensureActiveSession(sessionId));
          if (!session) {
            sendJson(res, 404, { error: "Session not found", code: "SESSION_NOT_FOUND" });
            return;
          }

          const sinceParam =
            url.searchParams.get("since") ??
            (typeof req.headers["last-event-id"] === "string"
              ? req.headers["last-event-id"]
              : undefined);
          const sinceSeq = sinceParam ? Number(sinceParam) : 0;
          const keepAlive =
            url.searchParams.get("keepAlive") === "1" ||
            url.searchParams.get("keep_alive") === "1";

          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          });
          res.flushHeaders?.();

          for (const evt of session.events) {
            if (!Number.isFinite(sinceSeq) || evt.seq > sinceSeq) {
              writeSseFrame(res, evt);
            }
          }

          if (
            !keepAlive &&
            (session.status === "completed" ||
              session.status === "aborted" ||
              session.status === "error")
          ) {
            res.end();
            return;
          }

          const onEvent = (evt: WebSseEvent) => {
            writeSseFrame(res, evt);
            if (
              !keepAlive &&
              (evt.event === "session_complete" || evt.event === "session_error")
            ) {
              session.subscribers.delete(onEvent);
              res.end();
            }
          };

          session.subscribers.add(onEvent);
          req.on("close", () => {
            session.subscribers.delete(onEvent);
          });
          return;
        }

        // 6. POST /api/sessions/:id/messages -> Multi-turn follow-up via runtime.runFollowUp (v1 compat)
        if (method === "POST" && subRoute === "messages") {
          const rawBody = await readRequestBody(req, 2 * 1024 * 1024);
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(rawBody.toString("utf8") || "{}") as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body", code: ERROR_CODES.INVALID_JSON });
            return;
          }
          const prompt =
            typeof payload.prompt === "string"
              ? payload.prompt
              : typeof payload.question === "string"
                ? payload.question
                : typeof payload.message === "string"
                  ? payload.message
                  : typeof payload.text === "string"
                    ? payload.text
                    : "";
          const outcome = await manager.sendMessage(sessionId, {
            prompt,
            ...(payload.verify !== undefined ? { verify: Boolean(payload.verify) } : {}),
            ...(typeof payload.locale === "string" ? { locale: payload.locale } : {}),
          });
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 7. POST /api/sessions/:id/compact -> Manual context compaction
        if (method === "POST" && subRoute === "compact") {
          const rawBody = await readRequestBody(req, 1024 * 1024);
          let payload: Record<string, unknown> = {};
          if (rawBody.length > 0) {
            try {
              payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body", code: ERROR_CODES.INVALID_JSON });
              return;
            }
          }
          const focus =
            typeof payload.focus === "string" && payload.focus.trim().length > 0
              ? payload.focus.trim()
              : undefined;
          const outcome = await manager.compactSession(sessionId, focus);
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 8. POST /api/sessions/:id/abort -> Cancel in-flight turn cleanly
        if (method === "POST" && subRoute === "abort") {
          const outcome = manager.abortSession(sessionId);
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 9. POST /api/sessions/:id/clarify (or /clarifications) -> Resolve pending ClarificationDeferred
        if (method === "POST" && (subRoute === "clarify" || subRoute === "clarifications")) {
          const rawBody = await readRequestBody(req, 1024 * 1024);
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(rawBody.toString("utf8") || "{}") as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body", code: ERROR_CODES.INVALID_JSON });
            return;
          }
          const outcome = manager.resolveClarification(sessionId, {
            optionId: typeof payload.optionId === "string" ? payload.optionId : undefined,
            selected_option_id:
              typeof payload.selected_option_id === "string" ? payload.selected_option_id : undefined,
            note: typeof payload.note === "string" ? payload.note : null,
            free_text: typeof payload.free_text === "string" ? payload.free_text : null,
          });
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 10. GET /api/sessions/:id/sheet-window & /viewport -> Paginated read-only sheet rows via _viewport_slice
        if (method === "GET" && (subRoute === "sheet-window" || subRoute === "viewport")) {
          const workbookId = url.searchParams.get("workbook_id")?.trim() || undefined;
          const sheet = url.searchParams.get("sheet") ?? "";
          const startRow = Number(url.searchParams.get("start_row") ?? "1");
          const endRow = Number(url.searchParams.get("end_row") ?? "50");
          const outcome = await manager.getSheetWindow(sessionId, {
            ...(workbookId ? { workbookId } : {}),
            sheet,
            startRow,
            endRow,
          });
          if (outcome.statusCode === 200 && "data" in outcome.body && outcome.body.status === "ok") {
            const env = outcome.body;
            sendJson(res, 200, {
              ...env,
              ...((env.data ?? {}) as Record<string, unknown>),
            });
          } else {
            sendJson(res, outcome.statusCode, outcome.body);
          }
          return;
        }

        // 10b. GET /api/sessions/:id/provenance/:queryId -> Cell Provenance & row highlighting metadata
        const provMatch = subRoute.match(/^provenance\/([^/]+)$/);
        if (method === "GET" && provMatch) {
          const queryId = decodeURIComponent(provMatch[1]);
          const outcome = manager.getQueryProvenance(sessionId, queryId);
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 10c. GET /api/sessions/:id/reports/versions -> List immutable Evidence Report snapshots
        if (method === "GET" && subRoute === "reports/versions") {
          const outcome = manager.listReportVersions(sessionId);
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 10d. POST /api/sessions/:id/reports/:version/rollback -> Zero-LLM rollback to immutable snapshot
        const rollbackMatch = subRoute.match(/^reports\/([^/]+)\/rollback$/);
        if (method === "POST" && rollbackMatch) {
          const rawVersion = decodeURIComponent(rollbackMatch[1]);
          const outcome = await manager.rollbackReportVersion(sessionId, rawVersion);
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 10e. POST /api/sessions/:id/reference-style -> Distill HTML/text/screenshot reference into 5-token summary
        if (method === "POST" && subRoute === "reference-style") {
          const contentType = String(req.headers["content-type"] ?? "");
          const rawBody = await readRequestBody(req, Math.min(maxRequestBodyBytes, 10 * 1024 * 1024));
          let kind: "html" | "text" | "screenshot_description" = "text";
          let content = "";
          let label: string | undefined;

          if (contentType.toLowerCase().includes("multipart/form-data")) {
            const parsed = parseMultipartFormData(rawBody, contentType);
            const uploaded = parsed.files[0];
            if (uploaded) {
              content = uploaded.content.toString("utf8");
              label = uploaded.filename;
              kind = uploaded.filename.toLowerCase().endsWith(".html") || uploaded.filename.toLowerCase().endsWith(".htm")
                ? "html"
                : "text";
            } else {
              content = parsed.fields.content ?? parsed.fields.text ?? "";
              label = parsed.fields.label;
              const rawKind = (parsed.fields.kind ?? "text").toLowerCase();
              if (rawKind === "html" || rawKind === "screenshot_description") {
                kind = rawKind;
              }
            }
          } else {
            let payload: Record<string, unknown>;
            try {
              payload = JSON.parse(rawBody.toString("utf8") || "{}") as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body", code: ERROR_CODES.INVALID_JSON });
              return;
            }
            content =
              typeof payload.content === "string"
                ? payload.content
                : typeof payload.html === "string"
                  ? payload.html
                  : typeof payload.text === "string"
                    ? payload.text
                    : "";
            label =
              typeof payload.label === "string"
                ? payload.label
                : typeof payload.filename === "string"
                  ? payload.filename
                  : undefined;
            const rawKind = String(
              payload.kind ?? (typeof payload.html === "string" ? "html" : "text"),
            ).toLowerCase();
            kind =
              rawKind === "html"
                ? "html"
                : rawKind === "screenshot_description" || rawKind === "screenshot"
                  ? "screenshot_description"
                  : "text";
          }

          const outcome = await manager.setReferenceStyle(sessionId, {
            kind,
            content,
            ...(label ? { label } : {}),
          });
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 10f. POST /api/sessions/:id/recipe/export -> Export portable TableRecipe (recipe.json)
        if (method === "POST" && subRoute === "recipe/export") {
          const rawBody = await readRequestBody(req, 1024 * 1024);
          let payload: Record<string, unknown> = {};
          if (rawBody.length > 0) {
            try {
              payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body", code: ERROR_CODES.INVALID_JSON });
              return;
            }
          }
          const outcome = manager.exportSessionRecipe(sessionId, {
            ...(typeof payload.name === "string" ? { name: payload.name } : {}),
            ...(typeof payload.description === "string" ? { description: payload.description } : {}),
          });
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 10g. POST /api/sessions/:id/recipe/apply -> Apply TableRecipe & return deterministic schema-drift report
        if (method === "POST" && subRoute === "recipe/apply") {
          const contentType = String(req.headers["content-type"] ?? "");
          const rawBody = await readRequestBody(req, Math.min(maxRequestBodyBytes, 5 * 1024 * 1024));
          let rawRecipe: unknown;

          if (contentType.toLowerCase().includes("multipart/form-data")) {
            const parsed = parseMultipartFormData(rawBody, contentType);
            const uploaded = parsed.files[0];
            rawRecipe = uploaded ? uploaded.content.toString("utf8") : (parsed.fields.recipe ?? "");
          } else {
            let payload: Record<string, unknown>;
            try {
              payload = JSON.parse(rawBody.toString("utf8") || "{}") as Record<string, unknown>;
            } catch {
              sendJson(res, 400, { error: "Invalid JSON body", code: ERROR_CODES.INVALID_JSON });
              return;
            }
            rawRecipe = "recipe" in payload ? payload.recipe : payload;
          }

          const outcome = await manager.applySessionRecipe(sessionId, rawRecipe);
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 10h. GET /api/sessions/:id/bundle.zip -> One-click deliverable ZIP archive
        if (method === "GET" && subRoute === "bundle.zip") {
          const built = manager.buildSessionBundleZip(sessionId);
          if (!built.ok) {
            sendJson(res, built.statusCode, { error: built.error, code: "SESSION_NOT_FOUND" });
            return;
          }
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Length": built.zipBuffer.length,
            "Content-Disposition": `attachment; filename="${built.filename}"`,
            "Cache-Control": "no-store",
          });
          res.end(built.zipBuffer);
          return;
        }

        // 11. GET /api/sessions/:id/deliverables -> List deliverables
        if (method === "GET" && subRoute === "deliverables") {
          const hasSession =
            Boolean(manager.getSession(sessionId)) ||
            Boolean(manager.sessionStore.loadSession(sessionId));
          if (!hasSession) {
            sendJson(res, 404, { error: "Session not found", code: "SESSION_NOT_FOUND" });
            return;
          }
          sendJson(res, 200, {
            sessionId,
            deliverables: manager.listDeliverables(sessionId),
          });
          return;
        }

        // 11b. GET /api/sessions/:id/deliverables/:filename/grid -> Derived Workbook live grid with formulas
        const delivGridMatch = subRoute.match(/^deliverables\/([^/]+)\/grid$/);
        if (method === "GET" && delivGridMatch) {
          const rawFilename = delivGridMatch[1];
          const sheet = url.searchParams.get("sheet")?.trim() || undefined;
          const offsetParam = url.searchParams.get("offset");
          const limitParam = url.searchParams.get("limit");
          const offset = offsetParam !== null ? Number(offsetParam) : 0;
          const limit = limitParam !== null ? Number(limitParam) : 100;
          const outcome = await manager.getDeliverableGrid(sessionId, rawFilename, {
            ...(sheet ? { sheet } : {}),
            offset,
            limit,
          });
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 11c. GET /api/sessions/:id/deliverables/:filename/diff -> Business Workbook Diff & 4-bucket Reconciliation Summary
        const delivDiffMatch = subRoute.match(/^deliverables\/([^/]+)\/diff$/);
        if (method === "GET" && delivDiffMatch) {
          const rawFilename = delivDiffMatch[1];
          const recompute =
            url.searchParams.get("recompute") === "1" || url.searchParams.get("recompute") === "true";
          const baseWorkbookId = url.searchParams.get("base_workbook_id")?.trim() || undefined;
          const outcome = await manager.getDeliverableDiff(sessionId, rawFilename, {
            recompute,
            ...(baseWorkbookId ? { baseWorkbookId } : {}),
          });
          sendJson(res, outcome.statusCode, outcome.body);
          return;
        }

        // 12. GET /api/sessions/:id/deliverables/:filename -> Serve or download deliverable safely (v1)
        if (method === "GET" && subRoute.startsWith("deliverables/")) {
          const rawFilename = subRoute.slice("deliverables/".length);
          const resolved = manager.resolveDeliverableFile(sessionId, rawFilename);
          if (!resolved.ok) {
            sendJson(res, resolved.statusCode, { error: resolved.error });
            return;
          }

          const forceDownload =
            url.searchParams.get("download") === "1" || url.searchParams.get("download") === "true";
          const isHtml = resolved.filename.toLowerCase().endsWith(".html");
          const dispositionType = isHtml && !forceDownload ? "inline" : "attachment";
          const fileBytes = fs.readFileSync(resolved.filePath);

          res.writeHead(200, {
            "Content-Type": resolved.contentType,
            "Content-Length": fileBytes.length,
            "Content-Disposition": `${dispositionType}; filename="${encodeURIComponent(resolved.filename)}"`,
            "Cache-Control": "no-store",
          });
          res.end(fileBytes);
          return;
        }

        // 13. GET /api/sessions/:id/artifacts/* -> Serve session deliverables/artifacts safely (v2)
        if (method === "GET" && subRoute.startsWith("artifacts/")) {
          const rawArtifactPath = subRoute.slice("artifacts/".length);
          const resolved = manager.resolveArtifactFile(sessionId, rawArtifactPath);
          if (!resolved.ok) {
            sendJson(res, resolved.statusCode, { error: resolved.error });
            return;
          }

          const forceDownload =
            url.searchParams.get("download") === "1" || url.searchParams.get("download") === "true";
          const lower = resolved.filename.toLowerCase();
          const inlineSafe = lower.endsWith(".html") || lower.endsWith(".svg") || lower.endsWith(".png") || lower.endsWith(".json");
          const dispositionType = inlineSafe && !forceDownload ? "inline" : "attachment";
          const fileBytes = fs.readFileSync(resolved.filePath);

          res.writeHead(200, {
            "Content-Type": resolved.contentType,
            "Content-Length": fileBytes.length,
            "Content-Disposition": `${dispositionType}; filename="${encodeURIComponent(resolved.filename)}"`,
            "Cache-Control": "no-store",
          });
          res.end(fileBytes);
          return;
        }
      }

      // Static serving of built React SPA (`web/dist/`) when present, else fallback to legacy viewport on `/`
      if (method === "GET" && !pathname.startsWith("/api/")) {
        if (staticDistDir) {
          const cleanRel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
          const targetPath = path.resolve(staticDistDir, cleanRel);
          if (
            targetPath.startsWith(staticDistDir + path.sep) &&
            fs.existsSync(targetPath) &&
            fs.statSync(targetPath).isFile()
          ) {
            const bytes = fs.readFileSync(targetPath);
            const isAsset = pathname.startsWith("/assets/");
            res.writeHead(200, {
              "Content-Type": staticMimeType(targetPath),
              "Content-Length": bytes.length,
              "Cache-Control": isAsset ? "public, max-age=31536000, immutable" : "no-store",
            });
            res.end(bytes);
            return;
          }
          // SPA fallback for client-side routes without file extension
          if (!path.extname(pathname)) {
            const indexPath = path.join(staticDistDir, "index.html");
            if (fs.existsSync(indexPath)) {
              const bytes = fs.readFileSync(indexPath);
              res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "Content-Length": bytes.length,
                "Cache-Control": "no-store",
              });
              res.end(bytes);
              return;
            }
          }
        } else if (pathname === "/") {
          const html = renderWebViewportHtml();
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(html);
          return;
        }
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}`, code: "NOT_FOUND" });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        if (!res.headersSent) {
          sendJson(res, 413, {
            error: err.message,
            code: "FILE_TOO_LARGE",
            maxUploadBytes: err.maxBytes,
          });
        }
        return;
      }
      if (err instanceof SsrfBlockedError) {
        if (!res.headersSent) {
          sendJson(res, err.code === "SSRF_INVALID_URL" ? 400 : 403, {
            error: err.message,
            code: err.code,
          });
        }
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: msg, code: ERROR_CODES.INTERNAL_ERROR });
      } else {
        res.end();
      }
    } finally {
      if (releaseGuard) {
        releaseGuard();
        releaseGuard = null;
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const actualPort = addr.port;
  const baseUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${actualPort}`;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    clearInterval(cleanupTimer);
    await manager.closeAll();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  return {
    server,
    manager,
    port: actualPort,
    host,
    baseUrl,
    close,
  };
}

const isMainModule =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]);

if (isMainModule) {
  loadDotEnvIfPresent();
  const port = Number(process.env.PORT || process.env.SHEETLENS_PORT || 3456);
  const host = process.env.HOST || "127.0.0.1";
  const sessionsDir = process.env.SHEETLENS_SESSIONS_DIR?.trim() || undefined;
  const instance = await createWebServer({
    port,
    host,
    ...(sessionsDir ? { sessionsDir } : {}),
    provider: process.env.SHEETLENS_PROVIDER,
    modelId: process.env.SHEETLENS_MODEL,
  });
  process.stdout.write(`SheetLens Workbench listening on ${instance.baseUrl}\n`);

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
