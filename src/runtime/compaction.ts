import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import {
  normalizeContext,
  type AssistantMessage,
  type Message,
  type Model,
  type Api,
  type ToolResultMessage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type { SessionLedger } from "./ledger.js";

export const DEFAULT_SEARCH_MAX_CHARS = 4000;
export const DEFAULT_AUTO_COMPACT_RATIO = 0.75;
export const DEFAULT_THRASHING_RATIO = 0.85;
export const DEFAULT_MAX_CONSECUTIVE_THRASHING = 2;

const CHARS_PER_TOKEN_ESTIMATE = 3.5;

const COMPACTION_SYSTEM_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION for SheetLens, an autonomous spreadsheet investigation agent.
Produce a concise, high-signal handoff summary for continuing the investigation.
Preserve:
1. User goals, constraints, and confirmed business definitions/calibers.
2. Key findings from workbook exploration, normalized tables, reconciliation checks, and executed SQL queries (including exact sheet/row/cell citations and [q_XX] handles).
3. Pending investigation steps or unresolved anomalies.
Do not invent numbers or alter any facts. Be concise.`;

export interface TokenEstimateResult {
  tokens: number;
  source: "usage" | "heuristic";
}

export interface CompactContextOptions {
  messages: AgentMessage[];
  model: Model<Api>;
  streamFn: StreamFn;
  ledger: SessionLedger;
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  focus?: string;
  trigger: "auto" | "manual";
  keepTailUnits?: number;
  signal?: AbortSignal;
}

export interface CompactContextResult {
  messages: AgentMessage[];
  tokensBefore: number;
  tokensAfter: number;
  summaryText: string;
  anchorText: string;
  preservedTables: number;
  preservedQueries: number;
}

function messageContentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    } else if (b.type === "thinking" && typeof b.thinking === "string") {
      parts.push(b.thinking);
    } else if (b.type === "toolCall") {
      const name = typeof b.name === "string" ? b.name : "tool";
      const args = b.arguments ? JSON.stringify(b.arguments) : "{}";
      parts.push(`[toolCall ${name}(${args})]`);
    }
  }
  return parts.join("\n");
}

export function estimateMessageChars(msg: AgentMessage): number {
  const m = msg as Message;
  if (m.role === "system") {
    const base = typeof m.content === "string" ? m.content.length : messageContentToText(m.content).length;
    const toolsLen = m.toolsAdded ? JSON.stringify(m.toolsAdded).length : 0;
    const sectionsLen = m.sections ? JSON.stringify(m.sections).length : 0;
    return base + toolsLen + sectionsLen;
  }
  if (m.role === "user") {
    return typeof m.content === "string" ? m.content.length : messageContentToText(m.content).length;
  }
  if (m.role === "assistant") {
    return messageContentToText(m.content).length;
  }
  if (m.role === "toolResult") {
    return (m.toolName?.length ?? 0) + messageContentToText(m.content).length;
  }
  return JSON.stringify(msg).length;
}

/**
 * Estimates total context tokens:
 * - Prefers real `AssistantMessage.usage.input` (+ `usage.output`) from the latest
 *   assistant message with positive usage, adding heuristic tokens for any newer messages.
 * - Falls back to `Math.ceil(chars / 3.5)` when usage is unavailable.
 */
export function estimateContextTokens(
  messages: readonly AgentMessage[],
  systemPrompt?: string,
): TokenEstimateResult {
  let latestUsageIndex = -1;
  let latestBaseTokens = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      const am = msg as AssistantMessage;
      const inputTokens =
        (typeof am.usage?.input === "number" && Number.isFinite(am.usage.input) ? am.usage.input : 0) +
        (typeof am.usage?.cacheRead === "number" && Number.isFinite(am.usage.cacheRead) ? am.usage.cacheRead : 0) +
        (typeof am.usage?.cacheWrite === "number" && Number.isFinite(am.usage.cacheWrite) ? am.usage.cacheWrite : 0);
      if (inputTokens > 0) {
        const outputTokens =
          typeof am.usage?.output === "number" && Number.isFinite(am.usage.output)
            ? am.usage.output
            : 0;
        latestUsageIndex = i;
        latestBaseTokens = inputTokens + outputTokens;
        break;
      }
    }
  }

  if (latestUsageIndex !== -1) {
    let tailChars = 0;
    for (let i = latestUsageIndex + 1; i < messages.length; i++) {
      tailChars += estimateMessageChars(messages[i]);
    }
    const tailTokens = Math.ceil(tailChars / CHARS_PER_TOKEN_ESTIMATE);
    return {
      tokens: latestBaseTokens + tailTokens,
      source: "usage",
    };
  }

  let totalChars = 0;
  for (const msg of messages) {
    totalChars += estimateMessageChars(msg);
  }
  if (systemPrompt && messages[0]?.role !== "system") {
    totalChars += systemPrompt.length;
  }
  return {
    tokens: Math.ceil(totalChars / CHARS_PER_TOKEN_ESTIMATE),
    source: "heuristic",
  };
}

export function trimSearchResultText(text: string, maxChars = DEFAULT_SEARCH_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const reserve = 110;
  const cutoff = Math.max(200, maxChars - reserve);
  const lastNewline = text.lastIndexOf("\n", cutoff);
  const sliceEnd = lastNewline > Math.floor(cutoff * 0.5) ? lastNewline : cutoff;
  const notice = `\n[... search_workbook output trimmed from ${text.length} to <=${maxChars} chars ...]`;
  return text.slice(0, sliceEnd) + notice;
}

/**
 * Mechanically builds a deterministic Post-Compact Anchor directly from the
 * authoritative `SessionLedger`. Never authored or altered by the LLM.
 */
export function buildDeterministicLedgerAnchor(ledger: SessionLedger): string {
  const lines: string[] = [];

  lines.push("### Workbook Meta");
  if (ledger.workbookMeta) {
    const wm = ledger.workbookMeta;
    lines.push(`- workbook: \`${wm.workbook_name}\` (format=${wm.format})`);
    for (const s of wm.sheets ?? []) {
      lines.push(
        `  - sheet \`${s.name}\` [${s.state}] dim=${s.dimensions ?? "empty"} hidden_rows=${s.hidden_rows} filtered=${s.filtered_rows} formula_errors=${s.formula_errors} uncached=${s.uncached_formulas} comments=${s.comments} regions=${(s.regions ?? []).length}`,
      );
    }
  } else {
    lines.push("- (workbook not inspected yet)");
  }

  lines.push("");
  lines.push("### Active Canonical Tables");
  if (ledger.activeTables.size > 0) {
    for (const t of ledger.activeTables.values()) {
      const colSummary = t.columns
        .map((c) => `${c.name}:${c.inferred_type}${c.declared_unit ? `(${c.declared_unit})` : ""}`)
        .join(", ");
      lines.push(
        `- \`${t.table_id}\` v${t.version} (${t.sheet}!${t.source_range}) status=${t.status} rows=${t.row_count} basis=${t.verification_basis}`,
      );
      if (colSummary) {
        lines.push(`  - columns: ${colSummary}`);
      }
      if (t.gate_overrides.length > 0) {
        for (const ov of t.gate_overrides) {
          lines.push(`  - gate_override: ${ov.gate_id} — ${ov.reason}`);
        }
      }
      const mismatches = t.reconciliation_checks.filter((c) => !c.ok);
      if (mismatches.length > 0) {
        for (const m of mismatches) {
          lines.push(
            `  - reconciliation_mismatch: row=${m.summary_row} (${m.level}) col=${m.column} recorded=${m.recorded} recomputed=${m.recomputed}`,
          );
        }
      }
    }
  } else {
    lines.push("- (no active canonical tables)");
  }

  lines.push("");
  lines.push("### Executed Queries");
  if (ledger.executedQueries.size > 0) {
    for (const q of ledger.executedQueries.values()) {
      lines.push(`- \`[${q.query_id}]\` rows=${q.total_rows} tables=${JSON.stringify(q.table_ids)} sql=${JSON.stringify(q.sql)}`);
    }
  } else {
    lines.push("- (no queries executed yet)");
  }

  lines.push("");
  lines.push("### Confirmed Clarifications");
  if (ledger.clarifications.length > 0) {
    for (const c of ledger.clarifications) {
      lines.push(
        `- [${c.ambiguity_type}] selected=\`${c.selected_option_id ?? c.default_option_id}\` (mode=${c.mode}, assumed=${String(c.assumed)}): ${c.summary_with_findings}`,
      );
    }
  } else {
    lines.push("- (none)");
  }

  lines.push("");
  lines.push("### Active Plan");
  if (ledger.currentPlan) {
    if (ledger.currentPlan.explanation) {
      lines.push(`- explanation: ${ledger.currentPlan.explanation}`);
    }
    for (const step of ledger.currentPlan.steps) {
      lines.push(`- [${step.status}] ${step.id}: ${step.title}`);
    }
  } else {
    lines.push("- (no active plan)");
  }

  return lines.join("\n");
}

function splitMessagesIntoTurnUnits(messages: readonly AgentMessage[]): {
  systemMessages: AgentMessage[];
  units: AgentMessage[][];
} {
  const systemMessages: AgentMessage[] = [];
  const units: AgentMessage[][] = [];

  let i = 0;
  while (i < messages.length && messages[i].role === "system") {
    systemMessages.push(messages[i]);
    i += 1;
  }

  while (i < messages.length) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      const unit: AgentMessage[] = [msg];
      i += 1;
      while (i < messages.length && messages[i].role === "toolResult") {
        unit.push(messages[i]);
        i += 1;
      }
      units.push(unit);
    } else {
      units.push([msg]);
      i += 1;
    }
  }

  return { systemMessages, units };
}

function formatTranscriptForSummary(units: AgentMessage[][], maxChars = 24_000): string {
  const lines: string[] = [];
  for (const unit of units) {
    for (const msg of unit) {
      if (msg.role === "user") {
        const text = messageContentToText((msg as UserMessage).content).slice(0, 1500);
        lines.push(`USER: ${text}`);
      } else if (msg.role === "assistant") {
        const text = messageContentToText((msg as AssistantMessage).content).slice(0, 1500);
        lines.push(`ASSISTANT: ${text}`);
      } else if (msg.role === "toolResult") {
        const tr = msg as ToolResultMessage;
        const text = messageContentToText(tr.content).slice(0, 800);
        lines.push(`TOOL_RESULT(${tr.toolName}, err=${String(tr.isError)}): ${text}`);
      }
    }
  }
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  return joined.slice(0, maxChars) + "\n[... earlier transcript truncated ...]";
}

function buildDeterministicFallbackSummary(units: AgentMessage[][], focus?: string): string {
  const userMsgs: string[] = [];
  let lastAssistant = "";
  for (const unit of units) {
    for (const msg of unit) {
      if (msg.role === "user") {
        const txt = messageContentToText((msg as UserMessage).content).trim();
        if (txt) userMsgs.push(txt.slice(0, 240));
      } else if (msg.role === "assistant") {
        const am = msg as AssistantMessage;
        const textOnly = am.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        if (textOnly) lastAssistant = textOnly.slice(0, 500);
      }
    }
  }
  const lines = ["Handoff Summary (extractive fallback):"];
  if (focus) lines.push(`Focus: ${focus}`);
  if (userMsgs.length > 0) {
    lines.push(`User requests (${userMsgs.length}): ${userMsgs.slice(-3).join(" | ")}`);
  }
  if (lastAssistant) {
    lines.push(`Latest assistant findings: ${lastAssistant}`);
  }
  return lines.join("\n");
}

async function generateHandoffSummary(
  units: AgentMessage[][],
  options: CompactContextOptions,
): Promise<string> {
  if (units.length === 0) {
    return options.focus
      ? `Checkpoint compacted with focus: ${options.focus}.`
      : "Checkpoint compacted; refer to the authoritative SessionLedger anchor below.";
  }

  const transcript = formatTranscriptForSummary(units);
  const promptLines = [
    "Summarize the following SheetLens investigation transcript into a concise handoff summary for continuing the task.",
  ];
  if (options.focus && options.focus.trim().length > 0) {
    promptLines.push(`Priority focus requested by user: ${options.focus.trim()}`);
  }
  promptLines.push("", "<transcript>", transcript, "</transcript>");

  try {
    const apiKey = options.getApiKey ? await options.getApiKey(options.model.provider) : undefined;
    const context = normalizeContext({
      systemPrompt: COMPACTION_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: promptLines.join("\n"),
          timestamp: Date.now(),
        },
      ],
    });

    const stream = await options.streamFn(options.model, context, {
      apiKey,
      signal: options.signal,
    });
    let finalMsg: AssistantMessage | undefined;
    for await (const ev of stream) {
      if (ev.type === "done") {
        finalMsg = ev.message;
      } else if (ev.type === "error") {
        finalMsg = ev.error;
      }
    }
    if (!finalMsg) {
      finalMsg = await stream.result();
    }
    if (finalMsg && finalMsg.stopReason !== "error" && finalMsg.stopReason !== "aborted") {
      const text = finalMsg.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text.length > 0) {
        return text;
      }
    }
  } catch {
    // Fall back safely to extractive summary so compaction never breaks a session.
  }

  return buildDeterministicFallbackSummary(units, options.focus);
}

/**
 * Compacts older conversation turns using the configured `streamFn` and
 * mechanically injects a Deterministic Post-Compact Anchor built from `SessionLedger`.
 */
export async function compactContext(options: CompactContextOptions): Promise<CompactContextResult> {
  const tokensBefore = estimateContextTokens(options.messages).tokens;
  const { systemMessages, units } = splitMessagesIntoTurnUnits(options.messages);

  const defaultKeepTail = options.trigger === "auto" ? 1 : 0;
  const keepTailUnits = Math.max(0, options.keepTailUnits ?? defaultKeepTail);

  const splitIndex = Math.max(0, units.length - keepTailUnits);
  const olderUnits = units.slice(0, splitIndex);
  const tailUnits = units.slice(splitIndex);

  const summaryText = await generateHandoffSummary(olderUnits, options);
  const anchorText = buildDeterministicLedgerAnchor(options.ledger);

  const handoffText = [
    "## CONTEXT CHECKPOINT COMPACTION",
    ...(options.focus ? [`Focus: ${options.focus}`] : []),
    "",
    summaryText,
    "",
    "## AUTHORITATIVE SESSION LEDGER ANCHOR (Deterministic Runtime State)",
    anchorText,
  ].join("\n");

  const handoffUserMsg: UserMessage = {
    role: "user",
    content: handoffText,
    timestamp: Date.now(),
  };

  const tailMessages = tailUnits.flat().map((msg) => {
    if (msg.role === "assistant") {
      const am = msg as AssistantMessage;
      // Clear pre-compaction input usage so post-compaction token estimation
      // measures the actual compacted window rather than stale pre-compact usage.
      return {
        ...am,
        usage: {
          ...am.usage,
          input: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
      };
    }
    return msg;
  });
  const nextMessages: AgentMessage[] = [...systemMessages, handoffUserMsg];

  // Keep valid user -> assistant alternation when there are no tail messages or tail starts with user
  if (tailMessages.length === 0 || tailMessages[0].role === "user") {
    const ackAssistantMsg: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "Checkpoint loaded. Continuing investigation using the authoritative SessionLedger anchor.",
        },
      ],
      api: options.model.api,
      provider: options.model.provider,
      model: options.model.id,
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
    nextMessages.push(ackAssistantMsg);
  }

  nextMessages.push(...tailMessages);

  const tokensAfter = estimateContextTokens(nextMessages).tokens;

  return {
    messages: nextMessages,
    tokensBefore,
    tokensAfter,
    summaryText,
    anchorText,
    preservedTables: options.ledger.activeTables.size,
    preservedQueries: options.ledger.executedQueries.size,
  };
}
