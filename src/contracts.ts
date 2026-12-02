import {
  arr,
  bool,
  int,
  lit,
  map,
  nul,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  tuple,
  union,
  unknown,
  type Schema,
  type Static,
} from "@earendil-works/pi-schema";

// ---------------------------------------------------------------------------
// Constants (mirrored from python/sheetlens_engine/contracts.py)
// ---------------------------------------------------------------------------

export const PROTOCOL_VERSION = "1" as const;

export const GATE_STRUCTURE = "G1_STRUCTURE" as const;
export const GATE_SUMMARY_RECONCILIATION = "G2_SUMMARY_RECONCILIATION" as const;
export const GATE_HIDDEN_FILTER = "G3_HIDDEN_FILTER" as const;
export const GATE_FORMULA_FIDELITY = "G4_FORMULA_FIDELITY" as const;
export const GATE_UNIT_SCALE = "G5_UNIT_SCALE" as const;
export const GATE_IDS = [
  GATE_STRUCTURE,
  GATE_SUMMARY_RECONCILIATION,
  GATE_HIDDEN_FILTER,
  GATE_FORMULA_FIDELITY,
  GATE_UNIT_SCALE,
] as const;

export const TRAP_GHOST_GROUP = "TRAP_GHOST_GROUP" as const;
export const TRAP_TIME_SERIES_GAP = "TRAP_TIME_SERIES_GAP" as const;
export const TRAP_INCOMPLETE_TRAILING_PERIOD = "TRAP_INCOMPLETE_TRAILING_PERIOD" as const;
export const TRAP_TABLE_SKEW = "TRAP_TABLE_SKEW" as const;
export const TRAP_SMALL_BASE = "TRAP_SMALL_BASE" as const;
export const TRAP_TOP1_CONCENTRATION = "TRAP_TOP1_CONCENTRATION" as const;
export const TRAP_WHERE_GHOST_GROUP = "TRAP_WHERE_GHOST_GROUP" as const;

export const NOTICE_CAP_CLAMPED = "NOTICE_CAP_CLAMPED" as const;
export const GATE_POST_WRITE_XLSX = "G_POST_WRITE_XLSX" as const;

export const PEEK_DEFAULT_ROWS = 25;
export const PEEK_MAX_ROWS_CAP = 40;
export const SEARCH_DEFAULT_LIMIT = 30;
export const SEARCH_MAX_LIMIT = 100;
export const QUERY_PREVIEW_CAP = 25;
export const VIEWPORT_MAX_PAGE_ROWS = 500;
export const QUERY_TIMEOUT_SECONDS = 15.0;
export const ROW_EXACT_MAX_ROWS = 20;

export const TABLE_NAME_PATTERN = "^[A-Za-z_][A-Za-z0-9_]{0,62}$";

export const ERROR_CODES = {
  INVALID_JSON: "INVALID_JSON",
  INVALID_REQUEST: "INVALID_REQUEST",
  INVALID_PARAMS: "INVALID_PARAMS",
  UNKNOWN_METHOD: "UNKNOWN_METHOD",
  NOT_IMPLEMENTED: "NOT_IMPLEMENTED",
  RUNTIME_ONLY_TOOL: "RUNTIME_ONLY_TOOL",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  CONTRACT_VIOLATION: "CONTRACT_VIOLATION",
  NO_WORKBOOK: "NO_WORKBOOK",
  WORKBOOK_NOT_FOUND: "WORKBOOK_NOT_FOUND",
  WORKBOOK_CORRUPT: "WORKBOOK_CORRUPT",
  UNSUPPORTED_FORMAT: "UNSUPPORTED_FORMAT",
  FILE_TOO_LARGE: "FILE_TOO_LARGE",
  SHEET_NOT_FOUND: "SHEET_NOT_FOUND",
  REGION_NOT_FOUND: "REGION_NOT_FOUND",
  INVALID_RANGE: "INVALID_RANGE",
  UNKNOWN_TABLE: "UNKNOWN_TABLE",
  TABLE_NOT_ALLOWED: "TABLE_NOT_ALLOWED",
  UNKNOWN_QUERY_ID: "UNKNOWN_QUERY_ID",
  READ_ONLY_VIOLATION: "READ_ONLY_VIOLATION",
  SQL_ERROR: "SQL_ERROR",
  QUERY_TIMEOUT: "QUERY_TIMEOUT",
  FORMULA_ERROR: "FORMULA_ERROR",
  UNCACHED_FORMULA: "UNCACHED_FORMULA",
  SANDBOX_VIOLATION: "SANDBOX_VIOLATION",
  SANDBOX_TIMEOUT: "SANDBOX_TIMEOUT",
  SANDBOX_MEMORY_LIMIT: "SANDBOX_MEMORY_LIMIT",
  SANDBOX_SCRIPT_ERROR: "SANDBOX_SCRIPT_ERROR",
  POST_WRITE_GATE_FAILED: "POST_WRITE_GATE_FAILED",
  WRITE_RETRY_CAP_EXCEEDED: "WRITE_RETRY_CAP_EXCEEDED",
  // Runtime-level guard codes
  EXPLORE_FIRST_REQUIRED: "EXPLORE_FIRST_REQUIRED",
  CLARIFICATION_PENDING_SIBLING_BLOCKED: "CLARIFICATION_PENDING_SIBLING_BLOCKED",
  CLARIFICATION_TIMEOUT: "CLARIFICATION_TIMEOUT",
  CLARIFICATION_ABORTED: "CLARIFICATION_ABORTED",
  WORKER_EXITED: "WORKER_EXITED",
  WORKER_TIMEOUT: "WORKER_TIMEOUT",
  WORKER_CLOSED: "WORKER_CLOSED",
} as const;

export const PRIMITIVE_TOOLS = [
  "inspect_workbook",
  "search_workbook",
  "peek_region",
  "normalize_region",
  "query_canonical",
  "export_deliverable",
  "transform_workbook",
  "request_clarification",
] as const;

export type PrimitiveToolName = (typeof PRIMITIVE_TOOLS)[number];

export const INTERNAL_RPCS = [
  "_viewport_slice",
  "_ping",
  "_add_workbook",
  "_remove_workbook",
  "_list_workbooks",
  "_promote_workbook",
  "_workbook_diff",
  "_reconcile_tables",
] as const;
export type InternalRpcName = (typeof INTERNAL_RPCS)[number];

export const RUNTIME_ONLY_TOOLS = new Set<string>(["request_clarification"]);

export const UPDATE_PLAN_TOOL_NAME = "update_plan" as const;

export const PlanStepStatusSchema = oneOf([
  "pending",
  "in_progress",
  "completed",
  "blocked",
]);
export type PlanStepStatus = Static<typeof PlanStepStatusSchema>;

export const PlanStepSchema = obj({
  id: str({ minLength: 1 }),
  title: str({ minLength: 1 }),
  status: PlanStepStatusSchema,
});
export type PlanStep = Static<typeof PlanStepSchema>;

export const UpdatePlanParamsSchema = obj({
  explanation: opt(str()),
  steps: arr(PlanStepSchema),
});
export type UpdatePlanParams = Static<typeof UpdatePlanParamsSchema>;

export interface PlanSnapshot {
  explanation?: string;
  steps: PlanStep[];
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Shared Enums & Value Schemas
// ---------------------------------------------------------------------------

export const StatusSchema = oneOf([
  "ok",
  "hard_blocked",
  "soft_blocked",
  "clarification_required",
  "error",
]);
export type Status = Static<typeof StatusSchema>;

export const SeveritySchema = oneOf([
  "HARD_BLOCK",
  "SOFT_BLOCK",
  "CLARIFY",
  "WARN",
  "INFO",
]);
export type Severity = Static<typeof SeveritySchema>;

export const GateVerdictValueSchema = oneOf([
  "PASS",
  "HARD_BLOCK",
  "SOFT_BLOCK",
  "CLARIFY",
  "WARN",
]);
export type GateVerdictValue = Static<typeof GateVerdictValueSchema>;

export const CellDataTypeSchema = oneOf([
  "string",
  "number",
  "bool",
  "date",
  "datetime",
  "time",
  "duration",
  "error",
  "empty",
]);
export type CellDataType = Static<typeof CellDataTypeSchema>;

export const SummaryLevelSchema = oneOf(["group", "total"]);
export type SummaryLevel = Static<typeof SummaryLevelSchema>;

export const VerificationBasisSchema = oneOf([
  "reconciled",
  "mismatch",
  "no_source_checksum",
]);
export type VerificationBasis = Static<typeof VerificationBasisSchema>;

export const ProvenanceGranularitySchema = oneOf([
  "row_exact",
  "group_compressed",
  "query_scoped",
]);
export type ProvenanceGranularity = Static<typeof ProvenanceGranularitySchema>;

export const WorkbookFormatSchema = oneOf(["xlsx", "csv"]);
export type WorkbookFormat = Static<typeof WorkbookFormatSchema>;

export const WorkbookSourceKindSchema = oneOf(["uploaded", "promoted_derived"]);
export type WorkbookSourceKind = Static<typeof WorkbookSourceKindSchema>;

export const RecalcStatusSchema = oneOf([
  "recalculated_verified",
  "static_only_uncached",
  "no_formulas",
  "not_applicable",
]);
export type RecalcStatus = Static<typeof RecalcStatusSchema>;

export const TransformRecalcStatusSchema = oneOf([
  "recalculated_verified",
  "static_only_uncached",
  "no_formulas",
]);
export type TransformRecalcStatus = Static<typeof TransformRecalcStatusSchema>;

export const WriteModeSchema = oneOf(["copy_augment", "clean_rebuild"]);
export type WriteMode = Static<typeof WriteModeSchema>;

export const PostWriteGateStatusSchema = oneOf(["PASS", "WARN", "FAIL"]);
export type PostWriteGateStatus = Static<typeof PostWriteGateStatusSchema>;

export const SheetStateSchema = oneOf(["visible", "hidden", "veryHidden"]);
export type SheetState = Static<typeof SheetStateSchema>;

export const ColumnInferredTypeSchema = oneOf([
  "integer",
  "float",
  "string",
  "id_code",
  "date",
  "datetime",
  "time",
  "boolean",
  "empty",
]);
export type ColumnInferredType = Static<typeof ColumnInferredTypeSchema>;

export const AmbiguityTypeSchema = oneOf([
  "metric_caliber",
  "unit_conflict",
  "reconciliation_mismatch",
  "hidden_rows",
  "scope",
]);
export type AmbiguityType = Static<typeof AmbiguityTypeSchema>;

export const DeliverableFormatSchema = oneOf([
  "clean_csv",
  "clean_xlsx",
  "annotated_copy",
  "html_report",
]);
export type DeliverableFormat = Static<typeof DeliverableFormatSchema>;

export const CanonicalTableStatusSchema = oneOf([
  "query_ready",
  "overridden",
  "soft_blocked",
]);
export type CanonicalTableStatus = Static<typeof CanonicalTableStatusSchema>;

export const JsonScalarSchema = union([str(), num(), bool(), nul()]);
export type JsonScalar = string | number | boolean | null;

// ---------------------------------------------------------------------------
// Envelope Schemas
// ---------------------------------------------------------------------------

export const GateTrapItemSchema = obj({
  kind: oneOf(["gate", "trap", "notice"]),
  id: str({ description: "Gate id (G1_..G5_), trap id (TRAP_*) or notice id (NOTICE_*)" }),
  severity: SeveritySchema,
  message: str(),
  cells: opt(arr(str(), { description: "Affected cells as 'Sheet!A1' refs" })),
  table_id: opt(nullable(str())),
  details: opt(map(unknown())),
  overridable: opt(bool()),
  overridden: opt(bool()),
  override_reason: opt(nullable(str())),
});
export type GateTrapItem = Static<typeof GateTrapItemSchema>;

export const LedgerRefSchema = obj({
  table_id: opt(nullable(str())),
  query_id: opt(nullable(str())),
  artifact_path: opt(nullable(str())),
});
export type LedgerRef = Static<typeof LedgerRefSchema>;

export const NextActionSchema = obj({
  tool: str(),
  reason: str(),
  suggested_params: opt(nullable(map(unknown()))),
});
export type NextAction = Static<typeof NextActionSchema>;

export function makeToolEnvelopeOutputSchema<TData extends Schema>(dataSchema: TData) {
  return obj({
    status: StatusSchema,
    error_code: opt(nullable(str())),
    data: union([dataSchema, map(unknown())]),
    gates_and_traps: opt(arr(GateTrapItemSchema)),
    ledger_ref: opt(LedgerRefSchema),
    next_actions: opt(arr(NextActionSchema)),
  });
}

export const ToolEnvelopeSchema = makeToolEnvelopeOutputSchema(map(unknown()));

export interface ToolEnvelope<TData = Record<string, unknown>> {
  status: Status;
  error_code: string | null;
  data: TData;
  gates_and_traps: GateTrapItem[];
  ledger_ref: {
    table_id: string | null;
    query_id: string | null;
    artifact_path: string | null;
  };
  next_actions: NextAction[];
}

// ---------------------------------------------------------------------------
// Shared Value Object Schemas
// ---------------------------------------------------------------------------

export const GateOverrideRequestSchema = obj({
  gate_id: str(),
  reason: str({
    minLength: 5,
    description: "Evidence-based justification; disclosed verbatim in the Audit Trailer",
  }),
});
export type GateOverrideRequest = Static<typeof GateOverrideRequestSchema>;

export const GateVerdictSchema = obj({
  gate_id: str(),
  verdict: GateVerdictValueSchema,
  message: opt(str()),
  cells: opt(arr(str())),
  overridden: opt(bool()),
  override_reason: opt(nullable(str())),
});
export type GateVerdict = Static<typeof GateVerdictSchema>;

export const GateOverrideRecordSchema = obj({
  table_id: str(),
  gate_id: str(),
  reason: str(),
});
export type GateOverrideRecord = Static<typeof GateOverrideRecordSchema>;

export const SummaryRowRefSchema = obj({
  row: int({ minimum: 1 }),
  level: SummaryLevelSchema,
  label: opt(nullable(str())),
});
export type SummaryRowRef = Static<typeof SummaryRowRefSchema>;

export const ComplexObjectsSchema = obj({
  charts: opt(bool()),
  pivot_tables: opt(bool()),
  vba: opt(bool()),
});
export type ComplexObjects = Static<typeof ComplexObjectsSchema>;

export const WorkbookOverviewItemSchema = obj({
  workbook_id: str(),
  filename: str(),
  format: WorkbookFormatSchema,
  sha256: str(),
  sheet_names: opt(arr(str())),
  row_counts: opt(map(int())),
  col_counts: opt(map(int())),
  fast_path: opt(bool()),
  has_complex_objects: opt(ComplexObjectsSchema),
  source_kind: opt(WorkbookSourceKindSchema),
  recalc_status: opt(nullable(RecalcStatusSchema)),
});
export type WorkbookOverviewItem = Static<typeof WorkbookOverviewItemSchema>;

export interface WorkbookEntryInfo {
  workbook_id: string;
  filename: string;
  format: WorkbookFormat;
  sha256: string;
  sheet_names: string[];
  row_counts: Record<string, number>;
  col_counts: Record<string, number>;
  fast_path: boolean;
  has_complex_objects: ComplexObjects;
  source_kind: WorkbookSourceKind;
  recalc_status?: RecalcStatus | null;
  path: string;
  size_bytes: number;
}

// ---------------------------------------------------------------------------
// 1. inspect_workbook
// ---------------------------------------------------------------------------

export const InspectWorkbookParamsSchema = obj({
  workbook_id: opt(str({ description: "Target workbook_id (defaults to 'wb_01')" })),
  sheets: opt(arr(str())),
});
export type InspectWorkbookParams = Static<typeof InspectWorkbookParamsSchema>;

export const TableRegionSchema = obj({
  region_id: str(),
  range: str(),
  header_rows: opt(arr(int())),
  title_rows: opt(arr(int())),
  summary_rows: opt(arr(SummaryRowRefSchema)),
  footnote_rows: opt(arr(int())),
});
export type TableRegion = Static<typeof TableRegionSchema>;

export const SheetMapSchema = obj({
  name: str(),
  index: int(),
  state: SheetStateSchema,
  dimensions: nullable(str()),
  max_row: int(),
  max_col: int(),
  hidden_rows: int(),
  hidden_cols: int(),
  filtered_rows: int(),
  merged_ranges: int(),
  formula_errors: int(),
  uncached_formulas: int(),
  comments: int(),
  regions: opt(arr(TableRegionSchema)),
  context_notes: opt(arr(str())),
});
export type SheetMap = Static<typeof SheetMapSchema>;

export const InspectWorkbookDataSchema = obj({
  workbook_id: opt(str()),
  format: WorkbookFormatSchema,
  workbook_name: str(),
  has_complex_objects: ComplexObjectsSchema,
  fast_path: opt(bool()),
  sheets: arr(SheetMapSchema),
  workbooks: opt(nullable(arr(WorkbookOverviewItemSchema))),
});
export type InspectWorkbookData = Static<typeof InspectWorkbookDataSchema>;

// ---------------------------------------------------------------------------
// 2. search_workbook
// ---------------------------------------------------------------------------

export const SearchWorkbookParamsSchema = obj({
  workbook_id: opt(
    str({
      description:
        "Target workbook_id (defaults to 'wb_01'; pass 'all' to search across all loaded workbooks)",
    }),
  ),
  query: str({ minLength: 1 }),
  mode: opt(oneOf(["substring", "regex"], { default: "substring" })),
  scope: opt(oneOf(["values", "formulas", "comments", "all"], { default: "all" })),
  sheets: opt(arr(str())),
  limit: opt(int({ minimum: 1, default: SEARCH_DEFAULT_LIMIT, description: "Clamped to 100" })),
});
export type SearchWorkbookParams = Static<typeof SearchWorkbookParamsSchema>;

export const SearchMatchSchema = obj({
  workbook_id: opt(str()),
  sheet: str(),
  cell: str(),
  match_in: oneOf(["values", "formulas", "comments"]),
  value: JsonScalarSchema,
  formula: opt(nullable(str())),
  comment: opt(nullable(str())),
  region_id: opt(nullable(str())),
  row_preview: str(),
});
export type SearchMatch = Static<typeof SearchMatchSchema>;

export const SearchWorkbookDataSchema = obj({
  workbook_id: opt(str()),
  total_matches: int(),
  truncated: bool(),
  matches: arr(SearchMatchSchema),
});
export type SearchWorkbookData = Static<typeof SearchWorkbookDataSchema>;

// ---------------------------------------------------------------------------
// 3. peek_region
// ---------------------------------------------------------------------------

export const PeekRegionParamsSchema = obj({
  workbook_id: opt(str({ description: "Target workbook_id (defaults to 'wb_01')" })),
  sheet: str(),
  range: str({ description: "A1 range, e.g. 'A1:F30'" }),
  max_rows: opt(int({ minimum: 1, default: PEEK_DEFAULT_ROWS, description: "Clamped to 40" })),
  include_hidden: opt(bool({ default: true })),
});
export type PeekRegionParams = Static<typeof PeekRegionParamsSchema>;

export const PeekCellSchema = obj({
  coord: str(),
  value: JsonScalarSchema,
  data_type: CellDataTypeSchema,
  formula: opt(nullable(str())),
  number_format: opt(nullable(str())),
  merge_anchor: opt(nullable(str())),
  is_hidden_row: opt(bool()),
  is_hidden_col: opt(bool()),
  comment: opt(nullable(str())),
  hazard_tag: opt(nullable(oneOf(["formula_error", "uncached_formula", "hidden", "merged"]))),
});
export type PeekCell = Static<typeof PeekCellSchema>;

export const PeekRowSchema = obj({
  row: int(),
  is_hidden: bool(),
  cells: arr(PeekCellSchema),
});
export type PeekRow = Static<typeof PeekRowSchema>;

export const RegionHazardsSchema = obj({
  hidden_rows: opt(int()),
  formula_errors: opt(int()),
  uncached_formulas: opt(int()),
});
export type RegionHazards = Static<typeof RegionHazardsSchema>;

export const PeekRegionDataSchema = obj({
  workbook_id: opt(str()),
  sheet: str(),
  requested_range: str(),
  range: str(),
  rows_returned: int(),
  truncated: bool(),
  rows: arr(PeekRowSchema),
  hazards: RegionHazardsSchema,
});
export type PeekRegionData = Static<typeof PeekRegionDataSchema>;

// ---------------------------------------------------------------------------
// 4. normalize_region
// ---------------------------------------------------------------------------

export const UnpivotSpecSchema = obj({
  id_cols: arr(str(), { minItems: 1 }),
  value_cols: arr(str(), { minItems: 1 }),
  var_name: str(),
  val_name: str(),
});
export type UnpivotSpec = Static<typeof UnpivotSpecSchema>;

export const NormalizeRegionParamsSchema = obj({
  workbook_id: opt(str({ description: "Target workbook_id (defaults to 'wb_01')" })),
  sheet: str(),
  region_id: opt(str()),
  data_range: opt(str()),
  table_name: str({
    pattern: TABLE_NAME_PATTERN,
    description: "ASCII SQL identifier; becomes the table_id",
  }),
  header_rows: opt(arr(int(), { description: "Absolute 1-based sheet rows" })),
  transpose: opt(bool({ default: false })),
  row_header_cols: opt(arr(int(), { description: "Absolute 1-based sheet columns" })),
  hierarchy_col: opt(int({ minimum: 1, description: "Absolute 1-based sheet column" })),
  summary_row_strategy: opt(oneOf(["auto", "explicit", "none"], { default: "auto" })),
  exclude_rows: opt(arr(int(), { description: "Absolute 1-based sheet rows" })),
  include_hidden_rows: opt(bool({ default: false })),
  unit_map: opt(map(str())),
  unpivot: opt(UnpivotSpecSchema),
  override_gates: opt(arr(GateOverrideRequestSchema)),
});
export type NormalizeRegionParams = Static<typeof NormalizeRegionParamsSchema>;

export const TukeySummarySchema = obj({
  count: int(),
  min: num(),
  q1: num(),
  median: num(),
  q3: num(),
  max: num(),
  iqr: num(),
});
export type TukeySummary = Static<typeof TukeySummarySchema>;

export const ColumnProfileSchema = obj({
  name: str(),
  source_column: opt(nullable(str({ description: "Excel column letter" }))),
  header_cells: opt(arr(str())),
  inferred_type: ColumnInferredTypeSchema,
  declared_unit: opt(nullable(str())),
  is_summary_column: opt(bool()),
  null_count: opt(int()),
  numeric_summary: opt(nullable(TukeySummarySchema)),
});
export type ColumnProfile = Static<typeof ColumnProfileSchema>;

export const ReconciliationCheckSchema = obj({
  summary_row: int(),
  level: SummaryLevelSchema,
  column: str(),
  recorded: nullable(num()),
  recomputed: num(),
  delta: nullable(num()),
  ok: bool(),
  cells: opt(arr(str())),
});
export type ReconciliationCheck = Static<typeof ReconciliationCheckSchema>;

export const NormalizeRegionDataSchema = obj({
  workbook_id: opt(str()),
  table_id: str(),
  table_name: str(),
  version: int({ minimum: 1 }),
  sheet: str(),
  source_range: str(),
  query_ready: bool(),
  row_count: int(),
  columns: arr(ColumnProfileSchema),
  excluded_summary_rows: opt(arr(SummaryRowRefSchema)),
  excluded_hidden_rows: opt(arr(int())),
  excluded_rows: opt(arr(int())),
  verification_basis: VerificationBasisSchema,
  reconciliation_checks: opt(arr(ReconciliationCheckSchema)),
  gate_verdicts: opt(arr(GateVerdictSchema)),
  table_traps: opt(arr(GateTrapItemSchema)),
  gate_overrides: opt(arr(GateOverrideRecordSchema)),
});
export type NormalizeRegionData = Static<typeof NormalizeRegionDataSchema>;

// ---------------------------------------------------------------------------
// 5. query_canonical
// ---------------------------------------------------------------------------

export const QueryCanonicalParamsSchema = obj({
  sql: str({ minLength: 1 }),
  preview_limit: opt(int({ minimum: 1, default: QUERY_PREVIEW_CAP, description: "Clamped to 25" })),
});
export type QueryCanonicalParams = Static<typeof QueryCanonicalParamsSchema>;

export const QueryColumnSchema = obj({
  name: str(),
  type: str(),
});
export type QueryColumn = Static<typeof QueryColumnSchema>;

export const ProvenanceCellGroupSchema = obj({
  workbook_id: opt(nullable(str())),
  table_id: str(),
  sheet: str(),
  row: int(),
  cells: arr(str()),
});
export type ProvenanceCellGroup = Static<typeof ProvenanceCellGroupSchema>;

export const ProvenanceRowRangeSchema = obj({
  workbook_id: opt(nullable(str())),
  table_id: str(),
  sheet: str(),
  group_key: opt(map(JsonScalarSchema)),
  row_ranges: arr(tuple([int(), int()])),
});
export type ProvenanceRowRange = Static<typeof ProvenanceRowRangeSchema>;

export const ProvenanceSummaryRowSchema = obj({
  workbook_id: opt(nullable(str())),
  table_id: str(),
  sheet: str(),
  row: int(),
  level: SummaryLevelSchema,
});
export type ProvenanceSummaryRow = Static<typeof ProvenanceSummaryRowSchema>;

export const ProvenanceSchema = obj({
  granularity: ProvenanceGranularitySchema,
  tables: arr(str()),
  workbooks: opt(map(str())),
  exact_cells: opt(nullable(arr(ProvenanceCellGroupSchema))),
  group_ranges: opt(nullable(arr(ProvenanceRowRangeSchema))),
  excluded_summary_rows: opt(arr(ProvenanceSummaryRowSchema)),
  sample_cells: opt(arr(str())),
});
export type Provenance = Static<typeof ProvenanceSchema>;

export const QueryCanonicalDataSchema = obj({
  query_id: str(),
  columns: arr(QueryColumnSchema),
  total_rows: int(),
  preview_rows: arr(map(JsonScalarSchema)),
  truncated: bool(),
  provenance: ProvenanceSchema,
  query_traps: opt(arr(GateTrapItemSchema)),
});
export type QueryCanonicalData = Static<typeof QueryCanonicalDataSchema>;

// ---------------------------------------------------------------------------
// 6. export_deliverable
// ---------------------------------------------------------------------------

export const AnnotationSchema = obj({
  sheet: str(),
  cell: str(),
  message: str(),
  severity: opt(oneOf(["info", "warn", "error"], { default: "warn" })),
});
export type Annotation = Static<typeof AnnotationSchema>;

export const KpiCardSchema = obj({
  label: str(),
  query_id: str(),
  row: opt(int({ minimum: 0, default: 0 })),
  column: str(),
  format: opt(str()),
});
export type KpiCard = Static<typeof KpiCardSchema>;

export const ReportTableSchema = obj({
  title: str(),
  query_id: str(),
  max_rows: opt(int({ minimum: 1 })),
});
export type ReportTable = Static<typeof ReportTableSchema>;

export const ReportChartSchema = obj({
  type: oneOf(["bar", "line"]),
  title: str(),
  query_id: str(),
  x_col: str(),
  y_col: str(),
  incomplete_last_period: opt(bool({ default: false })),
});
export type ReportChart = Static<typeof ReportChartSchema>;

export const ReportSectionSchema = obj({
  heading: str(),
  body_template: str(),
  tables: opt(arr(ReportTableSchema)),
  charts: opt(arr(ReportChartSchema)),
});
export type ReportSection = Static<typeof ReportSectionSchema>;

export const ReportSpecSchema = obj({
  title: str(),
  subtitle: opt(str()),
  executive_summary_template: str(),
  kpi_cards: opt(arr(KpiCardSchema)),
  sections: opt(arr(ReportSectionSchema)),
});
export type ReportSpec = Static<typeof ReportSpecSchema>;

export const ExportDeliverableParamsSchema = obj({
  format: DeliverableFormatSchema,
  output_name: opt(str()),
  table_ids: opt(arr(str())),
  annotations: opt(arr(AnnotationSchema)),
  report_spec: opt(ReportSpecSchema),
});
export type ExportDeliverableParams = Static<typeof ExportDeliverableParamsSchema>;

export const ExportDeliverableDataSchema = obj({
  format: DeliverableFormatSchema,
  artifact_path: str(),
  artifacts: opt(arr(str())),
  table_ids: opt(arr(str())),
  degraded_reason: opt(nullable(str())),
  source_unmodified: opt(bool()),
  annotations_applied: opt(int()),
});
export type ExportDeliverableData = Static<typeof ExportDeliverableDataSchema>;

// ---------------------------------------------------------------------------
// 6b. transform_workbook (isolated-subprocess guarded Excel writer)
// ---------------------------------------------------------------------------

export const TransformExpectedCheckSchema = obj({
  name: str({ minLength: 1 }),
  sheet: str({ minLength: 1 }),
  cell: str({ minLength: 1, description: "A1 cell coordinate in the Derived Workbook" }),
  expected_value: opt(nullable(union([num(), str()]))),
  sql: opt(nullable(str({ description: "Optional read-only DuckDB SQL returning a single scalar checksum" }))),
  tolerance: opt(num({ minimum: 0, default: 0.01 })),
});
export type TransformExpectedCheck = Static<typeof TransformExpectedCheckSchema>;

export const TransformWorkbookParamsSchema = obj({
  output_filename: str({ minLength: 1, description: "Target .xlsx filename under session deliverables/" }),
  write_mode: opt(
    oneOf(["copy_augment", "clean_rebuild"], {
      default: "clean_rebuild",
      description:
        "'copy_augment' copies base_workbook_id when has_complex_objects is all false; 'clean_rebuild' builds a fresh workbook",
    }),
  ),
  base_workbook_id: opt(
    nullable(str({ description: "Optional source workbook_id to copy when write_mode='copy_augment'" })),
  ),
  python_script: str({
    minLength: 1,
    description: "Python transformation script executed inside an isolated short-lived child subprocess",
  }),
  source_workbook_ids: opt(
    nullable(arr(str({ description: "Workbook IDs exposed read-only to the script" }))),
  ),
  source_table_ids: opt(
    nullable(arr(str({ description: "Optional Canonical Table IDs exported to Parquet staging files" }))),
  ),
  expected_checks: opt(nullable(arr(TransformExpectedCheckSchema))),
  description: str({ minLength: 1, description: "Concise business description of the Derived Workbook" }),
});
export type TransformWorkbookParams = Static<typeof TransformWorkbookParamsSchema>;

export const PostWriteCheckItemSchema = obj({
  check_id: str(),
  status: PostWriteGateStatusSchema,
  message: str(),
  sheet: opt(nullable(str())),
  cells: opt(arr(str())),
  details: opt(map(unknown())),
});
export type PostWriteCheckItem = Static<typeof PostWriteCheckItemSchema>;

export const PostWriteGateResultSchema = obj({
  status: PostWriteGateStatusSchema,
  checks: opt(arr(PostWriteCheckItemSchema)),
  failures: opt(arr(PostWriteCheckItemSchema)),
  warnings: opt(arr(PostWriteCheckItemSchema)),
  formula_cells_count: opt(int()),
  formula_errors_count: opt(int()),
  recalc_engine: opt(oneOf(["libreoffice", "none"])),
});
export type PostWriteGateResult = Static<typeof PostWriteGateResultSchema>;

export const SourceCellCoordSchema = obj({
  workbook_id: opt(str()),
  sheet: str(),
  row: int({ minimum: 1 }),
  cell: opt(nullable(str())),
});
export type SourceCellCoord = Static<typeof SourceCellCoordSchema>;

export const ReconciliationSideOnlySampleSchema = obj({
  key: str(),
  amount: num(),
  row_count: int({ minimum: 1 }),
  coords: opt(arr(SourceCellCoordSchema)),
});
export type ReconciliationSideOnlySample = Static<typeof ReconciliationSideOnlySampleSchema>;

export const ReconciliationSideOnlyBucketSchema = obj({
  count: int(),
  row_count: int(),
  total_amount: num(),
  truncated: bool(),
  samples: arr(ReconciliationSideOnlySampleSchema),
});
export type ReconciliationSideOnlyBucket = Static<typeof ReconciliationSideOnlyBucketSchema>;

export const ReconciliationValueDeltaSampleSchema = obj({
  key: str(),
  left_amount: num(),
  right_amount: num(),
  delta: num(),
  left_row_count: opt(int()),
  right_row_count: opt(int()),
  left_coords: opt(arr(SourceCellCoordSchema)),
  right_coords: opt(arr(SourceCellCoordSchema)),
});
export type ReconciliationValueDeltaSample = Static<typeof ReconciliationValueDeltaSampleSchema>;

export const ReconciliationValueDeltaBucketSchema = obj({
  count: int(),
  net_delta: num(),
  abs_delta: num(),
  left_amount: num(),
  right_amount: num(),
  truncated: bool(),
  samples: arr(ReconciliationValueDeltaSampleSchema),
});
export type ReconciliationValueDeltaBucket = Static<typeof ReconciliationValueDeltaBucketSchema>;

export const CollisionTypeSchema = oneOf([
  "format_mismatch",
  "duplicate_key",
  "normalized_multi_key",
]);
export type CollisionType = Static<typeof CollisionTypeSchema>;

export const ReconciliationKeyCollisionSampleSchema = obj({
  normalized_key: str(),
  collision_type: CollisionTypeSchema,
  left_keys: arr(str()),
  right_keys: arr(str()),
  left_amount: num(),
  right_amount: num(),
  delta: num(),
  left_coords: opt(arr(SourceCellCoordSchema)),
  right_coords: opt(arr(SourceCellCoordSchema)),
});
export type ReconciliationKeyCollisionSample = Static<typeof ReconciliationKeyCollisionSampleSchema>;

export const ReconciliationKeyCollisionBucketSchema = obj({
  count: int(),
  net_delta: num(),
  abs_delta: num(),
  left_amount: num(),
  right_amount: num(),
  truncated: bool(),
  samples: arr(ReconciliationKeyCollisionSampleSchema),
});
export type ReconciliationKeyCollisionBucket = Static<typeof ReconciliationKeyCollisionBucketSchema>;

export const ReconciliationBridgeSchema = obj({
  left_total: num(),
  right_total: num(),
  raw_difference: num(),
  explained_difference: num(),
  residual: num(),
  closed: bool(),
});
export type ReconciliationBridge = Static<typeof ReconciliationBridgeSchema>;

export const ReconciliationSummaryDataSchema = obj({
  left_table: str(),
  right_table: str(),
  left_key: str(),
  right_key: str(),
  left_value: str(),
  right_value: str(),
  tolerance: opt(num()),
  left_row_count: int(),
  right_row_count: int(),
  left_distinct_keys: int(),
  right_distinct_keys: int(),
  left_total: num(),
  right_total: num(),
  raw_difference: num(),
  matched_exact_count: int(),
  matched_exact_amount: num(),
  pre_aggregated_keys_count: opt(int()),
  left_only: ReconciliationSideOnlyBucketSchema,
  right_only: ReconciliationSideOnlyBucketSchema,
  value_delta: ReconciliationValueDeltaBucketSchema,
  suspected_key_collision: ReconciliationKeyCollisionBucketSchema,
  bridge: ReconciliationBridgeSchema,
  summary: opt(str()),
});
export type ReconciliationSummaryData = Static<typeof ReconciliationSummaryDataSchema>;

export interface ReconcileTablesParams {
  left_table: string;
  right_table: string;
  left_key: string;
  right_key: string;
  left_value: string;
  right_value: string;
  tolerance?: number;
  max_samples?: number;
}

export const SheetDimensionDeltaSchema = obj({
  before: int(),
  after: int(),
  delta: int(),
});
export type SheetDimensionDelta = Static<typeof SheetDimensionDeltaSchema>;

export const FormulaTemplateGroupSchema = obj({
  pattern: str(),
  label: str(),
  count: int({ minimum: 1 }),
  template: opt(nullable(str())),
  sample_formula: opt(nullable(str())),
  sample_cells: opt(arr(str())),
});
export type FormulaTemplateGroup = Static<typeof FormulaTemplateGroupSchema>;

export const ChangedCellSampleSchema = obj({
  sheet: str(),
  cell: str(),
  change_type: oneOf(["added", "modified", "removed"]),
  before: opt(JsonScalarSchema),
  after: opt(JsonScalarSchema),
  formula: opt(nullable(str())),
});
export type ChangedCellSample = Static<typeof ChangedCellSampleSchema>;

export const CaliberComparisonSchema = obj({
  label: str(),
  source_value: opt(nullable(num())),
  derived_value: opt(nullable(num())),
  delta: opt(nullable(num())),
  matched: bool(),
  source_ref: opt(nullable(str())),
  derived_ref: opt(nullable(str())),
  tolerance: opt(num()),
});
export type CaliberComparison = Static<typeof CaliberComparisonSchema>;

export const WorkbookDiffStubSchema = obj({
  status: opt(oneOf(["stub", "computed"])),
  base_workbook_id: opt(nullable(str())),
  source_workbook_ids: opt(arr(str())),
  sheets_added: opt(arr(str())),
  sheets_removed: opt(arr(str())),
  sheets_retained: opt(arr(str())),
  added_sheets: opt(arr(str())),
  removed_sheets: opt(arr(str())),
  modified_sheets: opt(arr(str())),
  output_sheet_rows: opt(map(int())),
  row_deltas: opt(map(SheetDimensionDeltaSchema)),
  col_deltas: opt(map(SheetDimensionDeltaSchema)),
  formula_cells_count: opt(int()),
  formula_template_groups: opt(arr(FormulaTemplateGroupSchema)),
  changed_cell_samples: opt(arr(ChangedCellSampleSchema)),
  changed_cells_total: opt(int()),
  changed_cells_truncated: opt(bool()),
  caliber_comparisons: opt(arr(CaliberComparisonSchema)),
  reconciliation_summary: opt(nullable(ReconciliationSummaryDataSchema)),
  summary: opt(str()),
});
export type WorkbookDiffStub = Static<typeof WorkbookDiffStubSchema>;
export type WorkbookDiffData = WorkbookDiffStub;

export interface WorkbookDiffParams {
  filename: string;
  base_workbook_id?: string;
  source_workbook_ids?: string[];
  recompute?: boolean;
  max_cell_samples?: number;
  reconciliation?: ReconcileTablesParams;
}

export const TransformWorkbookDataSchema = obj({
  deliverable_path: opt(nullable(str())),
  artifact_path: opt(nullable(str())),
  filename: str(),
  description: str(),
  write_mode_requested: WriteModeSchema,
  write_mode_applied: WriteModeSchema,
  base_workbook_id: opt(nullable(str())),
  source_workbook_ids: opt(arr(str())),
  exported_tables: opt(arr(str())),
  post_write_gate: PostWriteGateResultSchema,
  recalc_status: TransformRecalcStatusSchema,
  workbook_diff: WorkbookDiffStubSchema,
  complex_object_disclosure: opt(nullable(str())),
  source_unmodified: bool(),
  stdout: opt(str()),
  stderr: opt(str()),
});
export type TransformWorkbookData = Static<typeof TransformWorkbookDataSchema>;

// ---------------------------------------------------------------------------
// 7. request_clarification (TS Runtime ClarificationHandler, never Python)
// ---------------------------------------------------------------------------

export const ClarificationOptionSchema = obj({
  id: str({ minLength: 1 }),
  label: str(),
  impact: str(),
});
export type ClarificationOption = Static<typeof ClarificationOptionSchema>;

export const RequestClarificationParamsSchema = obj({
  ambiguity_type: AmbiguityTypeSchema,
  summary_with_findings: str({ minLength: 1 }),
  options: arr(ClarificationOptionSchema, { minItems: 2 }),
  default_option_id: str(),
});
export type RequestClarificationParams = Static<typeof RequestClarificationParamsSchema>;

export const RequestClarificationDataSchema = obj({
  mode: oneOf(["interactive", "eval_auto"]),
  ambiguity_type: AmbiguityTypeSchema,
  selected_option_id: str(),
  assumed: bool(),
  free_text: opt(nullable(str())),
});
export type RequestClarificationData = Static<typeof RequestClarificationDataSchema>;

// ---------------------------------------------------------------------------
// Internal RPCs (_viewport_slice, _ping) — never exposed as LLM AgentTools
// ---------------------------------------------------------------------------

export const ViewportSliceParamsSchema = obj({
  workbook_id: opt(str({ description: "Target workbook_id (defaults to 'wb_01')" })),
  sheet: str(),
  start_row: int({ minimum: 1 }),
  end_row: int({ minimum: 1 }),
});
export type ViewportSliceParams = Static<typeof ViewportSliceParamsSchema>;

export interface ViewportCell {
  col: number;
  coord: string;
  value: JsonScalar;
  data_type: CellDataType;
}

export interface ViewportRow {
  row: number;
  is_hidden: boolean;
  summary_tag: SummaryLevel | null;
  cells: ViewportCell[];
}

export interface ViewportSliceData {
  workbook_id?: string;
  sheet: string;
  start_row: number;
  end_row: number;
  total_rows: number;
  has_more: boolean;
  rows: ViewportRow[];
}

export interface DeliverableGridParams {
  filename: string;
  sheet?: string;
  offset?: number;
  limit?: number;
}

export interface DeliverableGridCell {
  col: number;
  coord: string;
  formula: string | null;
  cached_value: JsonScalar;
  display_value: string;
  is_formula: boolean;
  number_format: string;
  recalc_status: RecalcStatus;
}

export interface DeliverableGridRow {
  row: number;
  cells: DeliverableGridCell[];
}

export interface DeliverableGridData {
  filename: string;
  sheets: string[];
  active_sheet: string;
  offset: number;
  limit: number;
  total_rows: number;
  has_more: boolean;
  recalc_status: RecalcStatus;
  rows: DeliverableGridRow[];
}

export interface AddWorkbookParams {
  path: string;
  workbook_id?: string;
  filename?: string;
  max_upload_mb?: number;
  fast_path_row_threshold?: number;
}

export interface AddWorkbookData {
  workbook: WorkbookEntryInfo;
  workbooks: WorkbookEntryInfo[];
}

export interface RemoveWorkbookParams {
  workbook_id: string;
}

export interface RemoveWorkbookData {
  removed_workbook_id: string;
  workbooks: WorkbookEntryInfo[];
}

export interface ListWorkbooksParams {}

export interface ListWorkbooksData {
  workbooks: WorkbookEntryInfo[];
}

export interface PromoteWorkbookParams {
  artifact_path: string;
  filename?: string;
  recalc_status?: RecalcStatus;
  allow_uncached_formulas?: boolean;
  max_upload_mb?: number;
  fast_path_row_threshold?: number;
}

export interface PromoteWorkbookData {
  workbook: WorkbookEntryInfo | null;
  workbooks: WorkbookEntryInfo[];
  recalc_status: RecalcStatus;
  uncached_formulas: number;
  promoted: boolean;
}

export interface PingParams {}

export interface DuckDBStatus {
  path: string;
  attached: boolean;
  reattached: boolean;
  memory_limit: string;
  canonical_table_count: number;
  cached_query_count: number;
}

export interface PingData {
  pong: true;
  protocol_version: string;
  engine_version: string;
  worker_pid: number;
  session_dir: string;
  workbook_path: string | null;
  workbook_loaded: boolean;
  workbooks?: string[];
  duckdb: DuckDBStatus;
  registered_tools: string[];
}

// ---------------------------------------------------------------------------
// Runtime-only Payloads (TS -> Python wire frame, NEVER in LLM params)
// ---------------------------------------------------------------------------

export interface AuditTableEntry {
  workbook_id?: string;
  table_id: string;
  table_name: string;
  version: number;
  active: boolean;
  sheet: string;
  source_range: string;
  status: CanonicalTableStatus;
  verification_basis: VerificationBasis;
  row_count: number;
  gate_verdicts: GateVerdict[];
  gate_overrides: GateOverrideRecord[];
  table_traps: GateTrapItem[];
  excluded_summary_rows: SummaryRowRef[];
  excluded_hidden_rows: number[];
}

export interface AuditQueryEntry {
  query_id: string;
  sql: string;
  table_ids: string[];
  provenance_granularity: ProvenanceGranularity;
  query_traps: GateTrapItem[];
}

export interface ReconciliationMismatch {
  table_id: string;
  summary_row: number;
  level: SummaryLevel;
  column: string;
  recorded: number | null;
  recomputed: number;
  cells: string[];
}

export interface AmbiguityPointRecord {
  ambiguity_type: AmbiguityType;
  summary_with_findings: string;
  options: ClarificationOption[];
  default_option_id: string;
  selected_option_id: string | null;
  mode: "interactive" | "eval_auto";
  assumed: boolean;
}

export interface CriticFinding {
  kind: "claim_sql_mismatch" | "unexecuted_caliber" | "sample_overlap" | "derived_or_window_bias";
  severity: "low" | "medium" | "high";
  detail: string;
  /** Optional plain-language one-sentence summary of the risk for non-technical users. */
  summary?: string | null;
  /** Optional concrete recommendation explaining what the user should verify or resolve. */
  action?: string | null;
  evidence_query_id?: string | null;
}

export interface CriticVerdictRecord {
  status: "PASS" | "WARN" | "FAIL";
  attempt: number;
  findings: CriticFinding[];
}

export interface AuditLedgerSnapshot {
  session_id: string;
  generated_at: string;
  tables: AuditTableEntry[];
  queries: AuditQueryEntry[];
  gate_overrides: GateOverrideRecord[];
  reconciliation_mismatches: ReconciliationMismatch[];
  ambiguity_points: AmbiguityPointRecord[];
  critic_verdicts: CriticVerdictRecord[];
  critic_unresolved_conflict: boolean;
  unverified_by_sql: boolean;
}

export interface RuntimeContext {
  allowed_tables?: string[] | null;
  audit_ledger_snapshot?: AuditLedgerSnapshot | null;
}

export interface WorkerRequest {
  id: string | number | null;
  method: string;
  params: Record<string, unknown>;
  runtime?: RuntimeContext | null;
}

export interface WorkerResponse<TData = Record<string, unknown>> {
  id: string | number | null;
  result: ToolEnvelope<TData>;
}

// ---------------------------------------------------------------------------
// Schema registry for parity checks and tool construction
// ---------------------------------------------------------------------------

export const TOOL_CONTRACT_SCHEMAS = {
  inspect_workbook: {
    parameters: InspectWorkbookParamsSchema,
    data: InspectWorkbookDataSchema,
    outputSchema: makeToolEnvelopeOutputSchema(InspectWorkbookDataSchema),
    runtimeOnly: false,
  },
  search_workbook: {
    parameters: SearchWorkbookParamsSchema,
    data: SearchWorkbookDataSchema,
    outputSchema: makeToolEnvelopeOutputSchema(SearchWorkbookDataSchema),
    runtimeOnly: false,
  },
  peek_region: {
    parameters: PeekRegionParamsSchema,
    data: PeekRegionDataSchema,
    outputSchema: makeToolEnvelopeOutputSchema(PeekRegionDataSchema),
    runtimeOnly: false,
  },
  normalize_region: {
    parameters: NormalizeRegionParamsSchema,
    data: NormalizeRegionDataSchema,
    outputSchema: makeToolEnvelopeOutputSchema(NormalizeRegionDataSchema),
    runtimeOnly: false,
  },
  query_canonical: {
    parameters: QueryCanonicalParamsSchema,
    data: QueryCanonicalDataSchema,
    outputSchema: makeToolEnvelopeOutputSchema(QueryCanonicalDataSchema),
    runtimeOnly: false,
  },
  export_deliverable: {
    parameters: ExportDeliverableParamsSchema,
    data: ExportDeliverableDataSchema,
    outputSchema: makeToolEnvelopeOutputSchema(ExportDeliverableDataSchema),
    runtimeOnly: false,
  },
  transform_workbook: {
    parameters: TransformWorkbookParamsSchema,
    data: TransformWorkbookDataSchema,
    outputSchema: makeToolEnvelopeOutputSchema(TransformWorkbookDataSchema),
    runtimeOnly: false,
  },
  request_clarification: {
    parameters: RequestClarificationParamsSchema,
    data: RequestClarificationDataSchema,
    outputSchema: makeToolEnvelopeOutputSchema(RequestClarificationDataSchema),
    runtimeOnly: true,
  },
} as const satisfies Record<
  PrimitiveToolName,
  {
    parameters: Schema<any>;
    data: Schema<any>;
    outputSchema: Schema<any>;
    runtimeOnly: boolean;
  }
>;
