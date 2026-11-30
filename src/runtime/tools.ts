import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import {
  ERROR_CODES,
  TOOL_CONTRACT_SCHEMAS,
  UPDATE_PLAN_TOOL_NAME,
  UpdatePlanParamsSchema,
  type ExportDeliverableData,
  type ExportDeliverableParams,
  type InspectWorkbookData,
  type InspectWorkbookParams,
  type NormalizeRegionData,
  type NormalizeRegionParams,
  type PeekRegionData,
  type PeekRegionParams,
  type PrimitiveToolName,
  type QueryCanonicalData,
  type QueryCanonicalParams,
  type RequestClarificationData,
  type RequestClarificationParams,
  type RuntimeContext,
  type SearchWorkbookData,
  type SearchWorkbookParams,
  type ToolEnvelope,
  type UpdatePlanParams,
} from "../contracts.js";
import { WorkerError, type WorkerSupervisor } from "../worker/supervisor.js";
import { ClarificationError, type ClarificationHandler } from "./clarification.js";
import type { SessionLedger } from "./ledger.js";

export const CRITIC_READONLY_TOOLS = [
  "inspect_workbook",
  "search_workbook",
  "peek_region",
  "query_canonical",
] as const satisfies readonly PrimitiveToolName[];

export interface SheetLensToolDeps {
  supervisor: WorkerSupervisor;
  ledger: SessionLedger;
  clarificationHandler?: ClarificationHandler;
  toolNames?: readonly PrimitiveToolName[];
  includePlanTool?: boolean;
}

export interface SheetLensToolDetails {
  toolName: string;
  envelope?: JsonObject;
  plan?: JsonObject;
  meta?: JsonObject;
}

function makeErrorEnvelope(errorCode: string, message: string): ToolEnvelope {
  return {
    status: "error",
    error_code: errorCode,
    data: { message },
    gates_and_traps: [],
    ledger_ref: { table_id: null, query_id: null, artifact_path: null },
    next_actions: [],
  };
}

function formatEnvelopeForModel(toolName: string, envelope: ToolEnvelope<any>): string {
  const header = `[${toolName}] status=${envelope.status}${envelope.error_code ? ` error_code=${envelope.error_code}` : ""}`;
  const parts: string[] = [header];

  switch (toolName) {
    case "inspect_workbook": {
      if (envelope.status === "ok") {
        const d = envelope.data as InspectWorkbookData;
        parts.push(`workbook=${d.workbook_name} format=${d.format} complex=${JSON.stringify(d.has_complex_objects)}`);
        for (const s of d.sheets ?? []) {
          const regionStr = (s.regions ?? [])
            .map((r) => `${r.region_id}(${r.range}, headers=${JSON.stringify(r.header_rows ?? [])}, summaries=${(r.summary_rows ?? []).length})`)
            .join("; ");
          parts.push(
            `  sheet "${s.name}" [${s.state}] dim=${s.dimensions ?? "empty"} hidden_rows=${s.hidden_rows} filtered=${s.filtered_rows} formula_err=${s.formula_errors} uncached=${s.uncached_formulas} comments=${s.comments}${regionStr ? ` regions=[${regionStr}]` : ""}`,
          );
        }
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }

    case "search_workbook": {
      if (envelope.status === "ok") {
        const d = envelope.data as SearchWorkbookData;
        parts.push(`total_matches=${d.total_matches} truncated=${d.truncated}`);
        for (const m of (d.matches ?? []).slice(0, 30)) {
          parts.push(`  ${m.sheet}!${m.cell} (${m.match_in}): ${JSON.stringify(m.value)}${m.formula ? ` formula=${m.formula}` : ""} | ${m.row_preview}`);
        }
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }

    case "peek_region": {
      if (envelope.status === "ok") {
        const d = envelope.data as PeekRegionData;
        parts.push(
          `sheet="${d.sheet}" range=${d.range} rows_returned=${d.rows_returned} truncated=${d.truncated} hazards=${JSON.stringify(d.hazards)}`,
        );
        for (const row of d.rows ?? []) {
          const cells = row.cells
            .map((c) => {
              const tags = [c.hazard_tag, c.formula ? `f=${c.formula}` : null, c.merge_anchor ? `m=${c.merge_anchor}` : null]
                .filter(Boolean)
                .join(",");
              return `${c.coord}=${JSON.stringify(c.value)}${tags ? `[${tags}]` : ""}`;
            })
            .join(" | ");
          parts.push(`  r${row.row}${row.is_hidden ? "(hidden)" : ""}: ${cells}`);
        }
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }

    case "normalize_region": {
      const d = envelope.data as Partial<NormalizeRegionData>;
      if (d && d.table_id) {
        const cols = (d.columns ?? [])
          .map((c) => `${c.name}:${c.inferred_type}${c.declared_unit ? `(${c.declared_unit})` : ""}${c.is_summary_column ? "[SUMMARY]" : ""}`)
          .join(", ");
        parts.push(
          `table_id=${d.table_id} v${d.version ?? 1} sheet="${d.sheet}" range=${d.source_range} query_ready=${d.query_ready} rows=${d.row_count} basis=${d.verification_basis}`,
        );
        if (cols) parts.push(`  columns=[${cols}]`);
        if ((d.excluded_summary_rows?.length ?? 0) > 0) {
          parts.push(`  excluded_summary_rows=${JSON.stringify(d.excluded_summary_rows)}`);
        }
        if ((d.excluded_hidden_rows?.length ?? 0) > 0) {
          parts.push(`  excluded_hidden_rows=${JSON.stringify(d.excluded_hidden_rows)}`);
        }
        if ((d.table_traps?.length ?? 0) > 0) {
          parts.push(`  table_traps=${JSON.stringify(d.table_traps)}`);
        }
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }

    case "query_canonical": {
      if (envelope.status === "ok") {
        const d = envelope.data as QueryCanonicalData;
        parts.push(
          `query_id=${d.query_id} total_rows=${d.total_rows} truncated=${d.truncated} provenance=${d.provenance?.granularity} tables=${JSON.stringify(d.provenance?.tables ?? [])}`,
        );
        parts.push(`  preview_rows=${JSON.stringify(d.preview_rows)}`);
        if ((d.query_traps?.length ?? 0) > 0) {
          parts.push(`  query_traps=${JSON.stringify(d.query_traps)}`);
        }
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }

    case "export_deliverable": {
      if (envelope.status === "ok") {
        const d = envelope.data as ExportDeliverableData;
        parts.push(
          `format=${d.format} artifact_path=${d.artifact_path} table_ids=${JSON.stringify(d.table_ids ?? [])}${d.degraded_reason ? ` degraded=${d.degraded_reason}` : ""}`,
        );
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }

    case "request_clarification": {
      if (envelope.status === "ok") {
        const d = envelope.data as RequestClarificationData;
        parts.push(
          `mode=${d.mode} ambiguity_type=${d.ambiguity_type} selected_option_id=${d.selected_option_id} assumed=${d.assumed}${d.free_text ? ` free_text=${JSON.stringify(d.free_text)}` : ""}`,
        );
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }
  }

  if ((envelope.gates_and_traps?.length ?? 0) > 0) {
    parts.push(`  gates_and_traps=${JSON.stringify(envelope.gates_and_traps)}`);
  }
  if ((envelope.next_actions?.length ?? 0) > 0) {
    parts.push(`  next_actions=${JSON.stringify(envelope.next_actions)}`);
  }

  return parts.join("\n");
}

function toAgentToolResult(toolName: string, envelope: ToolEnvelope<any>, meta?: JsonObject): AgentToolResult<SheetLensToolDetails> {
  return {
    content: [{ type: "text", text: formatEnvelopeForModel(toolName, envelope) }],
    details: {
      toolName,
      envelope: envelope as unknown as JsonObject,
      ...(meta ? { meta } : {}),
    },
    structuredContent: envelope as unknown as JsonValue,
    isError: envelope.status === "error",
  };
}

async function runPythonTool(
  deps: SheetLensToolDeps,
  toolName: string,
  params: Record<string, unknown>,
  runtime: RuntimeContext | undefined,
  signal?: AbortSignal,
  meta?: JsonObject,
): Promise<AgentToolResult<SheetLensToolDetails>> {
  try {
    const envelope = await deps.supervisor.call(toolName, params, runtime, { signal });
    return toAgentToolResult(toolName, envelope, meta);
  } catch (err) {
    const code = err instanceof WorkerError ? err.code : ERROR_CODES.INTERNAL_ERROR;
    const msg = err instanceof Error ? err.message : String(err);
    return toAgentToolResult(toolName, makeErrorEnvelope(code, msg), meta);
  }
}

export function createSheetLensTools(deps: SheetLensToolDeps): AgentTool<any, SheetLensToolDetails>[] {
  const inspectWorkbookTool: AgentTool<typeof TOOL_CONTRACT_SCHEMAS.inspect_workbook.parameters, SheetLensToolDetails> = {
    name: "inspect_workbook",
    label: "Inspect Workbook",
    description:
      "Inspect workbook structure and return a compact Sheet Map: sheets, dimensions, candidate Table Regions, header/summary/footnote rows, hidden/filtered counts, formula error/uncached counts, and complex object flags.",
    parameters: TOOL_CONTRACT_SCHEMAS.inspect_workbook.parameters,
    outputSchema: TOOL_CONTRACT_SCHEMAS.inspect_workbook.outputSchema,
    execute: async (_toolCallId, params: InspectWorkbookParams, signal) => {
      return runPythonTool(deps, "inspect_workbook", params as Record<string, unknown>, undefined, signal);
    },
  };

  const searchWorkbookTool: AgentTool<typeof TOOL_CONTRACT_SCHEMAS.search_workbook.parameters, SheetLensToolDetails> = {
    name: "search_workbook",
    label: "Search Workbook",
    description:
      "Search across all sheets (values, formulas, comments) by substring or regex with bounded row previews.",
    parameters: TOOL_CONTRACT_SCHEMAS.search_workbook.parameters,
    outputSchema: TOOL_CONTRACT_SCHEMAS.search_workbook.outputSchema,
    execute: async (_toolCallId, params: SearchWorkbookParams, signal) => {
      return runPythonTool(deps, "search_workbook", params as Record<string, unknown>, undefined, signal);
    },
  };

  const peekRegionTool: AgentTool<typeof TOOL_CONTRACT_SCHEMAS.peek_region.parameters, SheetLensToolDetails> = {
    name: "peek_region",
    label: "Peek Region",
    description:
      "Inspect bounded raw cell details (values, formulas, number formats, merge anchors, hidden flags, comments, hazards) within a worksheet range (max_rows capped at 40).",
    parameters: TOOL_CONTRACT_SCHEMAS.peek_region.parameters,
    outputSchema: TOOL_CONTRACT_SCHEMAS.peek_region.outputSchema,
    execute: async (_toolCallId, params: PeekRegionParams, signal) => {
      return runPythonTool(deps, "peek_region", params as Record<string, unknown>, undefined, signal, {
        sheet: params.sheet,
        range: params.range,
      });
    },
  };

  const normalizeRegionTool: AgentTool<typeof TOOL_CONTRACT_SCHEMAS.normalize_region.parameters, SheetLensToolDetails> = {
    name: "normalize_region",
    label: "Normalize Region",
    description:
      "Convert a messy Table Region into a clean relational Canonical Table in session DuckDB, running 5 deterministic Verification Gates, hierarchical Summary Row reconciliation, Tukey 5-number summaries, and table-level Analytical Traps.",
    parameters: TOOL_CONTRACT_SCHEMAS.normalize_region.parameters,
    outputSchema: TOOL_CONTRACT_SCHEMAS.normalize_region.outputSchema,
    executionMode: "sequential",
    execute: async (_toolCallId, params: NormalizeRegionParams, signal) => {
      return runPythonTool(deps, "normalize_region", params as Record<string, unknown>, undefined, signal, {
        table_name: params.table_name,
        sheet: params.sheet,
      });
    },
  };

  const queryCanonicalTool: AgentTool<typeof TOOL_CONTRACT_SCHEMAS.query_canonical.parameters, SheetLensToolDetails> = {
    name: "query_canonical",
    label: "Query Canonical",
    description:
      "Execute read-only DuckDB SQL over verified Canonical Tables, minting a cached query_id handle, computing 3-tier Cell Provenance, and scanning query-level Analytical Traps.",
    parameters: TOOL_CONTRACT_SCHEMAS.query_canonical.parameters,
    outputSchema: TOOL_CONTRACT_SCHEMAS.query_canonical.outputSchema,
    execute: async (_toolCallId, params: QueryCanonicalParams, signal) => {
      const runtimeCtx: RuntimeContext = {
        allowed_tables: deps.ledger.getAllowedTables(),
      };
      return runPythonTool(deps, "query_canonical", params as Record<string, unknown>, runtimeCtx, signal);
    },
  };

  const exportDeliverableTool: AgentTool<typeof TOOL_CONTRACT_SCHEMAS.export_deliverable.parameters, SheetLensToolDetails> = {
    name: "export_deliverable",
    label: "Export Deliverable",
    description:
      "Export copy-on-write deliverables: clean_csv, clean_xlsx, annotated_copy (never mutating original data/formulas), or handle-bound offline html_report.",
    parameters: TOOL_CONTRACT_SCHEMAS.export_deliverable.parameters,
    outputSchema: TOOL_CONTRACT_SCHEMAS.export_deliverable.outputSchema,
    execute: async (_toolCallId, params: ExportDeliverableParams, signal) => {
      const runtimeCtx: RuntimeContext = {
        allowed_tables: deps.ledger.getAllowedTables(),
        audit_ledger_snapshot: deps.ledger.buildAuditLedgerSnapshot(),
      };
      return runPythonTool(deps, "export_deliverable", params as Record<string, unknown>, runtimeCtx, signal);
    },
  };

  const requestClarificationTool: AgentTool<typeof TOOL_CONTRACT_SCHEMAS.request_clarification.parameters, SheetLensToolDetails> = {
    name: "request_clarification",
    label: "Request Clarification",
    description:
      "Pause to resolve a concrete Ambiguity Point (metric caliber, unit conflict, reconciliation mismatch, hidden rows, scope) after exploring the workbook, or record an explicit default assumption in eval mode.",
    parameters: TOOL_CONTRACT_SCHEMAS.request_clarification.parameters,
    outputSchema: TOOL_CONTRACT_SCHEMAS.request_clarification.outputSchema,
    executionMode: "sequential",
    execute: async (toolCallId, params: RequestClarificationParams, signal) => {
      if (!deps.clarificationHandler) {
        return toAgentToolResult(
          "request_clarification",
          makeErrorEnvelope(ERROR_CODES.RUNTIME_ONLY_TOOL, "ClarificationHandler is not configured for this agent"),
        );
      }
      try {
        const res = await deps.clarificationHandler.requestClarification(
          {
            toolCallId,
            params,
            exploreCallCount: deps.ledger.exploreCallCount,
          },
          signal,
        );
        const data: RequestClarificationData = {
          mode: res.mode,
          ambiguity_type: params.ambiguity_type,
          selected_option_id: res.selected_option_id,
          assumed: res.assumed,
          free_text: res.free_text ?? null,
        };
        const envelope: ToolEnvelope<RequestClarificationData> = {
          status: "ok",
          error_code: null,
          data,
          gates_and_traps: [],
          ledger_ref: { table_id: null, query_id: null, artifact_path: null },
          next_actions: [],
        };
        return toAgentToolResult("request_clarification", envelope);
      } catch (err) {
        const code = err instanceof ClarificationError ? err.code : ERROR_CODES.INTERNAL_ERROR;
        const msg = err instanceof Error ? err.message : String(err);
        return toAgentToolResult("request_clarification", makeErrorEnvelope(code, msg));
      }
    },
  };

  const allTools: AgentTool<any, SheetLensToolDetails>[] = [
    inspectWorkbookTool,
    searchWorkbookTool,
    peekRegionTool,
    normalizeRegionTool,
    queryCanonicalTool,
    exportDeliverableTool,
    requestClarificationTool,
  ];

  const selected = deps.toolNames
    ? (() => {
        const allow = new Set<string>(deps.toolNames);
        return allTools.filter((t) => allow.has(t.name));
      })()
    : allTools;

  if (deps.includePlanTool && !deps.toolNames) {
    return [...selected, createUpdatePlanTool()];
  }
  return selected;
}

export function createUpdatePlanTool(): AgentTool<typeof UpdatePlanParamsSchema, SheetLensToolDetails> {
  return {
    name: UPDATE_PLAN_TOOL_NAME,
    label: "Update Plan",
    description:
      "Update the active investigation plan checklist. At most one step may have status='in_progress' at a time.",
    parameters: UpdatePlanParamsSchema,
    executionMode: "sequential",
    execute: async (_toolCallId, params: UpdatePlanParams) => {
      const planPayload = {
        ...(params.explanation !== undefined ? { explanation: params.explanation } : {}),
        steps: params.steps.map((s) => ({ ...s })),
      };
      return {
        content: [{ type: "text", text: "Plan updated" }],
        details: {
          toolName: UPDATE_PLAN_TOOL_NAME,
          plan: planPayload as unknown as JsonObject,
        },
      };
    },
  };
}

export function createReadOnlyCriticTools(deps: {
  supervisor: WorkerSupervisor;
  ledger: SessionLedger;
}): AgentTool<any, SheetLensToolDetails>[] {
  return createSheetLensTools({
    supervisor: deps.supervisor,
    ledger: deps.ledger,
    toolNames: CRITIC_READONLY_TOOLS,
  });
}
