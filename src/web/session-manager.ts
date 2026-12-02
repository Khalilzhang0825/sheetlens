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
  type DeliverableGridData,
  type InspectWorkbookData,
  type PlanSnapshot,
  type RecalcStatus,
  type SheetMap,
  type ToolEnvelope,
  type ViewportSliceData,
  type WorkbookDiffData,
  type WorkbookEntryInfo,
} from "../contracts.js";
import { resolveCliModelAndStream } from "../cli/model-resolver.js";
import {
  InteractiveDeferredClarificationHandler,
  type ClarificationDeferred,
} from "../runtime/clarification.js";
import type { SheetLensRuntimeEvent } from "../runtime/events.js";
import type { MechanicalAuditTrailer, SessionLedger } from "../runtime/ledger.js";
import {
  distillReferenceStyle,
  type ReferenceStyleInput,
} from "../runtime/report-bundle.js";
import {
  exportTableRecipe,
  parseTableRecipe,
  type RecipeSchemaDriftReport,
  type TableRecipe,
} from "../runtime/recipe.js";
import { ReportVersionStore } from "../runtime/report-versions.js";
import { buildDeliverableBundleZip } from "./bundle-zip.js";
import {
  normalizeLocale,
  presentCriticVerdict,
  presentToolEnd,
  presentToolStart,
  type PresenterLocale,
} from "../runtime/presenter.js";
import {
  redactSecrets,
  resolveByokSessionModels,
  type ByokModelConfig,
  type ByokSessionConfig,
} from "../runtime/provider-resolver.js";
import {
  SessionStore,
  type LoadedSessionBundle,
  type SessionStatus,
} from "../runtime/session-store.js";
import {
  createPlaceholderModel,
  SheetLensRuntime,
  type SheetLensRunResult,
  type SheetLensRuntimeOptions,
  type SheetLensVerifyPolicy,
  type ThinkingLevelOption,
} from "../runtime/sheetlens-runtime.js";
import { SsrfBlockedError, validateAndResolveSafeUrl } from "../runtime/ssrf-guard.js";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  appendAgentEventToTrace,
  extractEnvelopeFromToolResult,
  extractMessageUpdateFromEvent,
  injectTraceReplayIntoHtml,
  type TraceReplayEvent,
} from "./trace-replay.js";

export const DEFAULT_WEB_MAX_TURNS = 28;
export const DEFAULT_MAX_UPLOAD_BYTES = 30 * 1024 * 1024; // 30 MB per file
export const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000; // 60 minutes idle TTL

export interface UploadedWorkbookFile {
  filename: string;
  content: Buffer;
}

export type WebSessionStatus =
  | "running"
  | "clarification_pending"
  | "completed"
  | "aborted"
  | "error";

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

export interface WebThinkingState {
  level: string;
  active: boolean;
  actor: "analyst" | "critic" | null;
  fullThinking: string;
  durationMs?: number;
}

export interface WebSessionSummary {
  sessionId: string;
  title: string;
  workbookName: string;
  workbookPath?: string;
  createdAt: string;
  updatedAt: string;
  status: WebSessionStatus | SessionStatus;
  turnCount: number;
  verify: boolean;
  locale: PresenterLocale;
  resumable: boolean;
  inMemory: boolean;
}

export interface WebSession {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly ownerClientId?: string;
  workbookPath: string;
  workbookName: string;
  title: string;
  question: string;
  verify: boolean;
  verifyPolicy: SheetLensVerifyPolicy;
  locale: PresenterLocale;
  thinkingState: WebThinkingState;
  userTurnCount: number;
  hasRunInitialTurn: boolean;
  lastActiveAt: number;
  status: WebSessionStatus;
  aborted: boolean;
  attachedExternal: boolean;
  workbooks: WorkbookEntryInfo[];
  sheets: string[];
  sheetMaps: SheetMap[];
  readonly runtime: SheetLensRuntime;
  readonly clarificationHandler: InteractiveDeferredClarificationHandler;
  readonly events: WebSseEvent[];
  readonly traceEvents: TraceReplayEvent[];
  readonly subscribers: Set<(evt: WebSseEvent) => void>;
  readonly emitEvent: (eventName: string, payload: Record<string, unknown>) => WebSseEvent;
  readonly handleAgentEvent: (actor: "analyst" | "critic", event: AgentEvent) => void;
  runPromise: Promise<void>;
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
  thinkingLevel?: ThinkingLevelOption;
  locale?: PresenterLocale | string;
  clarificationTimeoutMs?: number;
  maxUploadBytes?: number;
  sessionTtlMs?: number;
  allowPrivateBaseUrl?: boolean;
  supervisorOptions?: SheetLensRuntimeOptions["supervisorOptions"];
}

export interface CreateWebSessionParams {
  filename?: string;
  content?: Buffer;
  files?: UploadedWorkbookFile[];
  question?: string;
  title?: string;
  verify?: boolean;
  verifyPolicy?: SheetLensVerifyPolicy;
  thinkingLevel?: ThinkingLevelOption;
  locale?: PresenterLocale | string;
  byok?: ByokSessionConfig;
  ownerClientId?: string;
}

export interface SendWebSessionMessageParams {
  prompt: string;
  verify?: boolean;
  verifyPolicy?: SheetLensVerifyPolicy | "off";
  locale?: PresenterLocale | string;
}

export interface SendWebSessionChatParams extends SendWebSessionMessageParams {
  provider?: string;
  apiKey?: string;
  baseUrl?: string;
  modelId?: string;
  reasoningEffort?: ThinkingLevelOption;
  reportModel?: ByokModelConfig;
  preloadPlaybooks?: string[];
  byok?: ByokSessionConfig;
}

export interface PromoteWorkbookRequestParams {
  artifact_path: string;
  filename?: string;
  recalc_status?: RecalcStatus;
  allow_uncached_formulas?: boolean;
}

export interface AttachRuntimeSessionMeta {
  workbookName?: string;
  question?: string;
  title?: string;
  verify?: boolean;
  locale?: PresenterLocale | string;
  lastResult?: SheetLensRunResult;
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

function writeImmutableSourceFile(sourceDir: string, filename: string, content: Buffer): {
  safeName: string;
  destPath: string;
} {
  const safeName = sanitizeWorkbookFilename(filename);
  let candidate = path.join(sourceDir, safeName);
  if (fs.existsSync(candidate)) {
    const ext = path.extname(safeName);
    const stem = safeName.slice(0, safeName.length - ext.length);
    candidate = path.join(sourceDir, `${stem}_${crypto.randomUUID().slice(0, 6)}${ext}`);
  }
  fs.writeFileSync(candidate, content);
  try {
    fs.chmodSync(candidate, 0o444);
  } catch (err) {
    console.warn(`[SheetLens] Could not mark source workbook read-only:`, err instanceof Error ? err.message : String(err));
  }
  return { safeName, destPath: candidate };
}

function createUnconfiguredByokStreamFn(): StreamFn {
  return (model) => {
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => {
      stream.push({
        type: "error",
        reason: "error",
        error: {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "error",
          errorMessage:
            "No LLM provider configured. Supply BYOK settings (provider, modelId, apiKey) in /api/sessions/:id/chat or configure server environment credentials.",
          timestamp: Date.now(),
        },
      });
      stream.end();
    });
    return stream;
  };
}

export class WebSessionManager {
  readonly sessionsDir: string;
  readonly sessionStore: SessionStore;
  readonly maxUploadBytes: number;
  readonly sessionTtlMs: number;
  readonly allowPrivateBaseUrl?: boolean;
  private readonly ownsSessionsDir: boolean;
  private readonly options: WebSessionManagerOptions;
  private readonly sessions = new Map<string, WebSession>();

  constructor(options: WebSessionManagerOptions = {}) {
    this.options = options;
    const envMaxMb = Number(process.env.SHEETLENS_MAX_UPLOAD_MB);
    this.maxUploadBytes =
      options.maxUploadBytes ??
      (Number.isFinite(envMaxMb) && envMaxMb > 0 ? envMaxMb * 1024 * 1024 : DEFAULT_MAX_UPLOAD_BYTES);
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.allowPrivateBaseUrl = options.allowPrivateBaseUrl;
    if (options.sessionsDir) {
      this.sessionsDir = path.resolve(options.sessionsDir);
      fs.mkdirSync(this.sessionsDir, { recursive: true });
      this.ownsSessionsDir = false;
    } else {
      this.sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-web-"));
      this.ownsSessionsDir = true;
    }
    this.sessionStore = new SessionStore(this.sessionsDir);
  }

  getSession(sessionId: string): WebSession | undefined {
    return this.sessions.get(sessionId);
  }

  getSessionOwnerClientId(sessionId: string): string | undefined {
    const inMem = this.sessions.get(sessionId);
    if (inMem?.ownerClientId) return inMem.ownerClientId;
    return this.sessionStore.readMeta(sessionId)?.ownerClientId;
  }

  listSessions(ownerClientId?: string): WebSessionSummary[] {
    const summaries = new Map<string, WebSessionSummary>();

    for (const meta of this.sessionStore.listSessions()) {
      if (ownerClientId && meta.ownerClientId !== ownerClientId) {
        continue;
      }
      const wbPath = meta.workbookPath;
      const duckdbPath = path.join(this.sessionStore.getSessionDir(meta.sessionId), "session.duckdb");
      const resumable = Boolean(
        (wbPath && fs.existsSync(wbPath)) || fs.existsSync(duckdbPath),
      );
      summaries.set(meta.sessionId, {
        sessionId: meta.sessionId,
        title: meta.title || meta.workbookName || meta.sessionId,
        workbookName:
          meta.workbookName ?? (meta.workbookPath ? path.basename(meta.workbookPath) : ""),
        ...(meta.workbookPath ? { workbookPath: meta.workbookPath } : {}),
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
        status: meta.status,
        turnCount: Math.max(1, meta.turnCount),
        verify: meta.verify,
        locale: normalizeLocale(this.options.locale),
        resumable,
        inMemory: false,
      });
    }

    for (const [id, session] of this.sessions.entries()) {
      const persistedMeta =
        this.sessionStore.readMeta(id) ?? session.runtime.sessionStore?.readMeta(id) ?? null;
      const effectiveOwner = session.ownerClientId ?? persistedMeta?.ownerClientId;
      if (ownerClientId && effectiveOwner !== ownerClientId) {
        continue;
      }
      const lastEventTs =
        session.events.length > 0
          ? session.events[session.events.length - 1].timestamp
          : persistedMeta?.updatedAt ?? new Date().toISOString();
      const turnCount = Math.max(
        session.userTurnCount,
        persistedMeta?.turnCount ?? 0,
        1,
      );
      summaries.set(id, {
        sessionId: id,
        title: session.title || persistedMeta?.title || session.question || session.workbookName,
        workbookName: session.workbookName,
        ...(session.workbookPath ? { workbookPath: session.workbookPath } : {}),
        createdAt: persistedMeta?.createdAt ?? lastEventTs,
        updatedAt: lastEventTs,
        status: session.status,
        turnCount,
        verify: session.verify,
        locale: session.locale,
        resumable: true,
        inMemory: true,
      });
    }

    return [...summaries.values()].sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
  }

  private async resolveModelAndStream(options?: {
    allowUnconfigured?: boolean;
  }): Promise<{ model?: Model<Api>; streamFn: StreamFn }> {
    let model = this.options.model;
    let streamFn = this.options.streamFn;
    if (!streamFn) {
      try {
        const resolved = await resolveCliModelAndStream({
          provider: this.options.provider,
          model: this.options.modelId,
        });
        model = model ?? resolved.model;
        streamFn = resolved.streamFn;
      } catch (err) {
        if (options?.allowUnconfigured) {
          return {
            model: model ?? createPlaceholderModel(),
            streamFn: createUnconfiguredByokStreamFn(),
          };
        }
        throw err;
      }
    }
    return { model, streamFn };
  }

  private wireSessionRuntime(
    runtime: SheetLensRuntime,
    clarificationHandler: InteractiveDeferredClarificationHandler,
    initial: {
      sessionId: string;
      sessionDir: string;
      ownerClientId?: string;
      workbookPath: string;
      workbookName: string;
      title: string;
      question: string;
      verify: boolean;
      verifyPolicy?: SheetLensVerifyPolicy;
      locale: PresenterLocale;
      userTurnCount: number;
      hasRunInitialTurn?: boolean;
      status: WebSessionStatus;
      attachedExternal: boolean;
      workbooks?: WorkbookEntryInfo[];
      sheets: string[];
      sheetMaps: SheetMap[];
      result?: SheetLensRunResult;
    },
  ): WebSession {
    const events: WebSseEvent[] = [];
    const traceEvents: TraceReplayEvent[] = [];
    const subscribers = new Set<(evt: WebSseEvent) => void>();
    const pendingToolArgs = new Map<string, unknown>();

    const emitEvent = (eventName: string, payload: Record<string, unknown>): WebSseEvent => {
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
        } catch (err) {
          subscribers.delete(sub);
          console.warn("[SheetLens] Removed broken SSE subscriber:", err instanceof Error ? err.message : String(err));
        }
      }
      return evt;
    };

    const session: WebSession = {
      sessionId: initial.sessionId,
      sessionDir: initial.sessionDir,
      ...(initial.ownerClientId ? { ownerClientId: initial.ownerClientId } : {}),
      workbookPath: initial.workbookPath,
      workbookName: initial.workbookName,
      title: initial.title,
      question: initial.question,
      verify: initial.verify,
      verifyPolicy: initial.verifyPolicy ?? "smart",
      locale: initial.locale,
      thinkingState: {
        level: runtime.effectiveThinkingLevel,
        active: false,
        actor: null,
        fullThinking: "",
      },
      userTurnCount: initial.userTurnCount,
      hasRunInitialTurn: initial.hasRunInitialTurn ?? initial.userTurnCount > 0,
      lastActiveAt: Date.now(),
      status: initial.status,
      aborted: false,
      attachedExternal: initial.attachedExternal,
      workbooks: initial.workbooks ?? runtime.ledger.listWorkbooks(),
      sheets: initial.sheets,
      sheetMaps: initial.sheetMaps,
      runtime,
      clarificationHandler,
      events,
      traceEvents,
      subscribers,
      emitEvent,
      handleAgentEvent: (actor, event) => handleAgentEvent(actor, event),
      runPromise: Promise.resolve(),
      ...(initial.result ? { result: initial.result } : {}),
    };

    const handleAgentEvent = (actor: "analyst" | "critic", event: AgentEvent) => {
      appendAgentEventToTrace(traceEvents, actor, event);

      switch (event.type) {
        case "turn_start":
          emitEvent("turn_start", {
            actor,
            step: runtime.currentTurnCount + 1,
            maxTurns: runtime.maxTurnsLimit,
          });
          break;
        case "message_update": {
          const upd = extractMessageUpdateFromEvent(event);
          if (upd && upd.kind === "text") {
            emitEvent("message_update", {
              actor,
              delta: upd.delta,
              fullText: upd.fullText,
              isDone: upd.isDone,
            });
          }
          break;
        }
        case "tool_execution_start": {
          pendingToolArgs.set(event.toolCallId, event.args);
          const semantic = presentToolStart(event.toolName, event.args, session.locale);
          emitEvent("tool_execution_start", {
            actor,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            semantic,
            args: event.args,
          });
          break;
        }
        case "tool_execution_end": {
          const args = pendingToolArgs.get(event.toolCallId);
          pendingToolArgs.delete(event.toolCallId);
          const env = extractEnvelopeFromToolResult(event.result);
          const semantic = presentToolEnd(
            event.toolName,
            args,
            env,
            event.durationMs,
            session.locale,
          );
          emitEvent("tool_execution_end", {
            actor,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            isError: event.isError,
            durationMs: event.durationMs,
            status: env?.status ?? (event.isError ? "error" : "ok"),
            semantic,
            focusTarget: semantic.focusTarget ?? null,
            gatesAndTraps: env?.gates_and_traps ?? [],
            ledgerRef: env?.ledger_ref ?? null,
            envelope: env ?? null,
          });
          break;
        }
        case "turn_end":
          emitEvent("turn_end", {
            actor,
            step: runtime.currentTurnCount + 1,
            maxTurns: runtime.maxTurnsLimit,
          });
          break;
        case "agent_end":
          emitEvent("agent_end", { actor });
          break;
      }
    };

    const handleRuntimeEvent = (rtEvent: SheetLensRuntimeEvent) => {
      switch (rtEvent.type) {
        case "plan_update":
          emitEvent("plan_update", {
            explanation: rtEvent.plan.explanation,
            steps: rtEvent.plan.steps,
            updatedAt: rtEvent.plan.updatedAt,
          });
          break;
        case "thinking_update":
          session.thinkingState = {
            level: runtime.effectiveThinkingLevel,
            active: !rtEvent.isDone,
            actor: rtEvent.actor,
            fullThinking: rtEvent.fullThinking,
            ...(rtEvent.durationMs !== undefined ? { durationMs: rtEvent.durationMs } : {}),
          };
          emitEvent("thinking_update", {
            actor: rtEvent.actor,
            delta: rtEvent.delta,
            fullThinking: rtEvent.fullThinking,
            isDone: rtEvent.isDone,
            ...(rtEvent.durationMs !== undefined ? { durationMs: rtEvent.durationMs } : {}),
          });
          break;
        case "context_compaction":
          emitEvent("context_compaction", {
            phase: rtEvent.phase,
            trigger: rtEvent.trigger,
            tokensBefore: rtEvent.tokensBefore,
            ...(rtEvent.tokensAfter !== undefined ? { tokensAfter: rtEvent.tokensAfter } : {}),
            preservedTables: rtEvent.preservedTables,
            preservedQueries: rtEvent.preservedQueries,
            ...(rtEvent.thrashingGuarded !== undefined
              ? { thrashingGuarded: rtEvent.thrashingGuarded }
              : {}),
            ...(rtEvent.focus ? { focus: rtEvent.focus } : {}),
          });
          break;
        case "report_stage":
          emitEvent("report_stage", {
            stage: rtEvent.stage,
            status: rtEvent.status,
            ...(rtEvent.detail ? { detail: rtEvent.detail } : {}),
            ...(rtEvent.attempt !== undefined ? { attempt: rtEvent.attempt } : {}),
            ...(rtEvent.modelId ? { modelId: rtEvent.modelId } : {}),
            ...(rtEvent.artifactPath ? { artifactPath: rtEvent.artifactPath } : {}),
            timestamp: rtEvent.timestamp,
          });
          break;
      }
    };

    const origRecordCritic = runtime.ledger.recordCriticVerdict.bind(runtime.ledger);
    runtime.ledger.recordCriticVerdict = (verdict: CriticVerdictRecord) => {
      origRecordCritic(verdict);
      emitEvent("critic_verdict", {
        actor: "critic",
        verdict,
        semantic: presentCriticVerdict(verdict, session.locale),
        allVerdicts: [...runtime.ledger.criticVerdicts],
      });
    };

    runtime.subscribe((ev) => handleAgentEvent("analyst", ev));
    runtime.subscribeRuntimeEvents((ev) => handleRuntimeEvent(ev));

    return session;
  }

  private enrichHtmlDeliverablesWithTrace(session: WebSession): void {
    for (const d of session.runtime.ledger.deliverables) {
      if (d.format === "html_report" && d.artifact_path && fs.existsSync(d.artifact_path)) {
        try {
          const rawHtml = fs.readFileSync(d.artifact_path, "utf8");
          // Skip v2 Report Designer executive HTML reports: they already carry a clean,
          // collapsible provenance drawer and must stay lightweight & executive-ready
          // without appending raw developer tool traces.
          const isV2CustomReport =
            rawHtml.includes('id="sheetlens-design-plan"') ||
            rawHtml.includes("data-query-ref=") ||
            rawHtml.includes("sheetlens-provenance-drawer");
          if (isV2CustomReport) {
            continue;
          }
          const enriched = injectTraceReplayIntoHtml(rawHtml, session.traceEvents);
          fs.writeFileSync(d.artifact_path, enriched, "utf8");
        } catch (err) {
          console.warn(`[SheetLens] Trace enrichment skipped for ${d.artifact_path}:`, err instanceof Error ? err.message : String(err));
        }
      }
    }
  }

  private launchTurnExecution(
    session: WebSession,
    prompt: string,
    mode: "initial" | "followup",
    verify: boolean,
    verifyPolicy?: SheetLensVerifyPolicy,
    secretsToRedact: ReadonlyArray<string | undefined> = [],
  ): void {
    session.status = "running";
    session.aborted = false;
    session.error = undefined;
    session.lastActiveAt = Date.now();
    session.hasRunInitialTurn = true;
    const effectivePolicy = verifyPolicy ?? session.verifyPolicy ?? "smart";

    session.emitEvent("user_message", {
      turnIndex: session.userTurnCount,
      text: prompt,
    });

    session.runPromise = (async () => {
      try {
        const result =
          mode === "initial"
            ? await session.runtime.run(prompt, { verify, verifyPolicy: effectivePolicy })
            : await session.runtime.runFollowUp(prompt, { verify, verifyPolicy: effectivePolicy });

        session.result = result;
        session.lastActiveAt = Date.now();
        if (session.aborted) {
          session.status = "completed";
          return;
        }

        if (session.runtime.ledger.workbookMeta?.sheets) {
          session.sheetMaps = session.runtime.ledger.workbookMeta.sheets;
          session.sheets = session.sheetMaps.map((s) => s.name);
        }
        const ledgerWorkbooks = session.runtime.ledger.listWorkbooks();
        if (ledgerWorkbooks.length > 0) {
          session.workbooks = ledgerWorkbooks;
        }

        if (result.stoppedReason === "error") {
          const errMsg = redactSecrets(result.errorMessage || "Model stream error", secretsToRedact);
          session.error = errMsg;
          session.status = "error";
          session.emitEvent("session_error", {
            sessionId: session.sessionId,
            turnIndex: session.userTurnCount,
            status: "error",
            error: errMsg,
            stoppedReason: "error",
            turnsUsed: result.turnCount,
            maxTurns: result.maxTurns,
          });
          return;
        }

        session.status = "completed";

        this.enrichHtmlDeliverablesWithTrace(session);

        const usage = session.runtime.getEstimatedContextTokens();
        const deliverables = this.listDeliverables(session.sessionId);

        session.emitEvent("turn_complete", {
          sessionId: session.sessionId,
          turnIndex: session.userTurnCount,
          answerText: result.finalText,
          outputText: result.outputText,
          stoppedReason: result.stoppedReason,
          hitTurnCap: result.hitTurnCap,
          turnsUsed: result.turnCount,
          maxTurns: result.maxTurns,
          auditTrailer: result.auditTrailer,
          deliverables,
          workbooks: session.workbooks,
          usage,
        });

        session.emitEvent("session_complete", {
          sessionId: session.sessionId,
          turnIndex: session.userTurnCount,
          status: "completed",
          answerText: result.finalText,
          outputText: result.outputText,
          stoppedReason: result.stoppedReason,
          hitTurnCap: result.hitTurnCap,
          turnsUsed: result.turnCount,
          maxTurns: result.maxTurns,
          auditTrailer: result.auditTrailer,
          deliverables,
          workbooks: session.workbooks,
          usage,
        });
      } catch (err) {
        session.lastActiveAt = Date.now();
        if (session.aborted) {
          session.status = "completed";
          return;
        }
        const msg = redactSecrets(err instanceof Error ? err.message : String(err), secretsToRedact);
        session.error = msg;
        session.status = "error";
        session.emitEvent("session_error", {
          sessionId: session.sessionId,
          status: "error",
          error: msg,
        });
      }
    })();
  }

  async createSession(params: CreateWebSessionParams = {}): Promise<{
    sessionId: string;
    status: WebSessionStatus;
    workbookName: string;
    workbooks: WorkbookEntryInfo[];
    sheets: string[];
    sheetMaps: SheetMap[];
    locale: PresenterLocale;
  }> {
    const incomingFiles: UploadedWorkbookFile[] = [];
    if (params.content && params.content.length > 0) {
      incomingFiles.push({
        filename: params.filename || "workbook.xlsx",
        content: params.content,
      });
    }
    if (Array.isArray(params.files)) {
      for (const f of params.files) {
        if (f && f.content && f.content.length > 0) {
          incomingFiles.push(f);
        }
      }
    }

    for (const f of incomingFiles) {
      if (f.content.length > this.maxUploadBytes) {
        throw new Error(
          `Uploaded file '${f.filename}' (${f.content.length} bytes) exceeds limit of ${this.maxUploadBytes} bytes`,
        );
      }
    }

    const question = (params.question ?? "").trim();

    let model: Model<Api> | undefined;
    let streamFn: StreamFn;
    let reportModel: Model<Api> | undefined;
    let reportStreamFn: StreamFn | undefined;
    const secretsToRedact: Array<string | undefined> = [];

    if (params.byok && params.byok.modelId?.trim()) {
      const resolvedByok = resolveByokSessionModels(params.byok, {
        ssrfOptions: {
          ...(this.allowPrivateBaseUrl !== undefined
            ? { allowPrivateBaseUrl: this.allowPrivateBaseUrl }
            : {}),
        },
      });
      // Validate baseUrl upfront against SSRF guard
      await validateAndResolveSafeUrl(resolvedByok.primary.model.baseUrl, {
        ...(this.allowPrivateBaseUrl !== undefined
          ? { allowPrivateBaseUrl: this.allowPrivateBaseUrl }
          : {}),
      });
      if (resolvedByok.hasDedicatedReportModel) {
        await validateAndResolveSafeUrl(resolvedByok.report.model.baseUrl, {
          ...(this.allowPrivateBaseUrl !== undefined
            ? { allowPrivateBaseUrl: this.allowPrivateBaseUrl }
            : {}),
        });
      }
      model = resolvedByok.primary.model;
      streamFn = resolvedByok.primary.streamFn;
      reportModel = resolvedByok.report.model;
      reportStreamFn = resolvedByok.report.streamFn;
      secretsToRedact.push(params.byok.apiKey, params.byok.reportModel?.apiKey);
    } else {
      const resolved = await this.resolveModelAndStream({ allowUnconfigured: !question });
      model = resolved.model;
      streamFn = resolved.streamFn;
    }

    const sessionId = crypto.randomUUID();
    const sessionDir = this.sessionStore.ensureSessionDir(sessionId);
    const sourceDir = path.join(sessionDir, "source");
    const deliverablesDir = path.join(sessionDir, "deliverables");
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(deliverablesDir, { recursive: true });

    const writtenFiles = incomingFiles.map((f) =>
      writeImmutableSourceFile(sourceDir, f.filename, f.content),
    );
    const primaryFile = writtenFiles[0];
    const workbookName = primaryFile?.safeName ?? "";
    const workbookPath = primaryFile?.destPath ?? "";
    const additionalWorkbooks = writtenFiles.slice(1).map((f) => ({
      path: f.destPath,
      filename: f.safeName,
    }));

    const locale = normalizeLocale(params.locale ?? this.options.locale);
    const verify = Boolean(params.verify);
    const verifyPolicy: SheetLensVerifyPolicy = params.verifyPolicy ?? "smart";
    const thinkingLevel = params.thinkingLevel ?? this.options.thinkingLevel;

    let sessionRef: WebSession | undefined;

    const clarificationHandler = new InteractiveDeferredClarificationHandler({
      timeoutMs: this.options.clarificationTimeoutMs ?? 300_000,
      onPending: (deferred: ClarificationDeferred) => {
        if (sessionRef) {
          sessionRef.status = "clarification_pending";
          sessionRef.lastActiveAt = Date.now();
          sessionRef.emitEvent("clarification_requested", {
            actor: "analyst",
            toolCallId: deferred.toolCallId,
            ambiguity_type: deferred.request.params.ambiguity_type,
            summary_with_findings: deferred.request.params.summary_with_findings,
            options: deferred.request.params.options,
            default_option_id: deferred.request.params.default_option_id,
          });
        }
      },
    });

    const runtime = new SheetLensRuntime({
      sessionId,
      sessionDir,
      sessionStore: this.sessionStore,
      persistSession: true,
      ...(workbookPath ? { workbookPath } : {}),
      ...(additionalWorkbooks.length > 0 ? { additionalWorkbooks } : {}),
      model,
      streamFn,
      thinkingLevel,
      criticModel: this.options.criticModel,
      criticStreamFn: this.options.criticStreamFn,
      clarificationHandler,
      maxTurns: this.options.maxTurns ?? DEFAULT_WEB_MAX_TURNS,
      verify,
      verifyPolicy,
      supervisorOptions: this.options.supervisorOptions,
      onCriticEvent: (ev) => {
        sessionRef?.handleAgentEvent("critic", ev);
      },
    });

    if (reportModel || reportStreamFn) {
      runtime.configureModelAndStream({ reportModel, reportStreamFn });
    }

    // Pre-inspect & sync workbooks for the Web UI without mutating ledger.exploreCallCount.
    let sheets: string[] = [];
    let sheetMaps: SheetMap[] = [];
    let workbooks: WorkbookEntryInfo[] = [];
    if (writtenFiles.length > 0) {
      try {
        await runtime.ensureWorkspaceWorkbooksSynced();
        workbooks = runtime.ledger.listWorkbooks();
        const insp = await runtime.supervisor.call<InspectWorkbookData>("inspect_workbook", {});
        if (insp.status === "ok" && Array.isArray(insp.data?.sheets)) {
          sheetMaps = insp.data.sheets;
          sheets = insp.data.sheets.map((s) => s.name);
        }
      } catch (err) {
        console.warn(
          `[SheetLens] Pre-inspection skipped for session ${sessionId}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    const title =
      (params.title ?? "").trim().slice(0, 72) ||
      question.slice(0, 72) ||
      workbookName ||
      `Workspace ${sessionId.slice(0, 8)}`;

    const session = this.wireSessionRuntime(runtime, clarificationHandler, {
      sessionId,
      sessionDir,
      ...(params.ownerClientId ? { ownerClientId: params.ownerClientId } : {}),
      workbookPath,
      workbookName,
      title,
      question,
      verify,
      verifyPolicy,
      locale,
      userTurnCount: question ? 1 : 0,
      hasRunInitialTurn: Boolean(question),
      status: question ? "running" : "completed",
      attachedExternal: false,
      workbooks,
      sheets,
      sheetMaps,
    });
    sessionRef = session;
    this.sessions.set(sessionId, session);

    if (params.ownerClientId) {
      const now = new Date().toISOString();
      this.sessionStore.saveMeta({
        sessionId,
        createdAt: now,
        updatedAt: now,
        status: question ? "active" : "completed",
        title,
        ...(workbookPath ? { workbookPath } : {}),
        ...(workbookName ? { workbookName } : {}),
        modelId: runtime.agent.state.model.id,
        provider: runtime.agent.state.model.provider,
        turnCount: 0,
        verify,
        ownerClientId: params.ownerClientId,
      });
    }

    if (question) {
      this.launchTurnExecution(session, question, "initial", verify, verifyPolicy, secretsToRedact);
    } else if (!params.ownerClientId) {
      const now = new Date().toISOString();
      this.sessionStore.saveMeta({
        sessionId,
        createdAt: now,
        updatedAt: now,
        status: "completed",
        title,
        ...(workbookPath ? { workbookPath } : {}),
        ...(workbookName ? { workbookName } : {}),
        modelId: runtime.agent.state.model.id,
        provider: runtime.agent.state.model.provider,
        turnCount: 0,
        verify,
      });
    }

    return {
      sessionId,
      status: session.status,
      workbookName,
      workbooks,
      sheets,
      sheetMaps,
      locale,
    };
  }

  /**
   * Attaches an already-running `SheetLensRuntime` (e.g. from CLI REPL `/web`)
   * directly into `WebSessionManager` without re-uploading the workbook or restarting DuckDB.
   */
  async attachRuntimeSession(
    runtime: SheetLensRuntime,
    meta: AttachRuntimeSessionMeta = {},
  ): Promise<WebSession> {
    const existing = this.sessions.get(runtime.sessionId);
    if (existing) {
      if (meta.lastResult) {
        existing.result = meta.lastResult;
      }
      if (meta.locale) {
        existing.locale = normalizeLocale(meta.locale);
      }
      if (meta.verify !== undefined) {
        existing.verify = meta.verify;
      }
      return existing;
    }

    const sessionId = runtime.sessionId;
    const sessionDir = runtime.sessionDir;
    const workbookPath = runtime.workbookPath ?? "";
    const workbookName =
      meta.workbookName ??
      runtime.ledger.workbookMeta?.workbook_name ??
      (workbookPath ? path.basename(workbookPath) : "workbook.xlsx");
    const locale = normalizeLocale(meta.locale ?? this.options.locale);
    const persistedMeta =
      runtime.sessionStore?.readMeta(sessionId) ??
      this.sessionStore.readMeta(sessionId) ??
      null;

    let sheetMaps: SheetMap[] = runtime.ledger.workbookMeta?.sheets ?? [];
    let sheets: string[] = sheetMaps.map((s) => s.name);

    if (sheets.length === 0 && workbookPath && fs.existsSync(workbookPath)) {
      try {
        const insp = await runtime.supervisor.call<InspectWorkbookData>("inspect_workbook", {});
        if (insp.status === "ok" && Array.isArray(insp.data?.sheets)) {
          sheetMaps = insp.data.sheets;
          sheets = insp.data.sheets.map((s) => s.name);
        }
      } catch (err) {
        // non-fatal
        console.warn(`[SheetLens] Attach pre-inspection skipped for session ${sessionId}:`, err instanceof Error ? err.message : String(err));
      }
    }

    let sessionRef: WebSession | undefined;
    const clarificationHandler =
      runtime.clarificationHandler instanceof InteractiveDeferredClarificationHandler
        ? runtime.clarificationHandler
        : new InteractiveDeferredClarificationHandler({
            timeoutMs: this.options.clarificationTimeoutMs ?? 300_000,
            onPending: (deferred: ClarificationDeferred) => {
              if (sessionRef) {
                sessionRef.status = "clarification_pending";
                sessionRef.emitEvent("clarification_requested", {
                  actor: "analyst",
                  toolCallId: deferred.toolCallId,
                  ambiguity_type: deferred.request.params.ambiguity_type,
                  summary_with_findings: deferred.request.params.summary_with_findings,
                  options: deferred.request.params.options,
                  default_option_id: deferred.request.params.default_option_id,
                });
              }
            },
          });

    const userMsgCount = runtime.agent.state.messages.filter((m) => m.role === "user").length;
    const userTurnCount = Math.max(1, persistedMeta?.turnCount ?? userMsgCount);
    const title =
      meta.title ??
      persistedMeta?.title ??
      meta.question ??
      workbookName;
    const question = meta.question ?? persistedMeta?.title ?? "";

    const session = this.wireSessionRuntime(runtime, clarificationHandler, {
      sessionId,
      sessionDir,
      workbookPath,
      workbookName,
      title,
      question,
      verify: meta.verify ?? persistedMeta?.verify ?? false,
      locale,
      userTurnCount,
      status: "completed",
      attachedExternal: true,
      sheets,
      sheetMaps,
      result: meta.lastResult,
    });
    sessionRef = session;

    // Emit a session_complete snapshot event so SSE subscribers see the attached state immediately
    const auditTrailer = meta.lastResult?.auditTrailer ?? runtime.buildAuditTrailer();
    const finalText = meta.lastResult?.finalText ?? "";
    const outputText = meta.lastResult?.outputText ?? "";
    session.emitEvent("session_complete", {
      sessionId,
      turnIndex: session.userTurnCount,
      status: "completed",
      answerText: finalText,
      outputText,
      auditTrailer,
      deliverables: this.listDeliverables(sessionId),
      usage: runtime.getEstimatedContextTokens(),
    });

    this.sessions.set(sessionId, session);
    return session;
  }

  /**
   * Lazily resumes a disk-persisted session into an active `WebSession` with a live
   * `SheetLensRuntime` re-attaching `session.duckdb`.
   */
  async ensureActiveSession(sessionId: string): Promise<WebSession | undefined> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      return existing;
    }

    let bundle: LoadedSessionBundle | null = null;
    try {
      bundle = this.sessionStore.loadSession(sessionId);
    } catch {
      return undefined;
    }
    if (!bundle || (!bundle.meta && !bundle.ledger)) {
      return undefined;
    }

    const { model, streamFn } = await this.resolveModelAndStream({ allowUnconfigured: true });
    const locale = normalizeLocale(this.options.locale);
    const verify = bundle.meta?.verify ?? false;
    const workbookPath = bundle.meta?.workbookPath ?? "";
    const workbookName =
      bundle.meta?.workbookName ??
      bundle.ledger?.workbookMeta?.workbook_name ??
      (workbookPath ? path.basename(workbookPath) : "workbook.xlsx");

    let sessionRef: WebSession | undefined;
    const clarificationHandler = new InteractiveDeferredClarificationHandler({
      timeoutMs: this.options.clarificationTimeoutMs ?? 300_000,
      onPending: (deferred: ClarificationDeferred) => {
        if (sessionRef) {
          sessionRef.status = "clarification_pending";
          sessionRef.emitEvent("clarification_requested", {
            actor: "analyst",
            toolCallId: deferred.toolCallId,
            ambiguity_type: deferred.request.params.ambiguity_type,
            summary_with_findings: deferred.request.params.summary_with_findings,
            options: deferred.request.params.options,
            default_option_id: deferred.request.params.default_option_id,
          });
        }
      },
    });

    const runtime = new SheetLensRuntime({
      resumeFromSessionId: sessionId,
      sessionStore: this.sessionStore,
      workbookPath: workbookPath || undefined,
      model,
      streamFn,
      thinkingLevel: this.options.thinkingLevel,
      criticModel: this.options.criticModel,
      criticStreamFn: this.options.criticStreamFn,
      clarificationHandler,
      maxTurns: this.options.maxTurns ?? DEFAULT_WEB_MAX_TURNS,
      verify,
      verifyPolicy: "smart",
      supervisorOptions: this.options.supervisorOptions,
      onCriticEvent: (ev) => {
        sessionRef?.handleAgentEvent("critic", ev);
      },
    });

    const sheetMaps: SheetMap[] = runtime.ledger.workbookMeta?.sheets ?? [];
    const sheets: string[] = sheetMaps.map((s) => s.name);

    const session = this.wireSessionRuntime(runtime, clarificationHandler, {
      sessionId: runtime.sessionId,
      sessionDir: runtime.sessionDir,
      workbookPath,
      workbookName,
      title: bundle.meta?.title ?? workbookName,
      question: bundle.meta?.title ?? "",
      verify,
      locale,
      userTurnCount: Math.max(1, bundle.meta?.turnCount ?? 1),
      status: "completed",
      attachedExternal: false,
      sheets,
      sheetMaps,
    });
    sessionRef = session;
    this.sessions.set(session.sessionId, session);
    return session;
  }

  /**
   * Triggers a multi-turn follow-up on an existing or disk-persisted session
   * via `runtime.runFollowUp(prompt, { verify })`.
   */
  async sendMessage(
    sessionId: string,
    params: SendWebSessionMessageParams,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const prompt = (params.prompt ?? "").trim();
    if (!prompt) {
      return {
        statusCode: 400,
        body: {
          error: "Missing follow-up prompt",
          code: ERROR_CODES.INVALID_PARAMS,
        },
      };
    }

    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return {
        statusCode: 404,
        body: { error: "Session not found", code: "SESSION_NOT_FOUND" },
      };
    }

    if (session.status === "running" || session.status === "clarification_pending") {
      return {
        statusCode: 409,
        body: {
          error: "A turn is currently running or awaiting clarification for this session",
          code: "SESSION_BUSY",
        },
      };
    }

    session.userTurnCount += 1;
    session.question = prompt;
    if (params.verify !== undefined) {
      session.verify = Boolean(params.verify);
    }
    if (params.locale) {
      session.locale = normalizeLocale(params.locale);
    }

    const effectiveVerifyPolicy: SheetLensVerifyPolicy | undefined =
      params.verifyPolicy && params.verifyPolicy !== "off" ? params.verifyPolicy : undefined;
    this.launchTurnExecution(
      session,
      prompt,
      session.hasRunInitialTurn ? "followup" : "initial",
      params.verifyPolicy === "off" ? false : session.verify,
      effectiveVerifyPolicy,
    );

    return {
      statusCode: 200,
      body: {
        ok: true,
        sessionId: session.sessionId,
        status: session.status,
        turnIndex: session.userTurnCount,
        verify: session.verify,
      },
    };
  }

  /**
   * Appends one or more `.xlsx`/`.xlsm`/`.csv` workbooks into an active session's Workbook Workspace.
   * Enforces per-file size limit (`maxUploadBytes`) and writes files read-only (`0o444`).
   */
  async addWorkbooks(
    sessionId: string,
    files: UploadedWorkbookFile[],
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return {
        statusCode: 404,
        body: { error: "Session not found", code: "SESSION_NOT_FOUND" },
      };
    }

    if (!Array.isArray(files) || files.length === 0) {
      return {
        statusCode: 400,
        body: { error: "Missing uploaded workbook files", code: ERROR_CODES.INVALID_PARAMS },
      };
    }

    for (const file of files) {
      if (!file.content || file.content.length === 0) {
        return {
          statusCode: 400,
          body: { error: `Uploaded file '${file.filename}' is empty`, code: ERROR_CODES.INVALID_PARAMS },
        };
      }
      if (file.content.length > this.maxUploadBytes) {
        return {
          statusCode: 413,
          body: {
            error: `File '${file.filename}' (${file.content.length} bytes) exceeds max upload size of ${this.maxUploadBytes} bytes`,
            code: "FILE_TOO_LARGE",
            maxUploadBytes: this.maxUploadBytes,
          },
        };
      }
    }

    const sourceDir = path.join(session.sessionDir, "source");
    fs.mkdirSync(sourceDir, { recursive: true });
    const added: WorkbookEntryInfo[] = [];

    for (const file of files) {
      const { safeName, destPath } = writeImmutableSourceFile(sourceDir, file.filename, file.content);
      const env = await session.runtime.addWorkbook({
        path: destPath,
        filename: safeName,
        max_upload_mb: Math.max(1, Math.ceil(this.maxUploadBytes / (1024 * 1024))),
      });
      if (env.status !== "ok" || !env.data?.workbook) {
        const statusCode = env.error_code === "FILE_TOO_LARGE" ? 413 : 400;
        return {
          statusCode,
          body: {
            error: `Failed to register workbook '${safeName}': ${env.error_code ?? env.status}`,
            code: env.error_code ?? ERROR_CODES.INTERNAL_ERROR,
            envelope: env,
          },
        };
      }
      added.push(env.data.workbook);
      session.workbooks = env.data.workbooks;
      if (!session.workbookPath) {
        session.workbookPath = destPath;
        session.workbookName = safeName;
      }
    }

    // Refresh initial sheets if none cached yet
    if (session.sheets.length === 0 && session.workbooks.length > 0) {
      try {
        const insp = await session.runtime.supervisor.call<InspectWorkbookData>("inspect_workbook", {
          workbook_id: session.workbooks[0].workbook_id,
        });
        if (insp.status === "ok" && Array.isArray(insp.data?.sheets)) {
          session.sheetMaps = insp.data.sheets;
          session.sheets = insp.data.sheets.map((s) => s.name);
        }
      } catch (err) {
        console.warn(
          `[SheetLens] Post-upload pre-inspection skipped for session ${sessionId}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    session.lastActiveAt = Date.now();
    session.emitEvent("workbooks_updated", {
      sessionId: session.sessionId,
      added,
      workbooks: session.workbooks,
    });

    return {
      statusCode: 201,
      body: {
        ok: true,
        sessionId: session.sessionId,
        added,
        workbooks: session.workbooks,
        sheets: session.sheets,
      },
    };
  }

  async listSessionWorkbooks(
    sessionId: string,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return {
        statusCode: 404,
        body: { error: "Session not found", code: "SESSION_NOT_FOUND" },
      };
    }
    const workbooks = await session.runtime.listWorkbooks();
    session.workbooks = workbooks;
    session.lastActiveAt = Date.now();
    return {
      statusCode: 200,
      body: {
        sessionId: session.sessionId,
        workbooks,
      },
    };
  }

  /**
   * Promotes a Derived Workbook from `<sessionDir>/deliverables/` into the Workbook Workspace (`wb_N`).
   * Guards `static_only_uncached` (returns 409 `soft_blocked`) unless `allow_uncached_formulas: true`.
   */
  async promoteWorkbook(
    sessionId: string,
    params: PromoteWorkbookRequestParams,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return {
        statusCode: 404,
        body: { error: "Session not found", code: "SESSION_NOT_FOUND" },
      };
    }
    if (!params.artifact_path || !params.artifact_path.trim()) {
      return {
        statusCode: 400,
        body: {
          error: "Missing required 'artifact_path' (deliverable filename) to promote",
          code: ERROR_CODES.INVALID_PARAMS,
        },
      };
    }

    const env = await session.runtime.promoteWorkbook({
      artifact_path: params.artifact_path.trim(),
      ...(params.filename ? { filename: params.filename } : {}),
      ...(params.recalc_status ? { recalc_status: params.recalc_status } : {}),
      ...(params.allow_uncached_formulas !== undefined
        ? { allow_uncached_formulas: Boolean(params.allow_uncached_formulas) }
        : {}),
      max_upload_mb: Math.max(1, Math.ceil(this.maxUploadBytes / (1024 * 1024))),
    });

    session.lastActiveAt = Date.now();

    if (env.status === "soft_blocked") {
      return {
        statusCode: 409,
        body: {
          ok: false,
          status: "soft_blocked",
          error_code: env.error_code ?? ERROR_CODES.UNCACHED_FORMULA,
          ...(env.data ?? {}),
          gates_and_traps: env.gates_and_traps,
          next_actions: env.next_actions,
        },
      };
    }

    if (env.status !== "ok" || !env.data?.promoted) {
      const code =
        env.error_code === ERROR_CODES.WORKBOOK_NOT_FOUND
          ? 404
          : env.error_code === "FILE_TOO_LARGE"
            ? 413
            : 400;
      return {
        statusCode: code,
        body: {
          ok: false,
          status: env.status,
          error_code: env.error_code ?? ERROR_CODES.INTERNAL_ERROR,
          data: env.data,
          gates_and_traps: env.gates_and_traps,
        },
      };
    }

    session.workbooks = env.data.workbooks;
    session.emitEvent("workbooks_updated", {
      sessionId: session.sessionId,
      promoted: env.data.workbook,
      workbooks: session.workbooks,
    });

    return {
      statusCode: 201,
      body: {
        ok: true,
        status: "ok",
        ...env.data,
        gates_and_traps: env.gates_and_traps,
      },
    };
  }

  /**
   * Executes a chat turn on a session with optional per-request BYOK configuration
   * (`provider`, `apiKey`, `baseUrl`, `modelId`, `reasoningEffort`, `verifyPolicy`, `reportModel`).
   * Enforces SSRF validation upfront and guarantees zero API key persistence/leakage.
   */
  async sendChatMessage(
    sessionId: string,
    params: SendWebSessionChatParams,
  ): Promise<
    | {
        ok: true;
        statusCode: number;
        session: WebSession;
        startSeq: number;
        body: Record<string, unknown>;
      }
    | {
        ok: false;
        statusCode: number;
        body: Record<string, unknown>;
      }
  > {
    const prompt = (params.prompt ?? "").trim();
    if (!prompt) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          error: "Missing chat prompt",
          code: ERROR_CODES.INVALID_PARAMS,
        },
      };
    }

    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return {
        ok: false,
        statusCode: 404,
        body: { error: "Session not found", code: "SESSION_NOT_FOUND" },
      };
    }

    if (session.status === "running" || session.status === "clarification_pending") {
      return {
        ok: false,
        statusCode: 409,
        body: {
          error: "A turn is currently running or awaiting clarification for this session",
          code: "SESSION_BUSY",
        },
      };
    }

    const byokConfig: ByokSessionConfig | undefined =
      params.byok ??
      (params.provider || params.modelId || params.baseUrl || params.apiKey || params.reportModel
        ? {
            provider: params.provider ?? "openai",
            modelId: params.modelId ?? session.runtime.agent.state.model.id,
            ...(params.apiKey ? { apiKey: params.apiKey } : {}),
            ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
            ...(params.reportModel ? { reportModel: params.reportModel } : {}),
          }
        : undefined);

    const secretsToRedact = [
      byokConfig?.apiKey,
      byokConfig?.reportModel?.apiKey,
      params.apiKey,
      params.reportModel?.apiKey,
    ];

    const runtimeVerifyPolicy: SheetLensVerifyPolicy | undefined =
      params.verifyPolicy && params.verifyPolicy !== "off" ? params.verifyPolicy : undefined;

    if (byokConfig) {
      try {
        const resolved = resolveByokSessionModels(byokConfig, {
          ssrfOptions: {
            ...(this.allowPrivateBaseUrl !== undefined
              ? { allowPrivateBaseUrl: this.allowPrivateBaseUrl }
              : {}),
          },
        });
        await validateAndResolveSafeUrl(resolved.primary.model.baseUrl, {
          ...(this.allowPrivateBaseUrl !== undefined
            ? { allowPrivateBaseUrl: this.allowPrivateBaseUrl }
            : {}),
        });
        if (resolved.hasDedicatedReportModel) {
          await validateAndResolveSafeUrl(resolved.report.model.baseUrl, {
            ...(this.allowPrivateBaseUrl !== undefined
              ? { allowPrivateBaseUrl: this.allowPrivateBaseUrl }
              : {}),
          });
        }
        session.runtime.configureModelAndStream({
          model: resolved.primary.model,
          streamFn: resolved.primary.streamFn,
          reportModel: resolved.report.model,
          reportStreamFn: resolved.report.streamFn,
          ...(params.reasoningEffort ? { thinkingLevel: params.reasoningEffort } : {}),
          ...(runtimeVerifyPolicy ? { verifyPolicy: runtimeVerifyPolicy } : {}),
        });
      } catch (err) {
        if (err instanceof SsrfBlockedError) {
          return {
            ok: false,
            statusCode: err.code === "SSRF_INVALID_URL" ? 400 : 403,
            body: {
              error: redactSecrets(err.message, secretsToRedact),
              code: err.code,
            },
          };
        }
        return {
          ok: false,
          statusCode: 400,
          body: {
            error: redactSecrets(err instanceof Error ? err.message : String(err), secretsToRedact),
            code: ERROR_CODES.INVALID_PARAMS,
          },
        };
      }
    } else if (params.reasoningEffort || runtimeVerifyPolicy) {
      session.runtime.configureModelAndStream({
        ...(params.reasoningEffort ? { thinkingLevel: params.reasoningEffort } : {}),
        ...(runtimeVerifyPolicy ? { verifyPolicy: runtimeVerifyPolicy } : {}),
      });
    }

    if (Array.isArray(params.preloadPlaybooks)) {
      for (const name of params.preloadPlaybooks) {
        if (typeof name === "string" && name.trim()) {
          session.runtime.preloadPlaybook(name.trim());
        }
      }
    }

    if (params.verifyPolicy !== undefined) {
      if (params.verifyPolicy === "off") {
        session.verify = false;
      } else {
        session.verifyPolicy = params.verifyPolicy;
        if (params.verify === undefined) {
          session.verify = true;
        }
      }
    }
    if (params.verify !== undefined) {
      session.verify = Boolean(params.verify);
    }
    if (params.locale) {
      session.locale = normalizeLocale(params.locale);
    }

    const startSeq = session.events.length;
    const isInitial = !session.hasRunInitialTurn;
    session.userTurnCount += 1;
    session.question = prompt;
    if (!session.title || session.title.startsWith("Workspace ")) {
      session.title = prompt.slice(0, 72);
    }

    this.launchTurnExecution(
      session,
      prompt,
      isInitial ? "initial" : "followup",
      session.verify,
      session.verifyPolicy,
      secretsToRedact,
    );

    return {
      ok: true,
      statusCode: 200,
      session,
      startSeq,
      body: {
        ok: true,
        sessionId: session.sessionId,
        status: session.status,
        turnIndex: session.userTurnCount,
        verify: session.verify,
        verifyPolicy: session.verifyPolicy,
      },
    };
  }

  /**
   * Manually compacts the session context via `runtime.compact(focus?)`.
   */
  async compactSession(
    sessionId: string,
    focus?: string,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return {
        statusCode: 404,
        body: { error: "Session not found", code: "SESSION_NOT_FOUND" },
      };
    }

    if (session.status === "running" || session.status === "clarification_pending") {
      return {
        statusCode: 409,
        body: {
          error: "Cannot compact while a turn is running",
          code: "SESSION_BUSY",
        },
      };
    }

    const res = await session.runtime.compact(focus);
    return {
      statusCode: 200,
      body: {
        ok: true,
        sessionId: session.sessionId,
        tokensBefore: res.tokensBefore,
        tokensAfter: res.tokensAfter,
        preservedTables: res.preservedTables,
        preservedQueries: res.preservedQueries,
        thrashingGuarded: res.thrashingGuarded,
      },
    };
  }

  /**
   * Aborts an in-flight turn cleanly via `runtime.abort()` without losing completed ledger state.
   */
  abortSession(sessionId: string): { statusCode: number; body: Record<string, unknown> } {
    const session = this.sessions.get(sessionId);
    if (!session) {
      const meta = this.sessionStore.readMeta(sessionId);
      if (!meta) {
        return {
          statusCode: 404,
          body: { error: "Session not found", code: "SESSION_NOT_FOUND" },
        };
      }
      return {
        statusCode: 200,
        body: {
          ok: true,
          sessionId,
          aborted: false,
          status: meta.status,
        },
      };
    }

    const wasRunning =
      session.status === "running" || session.status === "clarification_pending";
    session.aborted = true;

    const pending = session.clarificationHandler.currentPending;
    if (pending) {
      pending.reject(new Error("Turn aborted by user"));
    }

    session.runtime.abort();
    session.status = "completed";

    try {
      this.sessionStore.saveLedger(session.sessionId, session.runtime.ledger);
    } catch (err) {
      // non-fatal
      console.warn(`[SheetLens] Failed to persist ledger on abort for session ${session.sessionId}:`, err instanceof Error ? err.message : String(err));
    }

    if (wasRunning) {
      const auditTrailer = session.runtime.buildAuditTrailer();
      session.emitEvent("turn_aborted", {
        sessionId: session.sessionId,
        turnIndex: session.userTurnCount,
      });
      session.emitEvent("session_complete", {
        sessionId: session.sessionId,
        turnIndex: session.userTurnCount,
        status: "completed",
        aborted: true,
        answerText: session.result?.finalText ?? "",
        outputText: session.result?.outputText ?? "",
        auditTrailer,
        deliverables: this.listDeliverables(session.sessionId),
      });
    }

    return {
      statusCode: 200,
      body: {
        ok: true,
        sessionId: session.sessionId,
        aborted: wasRunning,
        status: session.status,
        preservedTables: session.runtime.ledger.activeTables.size,
        preservedQueries: session.runtime.ledger.executedQueries.size,
      },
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

    session.emitEvent("clarification_resolved", {
      toolCallId,
      selected_option_id: optionId,
      note,
    });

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
    params: { workbookId?: string; sheet: string; startRow: number; endRow: number },
  ): Promise<{ statusCode: number; body: ToolEnvelope<ViewportSliceData> | Record<string, unknown> }> {
    const session = await this.ensureActiveSession(sessionId);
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
      ...(params.workbookId ? { workbook_id: params.workbookId } : {}),
      sheet: params.sheet,
      start_row: params.startRow,
      end_row: params.endRow,
    });
    if (envelope.status !== "ok") {
      const code =
        envelope.error_code === ERROR_CODES.SHEET_NOT_FOUND ||
        envelope.error_code === ERROR_CODES.WORKBOOK_NOT_FOUND
          ? 404
          : 400;
      return { statusCode: code, body: envelope };
    }
    return { statusCode: 200, body: envelope };
  }

  /**
   * M3 Tri-Linked Canvas: reads a Derived Workbook strictly confined in `<sessionDir>/deliverables/`
   * via Python Hybrid OOXML `_deliverable_grid` returning formula, cached_value, display_value, and recalc_status.
   */
  async getDeliverableGrid(
    sessionId: string,
    rawFilename: string,
    params: { sheet?: string; offset?: number; limit?: number } = {},
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const resolved = this.resolveDeliverableFile(sessionId, rawFilename);
    if (!resolved.ok) {
      return { statusCode: resolved.statusCode, body: { error: resolved.error } };
    }
    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return { statusCode: 404, body: { error: "Session not found", code: "SESSION_NOT_FOUND" } };
    }

    const offset = params.offset ?? 0;
    const limit = params.limit ?? 100;
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1) {
      return {
        statusCode: 400,
        body: {
          error: "Invalid offset or limit (must be integers with offset >= 0 and limit >= 1)",
          code: ERROR_CODES.INVALID_PARAMS,
        },
      };
    }

    const env: ToolEnvelope<DeliverableGridData> = await session.runtime.supervisor.deliverableGrid({
      filename: resolved.filename,
      ...(params.sheet ? { sheet: params.sheet } : {}),
      offset,
      limit,
    });
    session.lastActiveAt = Date.now();
    if (env.status !== "ok" || !env.data) {
      const code =
        env.error_code === ERROR_CODES.WORKBOOK_NOT_FOUND ||
        env.error_code === ERROR_CODES.SHEET_NOT_FOUND
          ? 404
          : 400;
      return { statusCode: code, body: { error: env.error_code ?? "Grid read failed", envelope: env } };
    }
    return {
      statusCode: 200,
      body: {
        ...env.data,
        gates_and_traps: env.gates_and_traps,
      },
    };
  }

  /**
   * M3 Tri-Linked Canvas: returns business-grade `Workbook Diff` and attached 4-bucket
   * `Reconciliation Summary` JSON for a Derived Workbook in `<sessionDir>/deliverables/`.
   */
  async getDeliverableDiff(
    sessionId: string,
    rawFilename: string,
    params: { recompute?: boolean; baseWorkbookId?: string } = {},
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const resolved = this.resolveDeliverableFile(sessionId, rawFilename);
    if (!resolved.ok) {
      return { statusCode: resolved.statusCode, body: { error: resolved.error } };
    }
    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return { statusCode: 404, body: { error: "Session not found", code: "SESSION_NOT_FOUND" } };
    }

    const env: ToolEnvelope<WorkbookDiffData> = await session.runtime.workbookDiff({
      filename: resolved.filename,
      ...(params.recompute ? { recompute: true } : {}),
      ...(params.baseWorkbookId ? { base_workbook_id: params.baseWorkbookId } : {}),
    });
    session.lastActiveAt = Date.now();
    if (env.status !== "ok" || !env.data) {
      const code = env.error_code === ERROR_CODES.WORKBOOK_NOT_FOUND ? 404 : 400;
      return { statusCode: code, body: { error: env.error_code ?? "Diff failed", envelope: env } };
    }
    const diff = env.data;
    return {
      statusCode: 200,
      body: {
        filename: resolved.filename,
        diff,
        reconciliation_summary: diff.reconciliation_summary ?? null,
      },
    };
  }

  /**
   * Lists immutable Evidence Report snapshots (`v1`, `v2`, ...) for a session.
   */
  listReportVersions(sessionId: string): { statusCode: number; body: Record<string, unknown> } {
    const session = this.sessions.get(sessionId);
    if (session) {
      const manifest = session.runtime.reportVersions.getManifest();
      return {
        statusCode: 200,
        body: {
          sessionId,
          activeVersion: manifest.activeVersion,
          versions: manifest.versions,
        },
      };
    }
    try {
      const bundle = this.sessionStore.loadSession(sessionId);
      if (!bundle) {
        return { statusCode: 404, body: { error: "Session not found", code: "SESSION_NOT_FOUND" } };
      }
      const store = new ReportVersionStore(bundle.sessionDir);
      const manifest = store.getManifest();
      return {
        statusCode: 200,
        body: {
          sessionId,
          activeVersion: manifest.activeVersion,
          versions: manifest.versions,
        },
      };
    } catch {
      return { statusCode: 404, body: { error: "Session not found", code: "SESSION_NOT_FOUND" } };
    }
  }

  /**
   * Rolls back the active Evidence Report version to an earlier immutable snapshot with zero LLM calls.
   */
  async rollbackReportVersion(
    sessionId: string,
    rawVersion: string,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const match = rawVersion.trim().match(/^v?(\d+)$/i);
    if (!match) {
      return {
        statusCode: 400,
        body: {
          error: `Invalid report version '${rawVersion}' (expected positive integer or 'vN')`,
          code: ERROR_CODES.INVALID_PARAMS,
        },
      };
    }
    const version = Number(match[1]);
    if (!Number.isInteger(version) || version < 1) {
      return {
        statusCode: 400,
        body: { error: "Report version must be >= 1", code: ERROR_CODES.INVALID_PARAMS },
      };
    }

    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return { statusCode: 404, body: { error: "Session not found", code: "SESSION_NOT_FOUND" } };
    }

    try {
      const rolled = session.runtime.rollbackReportVersion(version);
      const manifest = session.runtime.reportVersions.getManifest();
      session.lastActiveAt = Date.now();
      session.emitEvent("report_rolled_back", {
        sessionId: session.sessionId,
        version: rolled.version,
        activeVersion: manifest.activeVersion,
        filename: rolled.filename,
        title: rolled.title,
      });
      return {
        statusCode: 200,
        body: {
          ok: true,
          sessionId: session.sessionId,
          activeVersion: manifest.activeVersion,
          version: rolled.version,
          filename: rolled.filename,
          title: rolled.title,
          timestamp: rolled.timestamp,
          html: rolled.html,
          versions: manifest.versions,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isNotFound = /not found|missing on disk/i.test(msg);
      return {
        statusCode: isNotFound ? 404 : 400,
        body: { error: msg, code: ERROR_CODES.INVALID_PARAMS },
      };
    }
  }

  /**
   * Distills an uploaded reference HTML/text/screenshot description into a compact 5-token
   * `ReferenceStyleSummary` and attaches it to the session runtime.
   */
  async setReferenceStyle(
    sessionId: string,
    input: Partial<ReferenceStyleInput> & { filename?: string },
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return { statusCode: 404, body: { error: "Session not found", code: "SESSION_NOT_FOUND" } };
    }
    const content = typeof input.content === "string" ? input.content : "";
    if (!content.trim()) {
      return {
        statusCode: 400,
        body: { error: "Missing required reference style 'content'", code: ERROR_CODES.INVALID_PARAMS },
      };
    }
    const rawKind = String(input.kind ?? "text").trim().toLowerCase();
    const kind: ReferenceStyleInput["kind"] =
      rawKind === "html"
        ? "html"
        : rawKind === "screenshot_description" || rawKind === "screenshot"
          ? "screenshot_description"
          : "text";

    const summary = distillReferenceStyle({
      kind,
      content,
      ...(input.label || input.filename ? { label: input.label ?? input.filename } : {}),
    });
    session.runtime.setReferenceStyle(summary);
    session.lastActiveAt = Date.now();
    session.emitEvent("reference_style_updated", {
      sessionId: session.sessionId,
      referenceStyle: summary,
    });
    return {
      statusCode: 200,
      body: {
        ok: true,
        sessionId: session.sessionId,
        referenceStyle: summary,
      },
    };
  }

  /**
   * Exports a portable `TableRecipe` (`recipe.json`) capturing confirmed calibers,
   * structural overrides, column mappings, gate policies, playbooks, and 5-token design plan.
   */
  exportSessionRecipe(
    sessionId: string,
    options: { name?: string; description?: string } = {},
  ): { statusCode: number; body: Record<string, unknown> } {
    const sanitizeRecipeFilename = (name: string): string => {
      const slug = name
        .trim()
        .replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]+/g, "_")
        .replace(/^_+|_+$/g, "");
      return `${slug || `sheetlens_${sessionId.slice(0, 8)}`}.recipe.json`;
    };

    const session = this.sessions.get(sessionId);
    if (session) {
      const recipe: TableRecipe = session.runtime.exportRecipe({
        ...(options.name ? { name: options.name } : {}),
        ...(options.description ? { description: options.description } : {}),
      });
      session.lastActiveAt = Date.now();
      return {
        statusCode: 200,
        body: {
          ok: true,
          sessionId: session.sessionId,
          filename: sanitizeRecipeFilename(recipe.name),
          recipe,
        },
      };
    }

    try {
      const bundle = this.sessionStore.loadSession(sessionId);
      if (!bundle || !bundle.ledger) {
        return { statusCode: 404, body: { error: "Session not found", code: "SESSION_NOT_FOUND" } };
      }
      const recipe: TableRecipe = exportTableRecipe({
        ledger: bundle.ledger,
        ...(options.name ? { name: options.name } : {}),
        ...(options.description ? { description: options.description } : {}),
      });
      return {
        statusCode: 200,
        body: {
          ok: true,
          sessionId,
          filename: sanitizeRecipeFilename(recipe.name),
          recipe,
        },
      };
    } catch {
      return { statusCode: 404, body: { error: "Session not found", code: "SESSION_NOT_FOUND" } };
    }
  }

  /**
   * Validates and applies a `TableRecipe` to the active session, running deterministic
   * schema-drift detection against currently loaded workbooks before execution.
   */
  async applySessionRecipe(
    sessionId: string,
    rawRecipe: unknown,
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const session = await this.ensureActiveSession(sessionId);
    if (!session) {
      return { statusCode: 404, body: { error: "Session not found", code: "SESSION_NOT_FOUND" } };
    }

    let parsed: TableRecipe;
    try {
      parsed = parseTableRecipe(rawRecipe);
    } catch (err) {
      return {
        statusCode: 400,
        body: {
          error: err instanceof Error ? err.message : String(err),
          code: ERROR_CODES.INVALID_PARAMS,
        },
      };
    }

    const applied = await session.runtime.applyRecipe(parsed);
    const drift: RecipeSchemaDriftReport = applied.driftReport;
    session.lastActiveAt = Date.now();
    session.emitEvent("recipe_applied", {
      sessionId: session.sessionId,
      recipeName: applied.recipe.name,
      drift,
      preloadedPlaybooks: applied.preloadedPlaybooks,
    });

    return {
      statusCode: 200,
      body: {
        ok: true,
        applied: true,
        sessionId: session.sessionId,
        recipe: applied.recipe,
        drift,
        preloadedPlaybooks: applied.preloadedPlaybooks,
      },
    };
  }

  /**
   * Builds a one-click `.zip` deliverable bundle combining verified Derived Workbook(s),
   * latest active offline Evidence Report HTML, AUDIT_AND_RECONCILIATION_SUMMARY.md,
   * and optional portable `recipe.json`.
   */
  buildSessionBundleZip(
    sessionId: string,
  ):
    | { ok: true; filename: string; zipBuffer: Buffer; includedFiles: string[] }
    | { ok: false; statusCode: number; error: string } {
    const session = this.sessions.get(sessionId);
    if (session) {
      const ledger = session.runtime.ledger;
      const workbooks =
        session.workbooks.length > 0 ? session.workbooks : ledger.listWorkbooks();
      const auditTrailer = session.result?.auditTrailer ?? session.runtime.buildAuditTrailer();
      const hasRecipeData =
        ledger.activeTables.size > 0 ||
        ledger.clarifications.length > 0 ||
        Boolean(ledger.lastReportDesignPlan) ||
        Boolean(session.runtime.getActiveRecipe());
      const recipe = hasRecipeData ? session.runtime.exportRecipe() : null;
      const built = buildDeliverableBundleZip({
        sessionId: session.sessionId,
        title: session.title,
        sessionDir: session.sessionDir,
        workbooks,
        ledger,
        auditTrailer,
        recipe,
      });
      session.lastActiveAt = Date.now();
      return { ok: true, ...built };
    }

    try {
      const bundle = this.sessionStore.loadSession(sessionId);
      if (!bundle) {
        return { ok: false, statusCode: 404, error: "Session not found" };
      }
      const ledger = bundle.ledger;
      const workbooks = ledger ? ledger.listWorkbooks() : [];
      const auditTrailer = ledger ? ledger.buildMechanicalAuditTrailer() : null;
      const built = buildDeliverableBundleZip({
        sessionId: bundle.sessionId,
        title: bundle.meta?.title ?? bundle.meta?.workbookName ?? bundle.sessionId,
        sessionDir: bundle.sessionDir,
        workbooks,
        ledger,
        auditTrailer,
      });
      return { ok: true, ...built };
    } catch (err) {
      console.warn(
        `[SheetLens] Failed to build bundle.zip for session '${sessionId}':`,
        err instanceof Error ? err.message : String(err),
      );
      return { ok: false, statusCode: 404, error: "Session not found" };
    }
  }

  /**
   * Resolves full Cell Provenance for a query (`q_01`, ...) so the Source Grid can immediately
   * switch workbooks/sheets and color-code participating rows, excluded subtotals, and hidden rows.
   */
  getQueryProvenance(
    sessionId: string,
    queryId: string,
  ): { statusCode: number; body: Record<string, unknown> } {
    const session = this.sessions.get(sessionId);
    let ledger: SessionLedger | null = session?.runtime.ledger ?? null;
    if (!ledger) {
      try {
        ledger = this.sessionStore.loadSession(sessionId)?.ledger ?? null;
      } catch (err) {
        console.warn(
          `[SheetLens] Failed to load session '${sessionId}' while resolving provenance:`,
          err instanceof Error ? err.message : String(err),
        );
        ledger = null;
      }
    }
    if (!ledger) {
      return { statusCode: 404, body: { error: "Session not found", code: "SESSION_NOT_FOUND" } };
    }

    const q = ledger.executedQueries.get(queryId);
    if (!q) {
      return {
        statusCode: 404,
        body: { error: `Query '${queryId}' not found in session ledger`, code: "QUERY_NOT_FOUND" },
      };
    }

    const prov = q.provenance;
    const primaryTableId = q.table_ids[0] ?? prov?.tables?.[0] ?? null;
    const tableRec = primaryTableId ? ledger.activeTables.get(primaryTableId) : undefined;

    const participatingRowSet = new Set<number>();
    const highlightCells = new Set<string>();
    let targetWorkbookId: string =
      tableRec?.workbook_id ??
      (primaryTableId && prov?.workbooks?.[primaryTableId]) ??
      "wb_01";
    let targetSheet: string = tableRec?.sheet ?? "";

    if (prov?.exact_cells) {
      for (const group of prov.exact_cells) {
        if (group.workbook_id && !targetWorkbookId) targetWorkbookId = group.workbook_id;
        if (group.sheet && !targetSheet) targetSheet = group.sheet;
        for (const cell of group.cells ?? []) {
          highlightCells.add(cell);
          const m = cell.match(/(\d+)$/);
          if (m) participatingRowSet.add(Number(m[1]));
        }
      }
    }
    if (prov?.group_ranges) {
      for (const grp of prov.group_ranges) {
        if (grp.workbook_id && !targetWorkbookId) targetWorkbookId = grp.workbook_id;
        if (grp.sheet && !targetSheet) targetSheet = grp.sheet;
        if (Array.isArray(grp.row_ranges)) {
          for (const pair of grp.row_ranges) {
            if (Array.isArray(pair) && pair.length >= 2) {
              const lo = Number(pair[0]);
              const hi = Number(pair[1]);
              const capHi = Math.min(hi, lo + 2000);
              for (let r = lo; r <= capHi; r++) {
                participatingRowSet.add(r);
              }
            }
          }
        }
      }
    }

    const excludedSummaryRows =
      (prov?.excluded_summary_rows && prov.excluded_summary_rows.length > 0
        ? prov.excluded_summary_rows
        : (tableRec?.excluded_summary_rows ?? []).map((s) => ({
            workbook_id: tableRec?.workbook_id ?? targetWorkbookId,
            table_id: tableRec?.table_id ?? primaryTableId ?? "",
            sheet: tableRec?.sheet ?? targetSheet,
            row: s.row,
            level: s.level,
          }))) ?? [];

    const excludedHiddenRows = new Set<number>();
    for (const tid of q.table_ids) {
      const t = ledger.activeTables.get(tid);
      if (t) {
        for (const hr of t.excluded_hidden_rows ?? []) {
          excludedHiddenRows.add(hr);
        }
      }
    }

    const anomalyCells = new Set<string>();
    for (const tid of q.table_ids) {
      const t = ledger.activeTables.get(tid);
      if (t) {
        for (const gv of t.gate_verdicts ?? []) {
          if (gv.verdict !== "PASS") {
            for (const c of gv.cells ?? []) anomalyCells.add(c);
          }
        }
      }
    }

    return {
      statusCode: 200,
      body: {
        query_id: q.query_id,
        sql: q.sql,
        table_ids: q.table_ids,
        columns: q.columns,
        total_rows: q.total_rows,
        preview_rows: q.preview_rows,
        workbook_id: targetWorkbookId,
        sheet: targetSheet,
        granularity: prov?.granularity ?? "query_scoped",
        exact_cells: prov?.exact_cells ?? null,
        group_ranges: prov?.group_ranges ?? null,
        participating_rows: [...participatingRowSet].sort((a, b) => a - b),
        highlight_cells: [...highlightCells],
        excluded_summary_rows: excludedSummaryRows,
        excluded_hidden_rows: [...excludedHiddenRows].sort((a, b) => a - b),
        anomaly_cells: [...anomalyCells],
        query_traps: q.query_traps ?? [],
      },
    };
  }

  private listDeliverablesFromLedgerAndDir(
    sessionId: string,
    sessionDir: string,
    ledger: SessionLedger | null,
  ): DeliverableEntry[] {
    const entries: DeliverableEntry[] = [];
    const seenFiles = new Set<string>();

    for (const d of ledger?.deliverables ?? []) {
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

    const deliverablesDir = path.join(sessionDir, "deliverables");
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

  listDeliverables(sessionId: string): DeliverableEntry[] {
    const session = this.sessions.get(sessionId);
    if (session) {
      return this.listDeliverablesFromLedgerAndDir(
        sessionId,
        session.sessionDir,
        session.runtime.ledger,
      );
    }
    try {
      const bundle = this.sessionStore.loadSession(sessionId);
      if (!bundle) return [];
      return this.listDeliverablesFromLedgerAndDir(
        sessionId,
        bundle.sessionDir,
        bundle.ledger,
      );
    } catch {
      return [];
    }
  }

  resolveDeliverableFile(
    sessionId: string,
    rawFilename: string,
  ):
    | { ok: true; filePath: string; filename: string; contentType: string }
    | { ok: false; statusCode: number; error: string } {
    const session = this.sessions.get(sessionId);
    let sessionDir = session?.sessionDir;
    if (!sessionDir) {
      try {
        const bundle = this.sessionStore.loadSession(sessionId);
        if (bundle) sessionDir = bundle.sessionDir;
      } catch (err) {
        console.warn(`[SheetLens] Invalid sessionId '${sessionId}' while resolving deliverable:`, err instanceof Error ? err.message : String(err));
      }
    }
    if (!sessionDir) {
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

    const deliverablesDir = path.resolve(sessionDir, "deliverables");
    const targetPath = path.resolve(deliverablesDir, decoded);
    if (!targetPath.startsWith(deliverablesDir + path.sep)) {
      return { ok: false, statusCode: 403, error: "Path traversal outside deliverables directory forbidden" };
    }

    if (!fs.existsSync(targetPath)) {
      return { ok: false, statusCode: 404, error: `Deliverable '${decoded}' not found` };
    }
    const lstat = fs.lstatSync(targetPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return { ok: false, statusCode: 403, error: "Symlinks and non-file deliverables are forbidden" };
    }
    const realDeliverables = fs.realpathSync(deliverablesDir);
    const realTarget = fs.realpathSync(targetPath);
    if (!realTarget.startsWith(realDeliverables + path.sep)) {
      return { ok: false, statusCode: 403, error: "Resolved deliverable escapes deliverables directory" };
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

  /**
   * Resolves a nested or flat artifact path strictly confined within `<sessionDir>/deliverables/`.
   * Rejects `..`, backslashes, null bytes, and symlinks with HTTP 403.
   */
  resolveArtifactFile(
    sessionId: string,
    rawRelativePath: string,
  ):
    | { ok: true; filePath: string; filename: string; contentType: string }
    | { ok: false; statusCode: number; error: string } {
    const session = this.sessions.get(sessionId);
    let sessionDir = session?.sessionDir;
    if (!sessionDir) {
      try {
        const bundle = this.sessionStore.loadSession(sessionId);
        if (bundle) sessionDir = bundle.sessionDir;
      } catch (err) {
        console.warn(`[SheetLens] Invalid sessionId '${sessionId}' while resolving artifact:`, err instanceof Error ? err.message : String(err));
      }
    }
    if (!sessionDir) {
      return { ok: false, statusCode: 404, error: "Session not found" };
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawRelativePath);
    } catch {
      return { ok: false, statusCode: 400, error: "Malformed artifact path encoding" };
    }

    const normalizedRel = decoded.replace(/^\/+/, "");
    if (
      !normalizedRel ||
      normalizedRel.includes("..") ||
      normalizedRel.includes("\\") ||
      normalizedRel.includes("\0")
    ) {
      return { ok: false, statusCode: 403, error: "Path traversal or invalid artifact path forbidden" };
    }

    const deliverablesDir = path.resolve(sessionDir, "deliverables");
    const targetPath = path.resolve(deliverablesDir, normalizedRel);
    if (!targetPath.startsWith(deliverablesDir + path.sep)) {
      return { ok: false, statusCode: 403, error: "Path traversal outside deliverables directory forbidden" };
    }

    if (!fs.existsSync(targetPath)) {
      return { ok: false, statusCode: 404, error: `Artifact '${normalizedRel}' not found` };
    }
    const lstat = fs.lstatSync(targetPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return { ok: false, statusCode: 403, error: "Symlinks and non-file artifacts are forbidden" };
    }

    const realDeliverables = fs.realpathSync(deliverablesDir);
    const realTarget = fs.realpathSync(targetPath);
    if (!realTarget.startsWith(realDeliverables + path.sep)) {
      return { ok: false, statusCode: 403, error: "Resolved artifact escapes deliverables directory" };
    }

    const filename = path.basename(targetPath);
    const ext = path.extname(filename).toLowerCase();
    const contentType =
      ext === ".html"
        ? "text/html; charset=utf-8"
        : ext === ".csv"
          ? "text/csv; charset=utf-8"
          : ext === ".xlsx" || ext === ".xlsm"
            ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            : ext === ".json"
              ? "application/json; charset=utf-8"
              : ext === ".md"
                ? "text/markdown; charset=utf-8"
                : ext === ".svg"
                  ? "image/svg+xml; charset=utf-8"
                  : ext === ".png"
                    ? "image/png"
                    : ext === ".zip"
                      ? "application/zip"
                      : "application/octet-stream";

    return {
      ok: true,
      filePath: realTarget,
      filename,
      contentType,
    };
  }

  private buildLedgerView(ledger: SessionLedger): {
    exploreCallCount: number;
    currentPlan: PlanSnapshot | null;
    tables: Record<string, unknown>;
    queries: Record<string, unknown>;
    clarifications: unknown[];
    criticVerdicts: CriticVerdictRecord[];
    criticUnresolvedConflict: boolean;
  } {
    const queries: Record<string, unknown> = {};
    for (const [qid, q] of ledger.executedQueries.entries()) {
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
    for (const [tid, t] of ledger.activeTables.entries()) {
      tables[tid] = {
        workbook_id: t.workbook_id ?? "wb_01",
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
      exploreCallCount: ledger.exploreCallCount,
      currentPlan: ledger.currentPlan,
      tables,
      queries,
      clarifications: ledger.clarifications,
      criticVerdicts: ledger.criticVerdicts,
      criticUnresolvedConflict: ledger.criticUnresolvedConflict,
    };
  }

  getSessionSnapshot(sessionId: string): Record<string, unknown> | undefined {
    const session = this.sessions.get(sessionId);
    if (session) {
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

      const persistedMeta =
        this.sessionStore.readMeta(sessionId) ??
        session.runtime.sessionStore?.readMeta(sessionId) ??
        null;
      const turnCount = Math.max(
        session.userTurnCount,
        persistedMeta?.turnCount ?? 0,
        1,
      );

      const reportManifest = session.runtime.reportVersions.getManifest();
      return {
        sessionId: session.sessionId,
        title: session.title,
        status: session.status,
        workbookName: session.workbookName,
        workbooks: session.workbooks.length > 0 ? session.workbooks : session.runtime.ledger.listWorkbooks(),
        activeModelId: session.runtime.agent.state.model.id,
        question: session.question,
        verify: session.verify,
        verifyPolicy: session.verifyPolicy,
        locale: session.locale,
        turnCount,
        turnsUsed: session.result?.turnCount ?? session.runtime.currentTurnCount,
        maxTurns: session.result?.maxTurns ?? session.runtime.maxTurnsLimit,
        hitTurnCap: session.result?.hitTurnCap ?? false,
        stoppedReason: session.result?.stoppedReason ?? (session.error ? "error" : "completed"),
        currentPlan: session.runtime.ledger.currentPlan,
        thinking: session.thinkingState,
        sheets: session.runtime.ledger.workbookMeta?.sheets.map((s) => s.name) ?? session.sheets,
        sheetMaps: session.runtime.ledger.workbookMeta?.sheets ?? session.sheetMaps,
        answerText: session.result?.finalText ?? "",
        outputText: session.result?.outputText ?? "",
        auditTrailer,
        ledger: this.buildLedgerView(session.runtime.ledger),
        deliverables: this.listDeliverables(session.sessionId),
        reportVersions: reportManifest.versions,
        activeReportVersion: reportManifest.activeVersion,
        referenceStyle: session.runtime.getReferenceStyle() ?? null,
        activeRecipe: session.runtime.getActiveRecipe() ?? null,
        recipeDrift: session.runtime.getAppliedRecipeDriftReport() ?? null,
        pendingClarification,
        error: session.error ?? null,
      };
    }

    // Fallback to disk-persisted bundle in SessionStore
    let bundle: LoadedSessionBundle | null = null;
    try {
      bundle = this.sessionStore.loadSession(sessionId);
    } catch {
      return undefined;
    }
    if (!bundle || (!bundle.meta && !bundle.ledger)) {
      return undefined;
    }

    const ledger = bundle.ledger;
    const auditTrailer = ledger ? ledger.buildMechanicalAuditTrailer() : null;
    const locale = normalizeLocale(this.options.locale);

    let lastAnswerText = "";
    let lastThinkingText = "";
    for (const rec of bundle.rollout) {
      if (rec.type === "assistant_message") {
        if (typeof rec.payload.text === "string" && rec.payload.text.trim()) {
          lastAnswerText = rec.payload.text.trim();
        }
        if (typeof rec.payload.thinking === "string" && rec.payload.thinking.trim()) {
          lastThinkingText = rec.payload.thinking.trim();
        }
      }
    }

    return {
      sessionId: bundle.sessionId,
      title: bundle.meta?.title ?? bundle.meta?.workbookName ?? bundle.sessionId,
      status: bundle.meta?.status ?? "completed",
      workbookName:
        bundle.meta?.workbookName ??
        ledger?.workbookMeta?.workbook_name ??
        (bundle.meta?.workbookPath ? path.basename(bundle.meta.workbookPath) : ""),
      question: bundle.meta?.title ?? "",
      verify: bundle.meta?.verify ?? false,
      locale,
      turnCount: Math.max(1, bundle.meta?.turnCount ?? 1),
      currentPlan: ledger?.currentPlan ?? null,
      thinking: {
        level: "auto",
        active: false,
        actor: lastThinkingText ? "analyst" : null,
        fullThinking: lastThinkingText,
      } satisfies WebThinkingState,
      sheets: ledger?.workbookMeta?.sheets.map((s) => s.name) ?? [],
      sheetMaps: ledger?.workbookMeta?.sheets ?? [],
      answerText: lastAnswerText,
      outputText: lastAnswerText,
      auditTrailer,
      ledger: ledger
        ? this.buildLedgerView(ledger)
        : {
            exploreCallCount: 0,
            currentPlan: null,
            tables: {},
            queries: {},
            clarifications: [],
            criticVerdicts: [],
            criticUnresolvedConflict: false,
          },
      deliverables: this.listDeliverablesFromLedgerAndDir(
        bundle.sessionId,
        bundle.sessionDir,
        ledger,
      ),
      pendingClarification: null,
      error: null,
    };
  }

  /**
   * Closes idle sessions whose `lastActiveAt` exceeds `sessionTtlMs` and cleans up ephemeral
   * workspace directories when owned by this manager. Active running sessions are untouched.
   */
  async cleanupExpiredSessions(nowMs = Date.now()): Promise<string[]> {
    const expiredIds: string[] = [];
    for (const [id, session] of this.sessions.entries()) {
      if (session.attachedExternal) continue;
      if (session.status === "running" || session.status === "clarification_pending") continue;
      if (nowMs - session.lastActiveAt > this.sessionTtlMs) {
        expiredIds.push(id);
      }
    }

    for (const id of expiredIds) {
      const session = this.sessions.get(id);
      if (!session) continue;
      this.sessions.delete(id);
      session.subscribers.clear();
      session.runtime.abort();
      try {
        await session.runtime.close();
      } catch (err) {
        console.warn(`[SheetLens] Error closing expired session ${id}:`, err instanceof Error ? err.message : String(err));
      }
      if (this.ownsSessionsDir) {
        try {
          fs.rmSync(session.sessionDir, { recursive: true, force: true });
        } catch (err) {
          console.warn(`[SheetLens] Failed to remove expired sessionDir ${session.sessionDir}:`, err instanceof Error ? err.message : String(err));
        }
      }
    }

    return expiredIds;
  }

  async closeAll(): Promise<void> {
    const allSessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const s of allSessions) {
      const pending = s.clarificationHandler.currentPending;
      if (pending) {
        pending.reject(new Error("Server shutting down"));
      }
      s.subscribers.clear();
      if (!s.attachedExternal) {
        s.runtime.abort();
        try {
          await s.runtime.close();
        } catch (err) {
          console.warn(`[SheetLens] Error closing runtime for session ${s.sessionId}:`, err instanceof Error ? err.message : String(err));
        }
      }
    }
    if (this.ownsSessionsDir) {
      try {
        fs.rmSync(this.sessionsDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(`[SheetLens] Failed to remove temp sessionsDir ${this.sessionsDir}:`, err instanceof Error ? err.message : String(err));
      }
    }
  }
}
