import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type StreamFn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  ERROR_CODES,
  type AmbiguityPointRecord,
  type AuditTableEntry,
  type CriticFinding,
  type CriticVerdictRecord,
  type GateOverrideRecord,
  type GateTrapItem,
  type Provenance,
  type QueryCanonicalParams,
  type QueryColumn,
  type ReconciliationMismatch,
} from "../contracts.js";
import type { WorkerSupervisor } from "../worker/supervisor.js";
import type { SessionLedger, TouchedRegionHazard } from "./ledger.js";
import { extractSqlTables } from "./sql-tables.js";
import { CRITIC_READONLY_TOOLS, createReadOnlyCriticTools } from "./tools.js";

export const DEFAULT_CRITIC_MAX_STEPS = 5;
export const DEFAULT_MAX_CRITIC_RETRIES = 1;

export const CRITIC_FINDING_KINDS = [
  "claim_sql_mismatch",
  "unexecuted_caliber",
  "sample_overlap",
  "derived_or_window_bias",
] as const;

export const DEFAULT_CRITIC_SYSTEM_PROMPT = `You are the SheetLens Independent Critic.
You have ZERO prior conversation history with the main Analyst. Your job is to independently verify and attack the Analyst's claims in the VerificationPacket directly against executed SQL results and source workbook primitives.

You have strictly read-only tools: inspect_workbook, search_workbook, peek_region, and query_canonical.
Check rigorously for:
1. claim_sql_mismatch: numbers or assertions in the Analyst answer that contradict executed SQL results or cite non-existent query_ids.
2. unexecuted_caliber: business definitions, filters, or metric calibers claimed in prose without matching SQL execution.
3. sample_overlap: cross-claim overlap, double-counting, or hidden/summary rows contaminating comparisons.
4. derived_or_window_bias: misleading ratios, small-base rates, unaddressed incomplete trailing periods, or broken YoY/MoM windows.

Efficiency & Severity Rules:
- Default to PASS! If the VerificationPacket already contains executed SQL results and provenance that support the core figures and material caveats (e.g. incomplete trailing month, hidden rows, subtotal mismatch) are already disclosed in the answer, emit PASS immediately in 1 step with findings=[] without calling redundant tools.
- Only call peek_region or query_canonical when checking a concrete suspected discrepancy, missing material caveat, or unexecuted caliber.
- Emit FAIL for real factual/numeric mismatches (e.g., prose says 91.2% when executed SQL computed 91.4%), unexecuted major calibers, double-counting, or omitted material caveats that would mislead a business decision—so the runtime can auto-correct them silently before presenting the answer.
- Emit WARN ONLY for genuine medium-impact business caveats that do not make the numbers wrong.
- NEVER nitpick: do NOT emit WARN or FAIL for calendar-day nuances (e.g., 31 vs 30 days, weekend day ratios), wording/style preferences, SQL query style, or caveats the Analyst already acknowledged. If an answer is substantially accurate and honest, emit PASS!

Language & Plain-Speech Rules (CRITICAL):
- Match the language of \`answer_text\`. If \`answer_text\` is in Chinese, write \`summary\`, \`detail\`, and \`action\` in natural, plain Chinese—NEVER output raw English audit paragraphs for a Chinese answer.
- Write for a business user, NOT a database engineer:
  - \`summary\`: One short plain sentence stating what problem or risk was spotted (e.g., "备注来源写成了「备注页」，实际位于《利润表》H 列备注单元格").
  - \`detail\`: Clear, concise explanation citing concrete sheet names, cell coordinates, or numbers (avoid internal tool names like \`peek_region\`/\`query_canonical\` or SQL jargon like \`UNION ALL\`/\`VALUES clause\`).
  - \`action\`: One concrete suggestion telling the user what to verify or how to resolve it (e.g., "对外汇报时请改注为《利润表》H8/H12 备注，并核实华南手工调整依据").

Return ONLY a strict JSON object (no surrounding prose) matching:
{
  "status": "PASS" | "WARN" | "FAIL",
  "findings": [
    {
      "kind": "claim_sql_mismatch" | "unexecuted_caliber" | "sample_overlap" | "derived_or_window_bias",
      "severity": "low" | "medium" | "high",
      "summary": "一句话大白话概括发现的风险或问题",
      "detail": "具体说明涉及哪个工作表/单元格或数字差异（与原回答同语言、避免内部工具或 SQL 术语）",
      "action": "建议用户下一步核对或怎么解决这个问题",
      "evidence_query_id": "q_01" | null
    }
  ]
}`;

export interface VerificationQueryRecord {
  query_id: string;
  sql: string;
  table_ids: string[];
  columns: QueryColumn[];
  total_rows: number;
  preview_rows: Record<string, unknown>[];
  provenance: Provenance;
  query_traps: GateTrapItem[];
}

export interface VerificationPacket {
  session_id: string;
  answer_text: string;
  tables: AuditTableEntry[];
  queries: Record<string, VerificationQueryRecord>;
  gate_overrides: GateOverrideRecord[];
  reconciliation_mismatches: ReconciliationMismatch[];
  ambiguity_points: AmbiguityPointRecord[];
  unverified_by_sql: boolean;
  touched_region_hazards: TouchedRegionHazard[];
}

export interface IndependentCriticOptions {
  packet: VerificationPacket;
  attempt: number;
  supervisor: WorkerSupervisor;
  ledger: SessionLedger;
  model: Model<Api>;
  streamFn: StreamFn;
  maxSteps?: number;
  thinkingLevel?: ThinkingLevel;
  systemPrompt?: string;
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  onEvent?: (event: AgentEvent) => void | Promise<void>;
}

export interface IndependentCriticResult {
  verdict: CriticVerdictRecord;
  rawText: string;
  steps: number;
  hitStepCap: boolean;
  parseError?: string;
  messages: AgentMessage[];
}

export function buildVerificationPacket(answerText: string, ledger: SessionLedger): VerificationPacket {
  const referencedIds = ledger.getReferencedTableIds();
  const snapshot = ledger.buildAuditLedgerSnapshot(
    referencedIds.length > 0 ? referencedIds : undefined,
  );

  const queries: Record<string, VerificationQueryRecord> = {};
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

  return {
    session_id: ledger.sessionId,
    answer_text: answerText,
    tables: snapshot.tables,
    queries,
    gate_overrides: snapshot.gate_overrides,
    reconciliation_mismatches: snapshot.reconciliation_mismatches,
    ambiguity_points: snapshot.ambiguity_points,
    unverified_by_sql: snapshot.unverified_by_sql,
    touched_region_hazards: snapshot.unverified_by_sql ? [...ledger.touchedRegions] : [],
  };
}

function extractJsonCandidate(rawText: string): string | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // 1. Direct JSON object
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }

  // 2. Markdown code fence ```json ... ``` or ``` ... ```
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim();
  }

  // 3. First balanced {...} object substring
  const firstBrace = trimmed.indexOf("{");
  if (firstBrace === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = firstBrace; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return trimmed.slice(firstBrace, i + 1);
      }
    }
  }
  return null;
}

function normalizeFindingSeverity(raw: unknown): CriticFinding["severity"] {
  if (typeof raw !== "string") return "medium";
  const lower = raw.trim().toLowerCase();
  if (lower === "high" || lower === "critical") return "high";
  if (lower === "low" || lower === "info") return "low";
  if (lower === "medium" || lower === "med") return "medium";
  return "medium";
}

function degradedMalformedVerdict(attempt: number, reason: string): {
  verdict: CriticVerdictRecord;
  parseError: string;
} {
  return {
    verdict: {
      status: "WARN",
      attempt,
      findings: [
        {
          kind: "claim_sql_mismatch",
          severity: "low",
          detail: `Independent Critic output could not be parsed as strict verdict JSON (${reason}); degraded safely to WARN.`,
          evidence_query_id: null,
        },
      ],
    },
    parseError: reason,
  };
}

/**
 * Strictly parses and validates a Critic JSON Verdict.
 * Degrades malformed Critic output safely to `WARN` without crashing the session.
 */
export function parseCriticVerdict(
  rawText: string,
  attempt: number,
): { verdict: CriticVerdictRecord; parseError?: string } {
  const candidate = extractJsonCandidate(rawText);
  if (!candidate) {
    return degradedMalformedVerdict(attempt, "no JSON object found in Critic response");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    return degradedMalformedVerdict(
      attempt,
      `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return degradedMalformedVerdict(attempt, "verdict must be a JSON object");
  }

  const obj = parsed as Record<string, unknown>;
  const rawStatus = typeof obj.status === "string" ? obj.status.trim().toUpperCase() : "";
  if (rawStatus !== "PASS" && rawStatus !== "WARN" && rawStatus !== "FAIL") {
    return degradedMalformedVerdict(
      attempt,
      `invalid status '${String(obj.status)}' (expected PASS | WARN | FAIL)`,
    );
  }

  const rawFindings = obj.findings;
  if (rawFindings !== undefined && !Array.isArray(rawFindings)) {
    return degradedMalformedVerdict(attempt, "findings must be an array");
  }

  const validKinds = new Set<string>(CRITIC_FINDING_KINDS);
  const normalizedFindings: CriticFinding[] = [];
  for (const item of rawFindings ?? []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return degradedMalformedVerdict(attempt, "each finding must be an object");
    }
    const f = item as Record<string, unknown>;
    if (typeof f.kind !== "string" || !validKinds.has(f.kind)) {
      return degradedMalformedVerdict(
        attempt,
        `invalid finding kind '${String(f.kind)}'`,
      );
    }
    if (typeof f.detail !== "string" || f.detail.trim().length === 0) {
      return degradedMalformedVerdict(attempt, "finding detail must be a non-empty string");
    }
    if (
      f.evidence_query_id !== undefined &&
      f.evidence_query_id !== null &&
      typeof f.evidence_query_id !== "string"
    ) {
      return degradedMalformedVerdict(attempt, "finding evidence_query_id must be a string or null");
    }
    const summaryText =
      typeof f.summary === "string" && f.summary.trim().length > 0 ? f.summary.trim() : undefined;
    const actionText =
      typeof f.action === "string" && f.action.trim().length > 0 ? f.action.trim() : undefined;
    normalizedFindings.push({
      kind: f.kind as CriticFinding["kind"],
      severity: normalizeFindingSeverity(f.severity),
      detail: f.detail.trim(),
      ...(summaryText ? { summary: summaryText } : {}),
      ...(actionText ? { action: actionText } : {}),
      evidence_query_id: f.evidence_query_id ?? null,
    });
  }

  return {
    verdict: {
      status: rawStatus,
      attempt,
      findings: normalizedFindings,
    },
  };
}

export function formatCriticRetryPrompt(verdict: CriticVerdictRecord): string {
  const lines = [
    `Independent Critic verification (attempt ${verdict.attempt}) returned FAIL with ${verdict.findings.length} finding(s):`,
  ];
  for (const f of verdict.findings) {
    lines.push(
      `- [${f.severity.toUpperCase()}] (${f.kind}${f.evidence_query_id ? `, ref=${f.evidence_query_id}` : ""}): ${f.detail}`,
    );
  }
  lines.push(
    "Please investigate and fix every finding above by re-querying canonical tables or inspecting source cells as needed, re-export any deliverable if applicable, and provide a corrected final answer with accurate [q_XX] citations. IMPORTANT: Preserve all previously SQL-verified figures and dual-caliber comparison values (e.g., visible-only vs include-hidden totals) unless a finding above explicitly proved them wrong.",
  );
  return lines.join("\n");
}

function extractLastAssistantText(messages: readonly AgentMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant") {
      return (m as AssistantMessage).content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
    }
  }
  return "";
}

/**
 * Spawns a fresh, zero-prior Independent Critic Pi `Agent` granted strictly
 * read-only primitives (`inspect_workbook`, `search_workbook`, `peek_region`,
 * `query_canonical`) with a hard `max_steps` cap (default 5) enforced via `finishTurn`.
 */
export async function runIndependentCritic(
  options: IndependentCriticOptions,
): Promise<IndependentCriticResult> {
  const maxSteps = options.maxSteps ?? DEFAULT_CRITIC_MAX_STEPS;
  const readOnlyAllowSet = new Set<string>(CRITIC_READONLY_TOOLS);
  const criticTools = createReadOnlyCriticTools({
    supervisor: options.supervisor,
    ledger: options.ledger,
  });

  let steps = 0;
  let hitStepCap = false;

  const criticAgent = new Agent({
    sessionId: `${options.ledger.sessionId}-critic-${options.attempt}`,
    streamFn: options.streamFn,
    getApiKey: options.getApiKey,
    toolExecution: "sequential",
    initialState: {
      systemPrompt: options.systemPrompt ?? DEFAULT_CRITIC_SYSTEM_PROMPT,
      model: options.model,
      thinkingLevel: options.thinkingLevel ?? "off",
      tools: criticTools,
    },
    beforeToolCall: async ({ toolCall, args }) => {
      if (maxSteps > 1 && steps >= maxSteps - 1) {
        return {
          block: true,
          reason: `Step budget reached (${steps}/${maxSteps}). Do not call more tools; output ONLY your strict JSON verdict now based on the evidence already gathered.`,
        };
      }
      if (!readOnlyAllowSet.has(toolCall.name)) {
        return {
          block: true,
          reason: `${ERROR_CODES.READ_ONLY_VIOLATION}: Independent Critic may only invoke read-only tools (${CRITIC_READONLY_TOOLS.join(", ")}).`,
        };
      }
      if (toolCall.name === "query_canonical") {
        const p = args as QueryCanonicalParams;
        const referencedTables = extractSqlTables(p.sql);
        const missing: string[] = [];
        const softBlocked: string[] = [];
        for (const tableName of referencedTables) {
          const status = options.ledger.getTableStatus(tableName);
          if (status === "missing") missing.push(tableName);
          else if (status === "soft_blocked") softBlocked.push(tableName);
        }
        if (missing.length > 0 || softBlocked.length > 0) {
          return {
            block: true,
            reason: `${ERROR_CODES.TABLE_NOT_ALLOWED}: Critic query_canonical blocked (missing=[${missing.join(", ")}], soft_blocked=[${softBlocked.join(", ")}]).`,
          };
        }
      }
      return undefined;
    },
    afterToolCall: async ({ result }) => {
      if (maxSteps > 1 && steps === maxSteps - 2) {
        const existing = (result.content ?? []).filter(
          (c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string",
        );
        const joined = existing.map((c) => c.text).join("\n");
        return {
          content: [
            {
              type: "text",
              text: `${joined}\n[Critic Step Budget: ${steps + 1}/${maxSteps} steps used. Your next turn is the FINAL step—do NOT call any more tools; output ONLY your strict JSON verdict.]`,
            },
          ],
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
    criticAgent.subscribe(async (event) => {
      await options.onEvent?.(event);
    });
  }

  const compactQueries: Record<string, unknown> = {};
  for (const [qid, q] of Object.entries(options.packet.queries)) {
    compactQueries[qid] = {
      sql: q.sql,
      table_ids: q.table_ids,
      total_rows: q.total_rows,
      preview_rows: q.preview_rows.slice(0, 15),
      granularity: q.provenance?.granularity,
      ...(q.query_traps.length > 0 ? { traps: q.query_traps } : {}),
    };
  }
  const compactPacket = {
    answer_text: options.packet.answer_text,
    tables: options.packet.tables.map((t) => ({
      table_id: t.table_id,
      sheet: t.sheet,
      source_range: t.source_range,
      status: t.status,
      basis: t.verification_basis,
      rows: t.row_count,
      excluded_summary_rows: t.excluded_summary_rows,
      excluded_hidden_rows: t.excluded_hidden_rows,
      non_pass_gates: (t.gate_verdicts ?? []).filter((g) => g.verdict !== "PASS"),
      ...(t.table_traps?.length ? { traps: t.table_traps } : {}),
    })),
    queries: compactQueries,
    ...(options.packet.gate_overrides.length > 0 ? { gate_overrides: options.packet.gate_overrides } : {}),
    ...(options.packet.reconciliation_mismatches.length > 0
      ? { reconciliation_mismatches: options.packet.reconciliation_mismatches }
      : {}),
    ...(options.packet.ambiguity_points.length > 0 ? { ambiguity_points: options.packet.ambiguity_points } : {}),
    unverified_by_sql: options.packet.unverified_by_sql,
  };

  const promptText = [
    "Verify the following Analyst answer and executed SQL evidence independently.",
    "VerificationPacket:",
    JSON.stringify(compactPacket),
  ].join("\n");

  await criticAgent.prompt(promptText);

  const messages = criticAgent.state.messages.slice();
  const rawText = extractLastAssistantText(messages);
  const parsed = parseCriticVerdict(rawText, options.attempt);

  return {
    verdict: parsed.verdict,
    rawText,
    steps,
    hitStepCap,
    parseError: parsed.parseError,
    messages,
  };
}
