import type {
  AmbiguityPointRecord,
  AuditLedgerSnapshot,
  AuditQueryEntry,
  AuditTableEntry,
  CanonicalTableStatus,
  ColumnProfile,
  ComplexObjects,
  CriticVerdictRecord,
  ExportDeliverableData,
  GateOverrideRecord,
  GateTrapItem,
  GateVerdict,
  InspectWorkbookData,
  NormalizeRegionData,
  NormalizeRegionParams,
  PeekRegionData,
  PlanSnapshot,
  Provenance,
  QueryCanonicalData,
  QueryColumn,
  ReconciliationCheck,
  ReconciliationMismatch,
  RegionHazards,
  RequestClarificationData,
  RequestClarificationParams,
  SheetMap,
  SummaryRowRef,
  ToolEnvelope,
  VerificationBasis,
  WorkbookFormat,
} from "../contracts.js";

export interface WorkbookMetaRecord {
  format: WorkbookFormat;
  workbook_name: string;
  has_complex_objects: ComplexObjects;
  sheets: SheetMap[];
}

export interface NormalizedTableRecord {
  table_id: string;
  table_name: string;
  version: number;
  active: boolean;
  sheet: string;
  source_range: string;
  region_id?: string;
  status: CanonicalTableStatus;
  verification_basis: VerificationBasis;
  row_count: number;
  columns: ColumnProfile[];
  excluded_summary_rows: SummaryRowRef[];
  excluded_hidden_rows: number[];
  excluded_rows: number[];
  reconciliation_checks: ReconciliationCheck[];
  gate_verdicts: GateVerdict[];
  table_traps: GateTrapItem[];
  gate_overrides: GateOverrideRecord[];
  toolCallId: string;
}

export interface ExecutedQueryRecord {
  query_id: string;
  sql: string;
  table_ids: string[];
  columns: QueryColumn[];
  total_rows: number;
  preview_rows: Record<string, unknown>[];
  truncated: boolean;
  provenance: Provenance;
  query_traps: GateTrapItem[];
  toolCallId: string;
}

export interface TouchedRegionHazard {
  tool: string;
  sheet: string;
  range?: string;
  hidden_rows: number;
  filtered_rows: number;
  formula_errors: number;
  uncached_formulas: number;
  comments: number;
  gates_and_traps: GateTrapItem[];
}

export interface SerializedSessionLedger {
  version: 1;
  sessionId: string;
  workbookMeta: WorkbookMetaRecord | null;
  exploreCallCount: number;
  tableVersions: NormalizedTableRecord[];
  executedQueries: ExecutedQueryRecord[];
  clarifications: AmbiguityPointRecord[];
  deliverables: ExportDeliverableData[];
  criticVerdicts: CriticVerdictRecord[];
  touchedRegions: TouchedRegionHazard[];
  criticUnresolvedConflict: boolean;
  currentPlan: PlanSnapshot | null;
  blockedNormalizeToolCallsByTable?: Array<[string, string[]]>;
  supersededToolCallIds?: string[];
}

export interface MechanicalAuditTrailer {
  session_id: string;
  generated_at: string;
  referenced_table_ids: string[];
  tables: AuditTableEntry[];
  queries: AuditQueryEntry[];
  gate_overrides: GateOverrideRecord[];
  reconciliation_mismatches: ReconciliationMismatch[];
  ambiguity_points: AmbiguityPointRecord[];
  deliverables: ExportDeliverableData[];
  critic_verdicts: CriticVerdictRecord[];
  critic_unresolved_conflict: boolean;
  unverified_by_sql: boolean;
  touched_region_hazards: TouchedRegionHazard[];
}

function toAuditTableEntry(rec: NormalizedTableRecord): AuditTableEntry {
  return {
    table_id: rec.table_id,
    table_name: rec.table_name,
    version: rec.version,
    active: rec.active,
    sheet: rec.sheet,
    source_range: rec.source_range,
    status: rec.status,
    verification_basis: rec.verification_basis,
    row_count: rec.row_count,
    gate_verdicts: rec.gate_verdicts,
    gate_overrides: rec.gate_overrides,
    table_traps: rec.table_traps,
    excluded_summary_rows: rec.excluded_summary_rows,
    excluded_hidden_rows: rec.excluded_hidden_rows,
  };
}

function extractMismatches(rec: NormalizedTableRecord): ReconciliationMismatch[] {
  const out: ReconciliationMismatch[] = [];
  for (const check of rec.reconciliation_checks) {
    if (!check.ok) {
      out.push({
        table_id: rec.table_id,
        summary_row: check.summary_row,
        level: check.level,
        column: check.column,
        recorded: check.recorded,
        recomputed: check.recomputed,
        cells: check.cells ?? [],
      });
    }
  }
  return out;
}

/**
 * Authoritative runtime-owned state for a SheetLens session.
 *
 * Updated atomically inside Pi's `afterToolCall` hook from each tool's
 * `structuredContent` envelope. Never authored or directly mutated by the LLM.
 */
export class SessionLedger {
  readonly sessionId: string;
  workbookMeta: WorkbookMetaRecord | null = null;
  exploreCallCount = 0;

  readonly tableVersions: NormalizedTableRecord[] = [];
  readonly activeTables = new Map<string, NormalizedTableRecord>();
  readonly executedQueries = new Map<string, ExecutedQueryRecord>();
  readonly clarifications: AmbiguityPointRecord[] = [];
  readonly deliverables: ExportDeliverableData[] = [];
  readonly criticVerdicts: CriticVerdictRecord[] = [];
  readonly touchedRegions: TouchedRegionHazard[] = [];

  criticUnresolvedConflict = false;
  currentPlan: PlanSnapshot | null = null;

  private readonly toolCallToTableVersion = new Map<string, NormalizedTableRecord>();
  private readonly blockedNormalizeToolCallsByTable = new Map<string, string[]>();
  private readonly supersededToolCallIds = new Set<string>();

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  getAllowedTables(): string[] {
    const allowed: string[] = [];
    for (const rec of this.activeTables.values()) {
      if (rec.status === "query_ready" || rec.status === "overridden") {
        allowed.push(rec.table_id);
      }
    }
    return allowed;
  }

  getTableStatus(tableId: string): CanonicalTableStatus | "missing" {
    const exact = this.activeTables.get(tableId);
    if (exact) return exact.status;
    const lower = tableId.toLowerCase();
    for (const [key, rec] of this.activeTables.entries()) {
      if (key.toLowerCase() === lower) {
        return rec.status;
      }
    }
    return "missing";
  }

  resolveTableIdCaseInsensitive(tableId: string): string | undefined {
    if (this.activeTables.has(tableId)) return tableId;
    const lower = tableId.toLowerCase();
    for (const key of this.activeTables.keys()) {
      if (key.toLowerCase() === lower) return key;
    }
    return undefined;
  }

  hasQueryId(queryId: string): boolean {
    return this.executedQueries.has(queryId);
  }

  isSupersededNormalizeCall(toolCallId: string): boolean {
    return this.supersededToolCallIds.has(toolCallId);
  }

  getNormalizedVersionForToolCall(toolCallId: string): NormalizedTableRecord | undefined {
    return this.toolCallToTableVersion.get(toolCallId);
  }

  recordCriticVerdict(verdict: CriticVerdictRecord): void {
    this.criticVerdicts.push(verdict);
  }

  setCriticUnresolvedConflict(value: boolean): void {
    this.criticUnresolvedConflict = value;
  }

  setPlan(plan: PlanSnapshot): void {
    this.currentPlan = {
      ...(plan.explanation !== undefined ? { explanation: plan.explanation } : {}),
      steps: plan.steps.map((s) => ({ ...s })),
      updatedAt: plan.updatedAt,
    };
  }

  toJSON(): SerializedSessionLedger {
    return {
      version: 1,
      sessionId: this.sessionId,
      workbookMeta: this.workbookMeta ? structuredClone(this.workbookMeta) : null,
      exploreCallCount: this.exploreCallCount,
      tableVersions: structuredClone(this.tableVersions),
      executedQueries: [...this.executedQueries.values()].map((q) => structuredClone(q)),
      clarifications: structuredClone(this.clarifications),
      deliverables: structuredClone(this.deliverables),
      criticVerdicts: structuredClone(this.criticVerdicts),
      touchedRegions: structuredClone(this.touchedRegions),
      criticUnresolvedConflict: this.criticUnresolvedConflict,
      currentPlan: this.currentPlan ? structuredClone(this.currentPlan) : null,
      blockedNormalizeToolCallsByTable: [...this.blockedNormalizeToolCallsByTable.entries()].map(
        ([k, v]) => [k, [...v]],
      ),
      supersededToolCallIds: [...this.supersededToolCallIds],
    };
  }

  static fromJSON(raw: SerializedSessionLedger): SessionLedger {
    const ledger = new SessionLedger(raw.sessionId);
    ledger.workbookMeta = raw.workbookMeta ? structuredClone(raw.workbookMeta) : null;
    ledger.exploreCallCount = Number(raw.exploreCallCount ?? 0);
    ledger.criticUnresolvedConflict = Boolean(raw.criticUnresolvedConflict);
    ledger.currentPlan = raw.currentPlan ? structuredClone(raw.currentPlan) : null;

    for (const tv of raw.tableVersions ?? []) {
      const copy = structuredClone(tv);
      ledger.tableVersions.push(copy);
      if (copy.toolCallId) {
        ledger.toolCallToTableVersion.set(copy.toolCallId, copy);
      }
      if (copy.active) {
        ledger.activeTables.set(copy.table_id, copy);
      }
    }

    for (const q of raw.executedQueries ?? []) {
      ledger.executedQueries.set(q.query_id, structuredClone(q));
    }
    for (const c of raw.clarifications ?? []) {
      ledger.clarifications.push(structuredClone(c));
    }
    for (const d of raw.deliverables ?? []) {
      ledger.deliverables.push(structuredClone(d));
    }
    for (const v of raw.criticVerdicts ?? []) {
      ledger.criticVerdicts.push(structuredClone(v));
    }
    for (const r of raw.touchedRegions ?? []) {
      ledger.touchedRegions.push(structuredClone(r));
    }
    for (const [k, v] of raw.blockedNormalizeToolCallsByTable ?? []) {
      ledger.blockedNormalizeToolCallsByTable.set(k, [...v]);
    }
    for (const id of raw.supersededToolCallIds ?? []) {
      ledger.supersededToolCallIds.add(id);
    }

    return ledger;
  }

  recordToolResult(
    toolName: string,
    args: unknown,
    envelope: ToolEnvelope<any> | undefined,
    toolCallId: string,
  ): void {
    if (!envelope) {
      return;
    }

    switch (toolName) {
      case "inspect_workbook": {
        if (envelope.status === "ok") {
          this.exploreCallCount += 1;
          const data = envelope.data as InspectWorkbookData;
          this.workbookMeta = {
            format: data.format,
            workbook_name: data.workbook_name,
            has_complex_objects: data.has_complex_objects ?? {},
            sheets: data.sheets ?? [],
          };
          for (const sheet of data.sheets ?? []) {
            if (
              sheet.hidden_rows > 0 ||
              sheet.filtered_rows > 0 ||
              sheet.formula_errors > 0 ||
              sheet.uncached_formulas > 0 ||
              sheet.comments > 0 ||
              envelope.gates_and_traps.length > 0
            ) {
              this.upsertTouchedHazard({
                tool: "inspect_workbook",
                sheet: sheet.name,
                range: sheet.dimensions ?? undefined,
                hidden_rows: sheet.hidden_rows,
                filtered_rows: sheet.filtered_rows,
                formula_errors: sheet.formula_errors,
                uncached_formulas: sheet.uncached_formulas,
                comments: sheet.comments,
                gates_and_traps: envelope.gates_and_traps,
              });
            }
          }
        }
        break;
      }

      case "search_workbook": {
        if (envelope.status === "ok") {
          this.exploreCallCount += 1;
        }
        break;
      }

      case "peek_region": {
        if (envelope.status === "ok") {
          this.exploreCallCount += 1;
          const data = envelope.data as PeekRegionData;
          const hazards: RegionHazards = data.hazards ?? {};
          this.upsertTouchedHazard({
            tool: "peek_region",
            sheet: data.sheet,
            range: data.range,
            hidden_rows: hazards.hidden_rows ?? 0,
            filtered_rows: 0,
            formula_errors: hazards.formula_errors ?? 0,
            uncached_formulas: hazards.uncached_formulas ?? 0,
            comments: 0,
            gates_and_traps: envelope.gates_and_traps ?? [],
          });
        }
        break;
      }

      case "normalize_region": {
        const params = (args ?? {}) as Partial<NormalizeRegionParams>;
        const data = (envelope.data ?? {}) as Partial<NormalizeRegionData>;
        const tableKey = data.table_id ?? params.table_name;

        if (envelope.status === "ok" || envelope.status === "soft_blocked") {
          const tableId = data.table_id ?? params.table_name ?? "unknown";
          const existingActive = this.activeTables.get(tableId);
          if (existingActive) {
            existingActive.active = false;
            this.supersededToolCallIds.add(existingActive.toolCallId);
          }
          for (const prevBlockedId of this.blockedNormalizeToolCallsByTable.get(tableId) ?? []) {
            this.supersededToolCallIds.add(prevBlockedId);
          }
          this.blockedNormalizeToolCallsByTable.delete(tableId);

          const gateOverrides = data.gate_overrides ?? [];
          const status: CanonicalTableStatus =
            envelope.status === "soft_blocked"
              ? "soft_blocked"
              : gateOverrides.length > 0
                ? "overridden"
                : "query_ready";

          const version =
            typeof data.version === "number"
              ? data.version
              : (existingActive ? existingActive.version + 1 : 1);

          const rec: NormalizedTableRecord = {
            table_id: tableId,
            table_name: data.table_name ?? params.table_name ?? tableId,
            version,
            active: true,
            sheet: data.sheet ?? params.sheet ?? "",
            source_range: data.source_range ?? params.data_range ?? params.region_id ?? "",
            region_id: params.region_id,
            status,
            verification_basis: data.verification_basis ?? "no_source_checksum",
            row_count: data.row_count ?? 0,
            columns: data.columns ?? [],
            excluded_summary_rows: data.excluded_summary_rows ?? [],
            excluded_hidden_rows: data.excluded_hidden_rows ?? [],
            excluded_rows: data.excluded_rows ?? [],
            reconciliation_checks: data.reconciliation_checks ?? [],
            gate_verdicts: data.gate_verdicts ?? [],
            table_traps: data.table_traps ?? [],
            gate_overrides: gateOverrides,
            toolCallId,
          };

          this.tableVersions.push(rec);
          this.activeTables.set(tableId, rec);
          this.toolCallToTableVersion.set(toolCallId, rec);

          this.upsertTouchedHazard({
            tool: "normalize_region",
            sheet: rec.sheet,
            range: rec.source_range,
            hidden_rows: rec.excluded_hidden_rows.length,
            filtered_rows: 0,
            formula_errors: 0,
            uncached_formulas: 0,
            comments: 0,
            gates_and_traps: [...(envelope.gates_and_traps ?? []), ...rec.table_traps],
          });
        } else if (envelope.status === "hard_blocked") {
          if (tableKey) {
            const list = this.blockedNormalizeToolCallsByTable.get(tableKey) ?? [];
            list.push(toolCallId);
            this.blockedNormalizeToolCallsByTable.set(tableKey, list);
          }
          const gates = envelope.gates_and_traps ?? [];
          const formulaErrors = gates.filter((g) => g.id === "G4_FORMULA_FIDELITY" && g.message.includes("#")).length;
          const uncachedFormulas = gates.filter(
            (g) => g.id === "G4_FORMULA_FIDELITY" && g.message.toLowerCase().includes("uncached"),
          ).length;
          this.upsertTouchedHazard({
            tool: "normalize_region",
            sheet: params.sheet ?? data.sheet ?? "",
            range: data.source_range ?? params.data_range ?? params.region_id,
            hidden_rows: 0,
            filtered_rows: 0,
            formula_errors: formulaErrors,
            uncached_formulas: uncachedFormulas,
            comments: 0,
            gates_and_traps: gates,
          });
        }
        break;
      }

      case "query_canonical": {
        if (envelope.status === "ok") {
          const data = envelope.data as QueryCanonicalData;
          const params = (args ?? {}) as { sql?: string };
          const rec: ExecutedQueryRecord = {
            query_id: data.query_id,
            sql: params.sql ?? "",
            table_ids: data.provenance?.tables ?? [],
            columns: data.columns ?? [],
            total_rows: data.total_rows ?? 0,
            preview_rows: data.preview_rows ?? [],
            truncated: Boolean(data.truncated),
            provenance: data.provenance,
            query_traps: data.query_traps ?? [],
            toolCallId,
          };
          this.executedQueries.set(data.query_id, rec);
        }
        break;
      }

      case "export_deliverable": {
        if (envelope.status === "ok") {
          const data = envelope.data as ExportDeliverableData;
          this.deliverables.push(data);
        }
        break;
      }

      case "request_clarification": {
        if (envelope.status === "ok") {
          const params = args as RequestClarificationParams;
          const data = envelope.data as RequestClarificationData;
          this.clarifications.push({
            ambiguity_type: params.ambiguity_type,
            summary_with_findings: params.summary_with_findings,
            options: params.options,
            default_option_id: params.default_option_id,
            selected_option_id: data.selected_option_id,
            mode: data.mode,
            assumed: data.assumed,
          });
        }
        break;
      }
    }
  }

  private upsertTouchedHazard(hazard: TouchedRegionHazard): void {
    this.touchedRegions.push(hazard);
  }

  getReferencedTableIds(): string[] {
    const refs = new Set<string>();
    for (const q of this.executedQueries.values()) {
      for (const tid of q.table_ids) {
        refs.add(tid);
      }
    }
    for (const d of this.deliverables) {
      for (const tid of d.table_ids ?? []) {
        refs.add(tid);
      }
    }
    return [...refs];
  }

  /**
   * Builds the strict `AuditLedgerSnapshot` injected into Python `runtime`
   * (e.g. for `export_deliverable`). Matches `contracts.py` (`extra="forbid"`).
   */
  buildAuditLedgerSnapshot(scopedTableIds?: string[]): AuditLedgerSnapshot {
    const scopeSet = scopedTableIds ? new Set(scopedTableIds) : null;
    const selectedTables = (
      scopeSet
        ? [...this.activeTables.values()].filter((t) => scopeSet.has(t.table_id))
        : this.tableVersions
    ).map(toAuditTableEntry);

    const activeSelected = [...this.activeTables.values()].filter(
      (t) => !scopeSet || scopeSet.has(t.table_id),
    );

    const gateOverrides: GateOverrideRecord[] = [];
    const mismatches: ReconciliationMismatch[] = [];
    for (const t of activeSelected) {
      gateOverrides.push(...t.gate_overrides);
      mismatches.push(...extractMismatches(t));
    }

    const queries: AuditQueryEntry[] = [...this.executedQueries.values()].map((q) => ({
      query_id: q.query_id,
      sql: q.sql,
      table_ids: q.table_ids,
      provenance_granularity: q.provenance?.granularity ?? "query_scoped",
      query_traps: q.query_traps,
    }));

    return {
      session_id: this.sessionId,
      generated_at: new Date().toISOString(),
      tables: selectedTables,
      queries,
      gate_overrides: gateOverrides,
      reconciliation_mismatches: mismatches,
      ambiguity_points: [...this.clarifications],
      critic_verdicts: [...this.criticVerdicts],
      critic_unresolved_conflict: this.criticUnresolvedConflict,
      unverified_by_sql: this.executedQueries.size === 0,
    };
  }

  /**
   * Builds the mechanical Audit Trailer scoped strictly to `table_id`s
   * referenced by executed queries or exported deliverables.
   */
  buildMechanicalAuditTrailer(): MechanicalAuditTrailer {
    const referencedTableIds = this.getReferencedTableIds();
    const snapshot = this.buildAuditLedgerSnapshot(referencedTableIds);
    return {
      session_id: snapshot.session_id,
      generated_at: snapshot.generated_at,
      referenced_table_ids: referencedTableIds,
      tables: snapshot.tables,
      queries: snapshot.queries,
      gate_overrides: snapshot.gate_overrides,
      reconciliation_mismatches: snapshot.reconciliation_mismatches,
      ambiguity_points: snapshot.ambiguity_points,
      deliverables: [...this.deliverables],
      critic_verdicts: snapshot.critic_verdicts,
      critic_unresolved_conflict: snapshot.critic_unresolved_conflict,
      unverified_by_sql: snapshot.unverified_by_sql,
      touched_region_hazards: snapshot.unverified_by_sql ? [...this.touchedRegions] : [],
    };
  }
}
