import crypto from "node:crypto";
import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type StreamFn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  ERROR_CODES,
  type CriticVerdictRecord,
  type ExportDeliverableParams,
  type NormalizeRegionParams,
  type PeekRegionData,
  type QueryCanonicalParams,
  type RequestClarificationParams,
  type ToolEnvelope,
} from "../contracts.js";
import { WorkerSupervisor, type WorkerSupervisorOptions } from "../worker/supervisor.js";
import type { ClarificationHandler } from "./clarification.js";
import {
  buildVerificationPacket,
  DEFAULT_CRITIC_MAX_STEPS,
  DEFAULT_MAX_CRITIC_RETRIES,
  formatCriticRetryPrompt,
  runIndependentCritic,
  type IndependentCriticResult,
} from "./critic.js";
import { SessionLedger, type MechanicalAuditTrailer } from "./ledger.js";
import { extractReportQueryIds, extractSqlTables } from "./sql-tables.js";
import { createSheetLensTools, type SheetLensToolDetails } from "./tools.js";

export const DEFAULT_MAX_TURNS = 15;
export const DEFAULT_PEEK_FOLD_AFTER_TURNS = 4;

export const DEFAULT_ANALYST_SYSTEM_PROMPT = `You are SheetLens, an autonomous spreadsheet investigation and verifiable analysis agent.
Follow these rules strictly:
1. Always inspect the workbook structure first with inspect_workbook, search_workbook, or peek_region before normalizing, querying, or calling request_clarification.
2. Convert messy Table Regions into Canonical Tables using normalize_region before running analytical SQL. Inspect gate verdicts, reconciliation checks, and table traps carefully.
3. Execute calculations via read-only DuckDB SQL using query_canonical and cite query handles like [q_01].
4. Never fabricate or extrapolate unqueried numbers, and do not author your own audit trailer—the runtime appends the authoritative Audit Trailer automatically.`;

export function createPlaceholderModel(id = "sheetlens-runtime"): Model<Api> {
  return {
    id,
    name: id,
    api: "faux",
    provider: "faux",
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8192,
  };
}

export interface SheetLensRuntimeOptions {
  sessionId?: string;
  sessionDir: string;
  workbookPath?: string;
  model?: Model<Api>;
  thinkingLevel?: ThinkingLevel;
  streamFn: StreamFn;
  clarificationHandler: ClarificationHandler;
  maxTurns?: number;
  peekFoldAfterTurns?: number;
  systemPrompt?: string;
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  supervisorOptions?: Omit<WorkerSupervisorOptions, "sessionDir" | "workbookPath">;
  verify?: boolean;
  maxCriticRetries?: number;
  criticModel?: Model<Api>;
  criticStreamFn?: StreamFn;
  criticMaxSteps?: number;
  criticSystemPrompt?: string;
  onCriticEvent?: (event: AgentEvent) => void | Promise<void>;
}

export interface SheetLensRunOptions {
  verify?: boolean;
  maxCriticRetries?: number;
}

export interface SheetLensRunResult {
  sessionId: string;
  finalText: string;
  auditTrailer: MechanicalAuditTrailer;
  auditTrailerText: string;
  outputText: string;
  messages: AgentMessage[];
  turnCount: number;
  hitTurnCap: boolean;
  criticVerdicts: CriticVerdictRecord[];
  criticResults: IndependentCriticResult[];
}

function extractTextFromAssistant(message: AssistantMessage | undefined): string {
  if (!message) return "";
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function findLastAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant") {
      return m as AssistantMessage;
    }
  }
  return undefined;
}

export function formatAuditTrailerMarkdown(trailer: MechanicalAuditTrailer): string {
  const lines: string[] = [
    "---",
    "### SheetLens Mechanical Audit Trailer",
    `- session_id: \`${trailer.session_id}\``,
    `- unverified_by_sql: \`${String(trailer.unverified_by_sql)}\``,
    `- referenced_table_ids: ${trailer.referenced_table_ids.length > 0 ? trailer.referenced_table_ids.map((id) => `\`${id}\``).join(", ") : "none"}`,
    `- executed_queries: ${trailer.queries.length}`,
    `- gate_overrides: ${trailer.gate_overrides.length}`,
    `- reconciliation_mismatches: ${trailer.reconciliation_mismatches.length}`,
    `- ambiguity_points: ${trailer.ambiguity_points.length}`,
    `- critic_verdicts: ${trailer.critic_verdicts.length}`,
    `- critic_unresolved_conflict: \`${String(trailer.critic_unresolved_conflict)}\``,
  ];

  if (trailer.critic_verdicts.length > 0) {
    for (const v of trailer.critic_verdicts) {
      lines.push(`  - critic attempt ${v.attempt}: \`${v.status}\` (findings=${v.findings.length})`);
    }
  }

  if (trailer.critic_unresolved_conflict) {
    const lastVerdict = trailer.critic_verdicts[trailer.critic_verdicts.length - 1];
    lines.push("");
    lines.push("> [!WARNING] CRITIC_UNRESOLVED_CONFLICT");
    lines.push(
      "> Independent Critic verification still returned FAIL after bounded Analyst retry. Review the unresolved findings below before trusting any numbers:",
    );
    for (const f of lastVerdict?.findings ?? []) {
      lines.push(
        `> - [${f.severity.toUpperCase()}] ${f.kind}${f.evidence_query_id ? ` (${f.evidence_query_id})` : ""}: ${f.detail}`,
      );
    }
  }

  if (trailer.unverified_by_sql && trailer.touched_region_hazards.length > 0) {
    lines.push("- touched_region_hazards:");
    for (const h of trailer.touched_region_hazards) {
      lines.push(
        `  - ${h.tool} (${h.sheet}${h.range ? `!${h.range}` : ""}): hidden_rows=${h.hidden_rows}, filtered_rows=${h.filtered_rows}, formula_errors=${h.formula_errors}, uncached_formulas=${h.uncached_formulas}, comments=${h.comments}`,
      );
    }
  }

  lines.push("```json");
  lines.push(JSON.stringify(trailer, null, 2));
  lines.push("```");
  return lines.join("\n");
}

/**
 * Top-level autonomous Spreadsheet Investigation Runtime built on Pi 1.7.0.
 *
 * Enforces protocol guardrails in code (`beforeToolCall`, `afterToolCall`,
 * `transformContext`, `finishTurn`, `toolExecution: "sequential"`), owns the
 * authoritative `SessionLedger`, supervises the persistent Python worker, and
 * appends the mechanical Audit Trailer.
 */
export class SheetLensRuntime {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly workbookPath?: string;
  readonly ledger: SessionLedger;
  readonly supervisor: WorkerSupervisor;
  readonly clarificationHandler: ClarificationHandler;
  readonly agent: Agent;

  private readonly maxTurns: number;
  private readonly peekFoldAfterTurns: number;
  private readonly verify: boolean;
  private readonly maxCriticRetries: number;
  private readonly criticModel: Model<Api>;
  private readonly criticStreamFn: StreamFn;
  private readonly criticMaxSteps: number;
  private readonly criticSystemPrompt?: string;
  private readonly getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  private readonly thinkingLevel: ThinkingLevel;
  private readonly onCriticEvent?: (event: AgentEvent) => void | Promise<void>;

  private turnCount = 0;
  private hitTurnCap = false;
  private activeClarificationRunning = false;
  private clarificationTurnAssistantMsg: AssistantMessage | null = null;

  constructor(options: SheetLensRuntimeOptions) {
    this.sessionId = options.sessionId ?? crypto.randomUUID();
    this.sessionDir = options.sessionDir;
    this.workbookPath = options.workbookPath;
    this.maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
    this.peekFoldAfterTurns = options.peekFoldAfterTurns ?? DEFAULT_PEEK_FOLD_AFTER_TURNS;
    this.verify = options.verify ?? false;
    this.maxCriticRetries = options.maxCriticRetries ?? DEFAULT_MAX_CRITIC_RETRIES;
    const primaryModel = options.model ?? createPlaceholderModel();
    this.criticModel = options.criticModel ?? primaryModel;
    this.criticStreamFn = options.criticStreamFn ?? options.streamFn;
    this.criticMaxSteps = options.criticMaxSteps ?? DEFAULT_CRITIC_MAX_STEPS;
    this.criticSystemPrompt = options.criticSystemPrompt;
    this.getApiKey = options.getApiKey;
    this.thinkingLevel = options.thinkingLevel ?? "off";
    this.onCriticEvent = options.onCriticEvent;
    this.clarificationHandler = options.clarificationHandler;
    this.ledger = new SessionLedger(this.sessionId);

    this.supervisor = new WorkerSupervisor({
      ...options.supervisorOptions,
      sessionDir: options.sessionDir,
      workbookPath: options.workbookPath,
    });

    const tools = createSheetLensTools({
      supervisor: this.supervisor,
      ledger: this.ledger,
      clarificationHandler: this.clarificationHandler,
    });

    this.agent = new Agent({
      sessionId: this.sessionId,
      streamFn: options.streamFn,
      getApiKey: options.getApiKey,
      toolExecution: "sequential",
      initialState: {
        systemPrompt: options.systemPrompt ?? DEFAULT_ANALYST_SYSTEM_PROMPT,
        model: primaryModel,
        thinkingLevel: this.thinkingLevel,
        tools,
      },
      beforeToolCall: async ({ assistantMessage, toolCall, args }) => {
        return this.handleBeforeToolCall(assistantMessage, toolCall.name, args);
      },
      afterToolCall: async ({ toolCall, args, result }) => {
        if (toolCall.name === "request_clarification") {
          this.activeClarificationRunning = false;
        }
        const envelope = result.structuredContent as any;
        if (envelope && typeof envelope === "object" && "status" in envelope) {
          this.ledger.recordToolResult(toolCall.name, args, envelope, toolCall.id);
        }
        return undefined;
      },
      transformContext: async (messages) => {
        return this.foldContextMessages(messages);
      },
      finishTurn: async () => {
        this.activeClarificationRunning = false;
        this.clarificationTurnAssistantMsg = null;
        this.turnCount += 1;
        if (this.turnCount >= this.maxTurns) {
          this.hitTurnCap = true;
          return { action: "end" };
        }
        return undefined;
      },
    });
  }

  subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void {
    return this.agent.subscribe(listener);
  }

  abort(): void {
    this.agent.abort();
  }

  async startWorker() {
    return this.supervisor.start();
  }

  async close(): Promise<void> {
    await this.supervisor.close();
  }

  async run(userPrompt: string, options?: SheetLensRunOptions): Promise<SheetLensRunResult> {
    this.turnCount = 0;
    this.hitTurnCap = false;
    this.activeClarificationRunning = false;
    this.clarificationTurnAssistantMsg = null;

    await this.supervisor.ensureStarted();
    await this.agent.prompt(userPrompt);

    let totalTurnCount = this.turnCount;
    let anyHitTurnCap = this.hitTurnCap;
    const criticResults: IndependentCriticResult[] = [];

    const shouldVerify = options?.verify ?? this.verify;
    const maxRetries = Math.max(0, options?.maxCriticRetries ?? this.maxCriticRetries);

    if (shouldVerify) {
      let attempt = 1;
      let packet = buildVerificationPacket(
        extractTextFromAssistant(findLastAssistantMessage(this.agent.state.messages)),
        this.ledger,
      );
      let criticRes = await runIndependentCritic({
        packet,
        attempt,
        supervisor: this.supervisor,
        ledger: this.ledger,
        model: this.criticModel,
        streamFn: this.criticStreamFn,
        maxSteps: this.criticMaxSteps,
        thinkingLevel: this.thinkingLevel,
        systemPrompt: this.criticSystemPrompt,
        getApiKey: this.getApiKey,
        onEvent: this.onCriticEvent,
      });
      criticResults.push(criticRes);
      this.ledger.recordCriticVerdict(criticRes.verdict);

      let retriesUsed = 0;
      while (criticRes.verdict.status === "FAIL" && retriesUsed < maxRetries) {
        retriesUsed += 1;
        this.turnCount = 0;
        this.hitTurnCap = false;
        this.activeClarificationRunning = false;
        this.clarificationTurnAssistantMsg = null;

        await this.agent.prompt(formatCriticRetryPrompt(criticRes.verdict));
        totalTurnCount += this.turnCount;
        anyHitTurnCap = anyHitTurnCap || this.hitTurnCap;

        attempt += 1;
        packet = buildVerificationPacket(
          extractTextFromAssistant(findLastAssistantMessage(this.agent.state.messages)),
          this.ledger,
        );
        criticRes = await runIndependentCritic({
          packet,
          attempt,
          supervisor: this.supervisor,
          ledger: this.ledger,
          model: this.criticModel,
          streamFn: this.criticStreamFn,
          maxSteps: this.criticMaxSteps,
          thinkingLevel: this.thinkingLevel,
          systemPrompt: this.criticSystemPrompt,
          getApiKey: this.getApiKey,
          onEvent: this.onCriticEvent,
        });
        criticResults.push(criticRes);
        this.ledger.recordCriticVerdict(criticRes.verdict);
      }

      if (criticRes.verdict.status === "FAIL") {
        this.ledger.setCriticUnresolvedConflict(true);
      } else {
        this.ledger.setCriticUnresolvedConflict(false);
      }
    }

    return this.buildRunResult(totalTurnCount, anyHitTurnCap, criticResults);
  }

  /**
   * Sends a follow-up prompt (used e.g. by interactive multi-turn CLI/Web)
   * while preserving the existing session, ledger, and conversation state.
   */
  async runFollowUp(prompt: string): Promise<SheetLensRunResult> {
    this.turnCount = 0;
    this.hitTurnCap = false;
    this.activeClarificationRunning = false;
    this.clarificationTurnAssistantMsg = null;

    await this.supervisor.ensureStarted();
    await this.agent.prompt(prompt);
    return this.buildRunResult(this.turnCount, this.hitTurnCap, []);
  }

  buildAuditTrailer(): MechanicalAuditTrailer {
    return this.ledger.buildMechanicalAuditTrailer();
  }

  private buildRunResult(
    turnCount: number,
    hitTurnCap: boolean,
    criticResults: IndependentCriticResult[],
  ): SheetLensRunResult {
    const messages = this.agent.state.messages.slice();
    const lastAssistant = findLastAssistantMessage(messages);
    const finalText = extractTextFromAssistant(lastAssistant);
    const auditTrailer = this.buildAuditTrailer();
    const auditTrailerText = formatAuditTrailerMarkdown(auditTrailer);
    const outputText = finalText.length > 0 ? `${finalText}\n\n${auditTrailerText}` : auditTrailerText;
    return {
      sessionId: this.sessionId,
      finalText,
      auditTrailer,
      auditTrailerText,
      outputText,
      messages,
      turnCount,
      hitTurnCap,
      criticVerdicts: [...this.ledger.criticVerdicts],
      criticResults,
    };
  }

  private handleBeforeToolCall(
    assistantMessage: AssistantMessage,
    toolName: string,
    args: unknown,
  ): { block: true; reason: string } | undefined {
    // (a) Block sibling tool calls while a request_clarification is pending in the same turn.
    if (this.activeClarificationRunning || this.clarificationTurnAssistantMsg === assistantMessage) {
      return {
        block: true,
        reason: `${ERROR_CODES.CLARIFICATION_PENDING_SIBLING_BLOCKED}: Sibling tool call '${toolName}' blocked because request_clarification is pending in this turn; inspect the clarification result before issuing further tool calls.`,
      };
    }

    // (b) Block request_clarification when exploreCallCount === 0, and validate options.
    if (toolName === "request_clarification") {
      if (this.ledger.exploreCallCount === 0) {
        return {
          block: true,
          reason: `${ERROR_CODES.EXPLORE_FIRST_REQUIRED}: Explore the workbook first (call inspect_workbook, search_workbook, or peek_region at least once) before calling request_clarification.`,
        };
      }
      const p = args as RequestClarificationParams;
      const optionIds = (p.options ?? []).map((o) => o.id);
      if (new Set(optionIds).size !== optionIds.length) {
        return {
          block: true,
          reason: `${ERROR_CODES.INVALID_PARAMS}: request_clarification options[].id values must be unique.`,
        };
      }
      if (!optionIds.includes(p.default_option_id)) {
        return {
          block: true,
          reason: `${ERROR_CODES.INVALID_PARAMS}: request_clarification default_option_id '${p.default_option_id}' must match one of options[].id.`,
        };
      }
      this.activeClarificationRunning = true;
      this.clarificationTurnAssistantMsg = assistantMessage;
      return undefined;
    }

    // Cross-field validation for normalize_region
    if (toolName === "normalize_region") {
      const p = args as NormalizeRegionParams;
      if (!p.region_id && !p.data_range) {
        return {
          block: true,
          reason: `${ERROR_CODES.INVALID_PARAMS}: normalize_region requires either region_id or data_range.`,
        };
      }
      return undefined;
    }

    // (c) CTE-aware table guard for query_canonical
    if (toolName === "query_canonical") {
      const p = args as QueryCanonicalParams;
      const referencedTables = extractSqlTables(p.sql);
      const missing: string[] = [];
      const softBlocked: string[] = [];

      for (const tableName of referencedTables) {
        const status = this.ledger.getTableStatus(tableName);
        if (status === "missing") {
          missing.push(tableName);
        } else if (status === "soft_blocked") {
          softBlocked.push(tableName);
        }
      }

      if (missing.length > 0 || softBlocked.length > 0) {
        const details: string[] = [];
        if (missing.length > 0) details.push(`unnormalized/missing tables: [${missing.join(", ")}]`);
        if (softBlocked.length > 0) details.push(`soft_blocked (un-overridden) tables: [${softBlocked.join(", ")}]`);
        return {
          block: true,
          reason: `${ERROR_CODES.TABLE_NOT_ALLOWED}: query_canonical blocked (${details.join("; ")}). Run normalize_region (or supply override_gates) first.`,
        };
      }
      return undefined;
    }

    // (d) Unknown query_id guard for export_deliverable(format="html_report")
    if (toolName === "export_deliverable") {
      const p = args as ExportDeliverableParams;
      if (p.format === "html_report") {
        if (!p.report_spec) {
          return {
            block: true,
            reason: `${ERROR_CODES.INVALID_PARAMS}: export_deliverable(format="html_report") requires report_spec.`,
          };
        }
        const referencedQueryIds = extractReportQueryIds(p.report_spec);
        const unknownIds = referencedQueryIds.filter((qid) => !this.ledger.hasQueryId(qid));
        if (unknownIds.length > 0) {
          return {
            block: true,
            reason: `${ERROR_CODES.UNKNOWN_QUERY_ID}: html_report references unknown query_id(s): ${unknownIds.join(", ")}. Run query_canonical first.`,
          };
        }
      }
      return undefined;
    }

    return undefined;
  }

  /**
   * Lossless sliding-window folding for LLM context view (never mutates stored messages):
   * - Folds `peek_region` tool outputs older than `peekFoldAfterTurns` (default 4 turns)
   * - Folds superseded `normalize_region` tool outputs
   * - Preserves active `normalize_region` table schemas, gates, and traps intact.
   */
  foldContextMessages(messages: AgentMessage[]): AgentMessage[] {
    let totalAssistantTurns = 0;
    const msgTurnIndex: number[] = new Array(messages.length);

    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role === "assistant") {
        totalAssistantTurns += 1;
      }
      msgTurnIndex[i] = totalAssistantTurns;
    }

    return messages.map((msg, idx) => {
      if (msg.role !== "toolResult") {
        return msg;
      }
      const tr = msg as ToolResultMessage;
      const turnsAgo = totalAssistantTurns - msgTurnIndex[idx];

      if (tr.toolName === "peek_region" && turnsAgo > this.peekFoldAfterTurns) {
        const summary = this.formatFoldedPeekSummary(tr);
        return {
          ...tr,
          content: [{ type: "text", text: summary }],
        };
      }

      if (tr.toolName === "normalize_region" && this.ledger.isSupersededNormalizeCall(tr.toolCallId)) {
        const summary = this.formatFoldedSupersededNormalizeSummary(tr);
        return {
          ...tr,
          content: [{ type: "text", text: summary }],
        };
      }

      return msg;
    });
  }

  private formatFoldedPeekSummary(tr: ToolResultMessage): string {
    const details = tr.details as SheetLensToolDetails | undefined;
    const env = details?.envelope as unknown as ToolEnvelope<PeekRegionData> | undefined;
    if (env && env.status === "ok") {
      const d = env.data;
      return `[folded peek_region (> ${this.peekFoldAfterTurns} turns old): sheet="${d.sheet}" range=${d.range} rows_returned=${d.rows_returned} hazards=${JSON.stringify(d.hazards ?? {})}]`;
    }
    const sheet = String(details?.meta?.sheet ?? "unknown");
    const range = String(details?.meta?.range ?? "unknown");
    return `[folded peek_region (> ${this.peekFoldAfterTurns} turns old): sheet="${sheet}" range=${range} status=${env?.status ?? (tr.isError ? "error" : "ok")}]`;
  }

  private formatFoldedSupersededNormalizeSummary(tr: ToolResultMessage): string {
    const rec = this.ledger.getNormalizedVersionForToolCall(tr.toolCallId);
    if (rec) {
      return `[folded superseded normalize_region: table_id=${rec.table_id} v${rec.version} (${rec.sheet}!${rec.source_range}) status=${rec.status} — superseded by newer normalization]`;
    }
    const details = tr.details as SheetLensToolDetails | undefined;
    const env = details?.envelope as unknown as ToolEnvelope | undefined;
    const tableName = String(details?.meta?.table_name ?? "unknown");
    return `[folded superseded normalize_region: table=${tableName} status=${env?.status ?? "blocked"} — superseded by newer normalization]`;
  }
}
