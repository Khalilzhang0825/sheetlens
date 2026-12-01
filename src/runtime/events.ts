import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { PlanSnapshot } from "../contracts.js";

export type StreamDelta =
  | {
      kind: "thinking";
      delta: string;
      fullThinking: string;
      isDone: boolean;
    }
  | {
      kind: "text";
      delta: string;
      fullText: string;
      isDone: boolean;
    };

export type ReportStage = "outline" | "design_plan" | "drafting" | "verifying";

export interface ReportStageEvent {
  type: "report_stage";
  stage: ReportStage;
  status: "start" | "completed" | "skipped" | "failed";
  detail?: string;
  attempt?: number;
  version?: number;
  modelId?: string;
  artifactPath?: string;
  timestamp: string;
}

export type SheetLensRuntimeEvent =
  | {
      type: "plan_update";
      plan: PlanSnapshot;
      timestamp: string;
    }
  | {
      type: "thinking_update";
      actor: "analyst" | "critic";
      delta: string;
      fullThinking: string;
      isDone: boolean;
      durationMs?: number;
      timestamp: string;
    }
  | {
      type: "context_compaction";
      phase: "start" | "end";
      trigger: "auto" | "manual";
      tokensBefore: number;
      tokensAfter?: number;
      preservedTables: number;
      preservedQueries: number;
      thrashingGuarded?: boolean;
      focus?: string;
      timestamp: string;
    }
  | {
      type: "memory_loaded";
      humanRulesPath: string | null;
      humanRulesBytes: number;
      autoMemoryPath: string | null;
      autoMemoryEntries: number;
      autoMemoryBytes: number;
      truncated: boolean;
      timestamp: string;
    }
  | {
      type: "playbook_loaded";
      name: string;
      source: "builtin" | "custom";
      trigger: "tool" | "preload";
      version: string;
      timestamp: string;
    }
  | ReportStageEvent;

function extractThinkingBlocksText(message: AssistantMessage | undefined): string {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter((b): b is { type: "thinking"; thinking: string } => b && b.type === "thinking" && typeof b.thinking === "string")
    .map((b) => b.thinking)
    .join("\n");
}

function extractTextBlocksText(message: AssistantMessage | undefined): string {
  if (!message || !Array.isArray(message.content)) return "";
  return message.content
    .filter((b): b is { type: "text"; text: string } => b && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

/**
 * Strictly separates Pi 1.7.0 `thinking_*` and `text_*` AssistantMessageEvents
 * so reasoning streams never leak into text output or vice versa.
 */
export function extractStreamDelta(event: AgentEvent): StreamDelta | null {
  if (event.type !== "message_update") {
    return null;
  }
  const ame = event.assistantMessageEvent as AssistantMessageEvent | undefined;
  if (!ame || typeof ame.type !== "string") {
    return null;
  }
  const msg = event.message?.role === "assistant" ? (event.message as AssistantMessage) : undefined;

  switch (ame.type) {
    case "thinking_start": {
      return {
        kind: "thinking",
        delta: "",
        fullThinking: extractThinkingBlocksText(msg),
        isDone: false,
      };
    }
    case "thinking_delta": {
      return {
        kind: "thinking",
        delta: typeof ame.delta === "string" ? ame.delta : "",
        fullThinking: extractThinkingBlocksText(msg),
        isDone: false,
      };
    }
    case "thinking_end": {
      const fromBlocks = extractThinkingBlocksText(msg);
      const fallback = typeof ame.content === "string" ? ame.content : "";
      return {
        kind: "thinking",
        delta: "",
        fullThinking: fromBlocks || fallback,
        isDone: true,
      };
    }
    case "text_start": {
      return {
        kind: "text",
        delta: "",
        fullText: extractTextBlocksText(msg),
        isDone: false,
      };
    }
    case "text_delta": {
      return {
        kind: "text",
        delta: typeof ame.delta === "string" ? ame.delta : "",
        fullText: extractTextBlocksText(msg),
        isDone: false,
      };
    }
    case "text_end": {
      const fromBlocks = extractTextBlocksText(msg);
      const fallback = typeof ame.content === "string" ? ame.content : "";
      return {
        kind: "text",
        delta: "",
        fullText: fromBlocks || fallback,
        isDone: true,
      };
    }
    default:
      return null;
  }
}
