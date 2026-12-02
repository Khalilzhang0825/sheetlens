import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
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
  UPDATE_PLAN_TOOL_NAME,
  type AddWorkbookData,
  type AddWorkbookParams,
  type CriticVerdictRecord,
  type ExportDeliverableParams,
  type InspectWorkbookData,
  type NormalizeRegionParams,
  type PeekRegionData,
  type PlanSnapshot,
  type PromoteWorkbookData,
  type PromoteWorkbookParams,
  type QueryCanonicalParams,
  type ReconcileTablesParams,
  type ReconciliationSummaryData,
  type RemoveWorkbookData,
  type RequestClarificationData,
  type RequestClarificationParams,
  type SearchWorkbookData,
  type SearchWorkbookParams,
  type ToolEnvelope,
  type TransformWorkbookData,
  type TransformWorkbookParams,
  type UpdatePlanParams,
  type WorkbookDiffData,
  type WorkbookDiffParams,
  type WorkbookEntryInfo,
} from "../contracts.js";
import { WorkerSupervisor, type WorkerSupervisorOptions } from "../worker/supervisor.js";
import type { ClarificationHandler } from "./clarification.js";
import {
  compactContext,
  DEFAULT_AUTO_COMPACT_RATIO,
  DEFAULT_MAX_CONSECUTIVE_THRASHING,
  DEFAULT_SEARCH_MAX_CHARS,
  DEFAULT_THRASHING_RATIO,
  estimateContextTokens,
  trimSearchResultText,
  type CompactContextResult,
} from "./compaction.js";
import {
  buildVerificationPacket,
  DEFAULT_CRITIC_MAX_STEPS,
  DEFAULT_MAX_CRITIC_RETRIES,
  formatCriticRetryPrompt,
  runIndependentCritic,
  type IndependentCriticResult,
} from "./critic.js";
import { extractStreamDelta, type SheetLensRuntimeEvent, type StreamDelta } from "./events.js";
import { SessionLedger, type MechanicalAuditTrailer } from "./ledger.js";
import {
  defaultMemoryDir,
  formatWorkbookMemoryContext,
  loadWorkbookMemory,
  rememberCaliber as appendCaliberMemory,
} from "./memory.js";
import {
  discoverPlaybooks,
  formatPlaybookContextMessage,
  LOAD_PLAYBOOK_TOOL_NAME,
  type PlaybookCatalogEntry,
  type PlaybookDocument,
  type PlaybookRegistry,
} from "./playbooks.js";
import {
  detectRecipeSchemaDrift,
  exportTableRecipe,
  formatRecipeContextMessage,
  type RecipeCurrentWorkbookSchema,
  type RecipeSchemaDriftReport,
  type TableRecipe,
} from "./recipe.js";
import type {
  ReferenceStyleInput,
  ReferenceStyleSummary,
  ReportDesignPlan,
} from "./report-bundle.js";
import {
  createGenerateReportTool,
  createReviseReportTool,
  createWorkerReportHtmlVerifier,
  DEFAULT_REPORT_DESIGNER_MAX_STEPS,
  GENERATE_REPORT_TOOL_NAME,
  REVISE_REPORT_TOOL_NAME,
  type ActiveRecipeHook,
  type GenerateReportParams,
  type ReportHtmlVerifier,
  type ReviseReportParams,
} from "./report-designer.js";
import { ReportVersionStore, type ReportVersionRecord } from "./report-versions.js";
import {
  buildResumedContextMessages,
  computeFileSha256Safe,
  SessionStore,
  type SessionMetaRecord,
  type SessionStatus,
} from "./session-store.js";
import { extractReportQueryIds, extractSqlTables } from "./sql-tables.js";
import { createSheetLensTools, type SheetLensToolDetails } from "./tools.js";

export { extractStreamDelta, type SheetLensRuntimeEvent, type StreamDelta };

export const DEFAULT_MAX_TURNS = 15;
export const DEFAULT_PEEK_FOLD_AFTER_TURNS = 4;

export const DEFAULT_ANALYST_SYSTEM_PROMPT = `You are SheetLens, an autonomous spreadsheet investigation and verifiable analysis agent.
Follow these rules strictly:
1. Always inspect the workbook structure first with inspect_workbook, search_workbook, or peek_region before normalizing, querying, or calling request_clarification.
2. Convert messy Table Regions into Canonical Tables using normalize_region before running analytical SQL. Prefer passing region_id from inspect_workbook so summary rows are automatically excluded and reconciled (only narrow data_range when isolating a G4_FORMULA_FIDELITY broken column—never drop valid rows just because a derived column has formula errors). Inspect gate verdicts, reconciliation checks, and table traps carefully.
3. Call request_clarification ONLY when the user's specific question leaves a required caliber/scope/unit unspecified AND that ambiguity materially changes the requested answer (e.g., whether to include hidden rows in a company total -> hidden_rows; which figure to trust when a requested subtotal conflicts with detail sum -> reconciliation_mismatch; mixed元/万元 units in a sum -> unit_conflict; incomplete trailing period inside a full-period completion rate -> scope; tax-inclusive vs tax-exclusive revenue -> metric_caliber). Do NOT call request_clarification when the user already specified the caliber (e.g., "按明细重算"), asked an audit/check question ("请核查是否勾稽"), or asked for a single cell/slice unaffected by the mismatch—just override the gate with a clear reason and disclose the hazard. When a rate/ratio ranking triggers TRAP_SMALL_BASE (N < 30), state both the naive top group and the statistically reliable top group among N >= 30 groups.
4. Execute calculations via read-only DuckDB SQL using query_canonical and cite query handles like [q_01]. Rely on normalize_region's reconciliation_totals / reconciliation_mismatches and G3_HIDDEN_FILTER numeric impact rather than mental arithmetic on totals, and cite verified source cell coordinates when referencing summary/reconciled cells. Be concise and avoid redundant exploratory calls.
5. Only call export_deliverable when the user explicitly asks to export/save/deliver a file, annotated copy, CSV/XLSX, or HTML report.
6. Never fabricate or extrapolate unqueried numbers, ensure your final message is completely self-contained, and do not author your own audit trailer—the runtime appends the authoritative Audit Trailer automatically.`;

export const UPDATE_PLAN_INSTRUCTION =
  "For multi-step messy-workbook investigations, use update_plan to maintain a 3-6 step checklist (at most 1 step in_progress at a time) written in plain user-facing language, and update it as findings evolve. Skip update_plan for trivial single-step lookups.";

export const INTERACTIVE_COMMUNICATION_GUIDANCE = `User-Facing Communication & Formatting Rules (Interactive Mode):
1. Plain Business Language Only: Always respond in the same language as the user (e.g., natural, everyday Chinese when the user writes in Chinese). Never expose internal tool names or engineering jargon (such as inspect_workbook, normalize_region, query_canonical, Canonical Table, DuckDB, SQL, SOFT_BLOCK, HARD_BLOCK, G2_SUMMARY_RECONCILIATION, SessionLedger, or unverified_by_sql) in your final answer, plan titles, or clarification prompts. Translate technical checks into everyday business language (e.g., "小计行与明细合计数存在差额", "表格中包含隐藏行", "同列出现单位不统一", "存在公式报错").
2. Clear, Scannable Structured Output: Organize substantive analyses with clear Markdown headings and standard Markdown tables so the user can scan key conclusions in seconds:
   - Use \`## 核心结论\` (or \`## Key Takeaways\`) with 2-4 crisp bullet points and bolded key numbers cited with \`[q_01]\` handles.
   - Use standard Markdown tables (\`| 列名 | 数值 | 说明 |\` with \`| --- | ---: | --- |\` separator rows) for any multi-item breakdown, ranking, comparison, or anomaly list. Always specify units clearly.
   - Use \`## 异常与风险提醒\` (or \`## Anomalies & Data Risks\`) when hidden rows, subtotal mismatches, missing values, formula errors, or outliers were spotted.
   - Use \`## 建议与后续操作\` (or \`## Next Steps\`) with concise actionable recommendations.
3. Everyday Clarification Prompts: Whenever you call request_clarification, explain clearly in plain business terms: (a) what exact numbers or anomaly you found in which sheet/row, (b) what business rule you need the user to confirm, and (c) how each option affects the final result—so a non-technical user can decide immediately.
4. Executive HTML Report Export & Surgical Revision: Whenever the user asks for a custom HTML report, briefing, or executive deck, invoke \`generate_report\` with verified \`query_ids\`, audience, 3 headline conclusions, and planned charts (it automatically runs Outline-First confirmation on open-ended requests and drives the isolated Report Designer subagent). For follow-up tweaks to an existing generated report (colors, copy, layout, or extra charts), invoke \`revise_report\` directly on the latest snapshot instead of re-ingesting tables from scratch. Use \`export_deliverable\` for CSV/XLSX/annotated copies or legacy fixed-schema exports.`;

export type ThinkingLevelOption = ThinkingLevel | "auto";
export type SheetLensRuntimeMode = "interactive" | "eval";
export type SheetLensVerifyPolicy = "always" | "smart";

export function resolveEffectiveThinkingLevel(
  requested: ThinkingLevelOption | undefined,
  model: Model<Api>,
  mode: SheetLensRuntimeMode,
): ThinkingLevel {
  if (mode === "eval") {
    if (!requested || requested === "auto") {
      return "off";
    }
    return requested;
  }
  const level = requested ?? "auto";
  if (level === "auto") {
    return model.reasoning === true ? "medium" : "off";
  }
  return level;
}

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
  sessionDir?: string;
  workbookPath?: string;
  additionalWorkbooks?: Array<string | AddWorkbookParams>;
  mode?: SheetLensRuntimeMode;
  model?: Model<Api>;
  thinkingLevel?: ThinkingLevelOption;
  streamFn: StreamFn;
  clarificationHandler: ClarificationHandler;
  maxTurns?: number;
  peekFoldAfterTurns?: number;
  searchFoldAfterTurns?: number;
  searchMaxChars?: number;
  enablePlanTool?: boolean;
  enableTransformTool?: boolean;
  maxWriteRetries?: number;
  autoCompact?: boolean;
  autoCompactRatio?: number;
  thrashingRatio?: number;
  sessionStore?: SessionStore;
  sessionsRoot?: string;
  resumeFromSessionId?: string;
  persistSession?: boolean;
  enableMemory?: boolean;
  memoryDir?: string;
  enablePlaybooks?: boolean;
  playbooksDir?: string;
  builtinPlaybooksDir?: string;
  preloadPlaybooks?: string[];
  enableReportDesigner?: boolean;
  reportModel?: Model<Api>;
  reportStreamFn?: StreamFn;
  reportGetApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  reportMaxSteps?: number;
  reportHtmlVerifier?: ReportHtmlVerifier;
  activeRecipe?: ActiveRecipeHook;
  recipe?: TableRecipe;
  referenceStyle?: ReferenceStyleInput | ReferenceStyleSummary;
  onReportDesignerEvent?: (event: AgentEvent) => void | Promise<void>;
  workspaceRoot?: string;
  systemPrompt?: string;
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  supervisorOptions?: Omit<WorkerSupervisorOptions, "sessionDir" | "workbookPath">;
  verify?: boolean;
  verifyPolicy?: SheetLensVerifyPolicy;
  maxCriticRetries?: number;
  criticModel?: Model<Api>;
  criticStreamFn?: StreamFn;
  criticMaxSteps?: number;
  criticSystemPrompt?: string;
  onCriticEvent?: (event: AgentEvent) => void | Promise<void>;
  onRuntimeEvent?: (event: SheetLensRuntimeEvent) => void | Promise<void>;
}

export interface SheetLensRunOptions {
  verify?: boolean;
  verifyPolicy?: SheetLensVerifyPolicy;
  maxCriticRetries?: number;
}

export type SheetLensStopReason = "completed" | "max_turns" | "aborted" | "error";

export interface SheetLensRunResult {
  sessionId: string;
  finalText: string;
  auditTrailer: MechanicalAuditTrailer;
  auditTrailerText: string;
  outputText: string;
  messages: AgentMessage[];
  turnCount: number;
  maxTurns: number;
  hitTurnCap: boolean;
  stoppedReason: SheetLensStopReason;
  errorMessage?: string;
  criticVerdicts: CriticVerdictRecord[];
  criticResults: IndependentCriticResult[];
}

export interface SheetLensCompactResult extends CompactContextResult {
  thrashingGuarded: boolean;
}

export interface ApplyRecipeOptions {
  currentSchemas?: RecipeCurrentWorkbookSchema[];
  inspectCurrentWorkbooks?: boolean;
}

export interface ApplyRecipeResult {
  recipe: TableRecipe;
  driftReport: RecipeSchemaDriftReport;
  preloadedPlaybooks: string[];
}

function extractTextFromAssistant(message: AssistantMessage | undefined): string {
  if (!message) return "";
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function extractThinkingFromAssistant(message: AssistantMessage | undefined): string {
  if (!message) return "";
  return message.content
    .filter((block): block is { type: "thinking"; thinking: string } => block.type === "thinking")
    .map((block) => block.thinking)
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

  if ((trailer.unresolved_write_gate_failures?.length ?? 0) > 0) {
    lines.push("");
    lines.push("> [!WARNING] WRITE_GATE_UNRESOLVED_FAILURE");
    lines.push(
      "> Derived Workbook Post-Write Gate still returned FAIL after bounded retries. Review the unresolved failures below before using any generated spreadsheet:",
    );
    for (const rec of trailer.unresolved_write_gate_failures) {
      const failText =
        rec.failures.length > 0
          ? rec.failures.map((f) => `[${f.check_id}] ${f.message}`).join("; ")
          : "Post-Write Gate failed";
      lines.push(
        `> - ${rec.filename} (attempt ${rec.attempt}, mode=${rec.write_mode_applied}, recalc=${rec.recalc_status}): ${failText}`,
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

function resolveSafeMemoryDir(options: SheetLensRuntimeOptions, sessionDir: string): string {
  if (options.memoryDir) {
    return options.memoryDir;
  }
  if (process.env.SHEETLENS_MEMORY_DIR) {
    return process.env.SHEETLENS_MEMORY_DIR;
  }
  // Prevent existing Vitest suites that don't inject memoryDir from mutating ~/.sheetlens/memory
  if (
    process.env.VITEST &&
    options.enableMemory === undefined &&
    !os.homedir().startsWith(os.tmpdir())
  ) {
    return path.join(sessionDir, ".memory");
  }
  return defaultMemoryDir();
}

/**
 * Top-level autonomous Spreadsheet Investigation Runtime built on Pi 1.7.0.
 *
 * Enforces protocol guardrails in code (`beforeToolCall`, `afterToolCall`,
 * `transformContext`, `prepareRequest`, `finishTurn`, `toolExecution: "sequential"`),
 * owns the authoritative `SessionLedger`, supervises the persistent Python worker,
 * manages token-aware compaction, rollout persistence, workbook memory, and
 * appends the mechanical Audit Trailer.
 */
export const DEFAULT_MAX_WRITE_RETRIES = 2;

export class SheetLensRuntime {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly workbookPath?: string;
  readonly mode: SheetLensRuntimeMode;
  readonly enablePlanTool: boolean;
  readonly enableTransformTool: boolean;
  readonly enableMemory: boolean;
  readonly enablePlaybooks: boolean;
  readonly enableReportDesigner: boolean;
  readonly playbookRegistry: PlaybookRegistry;
  effectiveThinkingLevel: ThinkingLevel;
  readonly ledger: SessionLedger;
  readonly supervisor: WorkerSupervisor;
  readonly clarificationHandler: ClarificationHandler;
  readonly agent: Agent;
  readonly sessionStore?: SessionStore;
  readonly reportVersions: ReportVersionStore;

  private readonly maxTurns: number;
  private readonly maxWriteRetries: number;
  private readonly peekFoldAfterTurns: number;
  private readonly searchFoldAfterTurns: number;
  private readonly searchMaxChars: number;
  private readonly autoCompact: boolean;
  private readonly autoCompactRatio: number;
  private readonly thrashingRatio: number;
  private readonly verify: boolean;
  private verifyPolicy: SheetLensVerifyPolicy;
  private readonly maxCriticRetries: number;
  private primaryModel: Model<Api>;
  private primaryStreamFn: StreamFn;
  private criticModel: Model<Api>;
  private criticStreamFn: StreamFn;
  private readonly criticMaxSteps: number;
  private readonly criticSystemPrompt?: string;
  private readonly getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  private readonly onCriticEvent?: (event: AgentEvent) => void | Promise<void>;
  private readonly onReportDesignerEvent?: (event: AgentEvent) => void | Promise<void>;
  private reportModel: Model<Api>;
  private reportStreamFn: StreamFn;
  private reportGetApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  private readonly reportMaxSteps: number;
  private reportHtmlVerifier?: ReportHtmlVerifier;
  private readonly defaultWorkerReportVerifier: ReportHtmlVerifier;
  private activeRecipe?: ActiveRecipeHook;
  private appliedRecipe?: TableRecipe;
  private appliedRecipeDriftReport?: RecipeSchemaDriftReport;
  private pendingRecipeContextMessage: string | null = null;
  private initialRecipePending?: TableRecipe;
  private readonly playbooksOptions: { builtinDir?: string; customDir?: string; explicitDisabled: boolean };
  private lazyPlaybookRegistry?: PlaybookRegistry;
  private referenceStyle?: ReferenceStyleInput | ReferenceStyleSummary;
  private readonly runtimeListeners = new Set<(event: SheetLensRuntimeEvent) => void | Promise<void>>();
  private readonly memoryDir: string;
  private readonly workspaceRoot?: string;
  private readonly sessionCreatedAt: string;
  private readonly workbookSha256?: string;

  private turnCount = 0;
  private cumulativeTurnCount = 0;
  private hitTurnCap = false;
  private wasAborted = false;
  private activeClarificationRunning = false;
  private clarificationTurnAssistantMsg: AssistantMessage | null = null;
  private memoryInjected = false;
  private sessionTitle = "";
  private consecutiveThrashingCount = 0;
  private autoCompactionHalted = false;
  private analystThinkingStartMs: number | null = null;
  private criticThinkingStartMs: number | null = null;
  private readonly pendingToolArgs = new Map<string, unknown>();
  private readonly turnToolsCalled = new Set<string>();
  private readonly initialAdditionalWorkbooks: AddWorkbookParams[];
  private initialWorkbooksSynced = false;
  private readonly loadedPlaybooks = new Set<string>();
  private readonly pendingPreloadPlaybooks: string[] = [];

  constructor(options: SheetLensRuntimeOptions) {
    this.mode =
      options.mode ?? (options.clarificationHandler.mode === "eval_auto" ? "eval" : "interactive");
    this.enablePlanTool = options.enablePlanTool ?? this.mode === "interactive";
    this.enableTransformTool = options.enableTransformTool ?? this.mode === "interactive";
    this.enableMemory = options.enableMemory ?? this.mode === "interactive";
    this.enablePlaybooks =
      options.enablePlaybooks ??
      (this.mode === "interactive" ||
        Boolean(options.preloadPlaybooks?.length) ||
        Boolean(options.recipe?.playbooks?.length));
    this.playbooksOptions = {
      builtinDir: options.builtinPlaybooksDir,
      customDir: options.playbooksDir,
      explicitDisabled: options.enablePlaybooks === false,
    };
    this.enableReportDesigner = options.enableReportDesigner ?? this.mode === "interactive";
    this.playbookRegistry = this.enablePlaybooks
      ? discoverPlaybooks({
          builtinDir: options.builtinPlaybooksDir,
          customDir: options.playbooksDir,
        })
      : discoverPlaybooks({ builtinDir: "", customDir: null });
    if (options.preloadPlaybooks?.length) {
      for (const name of options.preloadPlaybooks) {
        const trimmed = name.trim();
        if (trimmed && !this.pendingPreloadPlaybooks.includes(trimmed)) {
          this.pendingPreloadPlaybooks.push(trimmed);
        }
      }
    }

    const store =
      options.sessionStore ??
      (options.sessionsRoot ? new SessionStore(options.sessionsRoot) : undefined);

    let resumedBundle = null;
    if (options.resumeFromSessionId) {
      const resumeStore = store ?? new SessionStore();
      resumedBundle = resumeStore.loadSession(options.resumeFromSessionId);
      if (!resumedBundle) {
        throw new Error(
          `Cannot resume session '${options.resumeFromSessionId}': not found in ${resumeStore.sessionsRoot}`,
        );
      }
      this.sessionStore = resumeStore;
      this.sessionId = resumedBundle.sessionId;
      this.sessionDir = options.sessionDir ?? resumedBundle.sessionDir;
      this.workbookPath = options.workbookPath ?? resumedBundle.meta?.workbookPath;
      this.ledger = resumedBundle.ledger
        ? SessionLedger.fromJSON(resumedBundle.ledger.toJSON())
        : new SessionLedger(this.sessionId);
      this.sessionCreatedAt = resumedBundle.meta?.createdAt ?? new Date().toISOString();
      this.sessionTitle = resumedBundle.meta?.title ?? "";
      this.cumulativeTurnCount = resumedBundle.meta?.turnCount ?? 0;
    } else {
      const shouldPersist = Boolean(options.persistSession ?? Boolean(store));
      this.sessionStore = shouldPersist ? (store ?? new SessionStore()) : undefined;
      this.sessionId = options.sessionId ?? crypto.randomUUID();
      if (options.sessionDir) {
        this.sessionDir = options.sessionDir;
      } else if (this.sessionStore) {
        this.sessionDir = this.sessionStore.ensureSessionDir(this.sessionId);
      } else {
        throw new Error("SheetLensRuntime requires either sessionDir or sessionStore/sessionsRoot");
      }
      this.workbookPath = options.workbookPath;
      this.ledger = new SessionLedger(this.sessionId);
      this.sessionCreatedAt = new Date().toISOString();
    }

    this.workbookSha256 =
      resumedBundle?.meta?.workbookSha256 ?? computeFileSha256Safe(this.workbookPath);
    if (!this.sessionTitle) {
      this.sessionTitle = this.workbookPath
        ? path.basename(this.workbookPath)
        : `Session ${this.sessionId.slice(0, 8)}`;
    }

    this.maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
    this.maxWriteRetries = options.maxWriteRetries ?? DEFAULT_MAX_WRITE_RETRIES;
    this.peekFoldAfterTurns = options.peekFoldAfterTurns ?? DEFAULT_PEEK_FOLD_AFTER_TURNS;
    this.searchFoldAfterTurns = options.searchFoldAfterTurns ?? this.peekFoldAfterTurns;
    this.searchMaxChars = options.searchMaxChars ?? DEFAULT_SEARCH_MAX_CHARS;
    this.autoCompact = options.autoCompact ?? true;
    this.autoCompactRatio = options.autoCompactRatio ?? DEFAULT_AUTO_COMPACT_RATIO;
    this.thrashingRatio = options.thrashingRatio ?? DEFAULT_THRASHING_RATIO;
    this.verify = options.verify ?? false;
    this.verifyPolicy = options.verifyPolicy ?? "always";
    this.maxCriticRetries = options.maxCriticRetries ?? DEFAULT_MAX_CRITIC_RETRIES;

    this.primaryModel = options.model ?? createPlaceholderModel();
    this.primaryStreamFn = options.streamFn;
    this.criticModel = options.criticModel ?? this.primaryModel;
    this.criticStreamFn = options.criticStreamFn ?? options.streamFn;
    this.criticMaxSteps = options.criticMaxSteps ?? DEFAULT_CRITIC_MAX_STEPS;
    this.criticSystemPrompt = options.criticSystemPrompt;
    this.getApiKey = options.getApiKey;
    this.reportModel = options.reportModel ?? this.primaryModel;
    this.reportStreamFn = options.reportStreamFn ?? options.streamFn;
    this.reportGetApiKey = options.reportGetApiKey ?? options.getApiKey;
    this.reportMaxSteps = options.reportMaxSteps ?? DEFAULT_REPORT_DESIGNER_MAX_STEPS;
    this.reportHtmlVerifier = options.reportHtmlVerifier;
    this.activeRecipe = options.recipe ?? options.activeRecipe;
    if (options.recipe) {
      this.appliedRecipe = structuredClone(options.recipe);
      this.initialRecipePending = structuredClone(options.recipe);
      for (const pb of options.recipe.playbooks ?? []) {
        const trimmed = pb.trim();
        if (trimmed && !this.pendingPreloadPlaybooks.includes(trimmed)) {
          this.pendingPreloadPlaybooks.push(trimmed);
        }
      }
    }
    this.referenceStyle = options.referenceStyle;
    this.onReportDesignerEvent = options.onReportDesignerEvent;
    this.effectiveThinkingLevel = resolveEffectiveThinkingLevel(
      options.thinkingLevel,
      this.primaryModel,
      this.mode,
    );
    this.onCriticEvent = options.onCriticEvent;
    if (options.onRuntimeEvent) {
      this.runtimeListeners.add(options.onRuntimeEvent);
    }
    this.clarificationHandler = options.clarificationHandler;
    this.memoryDir = resolveSafeMemoryDir(options, this.sessionDir);
    this.workspaceRoot = options.workspaceRoot;
    this.initialAdditionalWorkbooks = (options.additionalWorkbooks ?? []).map((entry) =>
      typeof entry === "string" ? { path: entry } : { ...entry },
    );

    this.supervisor = new WorkerSupervisor({
      ...options.supervisorOptions,
      sessionDir: this.sessionDir,
      workbookPath: this.workbookPath,
    });
    this.reportVersions = new ReportVersionStore(this.sessionDir);
    this.defaultWorkerReportVerifier = createWorkerReportHtmlVerifier(this.supervisor);

    const reportToolDeps = {
      ledger: this.ledger,
      sessionDir: this.sessionDir,
      versionStore: this.reportVersions,
      clarificationHandler: this.clarificationHandler,
      playbookRegistry: this.enablePlaybooks ? this.playbookRegistry : undefined,
      getModel: () => this.reportModel,
      getStreamFn: () => this.reportStreamFn,
      getApiKey: () => this.reportGetApiKey,
      getThinkingLevel: () => this.effectiveThinkingLevel,
      getMaxSteps: () => this.reportMaxSteps,
      getVerifier: () => this.reportHtmlVerifier ?? this.defaultWorkerReportVerifier,
      getActiveRecipe: () => this.activeRecipe,
      getReferenceStyle: () => this.referenceStyle,
      onStageEvent: async (ev: Parameters<NonNullable<typeof options.onRuntimeEvent>>[0]) => {
        await this.emitRuntimeEvent(ev);
      },
      onDesignerEvent: this.onReportDesignerEvent,
    };

    const extraRuntimeTools = this.enableReportDesigner
      ? [
          createGenerateReportTool(reportToolDeps),
          createReviseReportTool(reportToolDeps),
        ]
      : [];

    const tools = createSheetLensTools({
      supervisor: this.supervisor,
      ledger: this.ledger,
      clarificationHandler: this.clarificationHandler,
      includePlanTool: this.enablePlanTool,
      includeTransformTool: this.enableTransformTool,
      playbookRegistry: this.enablePlaybooks ? this.playbookRegistry : undefined,
      onPlaybookLoaded: async (doc) => {
        await this.recordPlaybookLoaded(doc, "tool");
      },
      extraTools: extraRuntimeTools,
    });

    const basePrompt = options.systemPrompt ?? DEFAULT_ANALYST_SYSTEM_PROMPT;
    const promptParts: string[] = [basePrompt];
    if (this.mode === "interactive" && !options.systemPrompt) {
      promptParts.push(INTERACTIVE_COMMUNICATION_GUIDANCE);
    }
    if (this.enablePlanTool && !basePrompt.includes(UPDATE_PLAN_TOOL_NAME)) {
      promptParts.push(UPDATE_PLAN_INSTRUCTION);
    }
    if (
      this.enablePlaybooks &&
      this.playbookRegistry.size > 0 &&
      !basePrompt.includes(LOAD_PLAYBOOK_TOOL_NAME)
    ) {
      const catalogPrompt = this.playbookRegistry.formatCatalogForSystemPrompt();
      if (catalogPrompt) {
        promptParts.push(catalogPrompt);
      }
    }
    const systemPrompt = promptParts.join("\n\n");

    this.agent = new Agent({
      sessionId: this.sessionId,
      streamFn: options.streamFn,
      getApiKey: options.getApiKey,
      toolExecution: "sequential",
      initialState: {
        systemPrompt,
        model: this.primaryModel,
        thinkingLevel: this.effectiveThinkingLevel,
        tools,
      },
      beforeToolCall: async ({ assistantMessage, toolCall, args }) => {
        return this.handleBeforeToolCall(assistantMessage, toolCall.name, args);
      },
      afterToolCall: async ({ toolCall, args, result, isError }) => {
        this.turnToolsCalled.add(toolCall.name);
        return this.handleAfterToolCall(toolCall.id, toolCall.name, args, result, isError);
      },
      transformContext: async (messages) => {
        return this.foldContextMessages(messages);
      },
      prepareRequest: async (request, signal) => {
        return this.handlePrepareRequest(request.context, request.model, signal);
      },
      finishTurn: async () => {
        this.activeClarificationRunning = false;
        this.clarificationTurnAssistantMsg = null;
        this.turnCount += 1;
        this.cumulativeTurnCount += 1;
        if (this.turnCount >= this.maxTurns) {
          this.hitTurnCap = true;
          return { action: "end" };
        }
        return undefined;
      },
    });

    this.agent.subscribe(async (event) => {
      await this.handleAgentEvent(event);
    });

    if (resumedBundle) {
      const resumedMessages = buildResumedContextMessages(resumedBundle, this.primaryModel);
      this.agent.state.messages = [...this.agent.state.messages, ...resumedMessages];
    }
  }

  subscribe(listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void): () => void {
    return this.agent.subscribe(listener);
  }

  subscribeRuntimeEvents(
    listener: (event: SheetLensRuntimeEvent) => void | Promise<void>,
  ): () => void {
    this.runtimeListeners.add(listener);
    return () => {
      this.runtimeListeners.delete(listener);
    };
  }

  get maxTurnsLimit(): number {
    return this.maxTurns;
  }

  get currentTurnCount(): number {
    return this.turnCount;
  }

  get activeReportModel(): Model<Api> {
    return this.reportModel ?? this.primaryModel;
  }

  get activeReportStreamFn(): StreamFn {
    return this.reportStreamFn ?? this.primaryStreamFn;
  }

  /**
   * Applies per-request BYOK model, streamFn, reasoning effort, verify policy, and optional
   * dedicated Report Designer model override in-memory without mutating process.env or disk.
   */
  configureModelAndStream(opts: {
    model?: Model<Api>;
    streamFn?: StreamFn;
    criticModel?: Model<Api>;
    criticStreamFn?: StreamFn;
    reportModel?: Model<Api>;
    reportStreamFn?: StreamFn;
    thinkingLevel?: ThinkingLevelOption;
    verifyPolicy?: SheetLensVerifyPolicy;
  }): void {
    if (opts.model) {
      this.primaryModel = opts.model;
      this.agent.state.model = opts.model;
      if (!opts.criticModel) {
        this.criticModel = opts.model;
      }
    }
    if (opts.streamFn) {
      this.primaryStreamFn = opts.streamFn;
      this.agent.streamFunction = opts.streamFn;
      if (!opts.criticStreamFn) {
        this.criticStreamFn = opts.streamFn;
      }
    }
    if (opts.criticModel) {
      this.criticModel = opts.criticModel;
    }
    if (opts.criticStreamFn) {
      this.criticStreamFn = opts.criticStreamFn;
    }
    if (opts.reportModel !== undefined) {
      this.reportModel = opts.reportModel;
    }
    if (opts.reportStreamFn !== undefined) {
      this.reportStreamFn = opts.reportStreamFn;
    }
    if (opts.thinkingLevel !== undefined) {
      this.effectiveThinkingLevel = resolveEffectiveThinkingLevel(
        opts.thinkingLevel,
        this.primaryModel,
        this.mode,
      );
      this.agent.state.thinkingLevel = this.effectiveThinkingLevel;
    }
    if (opts.verifyPolicy !== undefined) {
      this.verifyPolicy = opts.verifyPolicy;
    }
  }

  abort(): void {
    this.wasAborted = true;
    this.agent.abort();
  }

  async startWorker() {
    const ping = await this.supervisor.start();
    await this.ensureWorkspaceWorkbooksSynced();
    return ping;
  }

  async ensureWorkspaceWorkbooksSynced(): Promise<void> {
    if (this.initialWorkbooksSynced) {
      return;
    }
    this.initialWorkbooksSynced = true;
    await this.supervisor.ensureStarted();
    for (const wb of this.initialAdditionalWorkbooks) {
      const env = await this.supervisor.addWorkbook(wb);
      if (env.status === "ok" && Array.isArray(env.data?.workbooks)) {
        this.ledger.syncWorkbooks(env.data.workbooks);
      } else {
        throw new Error(
          `Failed to register additional workbook '${wb.path}': ${env.error_code ?? env.status} ${JSON.stringify(env.data)}`,
        );
      }
    }
    const listed = await this.supervisor.listWorkbooks();
    if (listed.status === "ok" && Array.isArray(listed.data?.workbooks)) {
      this.ledger.syncWorkbooks(listed.data.workbooks);
    }
  }

  async addWorkbook(params: AddWorkbookParams | string): Promise<ToolEnvelope<AddWorkbookData>> {
    await this.ensureWorkspaceWorkbooksSynced();
    const normalized: AddWorkbookParams = typeof params === "string" ? { path: params } : params;
    const env = await this.supervisor.addWorkbook(normalized);
    if (env.status === "ok" && Array.isArray(env.data?.workbooks)) {
      this.ledger.syncWorkbooks(env.data.workbooks);
      this.persistLedger();
    }
    return env;
  }

  async removeWorkbook(workbookId: string): Promise<ToolEnvelope<RemoveWorkbookData>> {
    await this.ensureWorkspaceWorkbooksSynced();
    const env = await this.supervisor.removeWorkbook({ workbook_id: workbookId });
    if (env.status === "ok" && Array.isArray(env.data?.workbooks)) {
      this.ledger.removeWorkbookEntry(workbookId);
      this.ledger.syncWorkbooks(env.data.workbooks);
      this.persistLedger();
    }
    return env;
  }

  async listWorkbooks(): Promise<WorkbookEntryInfo[]> {
    await this.ensureWorkspaceWorkbooksSynced();
    const env = await this.supervisor.listWorkbooks();
    if (env.status === "ok" && Array.isArray(env.data?.workbooks)) {
      this.ledger.syncWorkbooks(env.data.workbooks);
      return env.data.workbooks;
    }
    return this.ledger.listWorkbooks();
  }

  async promoteWorkbook(params: PromoteWorkbookParams): Promise<ToolEnvelope<PromoteWorkbookData>> {
    await this.ensureWorkspaceWorkbooksSynced();
    const env = await this.supervisor.promoteWorkbook(params);
    if (env.status === "ok" && Array.isArray(env.data?.workbooks)) {
      this.ledger.syncWorkbooks(env.data.workbooks);
      this.persistLedger();
    }
    return env;
  }

  async workbookDiff(params: WorkbookDiffParams): Promise<ToolEnvelope<WorkbookDiffData>> {
    await this.ensureWorkspaceWorkbooksSynced();
    return this.supervisor.workbookDiff(params, {
      allowed_tables: this.ledger.getAllowedTables(),
    });
  }

  async reconcileTables(params: ReconcileTablesParams): Promise<ToolEnvelope<ReconciliationSummaryData>> {
    await this.ensureWorkspaceWorkbooksSynced();
    return this.supervisor.reconcileTables(params, {
      allowed_tables: this.ledger.getAllowedTables(),
    });
  }

  async close(): Promise<void> {
    await this.supervisor.close();
  }

  getEstimatedContextTokens(): { tokens: number; source: "usage" | "heuristic" } {
    const folded = this.foldContextMessages(this.agent.state.messages);
    return estimateContextTokens(folded);
  }

  private getEffectivePlaybookRegistry(): PlaybookRegistry {
    if (this.playbookRegistry.size > 0 || this.playbooksOptions.explicitDisabled) {
      return this.playbookRegistry;
    }
    if (!this.lazyPlaybookRegistry) {
      this.lazyPlaybookRegistry = discoverPlaybooks({
        builtinDir: this.playbooksOptions.builtinDir,
        customDir: this.playbooksOptions.customDir,
      });
    }
    return this.lazyPlaybookRegistry;
  }

  getPlaybookCatalog(): PlaybookCatalogEntry[] {
    return this.getEffectivePlaybookRegistry().listCatalog();
  }

  getLoadedPlaybooks(): string[] {
    return [...this.loadedPlaybooks];
  }

  preloadPlaybook(name: string): PlaybookDocument | null {
    const trimmed = name.trim();
    const doc = this.getEffectivePlaybookRegistry().get(trimmed);
    if (!doc) {
      return null;
    }
    if (!this.loadedPlaybooks.has(doc.meta.name) && !this.pendingPreloadPlaybooks.includes(doc.meta.name)) {
      this.pendingPreloadPlaybooks.push(doc.meta.name);
    }
    return doc;
  }

  setActiveRecipe(recipe: ActiveRecipeHook | undefined): void {
    this.activeRecipe = recipe;
  }

  getActiveRecipe(): ActiveRecipeHook | undefined {
    return this.activeRecipe;
  }

  getAppliedRecipeDriftReport(): RecipeSchemaDriftReport | undefined {
    return this.appliedRecipeDriftReport ? structuredClone(this.appliedRecipeDriftReport) : undefined;
  }

  exportRecipe(options?: {
    name?: string;
    description?: string;
    reportDesignPlan?: ReportDesignPlan;
  }): TableRecipe {
    const playbooks = [
      ...this.loadedPlaybooks,
      ...this.pendingPreloadPlaybooks,
    ];
    return exportTableRecipe({
      ledger: this.ledger,
      name: options?.name,
      description: options?.description,
      playbooks,
      reportDesignPlan:
        options?.reportDesignPlan ??
        this.ledger.lastReportDesignPlan ??
        this.activeRecipe?.reportDesignPlan,
    });
  }

  async applyRecipe(
    recipe: TableRecipe,
    options?: ApplyRecipeOptions,
  ): Promise<ApplyRecipeResult> {
    const cloned = structuredClone(recipe);
    this.activeRecipe = cloned;
    this.appliedRecipe = cloned;
    this.initialRecipePending = undefined;

    const preloadedPlaybooks: string[] = [];
    for (const pbName of cloned.playbooks ?? []) {
      const doc = this.preloadPlaybook(pbName);
      if (doc) {
        preloadedPlaybooks.push(doc.meta.name);
      }
    }

    let currentSchemas: RecipeCurrentWorkbookSchema[];
    if (options?.currentSchemas) {
      currentSchemas = options.currentSchemas;
    } else if (options?.inspectCurrentWorkbooks === false) {
      currentSchemas = this.buildSchemasFromLedger();
    } else {
      currentSchemas = await this.inspectCurrentWorkbookSchemas(cloned);
    }

    const driftReport = detectRecipeSchemaDrift(cloned, currentSchemas);
    this.appliedRecipeDriftReport = driftReport;
    this.pendingRecipeContextMessage = formatRecipeContextMessage(cloned, driftReport);

    return {
      recipe: cloned,
      driftReport,
      preloadedPlaybooks,
    };
  }

  private buildSchemasFromLedger(): RecipeCurrentWorkbookSchema[] {
    const result: RecipeCurrentWorkbookSchema[] = [];
    const wbIds = new Set<string>([
      ...this.ledger.workbooks.keys(),
      ...this.ledger.workbookMetas.keys(),
    ]);
    for (const wbId of [...wbIds].sort((a, b) => a.localeCompare(b))) {
      const entry = this.ledger.workbooks.get(wbId);
      const meta = this.ledger.getWorkbookMeta(wbId);
      const sheetNames = new Set<string>([
        ...(entry?.sheet_names ?? []),
        ...(meta?.sheets.map((s) => s.name) ?? []),
      ]);
      const sheets: Array<{ sheet: string; columns: string[] }> = [];
      for (const tbl of this.ledger.activeTables.values()) {
        if ((tbl.workbook_id || "wb_01") === wbId) {
          sheetNames.add(tbl.sheet);
          sheets.push({ sheet: tbl.sheet, columns: tbl.columns.map((c) => c.name) });
        }
      }
      result.push({
        workbook_id: wbId,
        filename: entry?.filename ?? meta?.workbook_name,
        sheet_names: [...sheetNames],
        sheets,
      });
    }
    return result;
  }

  private async inspectCurrentWorkbookSchemas(
    recipe: TableRecipe,
  ): Promise<RecipeCurrentWorkbookSchema[]> {
    await this.supervisor.ensureStarted();
    await this.ensureWorkspaceWorkbooksSynced();
    const workbooks = await this.listWorkbooks();
    const schemas: RecipeCurrentWorkbookSchema[] = [];

    const colNumToLetter = (n: number): string => {
      let col = Math.max(1, n);
      let out = "";
      while (col > 0) {
        const rem = (col - 1) % 26;
        out = String.fromCharCode(65 + rem) + out;
        col = Math.floor((col - 1) / 26);
      }
      return out;
    };

    for (let idx = 0; idx < workbooks.length; idx++) {
      const wb = workbooks[idx];
      const inspEnv = await this.supervisor.call<InspectWorkbookData>("inspect_workbook", {
        workbook_id: wb.workbook_id,
      });
      if (inspEnv.status !== "ok" || !inspEnv.data) {
        schemas.push({
          workbook_id: wb.workbook_id,
          filename: wb.filename,
          sheet_names: [...wb.sheet_names],
          sheets: [],
        });
        continue;
      }

      const sheetMaps = inspEnv.data.sheets ?? [];
      const sheetMapByName = new Map(sheetMaps.map((s) => [s.name, s]));
      const expectedSlot =
        recipe.source_schemas.find((s) => s.workbook_id === wb.workbook_id) ??
        recipe.source_schemas[idx];

      const targetSheetNames = new Set<string>(
        (expectedSlot?.sheets ?? []).map((s) => s.sheet),
      );
      const inspectedSheets: Array<{ sheet: string; columns: string[] }> = [];

      for (const sheetName of targetSheetNames) {
        const sm = sheetMapByName.get(sheetName);
        if (!sm) continue;

        const override = recipe.structural_overrides.find(
          (ov) =>
            ov.sheet === sheetName &&
            (ov.workbook_id === wb.workbook_id || ov.workbook_id === expectedSlot?.workbook_id),
        );
        const headerRows =
          override?.header_rows && override.header_rows.length > 0
            ? override.header_rows
            : sm.regions?.[0]?.header_rows && sm.regions[0].header_rows.length > 0
              ? sm.regions[0].header_rows
              : [1];

        const minRow = Math.max(1, Math.min(...headerRows));
        const maxRow = Math.max(minRow, Math.max(...headerRows));
        const maxCol = Math.min(Math.max(sm.max_col || 1, 1), 100);
        const range = `A${minRow}:${colNumToLetter(maxCol)}${maxRow}`;

        const peekEnv = await this.supervisor.call<PeekRegionData>("peek_region", {
          workbook_id: wb.workbook_id,
          sheet: sheetName,
          range,
          max_rows: Math.min(40, maxRow - minRow + 1),
          include_hidden: true,
        });

        const columns: string[] = [];
        if (peekEnv.status === "ok" && peekEnv.data?.rows?.length) {
          const headerRowSet = new Set(headerRows);
          const relevantRows = peekEnv.data.rows.filter((r) => headerRowSet.has(r.row));
          const rowsToUse = relevantRows.length > 0 ? relevantRows : peekEnv.data.rows;
          const colParts = new Map<string, string[]>();
          const colOrder: string[] = [];
          for (const row of rowsToUse) {
            for (const cell of row.cells) {
              const colLetter = cell.coord.replace(/\d+$/, "");
              if (!colParts.has(colLetter)) {
                colParts.set(colLetter, []);
                colOrder.push(colLetter);
              }
              if (cell.value !== null && cell.value !== undefined) {
                const txt = String(cell.value).trim();
                if (txt) {
                  const arr = colParts.get(colLetter)!;
                  if (arr[arr.length - 1] !== txt) {
                    arr.push(txt);
                  }
                }
              }
            }
          }
          for (const colLetter of colOrder) {
            const joined = (colParts.get(colLetter) ?? []).join("_").trim();
            if (joined) {
              columns.push(joined);
            }
          }
        }
        inspectedSheets.push({ sheet: sheetName, columns });
      }

      schemas.push({
        workbook_id: wb.workbook_id,
        filename: wb.filename,
        sheet_names: sheetMaps.map((s) => s.name),
        sheets: inspectedSheets,
      });
    }

    return schemas;
  }

  setReferenceStyle(style: ReferenceStyleInput | ReferenceStyleSummary | undefined): void {
    this.referenceStyle = style;
  }

  getReferenceStyle(): ReferenceStyleInput | ReferenceStyleSummary | undefined {
    return this.referenceStyle;
  }

  setReportModelOverride(override: {
    model?: Model<Api>;
    streamFn?: StreamFn;
    getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  }): void {
    if (override.model) this.reportModel = override.model;
    if (override.streamFn) this.reportStreamFn = override.streamFn;
    if (override.getApiKey !== undefined) this.reportGetApiKey = override.getApiKey;
  }

  setReportHtmlVerifier(verifier: ReportHtmlVerifier | undefined): void {
    this.reportHtmlVerifier = verifier;
  }

  listReportVersions(): ReportVersionRecord[] {
    return this.reportVersions.listVersions();
  }

  getActiveReportVersion(): ReportVersionRecord | null {
    return this.reportVersions.getActiveVersion();
  }

  getReportVersion(version: number): (ReportVersionRecord & { html: string }) | null {
    return this.reportVersions.getVersion(version);
  }

  rollbackReportVersion(version: number): ReportVersionRecord & { html: string } {
    return this.reportVersions.rollbackTo(version);
  }

  rememberCaliber(note: string, caliberType = "manual"): { path: string; entry: string } {
    return appendCaliberMemory(note, {
      workbookMeta: this.ledger.workbookMeta,
      workbookPath: this.workbookPath,
      memoryDir: this.memoryDir,
      caliberType,
      source: "manual",
    });
  }

  async compact(focus?: string): Promise<SheetLensCompactResult> {
    const res = await this.performCompaction(this.agent.state.messages, {
      trigger: "manual",
      model: this.agent.state.model,
      focus,
    });
    this.agent.state.messages = res.messages;
    return res;
  }

  async run(userPrompt: string, options?: SheetLensRunOptions): Promise<SheetLensRunResult> {
    this.turnCount = 0;
    this.hitTurnCap = false;
    this.wasAborted = false;
    this.activeClarificationRunning = false;
    this.clarificationTurnAssistantMsg = null;
    this.turnToolsCalled.clear();

    if (!this.sessionTitle || this.sessionTitle === path.basename(this.workbookPath ?? "")) {
      const trimmedPrompt = userPrompt.replace(/\s+/g, " ").trim();
      if (trimmedPrompt) {
        this.sessionTitle = trimmedPrompt.slice(0, 72);
      }
    }

    await this.supervisor.ensureStarted();
    await this.ensureWorkspaceWorkbooksSynced();
    if (this.initialRecipePending) {
      await this.applyRecipe(this.initialRecipePending);
    }
    await this.injectWorkbookMemoryIfNeeded();
    await this.injectPreloadedPlaybooksIfNeeded();
    await this.injectAppliedRecipeIfNeeded();
    this.persistMeta("active");
    this.persistRollout("user_message", { text: userPrompt });

    await this.agent.prompt(userPrompt);

    let totalTurnCount = this.turnCount;
    let anyHitTurnCap = this.hitTurnCap;
    const criticResults: IndependentCriticResult[] = [];
    const streamError = this.getLastStreamError();

    const shouldVerify = options?.verify ?? this.verify;
    const verifyPolicy = options?.verifyPolicy ?? this.verifyPolicy;
    const maxRetries = Math.max(0, options?.maxCriticRetries ?? this.maxCriticRetries);

    if (
      shouldVerify &&
      !anyHitTurnCap &&
      !streamError &&
      !this.wasAborted &&
      this.shouldInvokeCritic(verifyPolicy, false)
    ) {
      const criticOutcome = await this.runVerificationLoop(maxRetries);
      criticResults.push(...criticOutcome.criticResults);
      totalTurnCount += criticOutcome.extraTurns;
      anyHitTurnCap = anyHitTurnCap || criticOutcome.anyHitTurnCap;
    }

    this.persistLedger();
    const finalError = this.getLastStreamError();
    this.persistMeta(finalError ? "error" : "completed");
    return this.buildRunResult(totalTurnCount, anyHitTurnCap, criticResults);
  }

  /**
   * Sends a follow-up prompt (used e.g. by interactive multi-turn CLI/Web and resumed sessions)
   * while preserving the existing session, ledger, DuckDB state, and conversation state.
   */
  async runFollowUp(
    prompt: string,
    options?: SheetLensRunOptions,
  ): Promise<SheetLensRunResult> {
    this.turnCount = 0;
    this.hitTurnCap = false;
    this.wasAborted = false;
    this.activeClarificationRunning = false;
    this.clarificationTurnAssistantMsg = null;
    this.turnToolsCalled.clear();

    await this.supervisor.ensureStarted();
    await this.ensureWorkspaceWorkbooksSynced();
    if (this.initialRecipePending) {
      await this.applyRecipe(this.initialRecipePending);
    }
    await this.injectWorkbookMemoryIfNeeded();
    await this.injectPreloadedPlaybooksIfNeeded();
    await this.injectAppliedRecipeIfNeeded();
    this.persistMeta("active");
    this.persistRollout("user_message", { text: prompt });

    await this.agent.prompt(prompt);

    let totalTurnCount = this.turnCount;
    let anyHitTurnCap = this.hitTurnCap;
    const criticResults: IndependentCriticResult[] = [];
    const streamError = this.getLastStreamError();

    const shouldVerify = options?.verify ?? false;
    const verifyPolicy = options?.verifyPolicy ?? this.verifyPolicy;
    const maxRetries = Math.max(0, options?.maxCriticRetries ?? this.maxCriticRetries);
    if (
      shouldVerify &&
      !anyHitTurnCap &&
      !streamError &&
      !this.wasAborted &&
      this.shouldInvokeCritic(verifyPolicy, true)
    ) {
      const criticOutcome = await this.runVerificationLoop(maxRetries);
      criticResults.push(...criticOutcome.criticResults);
      totalTurnCount += criticOutcome.extraTurns;
      anyHitTurnCap = anyHitTurnCap || criticOutcome.anyHitTurnCap;
    }

    this.persistLedger();
    const finalError = this.getLastStreamError();
    this.persistMeta(finalError ? "error" : "completed");
    return this.buildRunResult(totalTurnCount, anyHitTurnCap, criticResults);
  }

  buildAuditTrailer(): MechanicalAuditTrailer {
    return this.ledger.buildMechanicalAuditTrailer();
  }

  private async emitRuntimeEvent(event: SheetLensRuntimeEvent): Promise<void> {
    for (const listener of this.runtimeListeners) {
      await listener(event);
    }
  }

  private async injectWorkbookMemoryIfNeeded(): Promise<void> {
    if (!this.enableMemory || this.memoryInjected) {
      return;
    }
    this.memoryInjected = true;

    const loaded = loadWorkbookMemory({
      workbookPath: this.workbookPath,
      workspaceRoot: this.workspaceRoot,
      memoryDir: this.memoryDir,
    });

    await this.emitRuntimeEvent({
      type: "memory_loaded",
      humanRulesPath: loaded.humanRules.path,
      humanRulesBytes: loaded.humanRules.bytes,
      autoMemoryPath: loaded.autoMemory.entries > 0 ? loaded.autoMemory.path : null,
      autoMemoryEntries: loaded.autoMemory.entries,
      autoMemoryBytes: loaded.autoMemory.bytes,
      truncated: loaded.truncated,
      timestamp: new Date().toISOString(),
    });

    const formatted = formatWorkbookMemoryContext(loaded);
    if (!formatted) {
      return;
    }

    const memUserMsg: AgentMessage = {
      role: "user",
      content: formatted,
      timestamp: Date.now(),
    };
    const memAckMsg: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Workbook memory loaded as reference context only; all 5 deterministic verification gates remain strictly enforced.",
        },
      ],
      api: this.primaryModel.api,
      provider: this.primaryModel.provider,
      model: this.primaryModel.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };

    const current = this.agent.state.messages;
    const systemCount = current[0]?.role === "system" ? 1 : 0;
    this.agent.state.messages = [
      ...current.slice(0, systemCount),
      memUserMsg,
      memAckMsg,
      ...current.slice(systemCount),
    ];
  }

  private async recordPlaybookLoaded(
    doc: PlaybookDocument,
    trigger: "tool" | "preload",
  ): Promise<void> {
    this.loadedPlaybooks.add(doc.meta.name);
    await this.emitRuntimeEvent({
      type: "playbook_loaded",
      name: doc.meta.name,
      source: doc.meta.source,
      trigger,
      version: doc.meta.version,
      timestamp: new Date().toISOString(),
    });
  }

  private async injectPreloadedPlaybooksIfNeeded(): Promise<void> {
    if (this.playbooksOptions.explicitDisabled || this.pendingPreloadPlaybooks.length === 0) {
      return;
    }
    const registry = this.getEffectivePlaybookRegistry();
    const toLoad = this.pendingPreloadPlaybooks.splice(0, this.pendingPreloadPlaybooks.length);
    const docs: PlaybookDocument[] = [];
    for (const name of toLoad) {
      if (this.loadedPlaybooks.has(name)) continue;
      const doc = registry.get(name);
      if (!doc) continue;
      docs.push(doc);
    }
    if (docs.length === 0) {
      return;
    }

    const injectedText = docs.map((d) => formatPlaybookContextMessage(d)).join("\n\n");
    const pbUserMsg: AgentMessage = {
      role: "user",
      content: `Preloaded Domain Playbook(s) selected by user quick action:\n\n${injectedText}`,
      timestamp: Date.now(),
    };
    const pbAckMsg: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "text",
          text: `Loaded domain playbook(s): ${docs.map((d) => d.meta.name).join(", ")}. I will follow these methodology rules while keeping all deterministic SheetLens verification gates enforced.`,
        },
      ],
      api: this.primaryModel.api,
      provider: this.primaryModel.provider,
      model: this.primaryModel.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };

    this.agent.state.messages = [...this.agent.state.messages, pbUserMsg, pbAckMsg];
    for (const doc of docs) {
      await this.recordPlaybookLoaded(doc, "preload");
    }
  }

  private async injectAppliedRecipeIfNeeded(): Promise<void> {
    if (!this.pendingRecipeContextMessage) {
      return;
    }
    const recipeText = this.pendingRecipeContextMessage;
    this.pendingRecipeContextMessage = null;
    const recipeName = this.appliedRecipe?.name ?? this.activeRecipe?.name ?? "active_recipe";
    const driftSummary = this.appliedRecipeDriftReport?.summary ?? "Schema drift checked.";

    const recipeUserMsg: AgentMessage = {
      role: "user",
      content: recipeText,
      timestamp: Date.now(),
    };
    const recipeAckMsg: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "text",
          text: `Applied Table Recipe '${recipeName}'. ${driftSummary} I will respect confirmed calibers and structural overrides while keeping all deterministic verification gates strictly enforced.`,
        },
      ],
      api: this.primaryModel.api,
      provider: this.primaryModel.provider,
      model: this.primaryModel.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    this.agent.state.messages = [...this.agent.state.messages, recipeUserMsg, recipeAckMsg];
  }

  private shouldInvokeCritic(policy: SheetLensVerifyPolicy, isFollowUp = false): boolean {
    if (policy === "always") {
      return true;
    }
    const trailer = this.ledger.buildMechanicalAuditTrailer();
    // On follow-up turns under smart policy, avoid endless re-verification loops when the
    // session was already verified and this turn only exported a deliverable or re-explained
    // existing verified figures without normalizing any new tables.
    if (isFollowUp && this.ledger.criticVerdicts.length > 0) {
      const normalizedNew = this.turnToolsCalled.has("normalize_region");
      const exported =
        this.turnToolsCalled.has("export_deliverable") ||
        this.turnToolsCalled.has(GENERATE_REPORT_TOOL_NAME) ||
        this.turnToolsCalled.has(REVISE_REPORT_TOOL_NAME);
      const queried = this.turnToolsCalled.has("query_canonical");
      if ((exported && !normalizedNew) || (!normalizedNew && !queried)) {
        return false;
      }
    }
    // Smart on-demand policy: invoke Independent Critic whenever any anomaly,
    // override, mismatch, trap, hidden exclusion, multi-table join, or unverified-SQL risk is present.
    if (
      trailer.unverified_by_sql ||
      trailer.gate_overrides.length > 0 ||
      trailer.reconciliation_mismatches.length > 0 ||
      trailer.ambiguity_points.length > 0 ||
      this.ledger.activeTables.size > 1
    ) {
      return true;
    }
    for (const tb of this.ledger.activeTables.values()) {
      if (
        tb.excluded_hidden_rows.length > 0 ||
        tb.table_traps.length > 0 ||
        tb.gate_verdicts.some((g) => g.verdict !== "PASS")
      ) {
        return true;
      }
    }
    for (const q of this.ledger.executedQueries.values()) {
      if (q.query_traps.length > 0) {
        return true;
      }
    }
    return false;
  }

  private async runVerificationLoop(maxRetries: number): Promise<{
    criticResults: IndependentCriticResult[];
    extraTurns: number;
    anyHitTurnCap: boolean;
  }> {
    const criticResults: IndependentCriticResult[] = [];
    let extraTurns = 0;
    let anyHitTurnCap = false;

    const handleCriticEvent = async (event: AgentEvent) => {
      const delta = extractStreamDelta(event);
      if (delta && delta.kind === "thinking") {
        if (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_start") {
          this.criticThinkingStartMs = Date.now();
        }
        const durationMs =
          delta.isDone && this.criticThinkingStartMs !== null
            ? Date.now() - this.criticThinkingStartMs
            : undefined;
        if (delta.isDone) {
          this.criticThinkingStartMs = null;
        }
        await this.emitRuntimeEvent({
          type: "thinking_update",
          actor: "critic",
          delta: delta.delta,
          fullThinking: delta.fullThinking,
          isDone: delta.isDone,
          ...(durationMs !== undefined ? { durationMs } : {}),
          timestamp: new Date().toISOString(),
        });
      }
      await this.onCriticEvent?.(event);
    };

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
      thinkingLevel: this.effectiveThinkingLevel,
      systemPrompt: this.criticSystemPrompt,
      getApiKey: this.getApiKey,
      onEvent: handleCriticEvent,
    });
    criticResults.push(criticRes);
    this.ledger.recordCriticVerdict(criticRes.verdict);
    this.persistRollout("critic_verdict", { ...criticRes.verdict });

    let retriesUsed = 0;
    while (criticRes.verdict.status === "FAIL" && retriesUsed < maxRetries) {
      retriesUsed += 1;
      this.turnCount = 0;
      this.hitTurnCap = false;
      this.activeClarificationRunning = false;
      this.clarificationTurnAssistantMsg = null;

      await this.agent.prompt(formatCriticRetryPrompt(criticRes.verdict));
      extraTurns += this.turnCount;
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
        thinkingLevel: this.effectiveThinkingLevel,
        systemPrompt: this.criticSystemPrompt,
        getApiKey: this.getApiKey,
        onEvent: handleCriticEvent,
      });
      criticResults.push(criticRes);
      this.ledger.recordCriticVerdict(criticRes.verdict);
      this.persistRollout("critic_verdict", { ...criticRes.verdict });
    }

    if (criticRes.verdict.status === "FAIL") {
      this.ledger.setCriticUnresolvedConflict(true);
    } else {
      this.ledger.setCriticUnresolvedConflict(false);
    }

    return { criticResults, extraTurns, anyHitTurnCap };
  }

  private async handleAgentEvent(event: AgentEvent): Promise<void> {
    if (event.type === "message_update") {
      const delta = extractStreamDelta(event);
      if (delta && delta.kind === "thinking") {
        if (event.assistantMessageEvent.type === "thinking_start") {
          this.analystThinkingStartMs = Date.now();
        }
        const durationMs =
          delta.isDone && this.analystThinkingStartMs !== null
            ? Date.now() - this.analystThinkingStartMs
            : undefined;
        if (delta.isDone) {
          this.analystThinkingStartMs = null;
        }
        await this.emitRuntimeEvent({
          type: "thinking_update",
          actor: "analyst",
          delta: delta.delta,
          fullThinking: delta.fullThinking,
          isDone: delta.isDone,
          ...(durationMs !== undefined ? { durationMs } : {}),
          timestamp: new Date().toISOString(),
        });
      }
      return;
    }

    if (event.type === "tool_execution_start") {
      this.pendingToolArgs.set(event.toolCallId, event.args);
      this.persistRollout("tool_call", {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      });
      return;
    }

    if (event.type === "tool_execution_end") {
      this.pendingToolArgs.delete(event.toolCallId);
      const resultObj = event.result as {
        content?: Array<{ type: string; text?: string }>;
        structuredContent?: ToolEnvelope<any>;
      } | undefined;
      const env = resultObj?.structuredContent;
      const text = (resultObj?.content ?? [])
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n");
      this.persistRollout("tool_result", {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        status: env?.status ?? (event.isError ? "error" : "ok"),
        durationMs: event.durationMs,
        summary: text.slice(0, 1200),
      });
      return;
    }

    if (event.type === "message_end" && event.message.role === "assistant") {
      const am = event.message as AssistantMessage;
      const text = extractTextFromAssistant(am);
      const thinking = extractThinkingFromAssistant(am);
      const toolCalls = am.content
        .filter((b): b is { type: "toolCall"; id: string; name: string; arguments: any } => b.type === "toolCall")
        .map((tc) => ({ id: tc.id, name: tc.name }));
      this.persistRollout("assistant_message", {
        text,
        thinking,
        toolCalls,
        stopReason: am.stopReason,
        usage: am.usage,
      });
      this.persistMeta("active");
    }
  }

  private async handlePrepareRequest(
    context: { messages: AgentMessage[]; tools?: any[] },
    model: Model<Api>,
    signal?: AbortSignal,
  ): Promise<{ context: { messages: AgentMessage[]; tools?: any[] } } | undefined> {
    if (!this.autoCompact || this.autoCompactionHalted) {
      return undefined;
    }
    if (!model.contextWindow || model.contextWindow <= 0) {
      return undefined;
    }

    const folded = this.foldContextMessages(context.messages);
    const estimate = estimateContextTokens(folded);
    const threshold = Math.floor(model.contextWindow * this.autoCompactRatio);
    if (estimate.tokens < threshold) {
      return undefined;
    }

    const res = await this.performCompaction(folded, {
      trigger: "auto",
      model,
      signal,
    });
    this.agent.state.messages = res.messages;
    return { context: { ...context, messages: res.messages } };
  }

  private async performCompaction(
    messages: AgentMessage[],
    opts: {
      trigger: "auto" | "manual";
      model: Model<Api>;
      focus?: string;
      signal?: AbortSignal;
    },
  ): Promise<SheetLensCompactResult> {
    const tokensBefore = estimateContextTokens(messages).tokens;
    const preservedTables = this.ledger.activeTables.size;
    const preservedQueries = this.ledger.executedQueries.size;

    await this.emitRuntimeEvent({
      type: "context_compaction",
      phase: "start",
      trigger: opts.trigger,
      tokensBefore,
      preservedTables,
      preservedQueries,
      ...(opts.focus ? { focus: opts.focus } : {}),
      timestamp: new Date().toISOString(),
    });

    const result = await compactContext({
      messages,
      model: opts.model,
      streamFn: this.primaryStreamFn,
      ledger: this.ledger,
      getApiKey: this.getApiKey,
      focus: opts.focus,
      trigger: opts.trigger,
      signal: opts.signal,
    });

    let thrashingGuarded = false;
    if (opts.trigger === "auto" && opts.model.contextWindow > 0) {
      const highWatermark = Math.floor(opts.model.contextWindow * this.thrashingRatio);
      if (result.tokensAfter >= highWatermark) {
        this.consecutiveThrashingCount += 1;
        if (this.consecutiveThrashingCount >= DEFAULT_MAX_CONSECUTIVE_THRASHING) {
          this.autoCompactionHalted = true;
          thrashingGuarded = true;
        }
      } else {
        this.consecutiveThrashingCount = 0;
      }
    } else if (
      opts.trigger === "manual" &&
      opts.model.contextWindow > 0 &&
      result.tokensAfter < Math.floor(opts.model.contextWindow * this.thrashingRatio)
    ) {
      this.consecutiveThrashingCount = 0;
      this.autoCompactionHalted = false;
    }

    this.persistRollout("compaction", {
      trigger: opts.trigger,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
      preservedTables: result.preservedTables,
      preservedQueries: result.preservedQueries,
      thrashingGuarded,
      focus: opts.focus ?? null,
    });

    await this.emitRuntimeEvent({
      type: "context_compaction",
      phase: "end",
      trigger: opts.trigger,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
      preservedTables: result.preservedTables,
      preservedQueries: result.preservedQueries,
      thrashingGuarded,
      ...(opts.focus ? { focus: opts.focus } : {}),
      timestamp: new Date().toISOString(),
    });

    return {
      ...result,
      thrashingGuarded,
    };
  }

  private persistMeta(status: SessionStatus): void {
    if (!this.sessionStore) return;
    const meta: SessionMetaRecord = {
      sessionId: this.sessionId,
      ...(this.workbookPath ? { workbookPath: this.workbookPath, workbookName: path.basename(this.workbookPath) } : {}),
      ...(this.workbookSha256 ? { workbookSha256: this.workbookSha256 } : {}),
      title: this.sessionTitle,
      modelId: this.primaryModel.id,
      provider: this.primaryModel.provider,
      createdAt: this.sessionCreatedAt,
      updatedAt: new Date().toISOString(),
      status,
      turnCount: this.cumulativeTurnCount,
      verify: this.verify,
    };
    this.sessionStore.saveMeta(meta);
  }

  private persistRollout(
    type:
      | "user_message"
      | "assistant_message"
      | "tool_call"
      | "tool_result"
      | "clarification"
      | "plan_update"
      | "compaction"
      | "critic_verdict",
    payload: Record<string, unknown>,
  ): void {
    if (!this.sessionStore) return;
    this.sessionStore.appendRollout(this.sessionId, {
      type,
      turnIndex: this.cumulativeTurnCount,
      payload,
    });
  }

  private persistLedger(): void {
    if (!this.sessionStore) return;
    this.sessionStore.saveLedger(this.sessionId, this.ledger);
  }

  private getLastStreamError(): string | undefined {
    const stateErr = this.agent.state.errorMessage;
    if (typeof stateErr === "string" && stateErr.trim().length > 0) {
      return stateErr.trim();
    }
    const lastAssistant = findLastAssistantMessage(this.agent.state.messages);
    if (lastAssistant?.stopReason === "error") {
      return lastAssistant.errorMessage?.trim() || "Model stream terminated with an unknown error";
    }
    return undefined;
  }

  private buildRunResult(
    turnCount: number,
    hitTurnCap: boolean,
    criticResults: IndependentCriticResult[],
  ): SheetLensRunResult {
    const messages = this.agent.state.messages.slice();
    const lastAssistant = findLastAssistantMessage(messages);
    const finalText = extractTextFromAssistant(lastAssistant);
    const errorMessage = this.getLastStreamError();
    const stoppedReason: SheetLensStopReason =
      this.wasAborted || lastAssistant?.stopReason === "aborted"
        ? "aborted"
        : errorMessage
          ? "error"
          : hitTurnCap
            ? "max_turns"
            : "completed";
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
      maxTurns: this.maxTurns,
      hitTurnCap,
      stoppedReason,
      ...(errorMessage ? { errorMessage } : {}),
      criticVerdicts: [...this.ledger.criticVerdicts],
      criticResults,
    };
  }

  private async handleAfterToolCall(
    toolCallId: string,
    toolName: string,
    args: unknown,
    result: { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown; isError?: boolean },
    isError: boolean,
  ): Promise<{ content?: Array<{ type: "text"; text: string }> } | undefined> {
    if (toolName === "request_clarification") {
      this.activeClarificationRunning = false;
    }

    if (toolName === UPDATE_PLAN_TOOL_NAME && !isError && !result.isError) {
      const p = (args ?? {}) as UpdatePlanParams;
      const snapshot: PlanSnapshot = {
        ...(p.explanation !== undefined ? { explanation: p.explanation } : {}),
        steps: (p.steps ?? []).map((s) => ({ ...s })),
        updatedAt: new Date().toISOString(),
      };
      this.ledger.setPlan(snapshot);
      this.persistLedger();
      this.persistRollout("plan_update", { ...snapshot });
      await this.emitRuntimeEvent({
        type: "plan_update",
        plan: snapshot,
        timestamp: snapshot.updatedAt,
      });
      return {
        content: [{ type: "text", text: "Plan updated" }],
      };
    }

    const envelope = result.structuredContent as ToolEnvelope<any> | undefined;
    if (envelope && typeof envelope === "object" && "status" in envelope) {
      this.ledger.recordToolResult(toolName, args, envelope, toolCallId);
      this.persistLedger();

      if (toolName === "request_clarification" && envelope.status === "ok") {
        const params = args as RequestClarificationParams;
        const data = envelope.data as RequestClarificationData;
        this.persistRollout("clarification", {
          ambiguity_type: params.ambiguity_type,
          summary_with_findings: params.summary_with_findings,
          options: params.options,
          default_option_id: params.default_option_id,
          selected_option_id: data.selected_option_id,
          mode: data.mode,
          assumed: data.assumed,
          free_text: data.free_text ?? null,
        });

        if (
          this.enableMemory &&
          this.mode === "interactive" &&
          data.mode === "interactive" &&
          !data.assumed
        ) {
          const note = `${params.ambiguity_type}: selected "${data.selected_option_id}"${data.free_text ? ` (${data.free_text})` : ""} — ${params.summary_with_findings.slice(0, 140)}`;
          appendCaliberMemory(note, {
            workbookMeta: this.ledger.workbookMeta,
            workbookPath: this.workbookPath,
            memoryDir: this.memoryDir,
            caliberType: params.ambiguity_type,
            source: "clarification",
          });
        }
      }
    }

    const extraFeedback: string[] = [];

    if (
      toolName === "transform_workbook" &&
      envelope &&
      (envelope.status === "soft_blocked" ||
        (envelope.data as Partial<TransformWorkbookData> | undefined)?.post_write_gate?.status === "FAIL")
    ) {
      const p = (args ?? {}) as Partial<TransformWorkbookParams>;
      const data = (envelope.data ?? {}) as Partial<TransformWorkbookData>;
      const filename = data.filename ?? p.output_filename ?? "derived_workbook.xlsx";
      const failCount = this.ledger.getWriteGateFailureCount(filename);
      const retriesRemaining = Math.max(0, this.maxWriteRetries - (failCount - 1));
      const failLines = (data.post_write_gate?.failures ?? []).map(
        (f) => `- [${f.check_id}]${f.cells?.length ? ` (${f.cells.slice(0, 6).join(", ")})` : ""}: ${f.message}`,
      );
      if (retriesRemaining > 0) {
        extraFeedback.push(
          `[Post-Write Gate Auto-Repair Feedback: attempt ${failCount}/${this.maxWriteRetries + 1} FAILED for '${filename}' (${retriesRemaining} retry/retries remaining). Fix every failure below and re-run transform_workbook:]\n${failLines.join("\n")}`,
        );
      } else {
        extraFeedback.push(
          `[Post-Write Gate Auto-Repair Exhausted: attempt ${failCount}/${this.maxWriteRetries + 1} FAILED for '${filename}' (max_write_retries=${this.maxWriteRetries} reached). Do NOT call transform_workbook again for '${filename}'; disclose the unresolved Post-Write Gate failures honestly in your response.]\n${failLines.join("\n")}`,
        );
      }
    }

    if (this.maxTurns >= 6 && this.turnCount >= this.maxTurns - 2) {
      extraFeedback.push(
        `[Turn Budget Warning: ${this.turnCount + 1}/${this.maxTurns} turns used. Stop further exploratory calls and write your final answer with ONLY numbers verified via executed queries ([q_XX]). NEVER guess, estimate, or fabricate values for any workbook, sheet, or metric you have not queried—explicitly disclose any unfinished items so the user can continue on the next turn.]`,
      );
    }

    if (extraFeedback.length > 0) {
      const existing = (result.content ?? [])
        .filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n");
      return {
        content: [
          {
            type: "text",
            text: `${existing}\n${extraFeedback.join("\n")}`,
          },
        ],
      };
    }

    return undefined;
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

    // Dynamic plan invariant: non-empty steps and at most 1 step with status === "in_progress".
    if (toolName === UPDATE_PLAN_TOOL_NAME) {
      const p = (args ?? {}) as Partial<UpdatePlanParams>;
      const steps = Array.isArray(p.steps) ? p.steps : [];
      if (steps.length === 0) {
        return {
          block: true,
          reason: `${ERROR_CODES.INVALID_PARAMS}: update_plan requires at least 1 step in steps[].`,
        };
      }
      const inProgressCount = steps.filter((s) => s.status === "in_progress").length;
      if (inProgressCount > 1) {
        return {
          block: true,
          reason: `${ERROR_CODES.INVALID_PARAMS}: update_plan allows at most 1 step with status='in_progress' at a time (found ${inProgressCount}).`,
        };
      }
      return undefined;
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

    // (e) Bounded Post-Write Gate retry cap for transform_workbook
    if (toolName === "transform_workbook") {
      const p = (args ?? {}) as Partial<TransformWorkbookParams>;
      const failCount = this.ledger.getWriteGateFailureCount(p.output_filename);
      if (failCount > this.maxWriteRetries) {
        return {
          block: true,
          reason: `${ERROR_CODES.WRITE_RETRY_CAP_EXCEEDED}: transform_workbook for '${p.output_filename ?? "derived_workbook.xlsx"}' has exhausted max_write_retries=${this.maxWriteRetries} (${failCount} failed attempts). Stop retrying and report the unresolved Post-Write Gate failures honestly.`,
        };
      }
      return undefined;
    }

    // (f) Unknown query_id guard for generate_report
    if (toolName === GENERATE_REPORT_TOOL_NAME) {
      const p = (args ?? {}) as Partial<GenerateReportParams>;
      const queryIds = Array.isArray(p.query_ids) ? p.query_ids : [];
      if (queryIds.length === 0) {
        return {
          block: true,
          reason: `${ERROR_CODES.INVALID_PARAMS}: generate_report requires at least one verified query_id in query_ids[].`,
        };
      }
      const unknownIds = queryIds.filter((qid) => !this.ledger.hasQueryId(qid));
      if (unknownIds.length > 0) {
        return {
          block: true,
          reason: `${ERROR_CODES.UNKNOWN_QUERY_ID}: generate_report references unknown query_id(s): ${unknownIds.join(", ")}. Run query_canonical first.`,
        };
      }
      return undefined;
    }

    // (f) Unknown additional_query_ids guard for revise_report
    if (toolName === REVISE_REPORT_TOOL_NAME) {
      const p = (args ?? {}) as Partial<ReviseReportParams>;
      const extraIds = Array.isArray(p.additional_query_ids) ? p.additional_query_ids : [];
      const unknownIds = extraIds.filter((qid) => !this.ledger.hasQueryId(qid));
      if (unknownIds.length > 0) {
        return {
          block: true,
          reason: `${ERROR_CODES.UNKNOWN_QUERY_ID}: revise_report references unknown additional_query_id(s): ${unknownIds.join(", ")}. Run query_canonical first.`,
        };
      }
      return undefined;
    }

    return undefined;
  }

  /**
   * Lossless sliding-window folding for LLM context view (never mutates stored messages):
   * - Folds `peek_region` tool outputs older than `peekFoldAfterTurns` (default 4 turns)
   * - Folds `search_workbook` tool outputs older than `searchFoldAfterTurns` OR trims oversized > `searchMaxChars` (default 4000 chars)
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

      if (tr.toolName === "search_workbook") {
        if (turnsAgo > this.searchFoldAfterTurns) {
          const summary = this.formatFoldedSearchSummary(tr);
          return {
            ...tr,
            content: [{ type: "text", text: summary }],
          };
        }
        const fullText = tr.content
          .filter((c): c is { type: "text"; text: string } => c.type === "text")
          .map((c) => c.text)
          .join("\n");
        if (fullText.length > this.searchMaxChars) {
          return {
            ...tr,
            content: [{ type: "text", text: trimSearchResultText(fullText, this.searchMaxChars) }],
          };
        }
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

  private formatFoldedSearchSummary(tr: ToolResultMessage): string {
    const details = tr.details as SheetLensToolDetails | undefined;
    const env = details?.envelope as unknown as ToolEnvelope<SearchWorkbookData> | undefined;
    if (env && env.status === "ok") {
      const d = env.data;
      return `[folded search_workbook (> ${this.searchFoldAfterTurns} turns old): total_matches=${d.total_matches} truncated=${d.truncated} shown=${(d.matches ?? []).length}]`;
    }
    const args = this.pendingToolArgs.get(tr.toolCallId) as Partial<SearchWorkbookParams> | undefined;
    return `[folded search_workbook (> ${this.searchFoldAfterTurns} turns old): query=${JSON.stringify(args?.query ?? "")} status=${env?.status ?? (tr.isError ? "error" : "ok")}]`;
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
