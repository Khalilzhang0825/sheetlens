import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { ERROR_CODES } from "../contracts.js";
import { loadDotEnvIfPresent } from "../cli/model-resolver.js";
import type { ThinkingLevelOption } from "../runtime/sheetlens-runtime.js";
import {
  WebSessionManager,
  type WebSessionManagerOptions,
  type WebSseEvent,
} from "./session-manager.js";
import { renderWebViewportHtml } from "./ui.js";

export interface WebServerOptions extends WebSessionManagerOptions {
  port?: number;
  host?: string;
}

export interface WebServerInstance {
  readonly server: http.Server;
  readonly manager: WebSessionManager;
  readonly port: number;
  readonly host: string;
  readonly baseUrl: string;
  close(): Promise<void>;
}

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
const VALID_THINKING_LEVELS = new Set([
  "auto",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

function parseThinkingLevelOption(raw: unknown): ThinkingLevelOption | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (VALID_THINKING_LEVELS.has(trimmed)) {
    return trimmed as ThinkingLevelOption;
  }
  return undefined;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readRequestBody(req: IncomingMessage, maxBytes = MAX_UPLOAD_BYTES): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error(`Request body exceeded limit of ${maxBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export interface ParsedMultipartUpload {
  filename?: string;
  fileContent?: Buffer;
  fields: Record<string, string>;
}

/**
 * Pure Buffer-level multipart/form-data parser that preserves exact binary bytes
 * for `.xlsx` uploads without external dependencies.
 */
export function parseMultipartFormData(body: Buffer, contentType: string): ParsedMultipartUpload {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  const boundary = (match?.[1] ?? match?.[2] ?? "").trim();
  if (!boundary) {
    throw new Error("Missing boundary in multipart/form-data Content-Type");
  }

  const delimiter = Buffer.from(`--${boundary}`, "utf8");
  const fields: Record<string, string> = {};
  let filename: string | undefined;
  let fileContent: Buffer | undefined;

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

    if (filenameMatch !== null || fieldName === "file" || fieldName === "workbook") {
      filename = filenameMatch?.[1] || "workbook.xlsx";
      fileContent = Buffer.from(contentBuf);
    } else if (fieldName) {
      fields[fieldName] = contentBuf.toString("utf8");
    }
  }

  return { filename, fileContent, fields };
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

export async function createWebServer(options: WebServerOptions = {}): Promise<WebServerInstance> {
  const manager = new WebSessionManager(options);
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;

  const server = http.createServer(async (req, res) => {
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

      // 1. GET / -> Thin Single-Page Read-Only Web Evidence Viewport UI
      if (method === "GET" && pathname === "/") {
        const html = renderWebViewportHtml();
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      // 2. GET /api/sessions -> List active memory sessions + disk-persisted sessions
      if (method === "GET" && pathname === "/api/sessions") {
        sendJson(res, 200, {
          sessions: manager.listSessions(),
        });
        return;
      }

      // 3. POST /api/sessions -> Upload .xlsx/.csv (multipart/form-data OR JSON base64) & start session
      if (method === "POST" && pathname === "/api/sessions") {
        const contentType = String(req.headers["content-type"] ?? "");
        const rawBody = await readRequestBody(req);

        let filename = "workbook.xlsx";
        let fileBuffer: Buffer | undefined;
        let question = "";
        let verify = false;
        let thinkingLevel: ThinkingLevelOption | undefined;
        let locale: string | undefined;

        if (contentType.toLowerCase().includes("multipart/form-data")) {
          const parsed = parseMultipartFormData(rawBody, contentType);
          if (parsed.filename) filename = parsed.filename;
          fileBuffer = parsed.fileContent;
          question = (parsed.fields.question ?? "").trim();
          verify = parsed.fields.verify === "true" || parsed.fields.verify === "1";
          thinkingLevel = parseThinkingLevelOption(parsed.fields.thinkingLevel ?? parsed.fields.thinking);
          locale = parsed.fields.locale;
        } else {
          let bodyObj: Record<string, unknown>;
          try {
            bodyObj = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
          } catch {
            sendJson(res, 400, { error: "Invalid JSON request body", code: ERROR_CODES.INVALID_JSON });
            return;
          }
          if (typeof bodyObj.filename === "string" && bodyObj.filename.trim().length > 0) {
            filename = bodyObj.filename.trim();
          }
          const b64 =
            typeof bodyObj.contentBase64 === "string"
              ? bodyObj.contentBase64
              : typeof bodyObj.fileBase64 === "string"
                ? bodyObj.fileBase64
                : undefined;
          if (b64 !== undefined) {
            fileBuffer = Buffer.from(b64, "base64");
          }
          question = typeof bodyObj.question === "string" ? bodyObj.question.trim() : "";
          verify = Boolean(bodyObj.verify);
          thinkingLevel = parseThinkingLevelOption(bodyObj.thinkingLevel ?? bodyObj.thinking);
          if (typeof bodyObj.locale === "string") {
            locale = bodyObj.locale;
          }
        }

        if (!fileBuffer || fileBuffer.length === 0) {
          sendJson(res, 400, {
            error: "Missing uploaded workbook file content",
            code: ERROR_CODES.INVALID_PARAMS,
          });
          return;
        }
        if (!question) {
          sendJson(res, 400, {
            error: "Missing investigation question",
            code: ERROR_CODES.INVALID_PARAMS,
          });
          return;
        }

        const created = await manager.createSession({
          filename,
          content: fileBuffer,
          question,
          verify,
          ...(thinkingLevel ? { thinkingLevel } : {}),
          ...(locale ? { locale } : {}),
        });
        sendJson(res, 201, created);
        return;
      }

      // Routes under /api/sessions/:id
      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(.*))?$/);
      if (sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const subRoute = sessionMatch[2] ?? "";

        // 4. GET /api/sessions/:id -> Session snapshot (supports active memory & disk-persisted sessions)
        if (method === "GET" && subRoute === "") {
          const snapshot = manager.getSessionSnapshot(sessionId);
          if (!snapshot) {
            sendJson(res, 404, { error: "Session not found", code: "SESSION_NOT_FOUND" });
            return;
          }
          sendJson(res, 200, snapshot);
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

          // Replay buffered events after sinceSeq so late-connecting or multi-turn clients miss nothing.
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

        // 6. POST /api/sessions/:id/messages -> Multi-turn follow-up via runtime.runFollowUp
        if (method === "POST" && subRoute === "messages") {
          const rawBody = await readRequestBody(req);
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
          const rawBody = await readRequestBody(req);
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
          const rawBody = await readRequestBody(req);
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

        // 10. GET /api/sessions/:id/sheet-window -> Paginated read-only sheet rows via _viewport_slice
        if (method === "GET" && subRoute === "sheet-window") {
          const sheet = url.searchParams.get("sheet") ?? "";
          const startRow = Number(url.searchParams.get("start_row") ?? "1");
          const endRow = Number(url.searchParams.get("end_row") ?? "50");
          const outcome = await manager.getSheetWindow(sessionId, { sheet, startRow, endRow });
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

        // 12. GET /api/sessions/:id/deliverables/:filename -> Serve or download deliverable safely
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
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}`, code: "NOT_FOUND" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: msg, code: ERROR_CODES.INTERNAL_ERROR });
      } else {
        res.end();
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
  const port = Number(process.env.PORT || 3456);
  const host = process.env.HOST || "127.0.0.1";
  const instance = await createWebServer({
    port,
    host,
    provider: process.env.SHEETLENS_PROVIDER,
    modelId: process.env.SHEETLENS_MODEL,
  });
  process.stdout.write(`SheetLens Web Evidence Viewport listening on ${instance.baseUrl}\n`);

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
