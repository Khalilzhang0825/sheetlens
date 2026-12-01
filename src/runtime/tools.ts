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
  type TransformWorkbookData,
  type TransformWorkbookParams,
  type UpdatePlanParams,
} from "../contracts.js";
import { WorkerError, type WorkerSupervisor } from "../worker/supervisor.js";
import { ClarificationError, type ClarificationHandler } from "./clarification.js";
import type { SessionLedger } from "./ledger.js";
import {
  createLoadPlaybookTool,
  type PlaybookDocument,
  type PlaybookRegistry,
} from "./playbooks.js";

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
  includeTransformTool?: boolean;
  playbookRegistry?: PlaybookRegistry;
  onPlaybookLoaded?: (doc: PlaybookDocument) => void | Promise<void>;
  extraTools?: readonly AgentTool<any, SheetLensToolDetails>[];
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
        const wbTag = d.workbook_id ? `workbook_id=${d.workbook_id} ` : "";
        const fastTag = d.fast_path ? " fast_path=true" : "";
        parts.push(
          `${wbTag}workbook=${d.workbook_name} format=${d.format}${fastTag} complex=${JSON.stringify(d.has_complex_objects)}`,
        );
        if (Array.isArray(d.workbooks) && d.workbooks.length > 1) {
          const overview = d.workbooks
            .map(
              (w) =>
                `${w.workbook_id}(${w.filename}, sheets=${(w.sheet_names ?? []).length}${w.fast_path ? ", fast_path" : ""})`,
            )
            .join("; ");
          parts.push(`  workbooks=[${overview}]`);
        }
        for (const s of d.sheets ?? []) {
          const regionStr = (s.regions ?? [])
            .map((r) => `${r.region_id}(${r.range}, headers=${JSON.stringify(r.header_rows ?? [])}, summaries=${(r.summary_rows ?? []).length})`)
            .join("; ");
          parts.push(
            `  sheet "${s.name}" [${s.state}] dim=${s.dimensions ?? "empty"} hidden_rows=${s.hidden_rows} filtered=${s.filtered_rows} formula_err=${s.formula_errors} uncached=${s.uncached_formulas} comments=${s.comments}${regionStr ? ` regions=[${regionStr}]` : ""}`,
          );
          if ((s.context_notes?.length ?? 0) > 0) {
            parts.push(`    notes=${JSON.stringify(s.context_notes)}`);
          }
        }
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }

    case "search_workbook": {
      if (envelope.status === "ok") {
        const d = envelope.data as SearchWorkbookData;
        const wbTag = d.workbook_id ? `workbook_id=${d.workbook_id} ` : "";
        parts.push(`${wbTag}total_matches=${d.total_matches} truncated=${d.truncated}`);
        for (const m of (d.matches ?? []).slice(0, 30)) {
          const mWb = m.workbook_id && d.workbook_id === "all" ? `${m.workbook_id}:` : "";
          parts.push(
            `  ${mWb}${m.sheet}!${m.cell} (${m.match_in}): ${JSON.stringify(m.value)}${m.formula ? ` formula=${m.formula}` : ""} | ${m.row_preview}`,
          );
        }
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }

    case "peek_region": {
      if (envelope.status === "ok") {
        const d = envelope.data as PeekRegionData;
        const wbTag = d.workbook_id ? `workbook_id=${d.workbook_id} ` : "";
        parts.push(
          `${wbTag}sheet="${d.sheet}" range=${d.range} rows_returned=${d.rows_returned} truncated=${d.truncated} hazards=${JSON.stringify(d.hazards)}`,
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
        const rawData = envelope.data as Record<string, unknown>;
        if (Array.isArray(rawData.formula_errors) && rawData.formula_errors.length > 0) {
          parts.push(`  formula_errors=${JSON.stringify(rawData.formula_errors)}`);
        }
        if (Array.isArray(rawData.uncached_formulas) && rawData.uncached_formulas.length > 0) {
          parts.push(`  uncached_formulas=${JSON.stringify(rawData.uncached_formulas)}`);
        }
        const recChecks = d.reconciliation_checks ?? [];
        if (recChecks.length > 0) {
          const mismatches = recChecks.filter((c) => !c.ok);
          const matchedTotals = recChecks.filter((c) => c.ok && c.level === "total");
          if (mismatches.length > 0) {
            const mStr = mismatches
              .slice(0, 8)
              .map((m) => {
                const deltaNum = typeof m.delta === "number" ? m.delta : 0;
                const deltaStr = `${deltaNum >= 0 ? "+" : ""}${deltaNum}`;
                return `MISMATCH r${m.summary_row}[${m.level}] ${m.column}(${m.cells?.[0] ?? ""}): recorded=${m.recorded} vs detail_sum=${m.recomputed} (delta=${deltaStr})`;
              })
              .join("; ");
            parts.push(`  reconciliation_mismatches: ${mStr}`);
          }
          if (matchedTotals.length > 0) {
            const byRow = new Map<number, string[]>();
            for (const mt of matchedTotals) {
              const list = byRow.get(mt.summary_row) ?? [];
              if (list.length < 14) {
                list.push(`${mt.column}=${mt.recorded}(${mt.cells?.[0] ?? ""})`);
              }
              byRow.set(mt.summary_row, list);
            }
            const tStr = [...byRow.entries()]
              .map(([r, colsList]) => `r${r}[total] MATCH detail_sum (diff=0): ${colsList.join(", ")}`)
              .join(" | ");
            parts.push(`  reconciliation_totals: ${tStr}`);
          }
        }
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }

    case "query_canonical": {
      if (envelope.status === "ok") {
        const d = envelope.data as QueryCanonicalData;
        const shownRows = (d.preview_rows ?? []).slice(0, 25);
        parts.push(
          `query_id=${d.query_id} total_rows=${d.total_rows} truncated=${d.truncated} provenance=${d.provenance?.granularity} tables=${JSON.stringify(d.provenance?.tables ?? [])}`,
        );
        parts.push(`  preview_rows=${JSON.stringify(shownRows)}`);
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

    case "transform_workbook": {
      const d = envelope.data as Partial<TransformWorkbookData>;
      if (d && d.post_write_gate) {
        parts.push(
          `filename=${d.filename ?? ""} mode=${d.write_mode_applied ?? d.write_mode_requested ?? ""} recalc_status=${d.recalc_status ?? ""} gate=${d.post_write_gate.status} formulas=${d.post_write_gate.formula_cells_count ?? 0} errors=${d.post_write_gate.formula_errors_count ?? 0}${d.deliverable_path ? ` deliverable_path=${d.deliverable_path}` : ""}`,
        );
        if (d.complex_object_disclosure) {
          parts.push(`  complex_object_disclosure: ${d.complex_object_disclosure}`);
        }
        if (d.workbook_diff?.summary) {
          parts.push(`  workbook_diff: ${d.workbook_diff.summary}`);
        }
        const failures = d.post_write_gate.failures ?? [];
        if (failures.length > 0) {
          parts.push(
            `  post_write_gate_failures:\n    - ${failures
              .map((f) => `${f.check_id}${f.cells?.length ? `[${f.cells.slice(0, 6).join(",")}]` : ""}: ${f.message}`)
              .join("\n    - ")}`,
          );
        }
        const warnings = d.post_write_gate.warnings ?? [];
        if (warnings.length > 0) {
          parts.push(
            `  post_write_gate_warnings:\n    - ${warnings.map((w) => `${w.check_id}: ${w.message}`).join("\n    - ")}`,
          );
        }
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
        parts.push(
          "  reminder: Your final response must be completely self-contained with all verified figures, tables, and [q_XX] citations—do not assume earlier tool-turn draft text is visible.",
        );
      } else {
        parts.push(JSON.stringify(envelope.data));
      }
      break;
    }
  }

  const actionableGates = (envelope.gates_and_traps ?? []).filter(
    (g: any) => g && g.severity !== "PASS",
  );
  if (actionableGates.length > 0) {
    const seen = new Set<string>();
    const compactGates: string[] = [];
    for (const g of actionableGates as Array<{
      id: string;
      severity: string;
      message: string;
      cells?: string[];
    }>) {
      const key = `${g.id}|${g.severity}|${g.message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cells = Array.isArray(g.cells) && g.cells.length > 0
        ? ` cells=[${g.cells.slice(0, 8).join(",")}${g.cells.length > 8 ? `,+${g.cells.length - 8}` : ""}]`
        : "";
      compactGates.push(`${g.id}(${g.severity}): ${g.message}${cells}`);
    }
    parts.push(`  gates_and_traps:\n    - ${compactGates.join("\n    - ")}`);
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
      "Export copy-on-write deliverables: clean_csv, clean_xlsx, annotated_copy (never mutating original data/formulas), or handle-bound offline html_report. For format='html_report', ALL report fields (title, subtitle, executive_summary_template, kpi_cards, sections) MUST be nested inside report_spec={...} (never pass title or subtitle at top level).",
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

  const transformWorkbookTool: AgentTool<typeof TOOL_CONTRACT_SCHEMAS.transform_workbook.parameters, SheetLensToolDetails> = {
    name: "transform_workbook",
    label: "Transform Workbook",
    description:
      "Execute a Python spreadsheet transformation script in an isolated short-lived child subprocess to generate a formula-bearing, publication-formatted Derived Workbook (.xlsx) under deliverables/, enforced by a mandatory tiered Excel Post-Write Gate (verify_xlsx layout hygiene + auto-detected LibreOffice formula recalculation). Original source workbooks are never modified.",
    parameters: TOOL_CONTRACT_SCHEMAS.transform_workbook.parameters,
    outputSchema: TOOL_CONTRACT_SCHEMAS.transform_workbook.outputSchema,
    executionMode: "sequential",
    execute: async (_toolCallId, params: TransformWorkbookParams, signal) => {
      const runtimeCtx: RuntimeContext = {
        allowed_tables: deps.ledger.getAllowedTables(),
        audit_ledger_snapshot: deps.ledger.buildAuditLedgerSnapshot(),
      };
      return runPythonTool(deps, "transform_workbook", params as Record<string, unknown>, runtimeCtx, signal, {
        output_filename: params.output_filename,
        write_mode: params.write_mode ?? "clean_rebuild",
      });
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
    transformWorkbookTool,
    requestClarificationTool,
  ];

  const selected = deps.toolNames
    ? (() => {
        const allow = new Set<string>(deps.toolNames);
        return allTools.filter((t) => allow.has(t.name));
      })()
    : deps.includeTransformTool === false
      ? allTools.filter((t) => t.name !== "transform_workbook")
      : allTools;

  if (!deps.toolNames) {
    const extras: AgentTool<any, SheetLensToolDetails>[] = [];
    if (deps.includePlanTool) {
      extras.push(createUpdatePlanTool());
    }
    if (deps.playbookRegistry && deps.playbookRegistry.size > 0) {
      extras.push(createLoadPlaybookTool(deps.playbookRegistry, deps.onPlaybookLoaded));
    }
    if (deps.extraTools && deps.extraTools.length > 0) {
      extras.push(...deps.extraTools);
    }
    if (extras.length > 0) {
      return [...selected, ...extras];
    }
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
