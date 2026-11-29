import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  ERROR_CODES,
  type ClarificationOption,
  type CriticVerdictRecord,
  type InspectWorkbookData,
  type SheetMap,
  type ToolEnvelope,
  type ViewportSliceData,
} from "../contracts.js";
import { resolveCliModelAndStream } from "../cli/model-resolver.js";
import {
  InteractiveDeferredClarificationHandler,
  type ClarificationDeferred,
} from "../runtime/clarification.js";
import type { MechanicalAuditTrailer } from "../runtime/ledger.js";
import {
  SheetLensRuntime,
  type SheetLensRunResult,
  type SheetLensRuntimeOptions,
} from "../runtime/sheetlens-runtime.js";
import {
  appendAgentEventToTrace,
  extractEnvelopeFromToolResult,
  extractTextDeltaFromEvent,
  injectTraceReplayIntoHtml,
  type TraceReplayEvent,
} from "./trace-replay.js";

export type WebSessionStatus = "running" | "clarification_pending" | "completed" | "error";

export interface WebSseEvent {
  seq: number;
  event: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export interface DeliverableEntry {
  format: string;
  filename: string;
  url: string;
  downloadUrl: string;
  previewUrl: string;
  degradedReason: string | null;
  tableIds: string[];
  companionFiles: string[];
}

export interface PendingClarificationView {
  toolCallId: string;
  ambiguity_type: string;
  summary_with_findings: string;
  options: ClarificationOption[];
  default_option_id: string;
}

export interface WebSession {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly workbookPath: string;
  readonly workbookName: string;
  readonly question: string;
  readonly verify: boolean;
  status: WebSessionStatus;
  sheets: string[];
  sheetMaps: SheetMap[];
  readonly runtime: SheetLensRuntime;
  readonly clarificationHandler: InteractiveDeferredClarificationHandler;
  readonly events: WebSseEvent[];
  readonly traceEvents: TraceReplayEvent[];
  readonly subscribers: Set<(evt: WebSseEvent) => void>;
  readonly runPromise: Promise<void>;
  result?: SheetLensRunResult;
  error?: string;
}

export interface WebSessionManagerOptions {
  sessionsDir?: string;
  streamFn?: StreamFn;
  criticStreamFn?: StreamFn;
  model?: Model<Api>;
  criticModel?: Model<Api>;
  provider?: string;
  modelId?: string;
  maxTurns?: number;
  clarificationTimeoutMs?: number;
  supervisorOptions?: SheetLensRuntimeOptions["supervisorOptions"];
}

export interface CreateWebSessionParams {
  filename: string;
  content: Buffer;
  question: string;
  verify?: boolean;
}

function sanitizeWorkbookFilename(filename: string): string {
  const base = path.basename(filename || "workbook.xlsx").trim();
  const safe = base.replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]/g, "_");
  const lower = safe.toLowerCase();
  if (!lower.endsWith(".xlsx") && !lower.endsWith(".xlsm") && !lower.endsWith(".csv")) {
    return `${safe}.xlsx`;
  }
  return safe;
}

export class WebSessionManager {
  readonly sessionsDir: string;
  private readonly ownsSessionsDir: boolean;
  private readonly options: WebSessionManagerOptions;
  private readonly sessions = new Map<string, WebSession>();

  constructor(options: WebSessionManagerOptions = {}) {
    this.options = options;
    if (options.sessionsDir) {
      this.sessionsDir = path.resolve(options.sessionsDir);
      fs.mkdirSync(this.sessionsDir, { recursive: true });
      this.ownsSessionsDir = false;
    } else {
      this.sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-web-"));
      this.ownsSessionsDir = true;
    }
  }

  getSession(sessionId: string): WebSession | undefined {
    return this.sessions.get(sessionId);
  }

  async createSession(params: CreateWebSessionParams): Promise<{
    sessionId: string;
    status: WebSessionStatus;
    workbookName: string;
    sheets: string[];
    sheetMaps: SheetMap[];
  }> {
    const sessionId = crypto.randomUUID();
    const sessionDir = path.join(this.sessionsDir, sessionId);
    const sourceDir = path.join(sessionDir, "source");
    const deliverablesDir = path.join(sessionDir, "deliverables");
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(deliverablesDir, { recursive: true });

    const workbookName = sanitizeWorkbookFilename(params.filename);
    const workbookPath = path.join(sourceDir, workbookName);
    fs.writeFileSync(workbookPath, params.content);

    let model = this.options.model;
    let streamFn = this.options.streamFn;
    if (!streamFn) {
      const resolved = await resolveCliModelAndStream({
        provider: this.options.provider,
        model: this.options.modelId,
      });
      model = model ?? resolved.model;
      streamFn = resolved.streamFn;
    }

    const events: WebSseEvent[] = [];
    const traceEvents: TraceReplayEvent[] = [];
    const subscribers = new Set<(evt: WebSseEvent) => void>();

    const emitEvent = (eventName: string, payload: Record<string, unknown>) => {
      const seq = events.length + 1;
      const timestamp = new Date().toISOString();
      const evt: WebSseEvent = {
        seq,
        event: eventName,
        timestamp,
        data: {
          seq,
          type: eventName,
          timestamp,
          ...payload,
        },
      };
      events.push(evt);
      for (const sub of [...subscribers]) {
        try {
          sub(evt);
        } catch {
          // ignore closed listener
        }
      }
    };

    let sessionRef: WebSession | undefined;

    const clarificationHandler = new InteractiveDeferredClarificationHandler({
      timeoutMs: this.options.clarificationTimeoutMs ?? 300_000,
      onPending: (deferred: ClarificationDeferred) => {
        if (sessionRef) {
          sessionRef.status = "clarification_pending";
        }
        emitEvent("clarification_requested", {
          actor: "analyst",
          toolCallId: deferred.toolCallId,
          ambiguity_type: deferred.request.params.ambiguity_type,
          summary_with_findings: deferred.request.params.summary_with_findings,
          options: deferred.request.params.options,
          default_option_id: deferred.request.params.default_option_id,
        });
      },
    });

    const handleAgentEvent = (actor: "analyst" | "critic", event: AgentEvent) => {
      appendAgentEventToTrace(traceEvents, actor, event);

      switch (event.type) {
        case "turn_start":
          emitEvent("turn_start", { actor });
          break;
        case "message_update": {
          const textInfo = extractTextDeltaFromEvent(event);
          emitEvent("message_update", {
            actor,
            delta: textInfo?.delta ?? "",
            fullText: textInfo?.fullText ?? "",
          });
          break;
        }
        case "tool_execution_start":
          emitEvent("tool_execution_start", {
            actor,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args: event.args,
          });
          break;
        case "tool_execution_end": {
          const env = extractEnvelopeFromToolResult(event.result);
          emitEvent("tool_execution_end", {
            actor,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            isError: event.isError,
            durationMs: event.durationMs,
            status: env?.status ?? (event.isError ? "error" : "ok"),
            gatesAndTraps: env?.gates_and_traps ?? [],
            ledgerRef: env?.ledger_ref ?? null,
            envelope: env ?? null,
          });
          break;
        }
        case "turn_end":
          emitEvent("turn_end", { actor });
          break;
        case "agent_end":
          emitEvent("agent_end", { actor });
          break;
      }
    };

    const verify = Boolean(params.verify);
    const runtime = new SheetLensRuntime({
      sessionId,
      sessionDir,
      workbookPath,
      model,
      streamFn,
      criticModel: this.options.criticModel,
      criticStreamFn: this.options.criticStreamFn,
      clarificationHandler,
      maxTurns: this.options.maxTurns,
      verify,
      supervisorOptions: this.options.supervisorOptions,
      onCriticEvent: (ev) => handleAgentEvent("critic", ev),
    });

    // Hook recordCriticVerdict so SSE emits `critic_verdict` immediately on each Critic round.
    const origRecordCritic = runtime.ledger.recordCriticVerdict.bind(runtime.ledger);
    runtime.ledger.recordCriticVerdict = (verdict: CriticVerdictRecord) => {
      origRecordCritic(verdict);
      emitEvent("critic_verdict", {
        actor: "critic",
        verdict,
        allVerdicts: [...runtime.ledger.criticVerdicts],
      });
    };

    runtime.subscribe((ev) => handleAgentEvent("analyst", ev));

    // Pre-inspect workbook via supervisor to populate initial sheets for the Web UI without mutating ledger.exploreCallCount.
    let sheets: string[] = [];
    let sheetMaps: SheetMap[] = [];
    try {
      const insp = await runtime.supervisor.call<InspectWorkbookData>("inspect_workbook", {});
      if (insp.status === "ok" && Array.isArray(insp.data?.sheets)) {
        sheetMaps = insp.data.sheets;
        sheets = insp.data.sheets.map((s) => s.name);
      }
    } catch {
      // Non-fatal if pre-inspection fails; the agent loop will surface any workbook error.
    }

    const runPromise = (async () => {
      try {
        const result = await runtime.run(params.question, { verify });
        if (sessionRef) {
          sessionRef.result = result;
          sessionRef.status = "completed";
        }
        // Enrich any generated html_report deliverable with the session trace replay.
        for (const d of runtime.ledger.deliverables) {
          if (d.format === "html_report" && d.artifact_path && fs.existsSync(d.artifact_path)) {
            try {
              const rawHtml = fs.readFileSync(d.artifact_path, "utf8");
              const enriched = injectTraceReplayIntoHtml(rawHtml, traceEvents);
              fs.writeFileSync(d.artifact_path, enriched, "utf8");
            } catch {
              // ignore non-fatal trace enrichment error
            }
          }
        }
        emitEvent("session_complete", {
          sessionId,
          status: "completed",
          answerText: result.finalText,
          outputText: result.outputText,
          auditTrailer: result.auditTrailer,
          deliverables: this.listDeliverables(sessionId),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (sessionRef) {
          sessionRef.error = msg;
          sessionRef.status = "error";
        }
        emitEvent("session_error", {
          sessionId,
          status: "error",
          error: msg,
        });
      }
    })();

    const session: WebSession = {
      sessionId,
      sessionDir,
      workbookPath,
      workbookName,
      question: params.question,
      verify,
      status: "running",
      sheets,
      sheetMaps,
      runtime,
      clarificationHandler,
      events,
      traceEvents,
      subscribers,
      runPromise,
    };
    sessionRef = session;
    this.sessions.set(sessionId, session);

    return {
      sessionId,
      status: session.status,
      workbookName,
      sheets,
      sheetMaps,
    };
  }

  resolveClarification(
    sessionId: string,
    payload: { optionId?: string; selected_option_id?: string; note?: string | null; free_text?: string | null },
  ): { statusCode: number; body: Record<string, unknown> } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        statusCode: 404,
        body: { error: "Session not found", code: "SESSION_NOT_FOUND" },
      };
    }

    const pending = session.clarificationHandler.currentPending;
    if (!pending) {
      return {
        statusCode: 409,
        body: {
          error: "No clarification is currently pending for this session",
          code: "NO_PENDING_CLARIFICATION",
        },
      };
    }

    const optionId = (payload.optionId ?? payload.selected_option_id ?? "").trim();
    const note = payload.note ?? payload.free_text ?? null;
    const validIds = pending.request.params.options.map((o) => o.id);
    if (!optionId || !validIds.includes(optionId)) {
      return {
        statusCode: 400,
        body: {
          error: `Invalid optionId '${optionId}'. Valid options: ${validIds.join(", ")}`,
          code: ERROR_CODES.INVALID_PARAMS,
        },
      };
    }

    const toolCallId = pending.toolCallId;
    pending.resolve(optionId, note);
    session.status = "running";

    const seq = session.events.length + 1;
    const timestamp = new Date().toISOString();
    const evt: WebSseEvent = {
      seq,
      event: "clarification_resolved",
      timestamp,
      data: {
        seq,
        type: "clarification_resolved",
        timestamp,
        toolCallId,
        selected_option_id: optionId,
        note,
      },
    };
    session.events.push(evt);
    for (const sub of [...session.subscribers]) {
      try {
        sub(evt);
      } catch {
        // ignore
      }
    }

    return {
      statusCode: 200,
      body: {
        ok: true,
        sessionId,
        toolCallId,
        selected_option_id: optionId,
        note,
      },
    };
  }

  async getSheetWindow(
    sessionId: string,
    params: { sheet: string; startRow: number; endRow: number },
  ): Promise<{ statusCode: number; body: ToolEnvelope<ViewportSliceData> | Record<string, unknown> }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return {
        statusCode: 404,
        body: { error: "Session not found", code: "SESSION_NOT_FOUND" },
      };
    }
    if (!params.sheet || params.sheet.trim().length === 0) {
      return {
        statusCode: 400,
        body: { error: "Missing required query parameter 'sheet'", code: ERROR_CODES.INVALID_PARAMS },
      };
    }
    if (!Number.isInteger(params.startRow) || params.startRow < 1 || !Number.isInteger(params.endRow) || params.endRow < params.startRow) {
      return {
        statusCode: 400,
        body: {
          error: "Invalid start_row or end_row (must be integers with 1 <= start_row <= end_row)",
          code: ERROR_CODES.INVALID_PARAMS,
        },
      };
    }

    const envelope = await session.runtime.supervisor.viewportSlice({
      sheet: params.sheet,
      start_row: params.startRow,
      end_row: params.endRow,
    });
    if (envelope.status !== "ok") {
      const code = envelope.error_code === ERROR_CODES.SHEET_NOT_FOUND ? 404 : 400;
      return { statusCode: code, body: envelope };
    }
    return { statusCode: 200, body: envelope };
  }

  listDeliverables(sessionId: string): DeliverableEntry[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];

    const entries: DeliverableEntry[] = [];
    const seenFiles = new Set<string>();

    for (const d of session.runtime.ledger.deliverables) {
      const filename = path.basename(d.artifact_path);
      seenFiles.add(filename);
      const companions = (d.artifacts ?? [])
        .map((a) => path.basename(a))
        .filter((f) => f !== filename);
      for (const c of companions) {
        seenFiles.add(c);
      }
      const baseUrl = `/api/sessions/${encodeURIComponent(sessionId)}/deliverables/${encodeURIComponent(filename)}`;
      entries.push({
        format: d.format,
        filename,
        url: baseUrl,
        downloadUrl: `${baseUrl}?download=1`,
        previewUrl: baseUrl,
        degradedReason: d.degraded_reason ?? null,
        tableIds: d.table_ids ?? [],
        companionFiles: companions,
      });
    }

    const deliverablesDir = path.join(session.sessionDir, "deliverables");
    if (fs.existsSync(deliverablesDir)) {
      for (const file of fs.readdirSync(deliverablesDir)) {
        if (seenFiles.has(file)) continue;
        const full = path.join(deliverablesDir, file);
        if (!fs.statSync(full).isFile()) continue;
        const ext = path.extname(file).toLowerCase();
        const format =
          ext === ".html"
            ? "html_report"
            : ext === ".csv"
              ? "clean_csv"
              : ext === ".xlsx"
                ? "clean_xlsx"
                : "artifact";
        const baseUrl = `/api/sessions/${encodeURIComponent(sessionId)}/deliverables/${encodeURIComponent(file)}`;
        entries.push({
          format,
          filename: file,
          url: baseUrl,
          downloadUrl: `${baseUrl}?download=1`,
          previewUrl: baseUrl,
          degradedReason: null,
          tableIds: [],
          companionFiles: [],
        });
      }
    }

    return entries;
  }

  resolveDeliverableFile(
    sessionId: string,
    rawFilename: string,
  ):
    | { ok: true; filePath: string; filename: string; contentType: string }
    | { ok: false; statusCode: number; error: string } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, statusCode: 404, error: "Session not found" };
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawFilename);
    } catch {
      return { ok: false, statusCode: 400, error: "Malformed filename encoding" };
    }

    if (
      !decoded ||
      decoded.includes("..") ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0") ||
      path.basename(decoded) !== decoded
    ) {
      return { ok: false, statusCode: 403, error: "Path traversal or invalid filename forbidden" };
    }

    const deliverablesDir = path.resolve(session.sessionDir, "deliverables");
    const targetPath = path.resolve(deliverablesDir, decoded);
    if (!targetPath.startsWith(deliverablesDir + path.sep)) {
      return { ok: false, statusCode: 403, error: "Path traversal outside deliverables directory forbidden" };
    }

    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      return { ok: false, statusCode: 404, error: `Deliverable '${decoded}' not found` };
    }

    const ext = path.extname(decoded).toLowerCase();
    const contentType =
      ext === ".html"
        ? "text/html; charset=utf-8"
        : ext === ".csv"
          ? "text/csv; charset=utf-8"
          : ext === ".xlsx"
            ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            : ext === ".json"
              ? "application/json; charset=utf-8"
              : ext === ".md"
                ? "text/markdown; charset=utf-8"
                : "application/octet-stream";

    return {
      ok: true,
      filePath: targetPath,
      filename: decoded,
      contentType,
    };
  }

  getSessionSnapshot(sessionId: string): Record<string, unknown> | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;

    const pending = session.clarificationHandler.currentPending;
    const pendingClarification: PendingClarificationView | null = pending
      ? {
          toolCallId: pending.toolCallId,
          ambiguity_type: pending.request.params.ambiguity_type,
          summary_with_findings: pending.request.params.summary_with_findings,
          options: pending.request.params.options,
          default_option_id: pending.request.params.default_option_id,
        }
      : null;

    const auditTrailer: MechanicalAuditTrailer =
      session.result?.auditTrailer ?? session.runtime.buildAuditTrailer();

    const queries: Record<string, unknown> = {};
    for (const [qid, q] of session.runtime.ledger.executedQueries.entries()) {
      queries[qid] = {
        query_id: q.query_id,
        sql: q.sql,
        table_ids: q.table_ids,
        columns: q.columns,
        total_rows: q.total_rows,
        preview_rows: q.preview_rows,
        provenance: q.provenance,
        query_traps: q.query_traps,
      };
    }

    const tables: Record<string, unknown> = {};
    for (const [tid, t] of session.runtime.ledger.activeTables.entries()) {
      tables[tid] = {
        table_id: t.table_id,
        sheet: t.sheet,
        source_range: t.source_range,
        status: t.status,
        verification_basis: t.verification_basis,
        row_count: t.row_count,
        excluded_summary_rows: t.excluded_summary_rows,
        excluded_hidden_rows: t.excluded_hidden_rows,
        gate_verdicts: t.gate_verdicts,
        gate_overrides: t.gate_overrides,
        table_traps: t.table_traps,
      };
    }

    return {
      sessionId: session.sessionId,
      status: session.status,
      workbookName: session.workbookName,
      question: session.question,
      verify: session.verify,
      sheets: session.runtime.ledger.workbookMeta?.sheets.map((s) => s.name) ?? session.sheets,
      sheetMaps: session.runtime.ledger.workbookMeta?.sheets ?? session.sheetMaps,
      answerText: session.result?.finalText ?? "",
      outputText: session.result?.outputText ?? "",
      auditTrailer,
      ledger: {
        exploreCallCount: session.runtime.ledger.exploreCallCount,
        tables,
        queries,
        clarifications: session.runtime.ledger.clarifications,
        criticVerdicts: session.runtime.ledger.criticVerdicts,
        criticUnresolvedConflict: session.runtime.ledger.criticUnresolvedConflict,
      },
      deliverables: this.listDeliverables(session.sessionId),
      pendingClarification,
      error: session.error ?? null,
    };
  }

  async closeAll(): Promise<void> {
    const allSessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const s of allSessions) {
      const pending = s.clarificationHandler.currentPending;
      if (pending) {
        pending.reject(new Error("Server shutting down"));
      }
      s.runtime.abort();
      s.subscribers.clear();
      await s.runtime.close().catch(() => {});
    }
    if (this.ownsSessionsDir) {
      try {
        fs.rmSync(this.sessionsDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }
}
