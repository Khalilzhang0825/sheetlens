import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { GateTrapItem, ToolEnvelope } from "../contracts.js";
import { extractStreamDelta, type StreamDelta } from "../runtime/events.js";
import type { MechanicalAuditTrailer } from "../runtime/ledger.js";
import type { SheetLensRunResult } from "../runtime/sheetlens-runtime.js";

export interface TraceReplayEvent {
  seq: number;
  timestamp: string;
  actor: "analyst" | "critic" | "system";
  type: string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  status?: string;
  isError?: boolean;
  durationMs?: number;
  text?: string;
  gatesAndTraps?: GateTrapItem[];
  envelope?: unknown;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function extractEnvelopeFromToolResult(result: unknown): ToolEnvelope<any> | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as Record<string, unknown>;
  if (r.structuredContent && typeof r.structuredContent === "object" && "status" in r.structuredContent) {
    return r.structuredContent as ToolEnvelope<any>;
  }
  const details = r.details as Record<string, unknown> | undefined;
  if (details?.envelope && typeof details.envelope === "object" && "status" in details.envelope) {
    return details.envelope as ToolEnvelope<any>;
  }
  return undefined;
}

/**
 * Strictly separates Pi 1.7.0 `thinking_*` and `text_*` AssistantMessageEvents
 * by delegating to `extractStreamDelta`.
 */
export function extractMessageUpdateFromEvent(event: AgentEvent): StreamDelta | null {
  return extractStreamDelta(event);
}

/**
 * Backward-compatible text delta extractor that strictly filters out
 * `thinking_start`, `thinking_delta`, and `thinking_end` events so reasoning
 * tokens NEVER leak into `message_update` text deltas.
 */
export function extractTextDeltaFromEvent(event: AgentEvent): { delta: string; fullText: string } | null {
  const delta = extractStreamDelta(event);
  if (!delta || delta.kind !== "text") {
    return null;
  }
  return {
    delta: delta.delta,
    fullText: delta.fullText,
  };
}

export function appendAgentEventToTrace(
  trace: TraceReplayEvent[],
  actor: "analyst" | "critic",
  event: AgentEvent,
): TraceReplayEvent | null {
  const seq = trace.length + 1;
  const timestamp = new Date().toISOString();

  switch (event.type) {
    case "turn_start": {
      const item: TraceReplayEvent = { seq, timestamp, actor, type: "turn_start" };
      trace.push(item);
      return item;
    }
    case "message_update": {
      const upd = extractMessageUpdateFromEvent(event);
      if (upd && upd.kind === "thinking" && upd.isDone && upd.fullThinking.trim().length > 0) {
        const item: TraceReplayEvent = {
          seq,
          timestamp,
          actor,
          type: "thinking",
          text: upd.fullThinking.trim(),
        };
        trace.push(item);
        return item;
      }
      return null;
    }
    case "tool_execution_start": {
      const item: TraceReplayEvent = {
        seq,
        timestamp,
        actor,
        type: "tool_execution_start",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
      };
      trace.push(item);
      return item;
    }
    case "tool_execution_end": {
      const env = extractEnvelopeFromToolResult(event.result);
      const item: TraceReplayEvent = {
        seq,
        timestamp,
        actor,
        type: "tool_execution_end",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: env?.status ?? (event.isError ? "error" : "ok"),
        isError: event.isError,
        durationMs: event.durationMs,
        gatesAndTraps: env?.gates_and_traps ?? [],
        envelope: env,
      };
      trace.push(item);
      return item;
    }
    case "turn_end": {
      const msg = (event as any).message;
      let text: string | undefined;
      if (msg && Array.isArray(msg.content)) {
        const thinkingText = msg.content
          .filter((b: any) => b && b.type === "thinking" && typeof b.thinking === "string")
          .map((b: any) => b.thinking)
          .join("\n")
          .trim();
        if (thinkingText.length > 0) {
          let recordedInTurn = false;
          for (let i = trace.length - 1; i >= 0; i--) {
            if (trace[i].actor === actor && trace[i].type === "turn_start") break;
            if (trace[i].actor === actor && trace[i].type === "thinking" && trace[i].text === thinkingText) {
              recordedInTurn = true;
              break;
            }
          }
          if (!recordedInTurn) {
            trace.push({
              seq: trace.length + 1,
              timestamp,
              actor,
              type: "thinking",
              text: thinkingText,
            });
          }
        }

        const joined = msg.content
          .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
          .map((b: any) => b.text)
          .join("\n")
          .trim();
        if (joined.length > 0) {
          text = joined;
        }
      }
      const item: TraceReplayEvent = { seq: trace.length + 1, timestamp, actor, type: "turn_end", text };
      trace.push(item);
      return item;
    }
    case "agent_end": {
      const item: TraceReplayEvent = { seq, timestamp, actor, type: "agent_end" };
      trace.push(item);
      return item;
    }
    default:
      return null;
  }
}

const TRACE_REPLAY_CSS = `
.sl-trace-panel {
  background: #FAFAF9;
  border: 1px solid #E7E5E4;
  border-radius: 10px;
  padding: 12px 16px;
  margin-top: 28px;
  font-size: 13px;
}
.sl-trace-drawer > summary {
  cursor: pointer;
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-weight: 600;
  color: #57534E;
  user-select: none;
}
.sl-trace-drawer > summary::-webkit-details-marker {
  display: none;
}
.sl-trace-drawer[open] > summary {
  margin-bottom: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid #E7E5E4;
}
@media print {
  #sl-trace-replay { display: none !important; }
}
.sl-trace-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
  padding: 10px 14px;
  background: #F0F4F8;
  border-radius: 8px;
}
.sl-trace-btn {
  background: #0072B2;
  color: #FFFFFF;
  border: none;
  border-radius: 6px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.sl-trace-btn.sl-secondary {
  background: #E8EEF5;
  color: #102A43;
}
.sl-trace-step-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sl-trace-item {
  border: 1px solid #D9E2EC;
  border-radius: 8px;
  background: #FAFCFF;
  overflow: hidden;
}
.sl-trace-item summary {
  cursor: pointer;
  padding: 10px 14px;
  font-size: 13px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  background: #F0F4F8;
}
.sl-trace-item-body {
  padding: 12px 14px;
  font-size: 12px;
}
.sl-trace-pre {
  background: #102A43;
  color: #F0F4F8;
  padding: 10px 12px;
  border-radius: 6px;
  overflow-x: auto;
  font-size: 12px;
  margin: 6px 0 0 0;
}
`;

const TRACE_REPLAY_JS = `
(function() {
  var currentStep = 0;
  function getItems() {
    return Array.prototype.slice.call(document.querySelectorAll(".sl-trace-item"));
  }
  window.toggleSheetLensTraceAll = function(openState) {
    var items = getItems();
    for (var i = 0; i < items.length; i++) {
      items[i].open = Boolean(openState);
      items[i].style.display = "";
    }
    var status = document.getElementById("sl-trace-step-counter");
    if (status) status.textContent = "Showing all " + items.length + " steps";
  };
  window.stepSheetLensTrace = function(delta) {
    var items = getItems();
    if (!items.length) return;
    if (delta === 0) {
      currentStep = 1;
    } else {
      currentStep = Math.max(1, Math.min(items.length, currentStep + delta));
    }
    for (var i = 0; i < items.length; i++) {
      if (i < currentStep) {
        items[i].style.display = "";
        items[i].open = (i === currentStep - 1);
      } else {
        items[i].style.display = "none";
      }
    }
    var status = document.getElementById("sl-trace-step-counter");
    if (status) status.textContent = "Step " + currentStep + " / " + items.length;
  };
})();
`;

export function renderTraceReplaySectionHtml(traceEvents: readonly TraceReplayEvent[]): string {
  const itemsHtml: string[] = [];
  let stepNum = 0;

  for (const ev of traceEvents) {
    if (
      ev.type === "tool_execution_start" ||
      ev.type === "tool_execution_end" ||
      (ev.type === "thinking" && ev.text) ||
      (ev.type === "turn_end" && ev.text)
    ) {
      stepNum += 1;
      const actorBadge = `<span class="sl-tag">${escapeHtml(ev.actor.toUpperCase())}</span>`;
      const typeLabel =
        ev.type === "tool_execution_start"
          ? `Tool Call -> ${ev.toolName ?? "tool"}`
          : ev.type === "tool_execution_end"
            ? `Tool Result <- ${ev.toolName ?? "tool"} [${ev.status ?? "ok"}]${ev.durationMs !== undefined ? ` (${ev.durationMs}ms)` : ""}`
            : ev.type === "thinking"
              ? `Thinking Process${ev.durationMs !== undefined ? ` (${ev.durationMs}ms)` : ""}`
              : `Assistant Turn Output`;

      const bodyParts: string[] = [];
      if (ev.args !== undefined) {
        bodyParts.push(
          `<div><strong>Arguments:</strong><pre class="sl-trace-pre">${escapeHtml(JSON.stringify(ev.args, null, 2))}</pre></div>`,
        );
      }
      if (ev.gatesAndTraps && ev.gatesAndTraps.length > 0) {
        const gtList = ev.gatesAndTraps
          .map((g) => `<li><strong>[${escapeHtml(g.severity)}] ${escapeHtml(g.id)}</strong>: ${escapeHtml(g.message)}</li>`)
          .join("");
        bodyParts.push(`<div style="margin-top:8px;"><strong>Gates &amp; Traps:</strong><ul>${gtList}</ul></div>`);
      }
      if (ev.envelope !== undefined) {
        bodyParts.push(
          `<div style="margin-top:8px;"><strong>Structured Envelope:</strong><pre class="sl-trace-pre">${escapeHtml(JSON.stringify(ev.envelope, null, 2))}</pre></div>`,
        );
      }
      if (ev.text) {
        if (ev.type === "thinking") {
          bodyParts.push(
            `<div class="sl-trace-thinking" style="margin-top:8px;"><strong>Reasoning / Thinking:</strong><pre class="sl-trace-pre">${escapeHtml(ev.text)}</pre></div>`,
          );
        } else {
          bodyParts.push(`<div style="margin-top:8px;"><strong>Message:</strong><p>${escapeHtml(ev.text)}</p></div>`);
        }
      }

      itemsHtml.push(
        `<details class="sl-trace-item${ev.type === "thinking" ? " sl-trace-thinking-item" : ""}" data-trace-step="${stepNum}" data-trace-type="${escapeHtml(ev.type)}" data-tool-name="${escapeHtml(ev.toolName ?? "")}">` +
          `<summary><span>#${stepNum} ${actorBadge} ${escapeHtml(typeLabel)}</span><span class="sl-tag">${escapeHtml(ev.timestamp)}</span></summary>` +
          `<div class="sl-trace-item-body">${bodyParts.join("")}</div>` +
          `</details>`,
      );
    }
  }

  const safeJson = JSON.stringify(traceEvents, null, 2).replace(/<\//g, "<\\/");

  return [
    `<section id="sl-trace-replay" class="sl-trace-panel" data-trace-replay="true" data-trace-event-count="${traceEvents.length}">`,
    `<details class="sl-trace-drawer">`,
    `<summary><span>技术核验轨迹（共 ${stepNum} 步 · 默认折叠，供审计复核）</span><span class="sl-tag">展开 ▾</span></summary>`,
    `<div class="sl-trace-controls">`,
    `<button type="button" class="sl-trace-btn" onclick="window.stepSheetLensTrace(0)">从第 1 步回放</button>`,
    `<button type="button" class="sl-trace-btn sl-secondary" onclick="window.stepSheetLensTrace(-1)">上一步</button>`,
    `<button type="button" class="sl-trace-btn" onclick="window.stepSheetLensTrace(1)">下一步</button>`,
    `<button type="button" class="sl-trace-btn sl-secondary" onclick="window.toggleSheetLensTraceAll(true)">全部展开</button>`,
    `<button type="button" class="sl-trace-btn sl-secondary" onclick="window.toggleSheetLensTraceAll(false)">全部收起</button>`,
    `<span id="sl-trace-step-counter" class="sl-tag">共 ${stepNum} 步</span>`,
    `</div>`,
    `<div class="sl-trace-step-list">${itemsHtml.join("\n")}</div>`,
    `</details>`,
    `<script id="sl-trace-replay-data" type="application/json">${safeJson}</script>`,
    `<script>${TRACE_REPLAY_JS}</script>`,
    `</section>`,
  ].join("\n");
}

export function injectTraceReplayIntoHtml(
  htmlContent: string,
  traceEvents: readonly TraceReplayEvent[],
): string {
  if (htmlContent.includes('id="sl-trace-replay"')) {
    return htmlContent;
  }
  const sectionHtml = renderTraceReplaySectionHtml(traceEvents);
  let updated = htmlContent;
  if (updated.includes("</style>")) {
    updated = updated.replace("</style>", `${TRACE_REPLAY_CSS}\n</style>`);
  } else {
    updated = `<style>${TRACE_REPLAY_CSS}</style>\n${updated}`;
  }

  const drawerIdx = updated.indexOf('</div>\n<aside id="sl-prov-drawer"');
  if (drawerIdx !== -1) {
    return `${updated.slice(0, drawerIdx)}${sectionHtml}\n${updated.slice(drawerIdx)}`;
  }
  const bodyCloseIdx = updated.lastIndexOf("</body>");
  if (bodyCloseIdx !== -1) {
    return `${updated.slice(0, bodyCloseIdx)}${sectionHtml}\n${updated.slice(bodyCloseIdx)}`;
  }
  return `${updated}\n${sectionHtml}`;
}

export function renderStandaloneTraceReplayHtml(options: {
  title: string;
  question: string;
  workbookName?: string;
  result: SheetLensRunResult;
  traceEvents: readonly TraceReplayEvent[];
}): string {
  const trailer: MechanicalAuditTrailer = options.result.auditTrailer;
  const trailerJson = JSON.stringify(trailer, null, 2).replace(/<\//g, "<\\/");
  const traceSection = renderTraceReplaySectionHtml(options.traceEvents);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${escapeHtml(options.title)} — SheetLens Offline Evidence &amp; Trace Replay</title>
<style>
body {
  margin: 0;
  padding: 28px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: #F7F9FC;
  color: #102A43;
  line-height: 1.6;
}
.sl-container { max-width: 1120px; margin: 0 auto; }
.sl-header, .sl-audit-panel {
  background: #FFFFFF;
  border: 1px solid #D9E2EC;
  border-radius: 10px;
  padding: 22px 26px;
  margin-bottom: 20px;
}
.sl-tag {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 4px;
  background: #E8EEF5;
  font-size: 12px;
  font-family: monospace;
}
${TRACE_REPLAY_CSS}
</style>
</head>
<body>
<div class="sl-container">
  <header class="sl-header">
    <h1>${escapeHtml(options.title)}</h1>
    <p class="sl-subtitle">Workbook: <code>${escapeHtml(options.workbookName ?? "workbook")}</code> · Question: ${escapeHtml(options.question)}</p>
    <div style="background:#F0F4F8;border-left:4px solid #0072B2;padding:14px 18px;border-radius:6px;white-space:pre-wrap;">${escapeHtml(options.result.finalText)}</div>
  </header>
  ${traceSection}
  <section id="sl-audit-disclosures" class="sl-audit-panel">
    <h2>Mechanical Audit Trailer</h2>
    <pre class="sl-trace-pre">${escapeHtml(trailerJson)}</pre>
  </section>
</div>
</body>
</html>`;
}
