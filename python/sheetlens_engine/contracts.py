"""Frozen single-source-of-truth wire contracts for the SheetLens engine.

Everything that crosses the TS Runtime <-> Python Worker boundary is defined
here as strict Pydantic v2 models (``extra="forbid"``, ``frozen=True``). The TS
runtime mirrors these schemas (``python -m sheetlens_engine.contracts`` dumps
them as JSON Schema).

Conventions (apply to every primitive):

* All keys are ``snake_case``.
* Row / column numbers are **1-based absolute worksheet coordinates** (the same
  numbers ``peek_region`` shows in ``coord``), never offsets relative to a
  region.
* Cell references are A1 strings (``"B7"``); cross-sheet references use
  ``"Sheet!B7"``.
* Hard caps (``peek_region.max_rows <= 40``, ``search_workbook.limit <= 100``,
  ``query_canonical.preview_limit <= 25``) are **clamped** by the tool, which
  then emits a ``WARN`` item in ``gates_and_traps`` (they are not validation
  errors) so a slightly-too-large LLM argument never dead-ends the loop.

Wire framing (one JSON object per line):

* request:  ``{"id": <str|int>, "method": <str>, "params": {...}, "runtime": {...}?}``
* response: ``{"id": <same id>, "result": <ToolEnvelope>}``

``runtime`` carries runtime-only fields (``allowed_tables``,
``audit_ledger_snapshot``) injected by the TS runtime; they are **never** part
of an LLM-visible ``params`` schema.
"""

from __future__ import annotations

import json
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator

# ---------------------------------------------------------------------------
# Base & enums
# ---------------------------------------------------------------------------


class StrictModel(BaseModel):
    """Base for every contract model: frozen, no unknown keys."""

    model_config = ConfigDict(extra="forbid", frozen=True)


Status = Literal["ok", "hard_blocked", "soft_blocked", "clarification_required", "error"]
Severity = Literal["HARD_BLOCK", "SOFT_BLOCK", "CLARIFY", "WARN", "INFO"]
GateVerdictValue = Literal["PASS", "HARD_BLOCK", "SOFT_BLOCK", "CLARIFY", "WARN"]
CellDataType = Literal["string", "number", "bool", "date", "datetime", "time", "duration", "error", "empty"]
FormulaState = Literal["none", "cached", "uncached", "error", "empty_string"]
SummaryLevel = Literal["group", "total"]
VerificationBasis = Literal["reconciled", "mismatch", "no_source_checksum"]
ProvenanceGranularity = Literal["row_exact", "group_compressed", "query_scoped"]
WorkbookFormat = Literal["xlsx", "csv"]
WorkbookSourceKind = Literal["uploaded", "promoted_derived"]
RecalcStatus = Literal["recalculated_verified", "static_only_uncached", "no_formulas", "not_applicable"]
TransformRecalcStatus = Literal["recalculated_verified", "static_only_uncached", "no_formulas"]
WriteMode = Literal["copy_augment", "clean_rebuild"]
PostWriteGateStatus = Literal["PASS", "WARN", "FAIL"]
SheetState = Literal["visible", "hidden", "veryHidden"]
ColumnInferredType = Literal["integer", "float", "string", "id_code", "date", "datetime", "time", "boolean", "empty"]
AmbiguityType = Literal["metric_caliber", "unit_conflict", "reconciliation_mismatch", "hidden_rows", "scope"]
DeliverableFormat = Literal["clean_csv", "clean_xlsx", "annotated_copy", "html_report"]
CanonicalTableStatus = Literal["query_ready", "overridden", "soft_blocked"]
JsonScalar = str | int | float | bool | None

# Gate identifiers (the 5 high-ROI Verification Gates).
GATE_STRUCTURE = "G1_STRUCTURE"
GATE_SUMMARY_RECONCILIATION = "G2_SUMMARY_RECONCILIATION"
GATE_HIDDEN_FILTER = "G3_HIDDEN_FILTER"
GATE_FORMULA_FIDELITY = "G4_FORMULA_FIDELITY"
GATE_UNIT_SCALE = "G5_UNIT_SCALE"
GATE_IDS = (GATE_STRUCTURE, GATE_SUMMARY_RECONCILIATION, GATE_HIDDEN_FILTER, GATE_FORMULA_FIDELITY, GATE_UNIT_SCALE)

# Analytical Trap identifiers.
TRAP_GHOST_GROUP = "TRAP_GHOST_GROUP"
TRAP_TIME_SERIES_GAP = "TRAP_TIME_SERIES_GAP"
TRAP_INCOMPLETE_TRAILING_PERIOD = "TRAP_INCOMPLETE_TRAILING_PERIOD"
TRAP_TABLE_SKEW = "TRAP_TABLE_SKEW"
TRAP_SMALL_BASE = "TRAP_SMALL_BASE"
TRAP_TOP1_CONCENTRATION = "TRAP_TOP1_CONCENTRATION"
TRAP_WHERE_GHOST_GROUP = "TRAP_WHERE_GHOST_GROUP"

# Non-gate notices (e.g. clamped caps) use kind="notice".
NOTICE_CAP_CLAMPED = "NOTICE_CAP_CLAMPED"
GATE_POST_WRITE_XLSX = "G_POST_WRITE_XLSX"

# Hard caps.
PEEK_DEFAULT_ROWS = 25
PEEK_MAX_ROWS_CAP = 40
SEARCH_DEFAULT_LIMIT = 30
SEARCH_MAX_LIMIT = 100
QUERY_PREVIEW_CAP = 25
VIEWPORT_MAX_PAGE_ROWS = 500
QUERY_TIMEOUT_SECONDS = 15.0
ROW_EXACT_MAX_ROWS = 20


class ErrorCode:
    """Canonical ``error_code`` values (open set: tools may add namespaced codes)."""

    INVALID_JSON = "INVALID_JSON"
    INVALID_REQUEST = "INVALID_REQUEST"
    INVALID_PARAMS = "INVALID_PARAMS"
    UNKNOWN_METHOD = "UNKNOWN_METHOD"
    NOT_IMPLEMENTED = "NOT_IMPLEMENTED"
    RUNTIME_ONLY_TOOL = "RUNTIME_ONLY_TOOL"
    INTERNAL_ERROR = "INTERNAL_ERROR"
    CONTRACT_VIOLATION = "CONTRACT_VIOLATION"
    NO_WORKBOOK = "NO_WORKBOOK"
    WORKBOOK_NOT_FOUND = "WORKBOOK_NOT_FOUND"
    WORKBOOK_CORRUPT = "WORKBOOK_CORRUPT"
    UNSUPPORTED_FORMAT = "UNSUPPORTED_FORMAT"
    FILE_TOO_LARGE = "FILE_TOO_LARGE"
    SHEET_NOT_FOUND = "SHEET_NOT_FOUND"
    REGION_NOT_FOUND = "REGION_NOT_FOUND"
    INVALID_RANGE = "INVALID_RANGE"
    UNKNOWN_TABLE = "UNKNOWN_TABLE"
    TABLE_NOT_ALLOWED = "TABLE_NOT_ALLOWED"
    UNKNOWN_QUERY_ID = "UNKNOWN_QUERY_ID"
    READ_ONLY_VIOLATION = "READ_ONLY_VIOLATION"
    SQL_ERROR = "SQL_ERROR"
    QUERY_TIMEOUT = "QUERY_TIMEOUT"
    FORMULA_ERROR = "FORMULA_ERROR"
    UNCACHED_FORMULA = "UNCACHED_FORMULA"
    SANDBOX_VIOLATION = "SANDBOX_VIOLATION"
    SANDBOX_TIMEOUT = "SANDBOX_TIMEOUT"
    SANDBOX_MEMORY_LIMIT = "SANDBOX_MEMORY_LIMIT"
    SANDBOX_SCRIPT_ERROR = "SANDBOX_SCRIPT_ERROR"
    POST_WRITE_GATE_FAILED = "POST_WRITE_GATE_FAILED"
    WRITE_RETRY_CAP_EXCEEDED = "WRITE_RETRY_CAP_EXCEEDED"


# ---------------------------------------------------------------------------
# Unified response envelope
# ---------------------------------------------------------------------------


class GateTrapItem(StrictModel):
    """One Verification Gate verdict, Analytical Trap, or notice."""

    kind: Literal["gate", "trap", "notice"]
    id: str = Field(description="Gate id (G1_..G5_), trap id (TRAP_*) or notice id (NOTICE_*)")
    severity: Severity
    message: str
    cells: list[str] = Field(default_factory=list, description="Affected cells as 'Sheet!A1' refs")
    table_id: str | None = None
    details: dict[str, Any] = Field(default_factory=dict)
    overridable: bool = False
    overridden: bool = False
    override_reason: str | None = None


class LedgerRef(StrictModel):
    table_id: str | None = None
    query_id: str | None = None
    artifact_path: str | None = None


class NextAction(StrictModel):
    tool: str
    reason: str
    suggested_params: dict[str, Any] | None = None


class ToolEnvelope(StrictModel):
    """Unified ``structuredContent`` envelope returned by every tool."""

    status: Status
    error_code: str | None = None
    data: dict[str, Any] = Field(default_factory=dict)
    gates_and_traps: list[GateTrapItem] = Field(default_factory=list)
    ledger_ref: LedgerRef = Field(default_factory=LedgerRef)
    next_actions: list[NextAction] = Field(default_factory=list)

    @model_validator(mode="after")
    def _error_needs_code(self) -> "ToolEnvelope":
        if self.status == "error" and not self.error_code:
            raise ValueError("status='error' requires a non-empty error_code")
        return self


# ---------------------------------------------------------------------------
# Shared value objects
# ---------------------------------------------------------------------------


class GateOverrideRequest(StrictModel):
    gate_id: str
    reason: str = Field(min_length=5, description="Evidence-based justification; disclosed verbatim in the Audit Trailer")


class GateVerdict(StrictModel):
    gate_id: str
    verdict: GateVerdictValue
    message: str = ""
    cells: list[str] = Field(default_factory=list)
    overridden: bool = False
    override_reason: str | None = None


class GateOverrideRecord(StrictModel):
    table_id: str
    gate_id: str
    reason: str


class SummaryRowRef(StrictModel):
    row: int = Field(ge=1)
    level: SummaryLevel
    label: str | None = None


class ComplexObjects(StrictModel):
    charts: bool = False
    pivot_tables: bool = False
    vba: bool = False


class WorkbookOverviewItem(StrictModel):
    workbook_id: str
    filename: str
    format: WorkbookFormat
    sha256: str
    sheet_names: list[str] = Field(default_factory=list)
    row_counts: dict[str, int] = Field(default_factory=dict)
    col_counts: dict[str, int] = Field(default_factory=dict)
    fast_path: bool = False
    has_complex_objects: ComplexObjects = Field(default_factory=ComplexObjects)
    source_kind: WorkbookSourceKind = "uploaded"
    recalc_status: RecalcStatus | None = None


class WorkbookEntryInfo(WorkbookOverviewItem):
    path: str
    size_bytes: int = 0


# ---------------------------------------------------------------------------
# 1. inspect_workbook
# ---------------------------------------------------------------------------


class InspectWorkbookParams(StrictModel):
    workbook_id: str | None = Field(default=None, description="Target workbook_id (defaults to 'wb_01')")
    sheets: list[str] | None = None


class TableRegion(StrictModel):
    region_id: str
    range: str
    header_rows: list[int] = Field(default_factory=list)
    title_rows: list[int] = Field(default_factory=list)
    summary_rows: list[SummaryRowRef] = Field(default_factory=list)
    footnote_rows: list[int] = Field(default_factory=list)


class SheetMap(StrictModel):
    name: str
    index: int
    state: SheetState
    dimensions: str | None
    max_row: int
    max_col: int
    hidden_rows: int
    hidden_cols: int
    filtered_rows: int
    merged_ranges: int
    formula_errors: int
    uncached_formulas: int
    comments: int
    regions: list[TableRegion] = Field(default_factory=list)
    context_notes: list[str] = Field(default_factory=list)


class InspectWorkbookData(StrictModel):
    workbook_id: str = "wb_01"
    format: WorkbookFormat
    workbook_name: str
    has_complex_objects: ComplexObjects
    fast_path: bool = False
    sheets: list[SheetMap]
    workbooks: list[WorkbookOverviewItem] | None = None


# ---------------------------------------------------------------------------
# 2. search_workbook
# ---------------------------------------------------------------------------


class SearchWorkbookParams(StrictModel):
    workbook_id: str | None = Field(
        default=None,
        description="Target workbook_id (defaults to 'wb_01'; pass 'all' to search across all loaded workbooks)",
    )
    query: str = Field(min_length=1)
    mode: Literal["substring", "regex"] = "substring"
    scope: Literal["values", "formulas", "comments", "all"] = "all"
    sheets: list[str] | None = None
    limit: int = Field(default=SEARCH_DEFAULT_LIMIT, ge=1, description="Clamped to 100")


class SearchMatch(StrictModel):
    workbook_id: str = "wb_01"
    sheet: str
    cell: str
    match_in: Literal["values", "formulas", "comments"]
    value: JsonScalar
    formula: str | None = None
    comment: str | None = None
    region_id: str | None = None
    row_preview: str


class SearchWorkbookData(StrictModel):
    workbook_id: str = "wb_01"
    total_matches: int
    truncated: bool
    matches: list[SearchMatch]


# ---------------------------------------------------------------------------
# 3. peek_region
# ---------------------------------------------------------------------------


class PeekRegionParams(StrictModel):
    workbook_id: str | None = Field(default=None, description="Target workbook_id (defaults to 'wb_01')")
    sheet: str
    range: str = Field(description="A1 range, e.g. 'A1:F30'")
    max_rows: int = Field(default=PEEK_DEFAULT_ROWS, ge=1, description="Clamped to 40")
    include_hidden: bool = True


class PeekCell(StrictModel):
    coord: str
    value: JsonScalar
    data_type: CellDataType
    formula: str | None = None
    number_format: str | None = None
    merge_anchor: str | None = None
    is_hidden_row: bool = False
    is_hidden_col: bool = False
    comment: str | None = None
    hazard_tag: Literal["formula_error", "uncached_formula", "hidden", "merged"] | None = None


class PeekRow(StrictModel):
    row: int
    is_hidden: bool
    cells: list[PeekCell]


class RegionHazards(StrictModel):
    hidden_rows: int = 0
    formula_errors: int = 0
    uncached_formulas: int = 0


class PeekRegionData(StrictModel):
    workbook_id: str = "wb_01"
    sheet: str
    requested_range: str
    range: str
    rows_returned: int
    truncated: bool
    rows: list[PeekRow]
    hazards: RegionHazards


# ---------------------------------------------------------------------------
# 4. normalize_region
# ---------------------------------------------------------------------------


class UnpivotSpec(StrictModel):
    id_cols: list[str] = Field(min_length=1)
    value_cols: list[str] = Field(min_length=1)
    var_name: str
    val_name: str


TABLE_NAME_PATTERN = r"^[A-Za-z_][A-Za-z0-9_]{0,62}$"


class NormalizeRegionParams(StrictModel):
    workbook_id: str | None = Field(default=None, description="Target workbook_id (defaults to 'wb_01')")
    sheet: str
    region_id: str | None = None
    data_range: str | None = None
    table_name: str = Field(pattern=TABLE_NAME_PATTERN, description="ASCII SQL identifier; becomes the table_id")
    header_rows: list[int] | None = Field(default=None, description="Absolute 1-based sheet rows")
    transpose: bool = False
    row_header_cols: list[int] | None = Field(default=None, description="Absolute 1-based sheet columns")
    hierarchy_col: int | None = Field(default=None, ge=1, description="Absolute 1-based sheet column")
    summary_row_strategy: Literal["auto", "explicit", "none"] = "auto"
    exclude_rows: list[int] | None = Field(default=None, description="Absolute 1-based sheet rows")
    include_hidden_rows: bool = False
    unit_map: dict[str, str] | None = None
    unpivot: UnpivotSpec | None = None
    override_gates: list[GateOverrideRequest] | None = None

    @model_validator(mode="after")
    def _needs_region_or_range(self) -> "NormalizeRegionParams":
        if not self.region_id and not self.data_range:
            raise ValueError("either region_id or data_range is required")
        return self


class TukeySummary(StrictModel):
    count: int
    min: float
    q1: float
    median: float
    q3: float
    max: float
    iqr: float


class ColumnProfile(StrictModel):
    name: str
    source_column: str | None = Field(default=None, description="Excel column letter")
    header_cells: list[str] = Field(default_factory=list)
    inferred_type: ColumnInferredType
    declared_unit: str | None = None
    is_summary_column: bool = False
    null_count: int = 0
    numeric_summary: TukeySummary | None = None


class ReconciliationCheck(StrictModel):
    summary_row: int
    level: SummaryLevel
    column: str
    recorded: float | None
    recomputed: float
    delta: float | None
    ok: bool
    cells: list[str] = Field(default_factory=list)


class NormalizeRegionData(StrictModel):
    workbook_id: str = "wb_01"
    table_id: str
    table_name: str
    version: int = Field(ge=1)
    sheet: str
    source_range: str
    query_ready: bool
    row_count: int
    columns: list[ColumnProfile]
    excluded_summary_rows: list[SummaryRowRef] = Field(default_factory=list)
    excluded_hidden_rows: list[int] = Field(default_factory=list)
    excluded_rows: list[int] = Field(default_factory=list)
    verification_basis: VerificationBasis
    reconciliation_checks: list[ReconciliationCheck] = Field(default_factory=list)
    gate_verdicts: list[GateVerdict] = Field(default_factory=list)
    table_traps: list[GateTrapItem] = Field(default_factory=list)
    gate_overrides: list[GateOverrideRecord] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 5. query_canonical
# ---------------------------------------------------------------------------


class QueryCanonicalParams(StrictModel):
    sql: str = Field(min_length=1)
    preview_limit: int = Field(default=QUERY_PREVIEW_CAP, ge=1, description="Clamped to 25")


class QueryColumn(StrictModel):
    name: str
    type: str


class ProvenanceCellGroup(StrictModel):
    table_id: str
    sheet: str
    row: int
    cells: list[str]
    workbook_id: str | None = None

    @model_serializer(mode="wrap")
    def _omit_none_workbook_id(self, handler: Any) -> dict[str, Any]:
        d = handler(self)
        if d.get("workbook_id") is None:
            d.pop("workbook_id", None)
        return d


class ProvenanceRowRange(StrictModel):
    table_id: str
    sheet: str
    group_key: dict[str, JsonScalar] = Field(default_factory=dict)
    row_ranges: list[tuple[int, int]]
    workbook_id: str | None = None

    @model_serializer(mode="wrap")
    def _omit_none_workbook_id(self, handler: Any) -> dict[str, Any]:
        d = handler(self)
        if d.get("workbook_id") is None:
            d.pop("workbook_id", None)
        return d


class ProvenanceSummaryRow(StrictModel):
    table_id: str
    sheet: str
    row: int
    level: SummaryLevel
    workbook_id: str | None = None

    @model_serializer(mode="wrap")
    def _omit_none_workbook_id(self, handler: Any) -> dict[str, Any]:
        d = handler(self)
        if d.get("workbook_id") is None:
            d.pop("workbook_id", None)
        return d


class Provenance(StrictModel):
    granularity: ProvenanceGranularity
    tables: list[str]
    workbooks: dict[str, str] = Field(default_factory=dict)
    exact_cells: list[ProvenanceCellGroup] | None = None
    group_ranges: list[ProvenanceRowRange] | None = None
    excluded_summary_rows: list[ProvenanceSummaryRow] = Field(default_factory=list)
    sample_cells: list[str] = Field(default_factory=list)


class QueryCanonicalData(StrictModel):
    query_id: str
    columns: list[QueryColumn]
    total_rows: int
    preview_rows: list[dict[str, JsonScalar]]
    truncated: bool
    provenance: Provenance
    query_traps: list[GateTrapItem] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 6. export_deliverable
# ---------------------------------------------------------------------------


class Annotation(StrictModel):
    sheet: str
    cell: str
    message: str
    severity: Literal["info", "warn", "error"] = "warn"


class KpiCard(StrictModel):
    label: str
    query_id: str
    row: int = Field(default=0, ge=0)
    column: str
    format: str | None = None


class ReportTable(StrictModel):
    title: str
    query_id: str
    max_rows: int | None = Field(default=None, ge=1)


class ReportChart(StrictModel):
    type: Literal["bar", "line"]
    title: str
    query_id: str
    x_col: str
    y_col: str
    incomplete_last_period: bool = False


class ReportSection(StrictModel):
    heading: str
    body_template: str
    tables: list[ReportTable] | None = None
    charts: list[ReportChart] | None = None


class ReportSpec(StrictModel):
    title: str
    subtitle: str | None = None
    executive_summary_template: str
    kpi_cards: list[KpiCard] = Field(default_factory=list)
    sections: list[ReportSection] = Field(default_factory=list)


class ExportDeliverableParams(StrictModel):
    format: DeliverableFormat
    output_name: str | None = None
    table_ids: list[str] | None = None
    annotations: list[Annotation] | None = None
    report_spec: ReportSpec | None = None

    @model_validator(mode="after")
    def _report_needs_spec(self) -> "ExportDeliverableParams":
        if self.format == "html_report" and self.report_spec is None:
            raise ValueError("format='html_report' requires report_spec")
        return self


class ExportDeliverableData(StrictModel):
    format: DeliverableFormat
    artifact_path: str
    artifacts: list[str] = Field(default_factory=list)
    table_ids: list[str] = Field(default_factory=list)
    degraded_reason: str | None = None
    source_unmodified: bool = True
    annotations_applied: int = 0


# ---------------------------------------------------------------------------
# 6b. transform_workbook (isolated-subprocess guarded Excel writer)
# ---------------------------------------------------------------------------


class TransformExpectedCheck(StrictModel):
    name: str = Field(min_length=1)
    sheet: str = Field(min_length=1)
    cell: str = Field(min_length=1, description="A1 cell coordinate in the Derived Workbook")
    expected_value: float | int | str | None = None
    sql: str | None = Field(
        default=None,
        description="Optional read-only DuckDB SQL returning a single scalar checksum to compare against sheet!cell",
    )
    tolerance: float = Field(default=1e-2, ge=0.0)

    @model_validator(mode="after")
    def _value_or_sql(self) -> "TransformExpectedCheck":
        if self.expected_value is None and not (self.sql and self.sql.strip()):
            raise ValueError("TransformExpectedCheck requires either expected_value or sql")
        return self


class TransformWorkbookParams(StrictModel):
    output_filename: str = Field(min_length=1, description="Target .xlsx filename under session deliverables/")
    write_mode: WriteMode = Field(
        default="clean_rebuild",
        description="'copy_augment' copies base_workbook_id when has_complex_objects is all false; 'clean_rebuild' builds a fresh workbook",
    )
    base_workbook_id: str | None = Field(
        default=None,
        description="Optional source workbook_id to copy when write_mode='copy_augment' (defaults to wb_01)",
    )
    python_script: str = Field(
        min_length=1,
        description="Python transformation script executed inside an isolated short-lived child subprocess",
    )
    source_workbook_ids: list[str] | None = Field(
        default=None,
        description="Optional workbook_ids exposed read-only to the script (defaults to loaded workspace workbooks)",
    )
    source_table_ids: list[str] | None = Field(
        default=None,
        description="Optional Canonical Table IDs exported to read-only Parquet staging files (defaults to all allowed tables)",
    )
    expected_checks: list[TransformExpectedCheck] | None = Field(
        default=None,
        description="Optional DuckDB checksum or literal cell assertions verified by Post-Write Gate",
    )
    description: str = Field(min_length=1, description="Concise business description of the Derived Workbook")


class PostWriteCheckItem(StrictModel):
    check_id: str
    status: PostWriteGateStatus
    message: str
    sheet: str | None = None
    cells: list[str] = Field(default_factory=list)
    details: dict[str, Any] = Field(default_factory=dict)


class PostWriteGateResult(StrictModel):
    status: PostWriteGateStatus
    checks: list[PostWriteCheckItem] = Field(default_factory=list)
    failures: list[PostWriteCheckItem] = Field(default_factory=list)
    warnings: list[PostWriteCheckItem] = Field(default_factory=list)
    formula_cells_count: int = 0
    formula_errors_count: int = 0
    recalc_engine: Literal["libreoffice", "none"] = "none"


class SourceCellCoord(StrictModel):
    workbook_id: str = "wb_01"
    sheet: str
    row: int = Field(ge=1)
    cell: str | None = None


class ReconciliationSideOnlySample(StrictModel):
    key: str
    amount: float
    row_count: int = Field(ge=1)
    coords: list[SourceCellCoord] = Field(default_factory=list)


class ReconciliationSideOnlyBucket(StrictModel):
    count: int = 0
    row_count: int = 0
    total_amount: float = 0.0
    truncated: bool = False
    samples: list[ReconciliationSideOnlySample] = Field(default_factory=list)


class ReconciliationValueDeltaSample(StrictModel):
    key: str
    left_amount: float
    right_amount: float
    delta: float
    left_row_count: int = Field(default=1, ge=1)
    right_row_count: int = Field(default=1, ge=1)
    left_coords: list[SourceCellCoord] = Field(default_factory=list)
    right_coords: list[SourceCellCoord] = Field(default_factory=list)


class ReconciliationValueDeltaBucket(StrictModel):
    count: int = 0
    net_delta: float = 0.0
    abs_delta: float = 0.0
    left_amount: float = 0.0
    right_amount: float = 0.0
    truncated: bool = False
    samples: list[ReconciliationValueDeltaSample] = Field(default_factory=list)


CollisionType = Literal["format_mismatch", "duplicate_key", "normalized_multi_key"]


class ReconciliationKeyCollisionSample(StrictModel):
    normalized_key: str
    collision_type: CollisionType
    left_keys: list[str] = Field(default_factory=list)
    right_keys: list[str] = Field(default_factory=list)
    left_amount: float
    right_amount: float
    delta: float
    left_coords: list[SourceCellCoord] = Field(default_factory=list)
    right_coords: list[SourceCellCoord] = Field(default_factory=list)


class ReconciliationKeyCollisionBucket(StrictModel):
    count: int = 0
    net_delta: float = 0.0
    abs_delta: float = 0.0
    left_amount: float = 0.0
    right_amount: float = 0.0
    truncated: bool = False
    samples: list[ReconciliationKeyCollisionSample] = Field(default_factory=list)


class ReconciliationBridge(StrictModel):
    left_total: float
    right_total: float
    raw_difference: float
    explained_difference: float
    residual: float
    closed: bool


class ReconciliationSummaryData(StrictModel):
    left_table: str
    right_table: str
    left_key: str
    right_key: str
    left_value: str
    right_value: str
    tolerance: float = 1e-2
    left_row_count: int = 0
    right_row_count: int = 0
    left_distinct_keys: int = 0
    right_distinct_keys: int = 0
    left_total: float = 0.0
    right_total: float = 0.0
    raw_difference: float = 0.0
    matched_exact_count: int = 0
    matched_exact_amount: float = 0.0
    pre_aggregated_keys_count: int = 0
    left_only: ReconciliationSideOnlyBucket = Field(default_factory=ReconciliationSideOnlyBucket)
    right_only: ReconciliationSideOnlyBucket = Field(default_factory=ReconciliationSideOnlyBucket)
    value_delta: ReconciliationValueDeltaBucket = Field(default_factory=ReconciliationValueDeltaBucket)
    suspected_key_collision: ReconciliationKeyCollisionBucket = Field(
        default_factory=ReconciliationKeyCollisionBucket
    )
    bridge: ReconciliationBridge
    summary: str = ""


class ReconcileTablesParams(StrictModel):
    left_table: str = Field(min_length=1)
    right_table: str = Field(min_length=1)
    left_key: str = Field(min_length=1)
    right_key: str = Field(min_length=1)
    left_value: str = Field(min_length=1)
    right_value: str = Field(min_length=1)
    tolerance: float = Field(default=1e-2, ge=0.0)
    max_samples: int = Field(default=25, ge=1, le=200)


class SheetDimensionDelta(StrictModel):
    before: int = 0
    after: int = 0
    delta: int = 0


class FormulaTemplateGroup(StrictModel):
    pattern: str
    label: str
    count: int = Field(ge=1)
    template: str | None = None
    sample_formula: str | None = None
    sample_cells: list[str] = Field(default_factory=list)


class ChangedCellSample(StrictModel):
    sheet: str
    cell: str
    change_type: Literal["added", "modified", "removed"]
    before: JsonScalar = None
    after: JsonScalar = None
    formula: str | None = None


class CaliberComparison(StrictModel):
    label: str
    source_value: float | None = None
    derived_value: float | None = None
    delta: float | None = None
    matched: bool
    source_ref: str | None = None
    derived_ref: str | None = None
    tolerance: float = 1e-2


class WorkbookDiffStub(StrictModel):
    status: Literal["stub", "computed"] = "stub"
    base_workbook_id: str | None = None
    source_workbook_ids: list[str] = Field(default_factory=list)
    sheets_added: list[str] = Field(default_factory=list)
    sheets_removed: list[str] = Field(default_factory=list)
    sheets_retained: list[str] = Field(default_factory=list)
    added_sheets: list[str] = Field(default_factory=list)
    removed_sheets: list[str] = Field(default_factory=list)
    modified_sheets: list[str] = Field(default_factory=list)
    output_sheet_rows: dict[str, int] = Field(default_factory=dict)
    row_deltas: dict[str, SheetDimensionDelta] = Field(default_factory=dict)
    col_deltas: dict[str, SheetDimensionDelta] = Field(default_factory=dict)
    formula_cells_count: int = 0
    formula_template_groups: list[FormulaTemplateGroup] = Field(default_factory=list)
    changed_cell_samples: list[ChangedCellSample] = Field(default_factory=list)
    changed_cells_total: int = 0
    changed_cells_truncated: bool = False
    caliber_comparisons: list[CaliberComparison] = Field(default_factory=list)
    reconciliation_summary: ReconciliationSummaryData | None = None
    summary: str = ""


WorkbookDiffData = WorkbookDiffStub


class WorkbookDiffParams(StrictModel):
    filename: str = Field(min_length=1, description="Deliverable .xlsx filename inside session deliverables/")
    base_workbook_id: str | None = None
    source_workbook_ids: list[str] | None = None
    recompute: bool = False
    max_cell_samples: int = Field(default=50, ge=1, le=200)
    reconciliation: ReconcileTablesParams | None = None


class TransformWorkbookData(StrictModel):
    deliverable_path: str | None = None
    artifact_path: str | None = None
    filename: str
    description: str
    write_mode_requested: WriteMode
    write_mode_applied: WriteMode
    base_workbook_id: str | None = None
    source_workbook_ids: list[str] = Field(default_factory=list)
    exported_tables: list[str] = Field(default_factory=list)
    post_write_gate: PostWriteGateResult
    recalc_status: TransformRecalcStatus
    workbook_diff: WorkbookDiffStub
    complex_object_disclosure: str | None = None
    source_unmodified: bool = True
    stdout: str = ""
    stderr: str = ""


# ---------------------------------------------------------------------------
# 7. request_clarification (executed by TS ClarificationHandler, never Python)
# ---------------------------------------------------------------------------


class ClarificationOption(StrictModel):
    id: str = Field(min_length=1)
    label: str
    impact: str


class RequestClarificationParams(StrictModel):
    ambiguity_type: AmbiguityType
    summary_with_findings: str = Field(min_length=1)
    options: list[ClarificationOption] = Field(min_length=2)
    default_option_id: str

    @model_validator(mode="after")
    def _default_must_exist(self) -> "RequestClarificationParams":
        ids = [o.id for o in self.options]
        if len(set(ids)) != len(ids):
            raise ValueError("option ids must be unique")
        if self.default_option_id not in ids:
            raise ValueError("default_option_id must match one of options[].id")
        return self


class RequestClarificationData(StrictModel):
    mode: Literal["interactive", "eval_auto"]
    ambiguity_type: AmbiguityType
    selected_option_id: str
    assumed: bool
    free_text: str | None = None


# ---------------------------------------------------------------------------
# Internal (non-LLM) RPCs
# ---------------------------------------------------------------------------


class ViewportSliceParams(StrictModel):
    workbook_id: str | None = Field(default=None, description="Target workbook_id (defaults to 'wb_01')")
    sheet: str
    start_row: int = Field(ge=1)
    end_row: int = Field(ge=1, description=f"Inclusive; page clamped to {VIEWPORT_MAX_PAGE_ROWS} rows")

    @model_validator(mode="after")
    def _ordered(self) -> "ViewportSliceParams":
        if self.end_row < self.start_row:
            raise ValueError("end_row must be >= start_row")
        return self


class ViewportCell(StrictModel):
    col: int
    coord: str
    value: JsonScalar
    data_type: CellDataType


class ViewportRow(StrictModel):
    row: int
    is_hidden: bool
    summary_tag: SummaryLevel | None = None
    cells: list[ViewportCell]


class ViewportSliceData(StrictModel):
    workbook_id: str = "wb_01"
    sheet: str
    start_row: int
    end_row: int
    total_rows: int
    has_more: bool
    rows: list[ViewportRow]


class DeliverableGridParams(StrictModel):
    filename: str = Field(min_length=1)
    sheet: str | None = None
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=100, ge=1)


class DeliverableGridCell(StrictModel):
    col: int
    coord: str
    formula: str | None = None
    cached_value: JsonScalar = None
    display_value: str = ""
    is_formula: bool = False
    number_format: str = "General"
    recalc_status: RecalcStatus = "not_applicable"


class DeliverableGridRow(StrictModel):
    row: int
    cells: list[DeliverableGridCell]


class DeliverableGridData(StrictModel):
    filename: str
    sheets: list[str]
    active_sheet: str
    offset: int
    limit: int
    total_rows: int
    has_more: bool
    recalc_status: RecalcStatus
    rows: list[DeliverableGridRow]


class AddWorkbookParams(StrictModel):
    path: str = Field(min_length=1)
    workbook_id: str | None = None
    filename: str | None = None
    max_upload_mb: float | None = Field(default=None, gt=0)
    fast_path_row_threshold: int | None = Field(default=None, ge=1)


class AddWorkbookData(StrictModel):
    workbook: WorkbookEntryInfo
    workbooks: list[WorkbookEntryInfo] = Field(default_factory=list)


class RemoveWorkbookParams(StrictModel):
    workbook_id: str = Field(min_length=1)


class RemoveWorkbookData(StrictModel):
    removed_workbook_id: str
    workbooks: list[WorkbookEntryInfo] = Field(default_factory=list)


class ListWorkbooksParams(StrictModel):
    pass


class ListWorkbooksData(StrictModel):
    workbooks: list[WorkbookEntryInfo] = Field(default_factory=list)


class PromoteWorkbookParams(StrictModel):
    artifact_path: str = Field(min_length=1)
    filename: str | None = None
    recalc_status: RecalcStatus | None = None
    allow_uncached_formulas: bool = False
    max_upload_mb: float | None = Field(default=None, gt=0)
    fast_path_row_threshold: int | None = Field(default=None, ge=1)


class PromoteWorkbookData(StrictModel):
    workbook: WorkbookEntryInfo | None = None
    workbooks: list[WorkbookEntryInfo] = Field(default_factory=list)
    recalc_status: RecalcStatus
    uncached_formulas: int = 0
    promoted: bool = True


class PingParams(StrictModel):
    pass


class DuckDBStatus(StrictModel):
    path: str
    attached: bool
    reattached: bool = Field(description="True when an existing session.duckdb file was re-opened (worker restart)")
    memory_limit: str
    canonical_table_count: int
    cached_query_count: int


class PingData(StrictModel):
    pong: Literal[True] = True
    protocol_version: str
    engine_version: str
    worker_pid: int
    session_dir: str
    workbook_path: str | None
    workbook_loaded: bool
    workbooks: list[str] = Field(default_factory=list)
    duckdb: DuckDBStatus
    registered_tools: list[str]


# ---------------------------------------------------------------------------
# Runtime-only payloads (TS -> Python, never in LLM params)
# ---------------------------------------------------------------------------


class AuditTableEntry(StrictModel):
    workbook_id: str = "wb_01"
    table_id: str
    table_name: str
    version: int = 1
    active: bool = True
    sheet: str
    source_range: str
    status: CanonicalTableStatus
    verification_basis: VerificationBasis
    row_count: int = 0
    gate_verdicts: list[GateVerdict] = Field(default_factory=list)
    gate_overrides: list[GateOverrideRecord] = Field(default_factory=list)
    table_traps: list[GateTrapItem] = Field(default_factory=list)
    excluded_summary_rows: list[SummaryRowRef] = Field(default_factory=list)
    excluded_hidden_rows: list[int] = Field(default_factory=list)


class AuditQueryEntry(StrictModel):
    query_id: str
    sql: str
    table_ids: list[str]
    provenance_granularity: ProvenanceGranularity
    query_traps: list[GateTrapItem] = Field(default_factory=list)


class ReconciliationMismatch(StrictModel):
    table_id: str
    summary_row: int
    level: SummaryLevel
    column: str
    recorded: float | None
    recomputed: float
    cells: list[str] = Field(default_factory=list)


class AmbiguityPointRecord(StrictModel):
    ambiguity_type: AmbiguityType
    summary_with_findings: str
    options: list[ClarificationOption] = Field(default_factory=list)
    default_option_id: str
    selected_option_id: str | None = None
    mode: Literal["interactive", "eval_auto"]
    assumed: bool = False


class CriticFinding(StrictModel):
    kind: Literal["claim_sql_mismatch", "unexecuted_caliber", "sample_overlap", "derived_or_window_bias"]
    severity: Literal["low", "medium", "high"]
    detail: str
    summary: str | None = None
    action: str | None = None
    evidence_query_id: str | None = None


class CriticVerdictRecord(StrictModel):
    status: Literal["PASS", "WARN", "FAIL"]
    attempt: int = Field(default=1, ge=1)
    findings: list[CriticFinding] = Field(default_factory=list)


class AuditLedgerSnapshot(StrictModel):
    """Mechanical audit state injected by the TS runtime (``SessionLedger``)."""

    session_id: str
    generated_at: str
    tables: list[AuditTableEntry] = Field(default_factory=list)
    queries: list[AuditQueryEntry] = Field(default_factory=list)
    gate_overrides: list[GateOverrideRecord] = Field(default_factory=list)
    reconciliation_mismatches: list[ReconciliationMismatch] = Field(default_factory=list)
    ambiguity_points: list[AmbiguityPointRecord] = Field(default_factory=list)
    critic_verdicts: list[CriticVerdictRecord] = Field(default_factory=list)
    critic_unresolved_conflict: bool = False
    unverified_by_sql: bool = False


class RuntimeContext(StrictModel):
    """Runtime-injected request fields, hidden from LLM tool parameters."""

    allowed_tables: list[str] | None = None
    audit_ledger_snapshot: AuditLedgerSnapshot | None = None


class WorkerRequest(StrictModel):
    id: str | int | None = None
    method: str = Field(min_length=1)
    params: dict[str, Any] = Field(default_factory=dict)
    runtime: RuntimeContext | None = None


# ---------------------------------------------------------------------------
# Tool catalogue
# ---------------------------------------------------------------------------

PRIMITIVE_TOOLS: tuple[str, ...] = (
    "inspect_workbook",
    "search_workbook",
    "peek_region",
    "normalize_region",
    "query_canonical",
    "export_deliverable",
    "transform_workbook",
    "request_clarification",
)
INTERNAL_RPCS: tuple[str, ...] = ("_viewport_slice", "_ping")
#: Primitives executed by the TS runtime itself; the Python worker refuses them.
RUNTIME_ONLY_TOOLS: frozenset[str] = frozenset({"request_clarification"})

REQUEST_MODELS: dict[str, type[StrictModel]] = {
    "inspect_workbook": InspectWorkbookParams,
    "search_workbook": SearchWorkbookParams,
    "peek_region": PeekRegionParams,
    "normalize_region": NormalizeRegionParams,
    "query_canonical": QueryCanonicalParams,
    "export_deliverable": ExportDeliverableParams,
    "transform_workbook": TransformWorkbookParams,
    "request_clarification": RequestClarificationParams,
    "_viewport_slice": ViewportSliceParams,
    "_ping": PingParams,
}

#: ``data`` model validated by the dispatcher whenever a tool returns status="ok".
RESPONSE_DATA_MODELS: dict[str, type[StrictModel]] = {
    "inspect_workbook": InspectWorkbookData,
    "search_workbook": SearchWorkbookData,
    "peek_region": PeekRegionData,
    "normalize_region": NormalizeRegionData,
    "query_canonical": QueryCanonicalData,
    "export_deliverable": ExportDeliverableData,
    "transform_workbook": TransformWorkbookData,
    "request_clarification": RequestClarificationData,
    "_viewport_slice": ViewportSliceData,
    "_ping": PingData,
}


def tool_json_schemas() -> dict[str, Any]:
    """JSON Schemas for TS mirroring: envelope, runtime payloads, and per-tool params/data."""
    return {
        "protocol": {
            "request": WorkerRequest.model_json_schema(),
            "envelope": ToolEnvelope.model_json_schema(),
            "runtime": RuntimeContext.model_json_schema(),
            "audit_ledger_snapshot": AuditLedgerSnapshot.model_json_schema(),
        },
        "tools": {
            name: {
                "internal": name in INTERNAL_RPCS,
                "runtime_only": name in RUNTIME_ONLY_TOOLS,
                "parameters": REQUEST_MODELS[name].model_json_schema(),
                "data": RESPONSE_DATA_MODELS[name].model_json_schema(),
            }
            for name in (*PRIMITIVE_TOOLS, *INTERNAL_RPCS)
        },
    }


if __name__ == "__main__":  # pragma: no cover - CLI convenience
    print(json.dumps(tool_json_schemas(), ensure_ascii=False, indent=2))
