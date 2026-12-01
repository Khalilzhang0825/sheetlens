import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type AgentToolResult,
  type StreamFn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, JsonObject, JsonValue, Model } from "@earendil-works/pi-ai";
import { arr, bool, int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import {
  ERROR_CODES,
  type ExportDeliverableData,
  type RequestClarificationParams,
  type ToolEnvelope,
} from "../contracts.js";
import type { WorkerSupervisor } from "../worker/supervisor.js";
import { ClarificationError, type ClarificationHandler } from "./clarification.js";
import type { ReportStage, ReportStageEvent } from "./events.js";
import type { SessionLedger } from "./ledger.js";
import { discoverPlaybooks, type PlaybookRegistry } from "./playbooks.js";
import {
  buildVerifiedDataBundle,
  type PlannedChartSpec,
  type ReferenceStyleInput,
  type ReferenceStyleSummary,
  type ReportDesignPlan,
  type ReportOutlinePlan,
  type VerifiedDataBundle,
} from "./report-bundle.js";
import {
  injectReportRuntimeEnhancements,
  stripReportRuntimeEnhancements,
} from "./report-postprocess.js";
import { ReportVersionStore, type ReportVersionRecord } from "./report-versions.js";
import type { SheetLensToolDetails } from "./tools.js";

export const GENERATE_REPORT_TOOL_NAME = "generate_report" as const;
export const REVISE_REPORT_TOOL_NAME = "revise_report" as const;
export const DEFAULT_REPORT_DESIGNER_MAX_STEPS = 8;
export const DEFAULT_MAX_REPORT_CONTINUATIONS = 3;

export const REPORT_DESIGNER_TOOLS = [
  "write_report_html",
  "read_report_html",
  "patch_report_html",
  "verify_report_html",
] as const;

export type ReportDesignerToolName = (typeof REPORT_DESIGNER_TOOLS)[number];

export interface ActiveRecipeHook {
  name?: string;
  reportDesignPlan?: ReportDesignPlan;
}

export interface ReportVerificationIssue {
  code: string;
  severity: "error" | "warn";
  message: string;
  detail?: string;
}

export interface ReportVerificationMetrics {
  bound_metric_count: number;
  kpi_count: number;
  unbound_kpi_count: number;
  svg_count: number;
  has_design_plan: boolean;
  has_print_css: boolean;
  has_audit_appendix: boolean;
  has_closing_html: boolean;
  external_url_count: number;
  byte_length: number;
  visual_check?: string;
}

export interface ReportVerificationResult {
  passed: boolean;
  status: "PASS" | "FAIL";
  issues: ReportVerificationIssue[];
  metrics: ReportVerificationMetrics;
  visual_check?: string;
}

export interface ReportVerifierInput {
  html: string;
  bundle: VerifiedDataBundle;
  ledger: SessionLedger;
  artifactPath?: string;
}

export type ReportHtmlVerifier = (
  input: ReportVerifierInput,
) => Promise<ReportVerificationResult> | ReportVerificationResult;

export interface RunReportDesignerOptions {
  bundle: VerifiedDataBundle;
  ledger: SessionLedger;
  sessionDir: string;
  outputName?: string;
  initialHtml?: string;
  revisionInstructions?: string;
  baseVersion?: number;
  persistDraftToDisk?: boolean;
  model: Model<Api>;
  streamFn: StreamFn;
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  thinkingLevel?: ThinkingLevel;
  maxSteps?: number;
  maxContinuations?: number;
  playbookRegistry?: PlaybookRegistry;
  systemPrompt?: string;
  verifier?: ReportHtmlVerifier;
  onEvent?: (event: AgentEvent) => void | Promise<void>;
  onStageEvent?: (event: ReportStageEvent) => void | Promise<void>;
}

export interface ReportDesignerResult {
  html: string;
  artifactPath: string | null;
  verification: ReportVerificationResult;
  steps: number;
  hitStepCap: boolean;
  truncationDetected: boolean;
  continuationsUsed: number;
  modelId: string;
  summary: string;
  messages: AgentMessage[];
}

export const PlannedChartInputSchema = obj({
  title: str({ minLength: 1 }),
  chart_type: str({ minLength: 1 }),
  query_id: opt(str()),
  question: opt(str()),
});

export const VisualDirectionInputSchema = obj({
  palette: opt(str()),
  typography: opt(str()),
  layout_rhythm: opt(str()),
  chart_grammar: opt(str()),
  tone_and_style: opt(str()),
});

export const ReportOutlineInputSchema = obj({
  audience: opt(str()),
  headline_conclusions: arr(str({ minLength: 1 }), { minItems: 1 }),
  planned_charts: opt(arr(PlannedChartInputSchema)),
  visual_direction: opt(VisualDirectionInputSchema),
});

export const GenerateReportParamsSchema = obj({
  title: str({ minLength: 1, description: "Conclusion-driven report title." }),
  query_ids: arr(str({ minLength: 1 }), {
    minItems: 1,
    description: "Verified SessionLedger query_id handles (e.g. ['q_01', 'q_02']) to pack into the Verified Data Bundle.",
  }),
  audience: opt(str({ description: "Target reader & decision scenario (e.g. 'CEO & CFO 3-minute briefing')." })),
  user_brief: opt(str({ description: "Key narrative focus, business context, or explicit report structure requested by the user." })),
  language: opt(str({ description: "Report language (e.g. 'zh-CN' or 'en-US')." })),
  style_preferences: opt(str({ description: "Visual direction or client style preferences." })),
  output_name: opt(str({ description: "Optional output .html filename inside session deliverables/." })),
  outline: opt(ReportOutlineInputSchema),
  outline_confirmed: opt(
    bool({
      description: "Set true when the user already confirmed the Outline & Visual Plan or provided an explicit report brief.",
    }),
  ),
  explicit_brief: opt(
    bool({
      description: "Set true when the user already supplied an explicit brief/structure so Outline-First confirmation should be skipped.",
    }),
  ),
  reference_style_html: opt(str({ description: "Optional raw reference HTML (automatically distilled to 5 tokens; never passed raw)." })),
  reference_style_text: opt(str({ description: "Optional reference style guide or screenshot description." })),
});

export type GenerateReportParams = Static<typeof GenerateReportParamsSchema>;

export const ReviseReportParamsSchema = obj({
  revision_instructions: str({
    minLength: 1,
    description: "Specific surgical edits to apply to the existing Evidence Report snapshot (e.g. palette tweak, copy edits, layout change, or adding a chart).",
  }),
  base_version: opt(
    int({
      minimum: 1,
      description: "Optional report snapshot version number to revise (defaults to the active/latest snapshot).",
    }),
  ),
  additional_query_ids: opt(
    arr(str({ minLength: 1 }), {
      description: "Optional new verified query_id handles ONLY when extra SQL slices were queried for this revision.",
    }),
  ),
  title: opt(str({ description: "Optional updated report title." })),
  output_name: opt(str({ description: "Optional alias .html filename inside session deliverables/." })),
});

export type ReviseReportParams = Static<typeof ReviseReportParamsSchema>;

export interface GenerateReportToolDeps {
  ledger: SessionLedger;
  sessionDir: string;
  versionStore?: ReportVersionStore;
  clarificationHandler?: ClarificationHandler;
  playbookRegistry?: PlaybookRegistry;
  getModel: () => Model<Api>;
  getStreamFn: () => StreamFn;
  getApiKey?: () => ((provider: string) => Promise<string | undefined> | string | undefined) | undefined;
  getThinkingLevel?: () => ThinkingLevel;
  getMaxSteps?: () => number;
  getVerifier?: () => ReportHtmlVerifier | undefined;
  getActiveRecipe?: () => ActiveRecipeHook | undefined;
  getReferenceStyle?: () => ReferenceStyleInput | ReferenceStyleSummary | undefined;
  onStageEvent?: (event: ReportStageEvent) => void | Promise<void>;
  onDesignerEvent?: (event: AgentEvent) => void | Promise<void>;
}

const WriteReportHtmlParamsSchema = obj({
  html: str({ minLength: 1, description: "Complete single-file offline HTML document." }),
  design_plan_summary: opt(str({ description: "Optional brief summary of the 5-token Design Plan." })),
});

const ReadReportHtmlParamsSchema = obj({
  start_line: opt(int({ minimum: 1 })),
  end_line: opt(int({ minimum: 1 })),
});

const PatchReportHtmlParamsSchema = obj({
  target: opt(str({ description: "Exact substring to replace in the current HTML draft." })),
  replacement: opt(str({ description: "Replacement substring for `target`." })),
  append: opt(str({ description: "HTML continuation suffix to append directly to the end of a truncated draft." })),
});

const VerifyReportHtmlParamsSchema = obj({});

export const DEFAULT_REPORT_DESIGNER_BASE_PROMPT = `You are the SheetLens Report Designer, an isolated publication-grade HTML Evidence Report specialist.
You run in a fresh context window and receive ONLY a compact VerifiedDataBundle from SessionLedger. You have NO workbook mutation tools and MUST NEVER invent numbers outside VerifiedDataBundle.

You have strictly 4 report-only tools:
1. write_report_html({ html, design_plan_summary? }): Write the complete single-file offline HTML report.
2. read_report_html({ start_line?, end_line? }): Inspect the current HTML draft.
3. patch_report_html({ target?, replacement?, append? }): Surgically patch issues OR append continuation HTML if truncated.
4. verify_report_html({}): Run the deterministic Post-Write Gate and fix every reported issue before finishing.

Non-negotiable Evidence Report invariants:
- 100% offline self-contained single HTML file: ZERO http:// or https:// links (no external CDN scripts, CSS, fonts, or images).
- Declare a 5-token Design Plan comment block (\`/* Design Plan ... */\`) AND CSS custom properties (\`:root { --... }\`) at the top of \`<style>\`.
- Conclusion-first Hero + Baseline Context Layer explaining whether metrics are strong/weak vs benchmark/prior/detail sum.
- Custom inline \`<svg viewBox="...">\` charts (every \`<svg>\` MUST have a valid \`viewBox\`; zero-baseline bars; attach \`data-query-ref="q_XX"\` for click-to-source linking).
- Every \`.kpi-value\`, \`[data-kpi]\`, and headline figure MUST carry \`data-query-ref="q_XX"\` AND \`data-raw-value="<exact raw value from bundle>"\` (or \`data-cell-ref\`). Displayed text may scale units cleanly (e.g. 67000000 -> 6,700 万 or 0.67 亿, 0.235 -> 23.5%) with matching sign and explicit unit token.
- Include \`@media print\` rules with \`break-inside: avoid\` for clean Print-to-PDF.
- Include a collapsible \`<details>\` Audit Appendix (\`<details><summary>...</summary>...</details>\`) disclosing calibers, excluded summary/hidden rows, gate overrides, reconciliation mismatches, and analytical traps.
- Never render \`undefined\`, \`NaN\`, or \`None\` in visible text.
- Always call \`verify_report_html\` after writing or patching, fix any FAIL diagnostics, and only conclude once verification returns PASS.`;

export function buildReportDesignerSystemPrompt(
  playbookRegistry?: PlaybookRegistry,
  customPrompt?: string,
): string {
  if (customPrompt) {
    return customPrompt;
  }
  const registry = playbookRegistry && playbookRegistry.size > 0
    ? playbookRegistry
    : discoverPlaybooks();
  const playbook = registry.get("executive-report-design");
  if (!playbook) {
    return DEFAULT_REPORT_DESIGNER_BASE_PROMPT;
  }
  return [
    DEFAULT_REPORT_DESIGNER_BASE_PROMPT,
    `<domain_playbook name="${playbook.meta.name}" version="${playbook.meta.version}">`,
    playbook.body,
    "</domain_playbook>",
  ].join("\n\n");
}

export function isHtmlComplete(html: string): boolean {
  if (!html || html.trim().length === 0) return false;
  return /<\/html>\s*$/i.test(html.trim());
}

function extractVisibleBodyText(html: string): string {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, " ");
  const withoutScripts = withoutComments.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ");
  const withoutStyles = withoutScripts.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");
  return withoutStyles.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function findExternalResourceUrls(html: string): string[] {
  const urls: string[] = [];
  const attrRe = /\b(?:src|href|poster|action|data)\s*=\s*["']\s*(https?:\/\/[^"'\s>]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(html)) !== null) {
    urls.push(m[1]);
  }
  const cssUrlRe = /url\(\s*["']?\s*(https?:\/\/[^)"'\s]+)/gi;
  while ((m = cssUrlRe.exec(html)) !== null) {
    urls.push(m[1]);
  }
  const importRe = /@import\s+(?:url\()?\s*["']\s*(https?:\/\/[^"'\s)]+)/gi;
  while ((m = importRe.exec(html)) !== null) {
    urls.push(m[1]);
  }
  return [...new Set(urls)];
}

/**
 * Deterministic baseline HTML Post-Write Gate for Ticket 05.
 * Ticket 06 can cleanly plug its Python `post_write_html.py` scale-aware verifier
 * into `ReportHtmlVerifier` without modifying the Report Designer loop.
 */
export function verifyReportHtmlBaseline(input: ReportVerifierInput): ReportVerificationResult {
  const { html, bundle, ledger } = input;
  const issues: ReportVerificationIssue[] = [];
  const trimmed = html.trim();
  const byteLength = Buffer.byteLength(html, "utf8");
  const hasClosingHtml = isHtmlComplete(trimmed);

  if (!hasClosingHtml) {
    issues.push({
      code: "INCOMPLETE_HTML",
      severity: "error",
      message: "HTML document appears truncated or missing closing </html> tag.",
    });
  }

  const externalUrls = findExternalResourceUrls(html);
  if (externalUrls.length > 0) {
    issues.push({
      code: "EXTERNAL_URL_FORBIDDEN",
      severity: "error",
      message: `Report must be 100% offline self-contained; found ${externalUrls.length} external URL(s): ${externalUrls.slice(0, 3).join(", ")}`,
    });
  }

  const hasDesignPlanComment = /\/\*\s*Design\s+Plan[\s\S]*?\*\//i.test(html);
  const hasRootCssVars = /:root\s*\{[\s\S]*?--[a-zA-Z0-9_-]+\s*:/i.test(html);
  const hasDesignPlan = hasDesignPlanComment && hasRootCssVars;
  if (!hasDesignPlan) {
    issues.push({
      code: "MISSING_DESIGN_PLAN",
      severity: "error",
      message:
        "Report <style> must declare a 5-token `/* Design Plan ... */` comment block mapped to `:root` CSS custom properties.",
    });
  }

  const hasPrintCss = /@media\s+print\b/i.test(html);
  if (!hasPrintCss) {
    issues.push({
      code: "MISSING_PRINT_CSS",
      severity: "error",
      message: "Report must include `@media print` CSS rules for clean Print-to-PDF pagination.",
    });
  }

  const hasAuditAppendix = /<details\b[^>]*>[\s\S]*?<summary\b[^>]*>[\s\S]*?<\/details>/i.test(html);
  if (!hasAuditAppendix) {
    issues.push({
      code: "MISSING_AUDIT_APPENDIX",
      severity: "error",
      message: "Report must include a collapsible `<details><summary>...</summary>...</details>` Audit Appendix.",
    });
  }

  // Inline SVG checks
  const svgTags = html.match(/<svg\b[^>]*>/gi) ?? [];
  const svgCount = svgTags.length;
  if (svgCount === 0) {
    issues.push({
      code: "MISSING_INLINE_SVG",
      severity: "error",
      message: "Report must include at least one custom inline `<svg viewBox=\"...\">` chart.",
    });
  } else {
    for (const tag of svgTags) {
      if (!/\bviewBox\s*=\s*["']\s*-?\d+(?:\.\d+)?[\s,]+-?\d+(?:\.\d+)?[\s,]+\d+(?:\.\d+)?[\s,]+\d+(?:\.\d+)?\s*["']/i.test(tag)) {
        issues.push({
          code: "SVG_MISSING_VIEWBOX",
          severity: "error",
          message: "Every inline `<svg>` chart must declare a valid numeric `viewBox` attribute.",
        });
        break;
      }
    }
  }

  // Known query_ids from bundle + ledger
  const validQueryIds = new Set<string>([
    ...bundle.queries.map((q) => q.query_id),
    ...ledger.executedQueries.keys(),
  ]);

  // Verify every data-query-ref resolves to a valid SessionLedger query_id
  const queryRefRe = /\bdata-query-ref\s*=\s*["']([^"']+)["']/gi;
  const unknownRefs = new Set<string>();
  let qm: RegExpExecArray | null;
  while ((qm = queryRefRe.exec(html)) !== null) {
    const qid = qm[1].trim();
    if (!validQueryIds.has(qid)) {
      unknownRefs.add(qid);
    }
  }
  if (unknownRefs.size > 0) {
    issues.push({
      code: "UNKNOWN_QUERY_REF",
      severity: "error",
      message: `Report references unknown data-query-ref id(s): ${[...unknownRefs].join(", ")}.`,
    });
  }

  // Check structured metric bindings & KPI coverage
  const openingTags = html.match(/<[a-zA-Z][a-zA-Z0-9-]*\b[^>]*>/g) ?? [];
  let kpiCount = 0;
  let unboundKpiCount = 0;
  let boundMetricCount = 0;

  for (const tag of openingTags) {
    const hasQueryRef = /\bdata-query-ref\s*=\s*["']([^"']+)["']/i.exec(tag);
    const hasRawValue = /\bdata-raw-value\s*=\s*["']([^"']+)["']/i.exec(tag);
    const hasCellRef = /\bdata-cell-ref\s*=\s*["']([^"']+)["']/i.exec(tag);
    const isValidBound =
      (Boolean(hasQueryRef) && validQueryIds.has(hasQueryRef![1].trim()) && Boolean(hasRawValue)) ||
      Boolean(hasCellRef);

    if (isValidBound) {
      boundMetricCount += 1;
    }

    const isKpiElement =
      /\bclass\s*=\s*["'][^"']*\bkpi-value\b[^"']*["']/i.test(tag) ||
      /\bdata-kpi\b/i.test(tag);
    if (isKpiElement) {
      kpiCount += 1;
      if (!isValidBound) {
        unboundKpiCount += 1;
      }
    }
  }

  if (unboundKpiCount > 0) {
    issues.push({
      code: "UNBOUND_KPI",
      severity: "error",
      message: `Found ${unboundKpiCount} KPI element(s) missing valid \`data-query-ref\` + \`data-raw-value\` (or \`data-cell-ref\`) ledger bindings.`,
    });
  }

  if (boundMetricCount === 0) {
    issues.push({
      code: "NO_LEDGER_BINDINGS",
      severity: "error",
      message: "Report must contain at least 1 valid metric binding (`data-query-ref` + `data-raw-value` or `data-cell-ref`).",
    });
  }

  // Check visible text for forbidden NaN / undefined / None literals
  const visibleText = extractVisibleBodyText(html);
  const badTokenMatch = /\b(?:undefined|NaN|None)\b/.exec(visibleText);
  if (badTokenMatch) {
    issues.push({
      code: "FORBIDDEN_LITERAL_TOKEN",
      severity: "error",
      message: `Visible report text contains forbidden placeholder token '${badTokenMatch[0]}'.`,
    });
  }

  const hasError = issues.some((i) => i.severity === "error");
  return {
    passed: !hasError,
    status: hasError ? "FAIL" : "PASS",
    issues,
    metrics: {
      bound_metric_count: boundMetricCount,
      kpi_count: kpiCount,
      unbound_kpi_count: unboundKpiCount,
      svg_count: svgCount,
      has_design_plan: hasDesignPlan,
      has_print_css: hasPrintCss,
      has_audit_appendix: hasAuditAppendix,
      has_closing_html: hasClosingHtml,
      external_url_count: externalUrls.length,
      byte_length: byteLength,
    },
  };
}

/**
 * Creates a `ReportHtmlVerifier` backed by the Python worker's scale-aware
 * `_verify_report_html` RPC (`python/sheetlens_engine/post_write_html.py`),
 * reconciling `data-query-ref` / `data-raw-value` / `data-cell-ref` directly
 * against DuckDB `_sl_query_cache` and `VerifiedDataBundle` snapshots.
 */
export function createWorkerReportHtmlVerifier(
  supervisor: WorkerSupervisor,
  options?: { runVisualCheck?: boolean },
): ReportHtmlVerifier {
  return async (input: ReportVerifierInput): Promise<ReportVerificationResult> => {
    const querySnapshots = input.bundle.queries.map((q) => ({
      query_id: q.query_id,
      total_rows: q.total_rows,
      truncated: q.truncated,
      columns: q.columns,
      rows: q.rows,
    }));
    const env = await supervisor.verifyReportHtml({
      html: input.html,
      query_snapshots: querySnapshots,
      ...(input.artifactPath ? { artifact_path: input.artifactPath } : {}),
      run_visual_check: options?.runVisualCheck ?? true,
    });
    if (env.status !== "ok" || !env.data) {
      return {
        passed: false,
        status: "FAIL",
        issues: [
          {
            code: env.error_code ?? "WORKER_VERIFY_ERROR",
            severity: "error",
            message: `Python _verify_report_html failed: ${JSON.stringify(env.data)}`,
          },
        ],
        metrics: {
          bound_metric_count: 0,
          kpi_count: 0,
          unbound_kpi_count: 0,
          svg_count: 0,
          has_design_plan: false,
          has_print_css: false,
          has_audit_appendix: false,
          has_closing_html: isHtmlComplete(input.html),
          external_url_count: 0,
          byte_length: Buffer.byteLength(input.html, "utf8"),
          visual_check: "skipped_error",
        },
        visual_check: "skipped_error",
      };
    }
    const d = env.data;
    return {
      passed: d.passed,
      status: d.status,
      issues: d.issues.map((i) => ({
        code: i.code,
        severity: i.severity,
        message: i.message,
        ...(i.detail ? { detail: i.detail } : {}),
      })),
      metrics: { ...d.metrics },
      visual_check: d.visual_check,
    };
  };
}

export function sanitizeReportFilename(outputName?: string): string {
  const raw = (outputName ?? "").trim();
  const base = raw ? path.basename(raw) : `evidence_report_${Date.now()}.html`;
  const cleaned = base
    .replace(/\.\./g, "")
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]/g, "_")
    .replace(/^_+/, "");
  const safeBase = cleaned || `evidence_report_${Date.now()}`;
  return safeBase.toLowerCase().endsWith(".html") ? safeBase : `${safeBase}.html`;
}

function resolveDeliverableReportPath(sessionDir: string, outputName?: string): string {
  const deliverablesDir = path.resolve(sessionDir, "deliverables");
  fs.mkdirSync(deliverablesDir, { recursive: true });
  const filename = sanitizeReportFilename(outputName);
  const resolved = path.resolve(deliverablesDir, filename);
  if (!resolved.startsWith(`${deliverablesDir}${path.sep}`) && resolved !== deliverablesDir) {
    throw new Error(`${ERROR_CODES.INVALID_PARAMS}: Output report path escaped deliverables directory.`);
  }
  return resolved;
}

function extractLastAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      return messages[i] as AssistantMessage;
    }
  }
  return undefined;
}

function extractTextFromAssistant(message: AssistantMessage | undefined): string {
  if (!message) return "";
  return message.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function extractRawHtmlCandidate(text: string): string | null {
  const fence = /```html?\s*([\s\S]*?)(?:```|$)/i.exec(text);
  const candidate = fence ? fence[1].trim() : text.trim();
  if (/^<!doctype\s+html\b|^<html\b/i.test(candidate)) {
    return candidate;
  }
  return null;
}

/**
 * Runs the isolated `Report Designer` Pi subagent in a fresh context window
 * receiving ONLY `VerifiedDataBundle` and report-only tools, with hard step cap,
 * truncation detection + continuation, staged progress events, and pluggable
 * HTML verification.
 */
export async function runReportDesigner(
  options: RunReportDesignerOptions,
): Promise<ReportDesignerResult> {
  const maxSteps = Math.max(1, options.maxSteps ?? DEFAULT_REPORT_DESIGNER_MAX_STEPS);
  const maxContinuations = Math.max(0, options.maxContinuations ?? DEFAULT_MAX_REPORT_CONTINUATIONS);
  const verifier: ReportHtmlVerifier = options.verifier ?? verifyReportHtmlBaseline;
  const reportToolAllowSet = new Set<string>(REPORT_DESIGNER_TOOLS);

  const emitStage = async (
    stage: ReportStage,
    status: ReportStageEvent["status"],
    extra?: Partial<Pick<ReportStageEvent, "detail" | "attempt" | "artifactPath">>,
  ) => {
    await options.onStageEvent?.({
      type: "report_stage",
      stage,
      status,
      modelId: options.model.id,
      ...(extra ?? {}),
      timestamp: new Date().toISOString(),
    });
  };

  const persistDraftToDisk = options.persistDraftToDisk ?? true;
  const targetPath = resolveDeliverableReportPath(options.sessionDir, options.outputName);
  let currentHtml = options.initialHtml ? stripReportRuntimeEnhancements(options.initialHtml) : "";
  let lastVerification: ReportVerificationResult | null = null;
  let lastVerifiedHtml = "";
  let designPlanEmitted = Boolean(options.initialHtml);
  let draftingStarted = false;
  let steps = 0;
  let hitStepCap = false;
  let truncationDetected = false;
  let continuationsUsed = 0;

  const writeBufferToDisk = () => {
    if (persistDraftToDisk && currentHtml.length > 0) {
      fs.writeFileSync(targetPath, currentHtml, "utf8");
    }
  };

  const runVerify = async (attemptNum?: number): Promise<ReportVerificationResult> => {
    await emitStage("verifying", "start", { attempt: attemptNum });
    writeBufferToDisk();
    const res = await verifier({
      html: currentHtml,
      bundle: options.bundle,
      ledger: options.ledger,
      artifactPath: targetPath,
    });
    lastVerification = res;
    lastVerifiedHtml = currentHtml;
    await emitStage("verifying", res.passed ? "completed" : "failed", {
      attempt: attemptNum,
      detail: res.passed
        ? `PASS (${res.metrics.bound_metric_count} bound metrics, ${res.metrics.svg_count} SVG chart(s))`
        : `FAIL (${res.issues.length} issue(s): ${res.issues.map((i) => i.code).join(", ")})`,
      artifactPath: targetPath,
    });
    return res;
  };

  const writeReportHtmlTool: AgentTool<typeof WriteReportHtmlParamsSchema, JsonObject> = {
    name: "write_report_html",
    label: "Write Report HTML",
    description: "Write the complete single-file offline HTML Evidence Report draft.",
    parameters: WriteReportHtmlParamsSchema,
    executionMode: "sequential",
    execute: async (_id, params): Promise<AgentToolResult<JsonObject>> => {
      if (!designPlanEmitted) {
        designPlanEmitted = true;
        await emitStage("design_plan", "completed", {
          detail: params.design_plan_summary ?? "5-token Design Plan established",
        });
      }
      if (!draftingStarted) {
        draftingStarted = true;
        await emitStage("drafting", "start", { detail: "Writing HTML Evidence Report draft" });
      }
      currentHtml = params.html;
      writeBufferToDisk();
      const complete = isHtmlComplete(currentHtml);
      if (complete) {
        await emitStage("drafting", "completed", {
          detail: `Draft written (${Buffer.byteLength(currentHtml, "utf8")} bytes)`,
          artifactPath: targetPath,
        });
      }
      const lines = currentHtml.split("\n").length;
      const summary = {
        written_bytes: Buffer.byteLength(currentHtml, "utf8"),
        line_count: lines,
        has_closing_html: complete,
        artifact_path: targetPath,
      };
      return {
        content: [
          {
            type: "text",
            text: complete
              ? `[write_report_html] OK bytes=${summary.written_bytes} lines=${lines} complete=true. Call verify_report_html next.`
              : `[write_report_html] TRUNCATED_WARNING bytes=${summary.written_bytes} lines=${lines} complete=false (missing </html>). Call patch_report_html({ append: "..." }) to finish the remaining HTML cleanly.`,
          },
        ],
        details: summary,
        structuredContent: summary,
      };
    },
  };

  const readReportHtmlTool: AgentTool<typeof ReadReportHtmlParamsSchema, JsonObject> = {
    name: "read_report_html",
    label: "Read Report HTML",
    description: "Read the current HTML report draft (optionally bounded by start_line/end_line).",
    parameters: ReadReportHtmlParamsSchema,
    executionMode: "sequential",
    execute: async (_id, params): Promise<AgentToolResult<JsonObject>> => {
      if (!currentHtml) {
        return {
          content: [{ type: "text", text: "[read_report_html] Draft is currently empty." }],
          details: { empty: true, total_lines: 0 },
          structuredContent: { empty: true, total_lines: 0 },
        };
      }
      const allLines = currentHtml.split("\n");
      const start = Math.max(1, params.start_line ?? 1);
      const end = Math.min(allLines.length, params.end_line ?? Math.min(allLines.length, start + 199));
      const slice = allLines.slice(start - 1, end).join("\n");
      const meta = {
        total_lines: allLines.length,
        start_line: start,
        end_line: end,
        has_closing_html: isHtmlComplete(currentHtml),
      };
      return {
        content: [
          {
            type: "text",
            text: `[read_report_html] lines ${start}-${end}/${allLines.length} complete=${meta.has_closing_html}\n${slice}`,
          },
        ],
        details: meta,
        structuredContent: meta,
      };
    },
  };

  const patchReportHtmlTool: AgentTool<typeof PatchReportHtmlParamsSchema, JsonObject> = {
    name: "patch_report_html",
    label: "Patch Report HTML",
    description:
      "Surgically replace an exact substring (`target` + `replacement`) OR append continuation HTML (`append`) to a truncated draft.",
    parameters: PatchReportHtmlParamsSchema,
    executionMode: "sequential",
    execute: async (_id, params): Promise<AgentToolResult<JsonObject>> => {
      if (!draftingStarted) {
        draftingStarted = true;
        await emitStage("drafting", "start", { detail: "Patching HTML Evidence Report draft" });
      }
      if (typeof params.append === "string" && params.append.length > 0) {
        currentHtml = `${currentHtml}${params.append}`;
        writeBufferToDisk();
        const complete = isHtmlComplete(currentHtml);
        if (complete) {
          await emitStage("drafting", "completed", {
            detail: `Continuation appended (${Buffer.byteLength(currentHtml, "utf8")} bytes)`,
            artifactPath: targetPath,
          });
        }
        const meta = {
          mode: "append",
          appended_bytes: Buffer.byteLength(params.append, "utf8"),
          total_bytes: Buffer.byteLength(currentHtml, "utf8"),
          has_closing_html: complete,
        };
        return {
          content: [
            {
              type: "text",
              text: `[patch_report_html] appended ${meta.appended_bytes} bytes (total=${meta.total_bytes}, complete=${complete}).`,
            },
          ],
          details: meta,
          structuredContent: meta,
        };
      }

      if (typeof params.target === "string" && typeof params.replacement === "string") {
        if (!currentHtml.includes(params.target)) {
          return {
            content: [
              {
                type: "text",
                text: "[patch_report_html] ERROR: target substring not found in current HTML draft. Call read_report_html to inspect exact lines.",
              },
            ],
            details: { error: "TARGET_NOT_FOUND" },
            isError: true,
          };
        }
        currentHtml = currentHtml.replace(params.target, params.replacement);
        writeBufferToDisk();
        const complete = isHtmlComplete(currentHtml);
        const meta = {
          mode: "replace",
          total_bytes: Buffer.byteLength(currentHtml, "utf8"),
          has_closing_html: complete,
        };
        return {
          content: [
            {
              type: "text",
              text: `[patch_report_html] replaced target cleanly (total=${meta.total_bytes} bytes, complete=${complete}). Call verify_report_html to re-check.`,
            },
          ],
          details: meta,
          structuredContent: meta,
        };
      }

      return {
        content: [
          {
            type: "text",
            text: "[patch_report_html] ERROR: provide either (`target` + `replacement`) or `append`.",
          },
        ],
        details: { error: "INVALID_PARAMS" },
        isError: true,
      };
    },
  };

  let verifyAttempts = 0;
  const verifyReportHtmlTool: AgentTool<typeof VerifyReportHtmlParamsSchema, JsonObject> = {
    name: "verify_report_html",
    label: "Verify Report HTML",
    description: "Run the deterministic HTML Post-Write Gate on the current report draft.",
    parameters: VerifyReportHtmlParamsSchema,
    executionMode: "sequential",
    execute: async (): Promise<AgentToolResult<JsonObject>> => {
      verifyAttempts += 1;
      const res = await runVerify(verifyAttempts);
      const issueLines = res.issues.map((i) => `- [${i.severity.toUpperCase()}] ${i.code}: ${i.message}`);
      return {
        content: [
          {
            type: "text",
            text: res.passed
              ? `[verify_report_html] status=PASS bound_metrics=${res.metrics.bound_metric_count} svgs=${res.metrics.svg_count} bytes=${res.metrics.byte_length}. Ready to conclude.`
              : `[verify_report_html] status=FAIL (${res.issues.length} issue(s)):\n${issueLines.join("\n")}\nFix all issues using patch_report_html or write_report_html, then re-run verify_report_html.`,
          },
        ],
        details: res as unknown as JsonObject,
        structuredContent: res as unknown as JsonValue,
        isError: !res.passed,
      };
    },
  };

  const designerTools: AgentTool<any, any>[] = [
    writeReportHtmlTool,
    readReportHtmlTool,
    patchReportHtmlTool,
    verifyReportHtmlTool,
  ];

  const designerAgent = new Agent({
    sessionId: `${options.ledger.sessionId}-report-designer-${crypto.randomUUID().slice(0, 8)}`,
    streamFn: options.streamFn,
    getApiKey: options.getApiKey,
    toolExecution: "sequential",
    initialState: {
      systemPrompt: buildReportDesignerSystemPrompt(options.playbookRegistry, options.systemPrompt),
      model: options.model,
      thinkingLevel: options.thinkingLevel ?? "off",
      tools: designerTools,
    },
    beforeToolCall: async ({ toolCall }) => {
      if (!reportToolAllowSet.has(toolCall.name)) {
        return {
          block: true,
          reason: `REPORT_TOOL_ONLY: Report Designer may only call report tools (${REPORT_DESIGNER_TOOLS.join(", ")}); '${toolCall.name}' is not allowed.`,
        };
      }
      if (steps >= maxSteps) {
        return {
          block: true,
          reason: `Report Designer step cap reached (${steps}/${maxSteps}). Stop tool calls and return a concise summary.`,
        };
      }
      return undefined;
    },
    finishTurn: async () => {
      steps += 1;
      if (steps >= maxSteps) {
        hitStepCap = true;
        return { action: "end" };
      }
      return undefined;
    },
  });

  if (options.onEvent) {
    designerAgent.subscribe(async (event) => {
      await options.onEvent?.(event);
    });
  }

  const isRevisionMode = Boolean(options.initialHtml && options.revisionInstructions);
  if (isRevisionMode) {
    await emitStage("drafting", "start", {
      detail: `Surgical revision of report v${options.baseVersion ?? "?"}: ${options.revisionInstructions!.slice(0, 120)}`,
    });
    draftingStarted = true;
  } else {
    await emitStage("design_plan", "start", {
      detail: "Designing 5-token visual system and report narrative from VerifiedDataBundle",
    });
  }

  const initialPrompt = isRevisionMode
    ? [
        `You are performing a SURGICAL REVISION on an existing verified HTML Evidence Report (base version v${options.baseVersion ?? "?"}).`,
        "The existing clean HTML draft is already loaded in your report buffer.",
        "Revision Instructions:",
        options.revisionInstructions!,
        "Workflow:",
        "1. Call `read_report_html` to inspect the relevant lines of the existing HTML.",
        "2. Apply targeted edits via `patch_report_html({ target, replacement })` while preserving all existing verified `data-query-ref` / `data-raw-value` / `data-cell-ref` bindings, inline SVG viewBoxes, zero-baseline bars, and `<details>` Audit Appendix unless explicitly asked to change them.",
        "3. Call `verify_report_html({})` and fix any reported issues until PASS.",
        "VerifiedDataBundle (ONLY use numbers present in this bundle):",
        JSON.stringify(options.bundle),
      ].join("\n\n")
    : [
        "Author a publication-grade, 100% offline single-file HTML Evidence Report using ONLY the VerifiedDataBundle below.",
        "Follow the 5-Token Design Plan, conclusion-first hero, baseline context layer, inline SVG charts with viewBox, structured data-query-ref + data-raw-value KPI bindings, @media print rules, and collapsible <details> Audit Appendix.",
        "Call write_report_html first, then call verify_report_html until PASS.",
        "VerifiedDataBundle:",
        JSON.stringify(options.bundle),
      ].join("\n\n");

  await designerAgent.prompt(initialPrompt);

  // Truncation detection + bounded continuation loop
  while (continuationsUsed < maxContinuations && steps < maxSteps) {
    const lastMsg = extractLastAssistantMessage(designerAgent.state.messages);
    const rawText = extractTextFromAssistant(lastMsg);

    // If the model emitted raw HTML in assistant text instead of calling write_report_html
    if (!currentHtml) {
      const candidate = extractRawHtmlCandidate(rawText);
      if (candidate) {
        if (!designPlanEmitted) {
          designPlanEmitted = true;
          await emitStage("design_plan", "completed", { detail: "Design Plan extracted from draft" });
        }
        if (!draftingStarted) {
          draftingStarted = true;
          await emitStage("drafting", "start", { detail: "Captured partial raw HTML draft" });
        }
        currentHtml = candidate;
        writeBufferToDisk();
      }
    }

    const stoppedForLength = lastMsg?.stopReason === "length";
    const incompleteDraft = currentHtml.length > 0 && !isHtmlComplete(currentHtml);

    if (!stoppedForLength && !incompleteDraft) {
      break;
    }

    truncationDetected = true;
    continuationsUsed += 1;

    const tailSnippet = currentHtml.slice(-320);
    const continuationPrompt = currentHtml.length > 0
      ? [
          `TRUNCATION DETECTED (continuation ${continuationsUsed}/${maxContinuations}):`,
          `The HTML draft is incomplete (${Buffer.byteLength(currentHtml, "utf8")} bytes written, missing closing </html>${stoppedForLength ? ", previous response hit token length limit" : ""}).`,
          "Last 320 characters currently saved:",
          "```html",
          tailSnippet,
          "```",
          "Continue seamlessly from the exact cut-off point by calling `patch_report_html({ append: \"...\" })` (do NOT repeat earlier sections) until `</html>`, then call `verify_report_html({})`.",
        ].join("\n")
      : [
          `TRUNCATION DETECTED (continuation ${continuationsUsed}/${maxContinuations}):`,
          "Your previous response hit the token length limit before saving any HTML draft.",
          "Write the complete offline HTML report concisely via `write_report_html({ html: \"...\" })` and then call `verify_report_html({})`.",
        ].join("\n");

    await designerAgent.prompt(continuationPrompt);
  }

  // Ensure final authoritative verification always runs on the final HTML buffer
  if (!designPlanEmitted) {
    designPlanEmitted = true;
    await emitStage("design_plan", "completed", { detail: "Design Plan stage finalized" });
  }
  if (!draftingStarted && currentHtml.length > 0) {
    draftingStarted = true;
    await emitStage("drafting", "completed", {
      detail: `Final draft (${Buffer.byteLength(currentHtml, "utf8")} bytes)`,
      artifactPath: targetPath,
    });
  }

  let finalVerification: ReportVerificationResult;
  if (lastVerification && lastVerifiedHtml === currentHtml) {
    finalVerification = lastVerification;
  } else {
    verifyAttempts += 1;
    finalVerification = await runVerify(verifyAttempts);
  }

  writeBufferToDisk();
  const savedArtifactPath = currentHtml.length > 0 && fs.existsSync(targetPath) ? targetPath : null;
  const messages = designerAgent.state.messages.slice();
  const summary = extractTextFromAssistant(extractLastAssistantMessage(messages));

  return {
    html: currentHtml,
    artifactPath: savedArtifactPath,
    verification: finalVerification,
    steps,
    hitStepCap,
    truncationDetected,
    continuationsUsed,
    modelId: options.model.id,
    summary,
    messages,
  };
}

function buildDefaultVisualDirection(
  provided?: Partial<ReportDesignPlan>,
  recipePlan?: ReportDesignPlan,
  stylePrefs?: string,
): ReportDesignPlan {
  const base: ReportDesignPlan = recipePlan ?? {
    palette: "暖白画布 #FAF8F5 + 纯白卡片 #FFFFFF + 深墨 #1C2536 + 商务深蓝强调色 #0F4C81 + 警示红 #C0392B",
    typography: "离线系统 CJK + Latin 字体栈 + tabular-nums 等宽数字对齐",
    layout_rhythm: "1080px 结论先行 Hero + 2–4 卡 KPI 带 + 基线语境层 + 折叠审计附录",
    chart_grammar: "纯内联零基线 SVG 图表 + 直接数值标注 + 点击联动 query_id",
    tone_and_style: stylePrefs?.trim() || "克制咨询顾问简报风（事实与判断分离，适配 @media print 打印）",
  };
  return {
    palette: provided?.palette?.trim() || base.palette,
    typography: provided?.typography?.trim() || base.typography,
    layout_rhythm: provided?.layout_rhythm?.trim() || base.layout_rhythm,
    chart_grammar: provided?.chart_grammar?.trim() || base.chart_grammar,
    tone_and_style: provided?.tone_and_style?.trim() || base.tone_and_style,
  };
}

function normalizeOutlinePlan(
  params: GenerateReportParams,
  recipePlan?: ReportDesignPlan,
): ReportOutlinePlan {
  const audience =
    params.outline?.audience?.trim() ||
    params.audience?.trim() ||
    "管理层与业务决策人（3 分钟快速审阅）";
  const conclusions =
    params.outline?.headline_conclusions && params.outline.headline_conclusions.length > 0
      ? params.outline.headline_conclusions.slice(0, 5)
      : [
          `${params.title}（基于已验证查询 ${params.query_ids.join(", ")}）`,
          "核心指标结构分化与主要驱动因素",
          "数据体检异常披露与可执行行动建议",
        ];
  const plannedCharts: PlannedChartSpec[] =
    params.outline?.planned_charts && params.outline.planned_charts.length > 0
      ? params.outline.planned_charts.map((c) => ({
          title: c.title,
          chart_type: c.chart_type,
          ...(c.query_id ? { query_id: c.query_id } : {}),
          ...(c.question ? { question: c.question } : {}),
        }))
      : params.query_ids.slice(0, 3).map((qid, idx) => ({
          title: `核心指标对比图 #${idx + 1}`,
          chart_type: idx === 0 ? "horizontal_bar" : "line",
          query_id: qid,
        }));
  const visualDirection = buildDefaultVisualDirection(
    params.outline?.visual_direction,
    recipePlan,
    params.style_preferences,
  );
  return {
    audience,
    headline_conclusions: conclusions,
    planned_charts: plannedCharts,
    visual_direction: visualDirection,
  };
}

export function formatOutlineClarificationParams(
  title: string,
  outline: ReportOutlinePlan,
): RequestClarificationParams {
  const conclusionsList = outline.headline_conclusions
    .map((c, idx) => `  ${idx + 1}. ${c}`)
    .join("\n");
  const chartsList = outline.planned_charts
    .map(
      (c, idx) =>
        `  ${idx + 1}. [${c.chart_type}] ${c.title}${c.query_id ? ` (${c.query_id})` : ""}${c.question ? ` — ${c.question}` : ""}`,
    )
    .join("\n");
  const summary = [
    `【报告大纲与视觉方案确认 / Outline & Visual Plan】《${title}》`,
    `• 目标读者 (Audience)：${outline.audience}`,
    `• 核心结论 (Headline Conclusions)：\n${conclusionsList}`,
    `• 计划图表 (Planned Charts)：\n${chartsList}`,
    `• 5-Token 视觉方向 (Visual Direction)：`,
    `  - Palette: ${outline.visual_direction.palette}`,
    `  - Typography: ${outline.visual_direction.typography}`,
    `  - Layout & Rhythm: ${outline.visual_direction.layout_rhythm}`,
    `  - Chart Grammar: ${outline.visual_direction.chart_grammar}`,
    `  - Tone & Style: ${outline.visual_direction.tone_and_style}`,
  ].join("\n");

  return {
    ambiguity_type: "scope",
    summary_with_findings: summary,
    options: [
      {
        id: "confirm_outline",
        label: "确认该大纲与视觉方案，立即生成报告",
        impact: "直接调用隔离 Report Designer 生成可溯源离线 HTML 报告",
      },
      {
        id: "adjust_outline",
        label: "调整结论、图表或配色风格（可在补充说明中输入修改要求）",
        impact: "将按你的补充说明调整大纲或视觉方向后再生成",
      },
      {
        id: "cancel_report",
        label: "暂不生成报告，继续分析数据",
        impact: "取消本次报告生成，保留当前查询结果",
      },
    ],
    default_option_id: "confirm_outline",
  };
}

function makeReportToolErrorEnvelope(errorCode: string, message: string): ToolEnvelope {
  return {
    status: "error",
    error_code: errorCode,
    data: { message },
    gates_and_traps: [],
    ledger_ref: { table_id: null, query_id: null, artifact_path: null },
    next_actions: [],
  };
}

/**
 * Exposes `generate_report` to the main `SheetLensRuntime` agent:
 * 1. Runs Outline-First Confirmation via `clarificationHandler` on open-ended requests
 *    (automatically skipped when `outline_confirmed === true`, `explicit_brief === true`,
 *    or `activeRecipe?.reportDesignPlan` is attached in runtime context).
 * 2. Builds a compact `VerifiedDataBundle` (distilling any reference style to 5 tokens).
 * 3. Spawns the isolated `Report Designer` subagent (`max_steps = 8`) with optional
 *    dedicated high-capability model override.
 * 4. Returns a `ToolEnvelope` compatible with `SessionLedger.deliverables`.
 */
export function createGenerateReportTool(
  deps: GenerateReportToolDeps,
): AgentTool<typeof GenerateReportParamsSchema, SheetLensToolDetails> {
  return {
    name: GENERATE_REPORT_TOOL_NAME,
    label: "Generate Evidence Report",
    description:
      "Generate a publication-grade, 100% offline, ledger-verified custom HTML Evidence Report via the isolated Report Designer subagent. Performs fast Outline-First confirmation on open-ended requests (automatically skipped when explicit_brief/outline_confirmed is true or an active Table Recipe reportDesignPlan is attached).",
    parameters: GenerateReportParamsSchema,
    executionMode: "sequential",
    execute: async (
      toolCallId,
      params: GenerateReportParams,
      signal,
    ): Promise<AgentToolResult<SheetLensToolDetails>> => {
      const emitStage = async (
        stage: ReportStage,
        status: ReportStageEvent["status"],
        detail?: string,
      ) => {
        await deps.onStageEvent?.({
          type: "report_stage",
          stage,
          status,
          ...(detail ? { detail } : {}),
          modelId: deps.getModel().id,
          timestamp: new Date().toISOString(),
        });
      };

      const unknownQueryIds = params.query_ids.filter((qid) => !deps.ledger.hasQueryId(qid));
      if (unknownQueryIds.length > 0) {
        const env = makeReportToolErrorEnvelope(
          ERROR_CODES.UNKNOWN_QUERY_ID,
          `generate_report references unknown query_id(s): ${unknownQueryIds.join(", ")}. Run query_canonical first.`,
        );
        return {
          content: [{ type: "text", text: `[generate_report] status=error error_code=${env.error_code}\n${(env.data as { message: string }).message}` }],
          details: { toolName: GENERATE_REPORT_TOOL_NAME, envelope: env as unknown as JsonObject },
          structuredContent: env as unknown as JsonValue,
          isError: true,
        };
      }

      const activeRecipe = deps.getActiveRecipe?.();
      const recipeDesignPlan = activeRecipe?.reportDesignPlan;
      const outline = normalizeOutlinePlan(params, recipeDesignPlan);

      // Outline-First Confirmation Gate
      let outlineSkippedReason: string | null = null;
      let userOutlineFeedback: string | null = null;

      if (recipeDesignPlan) {
        outlineSkippedReason = "active_recipe_design_plan";
        await emitStage(
          "outline",
          "skipped",
          `Skipped Outline-First confirmation using active recipe${activeRecipe?.name ? ` '${activeRecipe.name}'` : ""} reportDesignPlan`,
        );
      } else if (params.outline_confirmed === true) {
        outlineSkippedReason = "outline_confirmed";
        await emitStage("outline", "skipped", "Outline already confirmed");
      } else if (params.explicit_brief === true) {
        outlineSkippedReason = "explicit_brief";
        await emitStage("outline", "skipped", "Explicit user brief supplied");
      } else if (deps.clarificationHandler) {
        await emitStage("outline", "start", "Presenting 3-second Outline & Visual Plan for confirmation");
        const clarificationParams = formatOutlineClarificationParams(params.title, outline);
        try {
          const response = await deps.clarificationHandler.requestClarification(
            {
              toolCallId,
              params: clarificationParams,
              exploreCallCount: Math.max(deps.ledger.exploreCallCount, deps.ledger.executedQueries.size > 0 ? 1 : 0),
            },
            signal,
          );
          if (response.selected_option_id === "cancel_report") {
            await emitStage("outline", "failed", "User cancelled report generation at outline step");
            const cancelledEnv: ToolEnvelope = {
              status: "ok",
              error_code: null,
              data: {
                cancelled: true,
                reason: "User cancelled report generation during Outline-First confirmation.",
              },
              gates_and_traps: [],
              ledger_ref: { table_id: null, query_id: null, artifact_path: null },
              next_actions: [],
            };
            return {
              content: [
                {
                  type: "text",
                  text: "[generate_report] status=ok cancelled=true — User chose not to generate the report yet.",
                },
              ],
              details: { toolName: GENERATE_REPORT_TOOL_NAME, envelope: cancelledEnv as unknown as JsonObject },
              structuredContent: cancelledEnv as unknown as JsonValue,
            };
          }
          if (response.selected_option_id === "adjust_outline" && !response.free_text?.trim()) {
            await emitStage("outline", "completed", "User requested outline adjustments before drafting");
            const clarifyEnv: ToolEnvelope = {
              status: "clarification_required",
              error_code: null,
              data: {
                outline,
                message: "User requested adjustments to the Outline & Visual Plan. Ask the user for their preferred changes or refine the outline and re-call generate_report with outline_confirmed=true.",
              },
              gates_and_traps: [],
              ledger_ref: { table_id: null, query_id: null, artifact_path: null },
              next_actions: [],
            };
            return {
              content: [
                {
                  type: "text",
                  text: "[generate_report] status=clarification_required — User asked to adjust the outline before generating HTML.",
                },
              ],
              details: { toolName: GENERATE_REPORT_TOOL_NAME, envelope: clarifyEnv as unknown as JsonObject },
              structuredContent: clarifyEnv as unknown as JsonValue,
            };
          }
          userOutlineFeedback = response.free_text?.trim() || null;
          await emitStage(
            "outline",
            "completed",
            userOutlineFeedback
              ? `Outline confirmed with adjustments: ${userOutlineFeedback.slice(0, 120)}`
              : `Outline confirmed (${response.mode})`,
          );
        } catch (err) {
          await emitStage("outline", "failed", err instanceof Error ? err.message : String(err));
          const code = err instanceof ClarificationError ? err.code : ERROR_CODES.INTERNAL_ERROR;
          const env = makeReportToolErrorEnvelope(code, err instanceof Error ? err.message : String(err));
          return {
            content: [{ type: "text", text: `[generate_report] status=error error_code=${code}\n${(env.data as { message: string }).message}` }],
            details: { toolName: GENERATE_REPORT_TOOL_NAME, envelope: env as unknown as JsonObject },
            structuredContent: env as unknown as JsonValue,
            isError: true,
          };
        }
      } else {
        outlineSkippedReason = "no_clarification_handler";
        await emitStage("outline", "skipped", "No interactive clarification handler configured");
      }

      // Resolve reference style (always distilled inside buildVerifiedDataBundle)
      const referenceStyle: ReferenceStyleInput | ReferenceStyleSummary | undefined =
        params.reference_style_html
          ? { kind: "html", content: params.reference_style_html }
          : params.reference_style_text
            ? { kind: "text", content: params.reference_style_text }
            : deps.getReferenceStyle?.();

      const mergedBrief = [params.user_brief?.trim(), userOutlineFeedback].filter(Boolean).join("\nUser outline feedback: ");
      const bundle = buildVerifiedDataBundle({
        ledger: deps.ledger,
        queryIds: params.query_ids,
        title: params.title,
        userBrief: mergedBrief || undefined,
        audience: outline.audience,
        language: params.language,
        stylePreferences: params.style_preferences,
        outline,
        designPlan: recipeDesignPlan ?? outline.visual_direction,
        referenceStyle,
      });

      const versionStore = deps.versionStore ?? new ReportVersionStore(deps.sessionDir);

      const designerRes = await runReportDesigner({
        bundle,
        ledger: deps.ledger,
        sessionDir: deps.sessionDir,
        outputName: params.output_name,
        persistDraftToDisk: false,
        model: deps.getModel(),
        streamFn: deps.getStreamFn(),
        getApiKey: deps.getApiKey?.(),
        thinkingLevel: deps.getThinkingLevel?.() ?? "off",
        maxSteps: deps.getMaxSteps?.() ?? DEFAULT_REPORT_DESIGNER_MAX_STEPS,
        playbookRegistry: deps.playbookRegistry,
        verifier: deps.getVerifier?.(),
        onEvent: deps.onDesignerEvent,
        onStageEvent: deps.onStageEvent,
      });

      const tableIds = [...new Set(bundle.queries.flatMap((q) => q.table_ids))];

      if (!designerRes.verification.passed || !designerRes.html.trim()) {
        const env: ToolEnvelope = {
          status: "soft_blocked",
          error_code: "REPORT_VERIFICATION_FAILED",
          data: {
            format: "html_report",
            artifact_path: designerRes.artifactPath ?? "",
            table_ids: tableIds,
            model_id: designerRes.modelId,
            steps: designerRes.steps,
            truncation_detected: designerRes.truncationDetected,
            continuations_used: designerRes.continuationsUsed,
            outline_skipped_reason: outlineSkippedReason,
            verification: designerRes.verification,
          },
          gates_and_traps: designerRes.verification.issues.map((i) => ({
            kind: "gate" as const,
            id: i.code,
            severity: i.severity === "error" ? ("SOFT_BLOCK" as const) : ("WARN" as const),
            message: i.message,
          })),
          ledger_ref: {
            table_id: null,
            query_id: params.query_ids[0] ?? null,
            artifact_path: designerRes.artifactPath,
          },
          next_actions: [],
        };
        return {
          content: [
            {
              type: "text",
              text: `[generate_report] status=soft_blocked verification=FAIL issues=${designerRes.verification.issues.map((i) => `${i.code}: ${i.message}`).join("; ")}`,
            },
          ],
          details: { toolName: GENERATE_REPORT_TOOL_NAME, envelope: env as unknown as JsonObject },
          structuredContent: env as unknown as JsonValue,
          isError: true,
        };
      }

      const enhancedHtml = injectReportRuntimeEnhancements(designerRes.html, bundle);
      const versionRecord: ReportVersionRecord = versionStore.saveNewVersion({
        html: enhancedHtml,
        title: params.title,
        prompt: mergedBrief || params.title,
        revisionOf: null,
        gateVerdict: designerRes.verification.status,
        queryIds: params.query_ids,
        modelId: designerRes.modelId,
        outputName: params.output_name,
      });

      const primaryArtifactPath = versionRecord.aliasPath ?? versionRecord.artifactPath;
      const allArtifacts = versionRecord.aliasPath
        ? [versionRecord.aliasPath, versionRecord.artifactPath]
        : [versionRecord.artifactPath];

      const deliverableData: ExportDeliverableData & Record<string, unknown> = {
        format: "html_report",
        artifact_path: primaryArtifactPath,
        artifacts: allArtifacts,
        snapshot_path: versionRecord.artifactPath,
        version: versionRecord.version,
        version_filename: versionRecord.filename,
        table_ids: tableIds,
        source_unmodified: true,
        model_id: designerRes.modelId,
        steps: designerRes.steps,
        truncation_detected: designerRes.truncationDetected,
        continuations_used: designerRes.continuationsUsed,
        outline_skipped_reason: outlineSkippedReason,
        design_plan: recipeDesignPlan ?? outline.visual_direction,
        verification: designerRes.verification,
      };

      const envelope: ToolEnvelope<typeof deliverableData> = {
        status: "ok",
        error_code: null,
        data: deliverableData,
        gates_and_traps: [],
        ledger_ref: {
          table_id: null,
          query_id: params.query_ids[0] ?? null,
          artifact_path: primaryArtifactPath,
        },
        next_actions: [],
      };

      return {
        content: [
          {
            type: "text",
            text: `[generate_report] status=ok version=v${versionRecord.version} artifact_path=${primaryArtifactPath} snapshot=${versionRecord.filename} model=${designerRes.modelId} bound_metrics=${designerRes.verification.metrics.bound_metric_count} svgs=${designerRes.verification.metrics.svg_count} truncation_recovered=${designerRes.truncationDetected}`,
          },
        ],
        details: {
          toolName: GENERATE_REPORT_TOOL_NAME,
          envelope: envelope as unknown as JsonObject,
        },
        structuredContent: envelope as unknown as JsonValue,
        isError: false,
      };
    },
  };
}

/**
 * Exposes `revise_report` to the main `SheetLensRuntime` agent for surgical
 * multi-turn edits on the active/latest HTML Evidence Report snapshot:
 * 1. Loads the immutable base snapshot (`report_vN.html`) and strips prior injected
 *    runtime scripts so Report Designer edits clean HTML.
 * 2. Invokes `Report Designer` directly via `read_report_html` + `patch_report_html`
 *    + `verify_report_html` without re-running Outline-First or upstream table ingestion
 *    (merging `additional_query_ids` only if extra SQL slices were queried).
 * 3. Re-injects offline Provenance Drawer + `postMessage` bridge + Export PNG and
 *    persists a NEW immutable snapshot (`report_v{N+1}.html`).
 */
export function createReviseReportTool(
  deps: GenerateReportToolDeps,
): AgentTool<typeof ReviseReportParamsSchema, SheetLensToolDetails> {
  return {
    name: REVISE_REPORT_TOOL_NAME,
    label: "Revise Evidence Report",
    description:
      "Surgically revise the latest (or specified) verified HTML Evidence Report snapshot via the isolated Report Designer subagent (`read_report_html` + `patch_report_html` + `verify_report_html`), persisting a new immutable version (`report_v2.html`, `report_v3.html`, …) without re-running upstream table ingestion.",
    parameters: ReviseReportParamsSchema,
    executionMode: "sequential",
    execute: async (
      _toolCallId,
      params: ReviseReportParams,
    ): Promise<AgentToolResult<SheetLensToolDetails>> => {
      const versionStore = deps.versionStore ?? new ReportVersionStore(deps.sessionDir);
      const targetBaseVersion = params.base_version ?? versionStore.getActiveVersion()?.version;
      const baseRecord =
        targetBaseVersion !== undefined ? versionStore.getVersion(targetBaseVersion) : null;

      if (!baseRecord) {
        const env = makeReportToolErrorEnvelope(
          "NO_REPORT_VERSION",
          targetBaseVersion !== undefined
            ? `revise_report could not find report snapshot version v${targetBaseVersion}.`
            : "revise_report requires an existing verified report snapshot. Call generate_report first.",
        );
        return {
          content: [
            {
              type: "text",
              text: `[revise_report] status=error error_code=${env.error_code}\n${(env.data as { message: string }).message}`,
            },
          ],
          details: { toolName: REVISE_REPORT_TOOL_NAME, envelope: env as unknown as JsonObject },
          structuredContent: env as unknown as JsonValue,
          isError: true,
        };
      }

      const additionalIds = (params.additional_query_ids ?? []).map((q) => q.trim()).filter(Boolean);
      const unknownAdditional = additionalIds.filter((qid) => !deps.ledger.hasQueryId(qid));
      if (unknownAdditional.length > 0) {
        const env = makeReportToolErrorEnvelope(
          ERROR_CODES.UNKNOWN_QUERY_ID,
          `revise_report references unknown additional_query_id(s): ${unknownAdditional.join(", ")}. Run query_canonical first.`,
        );
        return {
          content: [
            {
              type: "text",
              text: `[revise_report] status=error error_code=${env.error_code}\n${(env.data as { message: string }).message}`,
            },
          ],
          details: { toolName: REVISE_REPORT_TOOL_NAME, envelope: env as unknown as JsonObject },
          structuredContent: env as unknown as JsonValue,
          isError: true,
        };
      }

      const baseQueryIds = baseRecord.queryIds.filter((qid) => deps.ledger.hasQueryId(qid));
      const mergedQueryIds = [...new Set([...baseQueryIds, ...additionalIds])];
      const effectiveQueryIds =
        mergedQueryIds.length > 0 ? mergedQueryIds : [...deps.ledger.executedQueries.keys()];

      const resolvedTitle = params.title?.trim() || baseRecord.title;
      const bundle = buildVerifiedDataBundle({
        ledger: deps.ledger,
        queryIds: effectiveQueryIds,
        title: resolvedTitle,
        userBrief: params.revision_instructions,
        designPlan: deps.getActiveRecipe?.()?.reportDesignPlan,
        referenceStyle: deps.getReferenceStyle?.(),
      });

      const cleanBaseHtml = stripReportRuntimeEnhancements(baseRecord.html);

      const designerRes = await runReportDesigner({
        bundle,
        ledger: deps.ledger,
        sessionDir: deps.sessionDir,
        outputName: params.output_name,
        initialHtml: cleanBaseHtml,
        revisionInstructions: params.revision_instructions,
        baseVersion: baseRecord.version,
        persistDraftToDisk: false,
        model: deps.getModel(),
        streamFn: deps.getStreamFn(),
        getApiKey: deps.getApiKey?.(),
        thinkingLevel: deps.getThinkingLevel?.() ?? "off",
        maxSteps: deps.getMaxSteps?.() ?? DEFAULT_REPORT_DESIGNER_MAX_STEPS,
        playbookRegistry: deps.playbookRegistry,
        verifier: deps.getVerifier?.(),
        onEvent: deps.onDesignerEvent,
        onStageEvent: deps.onStageEvent,
      });

      const tableIds = [...new Set(bundle.queries.flatMap((q) => q.table_ids))];

      if (!designerRes.verification.passed || !designerRes.html.trim()) {
        const env: ToolEnvelope = {
          status: "soft_blocked",
          error_code: "REPORT_VERIFICATION_FAILED",
          data: {
            format: "html_report",
            artifact_path: "",
            revision_of: baseRecord.version,
            table_ids: tableIds,
            model_id: designerRes.modelId,
            steps: designerRes.steps,
            verification: designerRes.verification,
          },
          gates_and_traps: designerRes.verification.issues.map((i) => ({
            kind: "gate" as const,
            id: i.code,
            severity: i.severity === "error" ? ("SOFT_BLOCK" as const) : ("WARN" as const),
            message: i.message,
          })),
          ledger_ref: {
            table_id: null,
            query_id: effectiveQueryIds[0] ?? null,
            artifact_path: null,
          },
          next_actions: [],
        };
        return {
          content: [
            {
              type: "text",
              text: `[revise_report] status=soft_blocked revision_of=v${baseRecord.version} verification=FAIL issues=${designerRes.verification.issues.map((i) => `${i.code}: ${i.message}`).join("; ")}`,
            },
          ],
          details: { toolName: REVISE_REPORT_TOOL_NAME, envelope: env as unknown as JsonObject },
          structuredContent: env as unknown as JsonValue,
          isError: true,
        };
      }

      const enhancedHtml = injectReportRuntimeEnhancements(designerRes.html, bundle);
      const newVersion: ReportVersionRecord = versionStore.saveNewVersion({
        html: enhancedHtml,
        title: resolvedTitle,
        prompt: params.revision_instructions,
        revisionOf: baseRecord.version,
        gateVerdict: designerRes.verification.status,
        queryIds: effectiveQueryIds,
        modelId: designerRes.modelId,
        outputName: params.output_name,
      });

      const primaryArtifactPath = newVersion.aliasPath ?? newVersion.artifactPath;
      const allArtifacts = newVersion.aliasPath
        ? [newVersion.aliasPath, newVersion.artifactPath]
        : [newVersion.artifactPath];

      const deliverableData: ExportDeliverableData & Record<string, unknown> = {
        format: "html_report",
        artifact_path: primaryArtifactPath,
        artifacts: allArtifacts,
        snapshot_path: newVersion.artifactPath,
        version: newVersion.version,
        version_filename: newVersion.filename,
        revision_of: baseRecord.version,
        table_ids: tableIds,
        source_unmodified: true,
        model_id: designerRes.modelId,
        steps: designerRes.steps,
        truncation_detected: designerRes.truncationDetected,
        continuations_used: designerRes.continuationsUsed,
        verification: designerRes.verification,
      };

      const envelope: ToolEnvelope<typeof deliverableData> = {
        status: "ok",
        error_code: null,
        data: deliverableData,
        gates_and_traps: [],
        ledger_ref: {
          table_id: null,
          query_id: effectiveQueryIds[0] ?? null,
          artifact_path: primaryArtifactPath,
        },
        next_actions: [],
      };

      return {
        content: [
          {
            type: "text",
            text: `[revise_report] status=ok version=v${newVersion.version} revision_of=v${baseRecord.version} artifact_path=${primaryArtifactPath} snapshot=${newVersion.filename} model=${designerRes.modelId} bound_metrics=${designerRes.verification.metrics.bound_metric_count}`,
          },
        ],
        details: {
          toolName: REVISE_REPORT_TOOL_NAME,
          envelope: envelope as unknown as JsonObject,
        },
        structuredContent: envelope as unknown as JsonValue,
        isError: false,
      };
    },
  };
}
