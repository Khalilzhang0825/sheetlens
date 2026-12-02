import {
  clearAllByokKeys,
  DEFAULT_BYOK_SETTINGS,
  loadStoredSettings,
  saveStoredSettings,
  type ByokProvider,
  type ByokSettings,
} from "./settings-store";

export type { ByokProvider, ByokSettings };
export { DEFAULT_BYOK_SETTINGS };

export function loadByokSettings(): ByokSettings {
  return loadStoredSettings();
}

export function saveByokSettings(settings: ByokSettings): void {
  saveStoredSettings(settings);
}

export function clearByokSecrets(): ByokSettings {
  return clearAllByokKeys();
}

export interface HealthResponse {
  status: string;
  libreoffice: { available: boolean; path: string | null; tier: string };
  cjkFonts: { available: boolean; fonts: string[] };
  playwright: { available: boolean };
  tiers: {
    formulaRecalc: string;
    cjkFontFidelity: string;
    visualSelfCheck: string;
  };
  authRequired: boolean;
  allowPrivateBaseUrl: boolean;
  maxUploadMb: number;
  webUi: string;
}

export interface WorkbookEntry {
  workbook_id: string;
  filename: string;
  sheet_names: string[];
  fast_path?: boolean;
  has_complex_objects?: { charts?: boolean; pivot_tables?: boolean; vba?: boolean } | boolean;
  recalc_status?: string;
}

export interface DeliverableEntry {
  format: string;
  filename: string;
  url: string;
  downloadUrl: string;
  previewUrl: string;
  degradedReason?: string | null;
  tableIds?: string[];
  companionFiles?: string[];
}

export interface SessionSummary {
  sessionId: string;
  title: string;
  workbookName: string;
  status: string;
  updatedAt: string;
  turnCount: number;
}

export interface ClarificationOption {
  id: string;
  label: string;
  impact: string;
}

export interface PendingClarification {
  toolCallId: string;
  ambiguity_type: string;
  summary_with_findings: string;
  options: ClarificationOption[];
  default_option_id: string;
}

export interface ReportVersionRecord {
  version: number;
  filename: string;
  timestamp: string;
  prompt: string;
  revisionOf: number | null;
  gateVerdict: "PASS" | "FAIL";
  title: string;
  queryIds: string[];
  modelId?: string;
}

export interface ReferenceStyleSummary {
  distilled: true;
  source_kind: "html" | "text" | "screenshot_description";
  label?: string;
  original_bytes: number;
  distilled_chars: number;
  external_assets_stripped: number;
  palette: {
    background: string;
    surface: string;
    primary_ink: string;
    accent: string;
    alert: string;
    muted: string;
    detected_colors: string[];
  };
  typography: {
    font_family_hint: string;
    heading_style: string;
    numeric_style: string;
    density: string;
  };
  layout_rhythm: {
    structure: string;
    spacing_density: string;
    max_width_hint: string;
    section_cadence: string;
  };
  card_table_style: {
    card_surface: string;
    border_radius_hint: string;
    shadow_hint: string;
    table_borders: string;
  };
  tone: {
    voice: string;
    formality: string;
    headline_style: string;
  };
}

export interface CriticFinding {
  kind: string;
  severity: "low" | "medium" | "high";
  detail: string;
  summary?: string | null;
  action?: string | null;
  evidence_query_id?: string | null;
}

export interface CriticVerdictRecord {
  status: "PASS" | "WARN" | "FAIL";
  attempt: number;
  findings: CriticFinding[];
}

export interface LedgerTableView {
  workbook_id?: string;
  table_id: string;
  sheet: string;
  source_range: string;
  status: string;
  verification_basis?: string;
  row_count: number;
  excluded_summary_rows?: Array<{ row: number; level: string }>;
  excluded_hidden_rows?: number[];
  gate_verdicts?: Array<{ gate_id: string; verdict: string; message: string; cells?: string[] }>;
  gate_overrides?: Array<{ gate_id: string; reason: string; sheet?: string }>;
  table_traps?: Array<{ id: string; severity: string; message: string; cells?: string[] }>;
}

export interface LedgerQueryView {
  query_id: string;
  sql: string;
  table_ids: string[];
  total_rows: number;
  provenance?: unknown;
  query_traps?: Array<{ id: string; severity: string; message: string }>;
}

export interface AuditTrailerView {
  reconciliation_mismatches?: Array<{
    table_id: string;
    summary_row: number;
    level: string;
    column: string;
    recorded: number | null;
    recomputed: number;
    cells?: string[];
  }>;
  gate_overrides?: Array<{ gate_id: string; reason: string; table_id?: string }>;
  traps?: Array<{ id: string; severity: string; message: string }>;
  excluded_hidden_rows_total?: number;
  critic_verdicts?: CriticVerdictRecord[];
}

export interface TableRecipeView {
  version: string;
  name: string;
  description?: string;
  created_at: string;
  source_schemas: Array<{
    workbook_id: string;
    filename: string;
    sheet_names: string[];
    sheets: Array<{ sheet: string; columns: string[] }>;
  }>;
  confirmed_calibers: Array<{
    ambiguity_type: string;
    summary_with_findings: string;
    selected_option_id: string | null;
    selected_label?: string;
    assumed: boolean;
  }>;
  structural_overrides: Array<{
    workbook_id: string;
    table_name: string;
    sheet: string;
  }>;
  column_mappings: Array<{
    workbook_id: string;
    table_name: string;
    sheet: string;
    columns: Array<{ canonical_name: string; source_column?: string | null }>;
  }>;
  gate_policies: Array<{
    table_id: string;
    gate_id: string;
    action: string;
    reason: string;
  }>;
  playbooks: string[];
  reportDesignPlan?: {
    palette: string;
    typography: string;
    layout_rhythm: string;
    chart_grammar: string;
    tone_and_style: string;
  };
}

export interface RecipeSchemaDriftView {
  has_drift: boolean;
  severity: "none" | "warn" | "breaking";
  missing_sheets: Array<{ workbook_id: string; sheet: string }>;
  added_columns: Array<{ workbook_id: string; sheet: string; column: string }>;
  removed_columns: Array<{ workbook_id: string; sheet: string; column: string }>;
  suspected_renamed_columns: Array<{
    workbook_id: string;
    sheet: string;
    from: string;
    to: string;
    similarity: number;
  }>;
  items: Array<{
    kind: string;
    severity: "warn" | "breaking";
    workbook_id: string;
    sheet?: string;
    expected?: string;
    actual?: string;
    similarity?: number;
    message: string;
  }>;
  summary: string;
}

export interface SessionSnapshot {
  sessionId: string;
  title: string;
  status: string;
  workbookName: string;
  workbooks?: WorkbookEntry[];
  activeModelId?: string;
  sheets: string[];
  answerText: string;
  deliverables: DeliverableEntry[];
  reportVersions?: ReportVersionRecord[];
  activeReportVersion?: number | null;
  referenceStyle?: ReferenceStyleSummary | null;
  activeRecipe?: TableRecipeView | null;
  recipeDrift?: RecipeSchemaDriftView | null;
  pendingClarification: PendingClarification | null;
  auditTrailer?: AuditTrailerView | null;
  ledger?: {
    queries?: Record<string, LedgerQueryView>;
    tables?: Record<string, LedgerTableView>;
    criticVerdicts?: CriticVerdictRecord[];
    criticUnresolvedConflict?: boolean;
  };
  error: string | null;
}

export interface ViewportCell {
  col: number;
  coord: string;
  value: string | number | boolean | null;
  data_type: string;
}

export interface ViewportRow {
  row: number;
  is_hidden: boolean;
  summary_tag: "group" | "total" | null;
  cells: ViewportCell[];
}

export interface ViewportSliceResponse {
  workbook_id: string;
  sheet: string;
  start_row: number;
  end_row: number;
  total_rows: number;
  has_more: boolean;
  rows: ViewportRow[];
}

export interface QueryProvenanceResponse {
  query_id: string;
  sql: string;
  table_ids: string[];
  total_rows: number;
  workbook_id: string;
  sheet: string;
  granularity: string;
  participating_rows: number[];
  highlight_cells: string[];
  excluded_summary_rows: Array<{ workbook_id?: string; sheet?: string; row: number; level: string }>;
  excluded_hidden_rows: number[];
  anomaly_cells: string[];
  query_traps: Array<{ id: string; severity: string; message: string }>;
}

export interface DeliverableGridCell {
  col: number;
  coord: string;
  formula: string | null;
  cached_value: string | number | boolean | null;
  display_value: string;
  is_formula: boolean;
  number_format: string;
  recalc_status: string;
}

export interface DeliverableGridRow {
  row: number;
  cells: DeliverableGridCell[];
}

export interface DeliverableGridResponse {
  filename: string;
  sheets: string[];
  active_sheet: string;
  offset: number;
  limit: number;
  total_rows: number;
  has_more: boolean;
  recalc_status: string;
  rows: DeliverableGridRow[];
}

export interface SourceCellCoord {
  workbook_id: string;
  sheet: string;
  row: number;
  cell?: string | null;
}

export interface ReconciliationSummaryView {
  left_table: string;
  right_table: string;
  left_key: string;
  right_key: string;
  left_value: string;
  right_value: string;
  left_total: number;
  right_total: number;
  raw_difference: number;
  matched_exact_count: number;
  left_only: {
    count: number;
    row_count?: number;
    total_amount: number;
    truncated: boolean;
    samples: Array<{ key: string; amount: number; row_count?: number; coords?: SourceCellCoord[] }>;
  };
  right_only: {
    count: number;
    row_count?: number;
    total_amount: number;
    truncated: boolean;
    samples: Array<{ key: string; amount: number; row_count?: number; coords?: SourceCellCoord[] }>;
  };
  value_delta: {
    count: number;
    net_delta: number;
    abs_delta: number;
    truncated: boolean;
    samples: Array<{
      key: string;
      left_amount: number;
      right_amount: number;
      delta: number;
      left_coords?: SourceCellCoord[];
      right_coords?: SourceCellCoord[];
    }>;
  };
  suspected_key_collision: {
    count: number;
    net_delta: number;
    abs_delta: number;
    truncated: boolean;
    samples: Array<{
      normalized_key: string;
      collision_type: string;
      left_keys: string[];
      right_keys: string[];
      left_amount: number;
      right_amount: number;
      delta: number;
      left_coords?: SourceCellCoord[];
      right_coords?: SourceCellCoord[];
    }>;
  };
  bridge: {
    left_total: number;
    right_total: number;
    raw_difference: number;
    explained_difference: number;
    residual: number;
    closed: boolean;
  };
  summary?: string;
}

export interface WorkbookDiffView {
  status?: string;
  base_workbook_id?: string | null;
  source_workbook_ids?: string[];
  added_sheets?: string[];
  removed_sheets?: string[];
  modified_sheets?: string[];
  row_deltas?: Record<string, { before: number; after: number; delta: number }>;
  col_deltas?: Record<string, { before: number; after: number; delta: number }>;
  formula_cells_count?: number;
  formula_template_groups?: Array<{
    pattern: string;
    label: string;
    count: number;
    sample_formula?: string | null;
    sample_cells?: string[];
  }>;
  changed_cell_samples?: Array<{
    sheet: string;
    cell: string;
    change_type: "added" | "modified" | "removed";
    before?: unknown;
    after?: unknown;
    formula?: string | null;
  }>;
  changed_cells_total?: number;
  caliber_comparisons?: Array<{
    label: string;
    source_value?: number | null;
    derived_value?: number | null;
    delta?: number | null;
    matched: boolean;
  }>;
  reconciliation_summary?: ReconciliationSummaryView | null;
  summary?: string;
}

export interface DeliverableDiffResponse {
  filename: string;
  diff: WorkbookDiffView;
  reconciliation_summary: ReconciliationSummaryView | null;
}

export interface SseFrame {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

const CLIENT_ID_STORAGE_KEY = "sheetlens_v2_client_id";
let fallbackClientId: string | null = null;

export function getBrowserClientId(): string {
  try {
    const existing =
      globalThis.localStorage?.getItem(CLIENT_ID_STORAGE_KEY) ||
      globalThis.sessionStorage?.getItem(CLIENT_ID_STORAGE_KEY);
    if (existing && /^[A-Za-z0-9_-]{8,80}$/.test(existing)) {
      return existing;
    }
    const generated =
      typeof globalThis.crypto?.randomUUID === "function"
        ? `slc_${globalThis.crypto.randomUUID().replace(/-/g, "")}`
        : `slc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    try {
      globalThis.localStorage?.setItem(CLIENT_ID_STORAGE_KEY, generated);
    } catch (storageErr) {
      console.warn("[SheetLens UI] localStorage unavailable for client ID, using sessionStorage:", storageErr);
      globalThis.sessionStorage?.setItem(CLIENT_ID_STORAGE_KEY, generated);
    }
    return generated;
  } catch (err) {
    console.warn("[SheetLens UI] Browser storage unavailable for client ID, using memory fallback:", err);
    if (!fallbackClientId) {
      fallbackClientId = `slc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    }
    return fallbackClientId;
  }
}

export function withClientIdParam(url: string): string {
  const cid = getBrowserClientId();
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}client_id=${encodeURIComponent(cid)}`;
}

function authHeaders(accessToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "X-SheetLens-Client-Id": getBrowserClientId(),
  };
  const token = accessToken?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function extractHttpErrorMessage(res: Response, fallback: string): Promise<string> {
  const rawText = await res.text();
  if (rawText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawText) as { error?: string };
      if (parsed.error) return parsed.error;
    } catch (err) {
      console.warn("[SheetLens UI] Failed to parse JSON error payload:", err);
    }
  }
  return rawText.trim() || fallback;
}

export async function fetchHealth(): Promise<HealthResponse> {
  const res = await fetch("/api/health");
  if (!res.ok) throw new Error(`Health check failed: HTTP ${res.status}`);
  return (await res.json()) as HealthResponse;
}

export async function testProvider(settings: ByokSettings): Promise<{
  ok: boolean;
  message: string;
  errorCode?: string;
  latencyMs?: number;
}> {
  const res = await fetch("/api/providers/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(settings.accessToken),
    },
    body: JSON.stringify({
      provider: settings.provider,
      modelId: settings.modelId,
      baseUrl: settings.baseUrl || undefined,
      apiKey: settings.apiKey || undefined,
    }),
  });
  return (await res.json()) as {
    ok: boolean;
    message: string;
    errorCode?: string;
    latencyMs?: number;
  };
}

export async function fetchSessions(accessToken?: string): Promise<SessionSummary[]> {
  const res = await fetch("/api/sessions", { headers: authHeaders(accessToken) });
  if (!res.ok) throw new Error(`Failed to load sessions: HTTP ${res.status}`);
  const data = (await res.json()) as { sessions: SessionSummary[] };
  return data.sessions ?? [];
}

export async function createEmptySession(
  title: string,
  accessToken?: string,
): Promise<{ sessionId: string }> {
  const res = await fetch("/api/sessions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(accessToken),
    },
    body: JSON.stringify({ title }),
  });
  const data = (await res.json()) as { sessionId?: string; error?: string };
  if (!res.ok || !data.sessionId) {
    throw new Error(data.error || `Failed to create session (HTTP ${res.status})`);
  }
  return { sessionId: data.sessionId };
}

export async function fetchSessionSnapshot(
  sessionId: string,
  accessToken?: string,
): Promise<SessionSnapshot> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    headers: authHeaders(accessToken),
  });
  if (!res.ok) throw new Error(`Failed to fetch session: HTTP ${res.status}`);
  return (await res.json()) as SessionSnapshot;
}

export async function uploadWorkbooks(
  sessionId: string,
  files: FileList | File[],
  accessToken?: string,
): Promise<{ workbooks: WorkbookEntry[]; sheets?: string[] }> {
  const fd = new FormData();
  for (const file of Array.from(files)) {
    fd.append("files", file, file.name);
  }
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/workbooks`, {
    method: "POST",
    headers: authHeaders(accessToken),
    body: fd,
  });
  const data = (await res.json()) as { workbooks?: WorkbookEntry[]; sheets?: string[]; error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Workbook upload failed (HTTP ${res.status})`);
  }
  return { workbooks: data.workbooks ?? [], sheets: data.sheets };
}

export async function fetchViewportSlice(
  sessionId: string,
  params: { workbookId?: string; sheet: string; startRow: number; endRow: number },
  accessToken?: string,
): Promise<ViewportSliceResponse> {
  const qs = new URLSearchParams({
    sheet: params.sheet,
    start_row: String(params.startRow),
    end_row: String(params.endRow),
  });
  if (params.workbookId) qs.set("workbook_id", params.workbookId);
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/viewport?${qs.toString()}`,
    { headers: authHeaders(accessToken) },
  );
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Viewport fetch failed (HTTP ${res.status})`));
  }
  return (await res.json()) as ViewportSliceResponse;
}

export async function fetchQueryProvenance(
  sessionId: string,
  queryId: string,
  accessToken?: string,
): Promise<QueryProvenanceResponse> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/provenance/${encodeURIComponent(queryId)}`,
    { headers: authHeaders(accessToken) },
  );
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Provenance lookup failed (HTTP ${res.status})`));
  }
  return (await res.json()) as QueryProvenanceResponse;
}

export async function fetchDeliverableGrid(
  sessionId: string,
  filename: string,
  params: { sheet?: string; offset?: number; limit?: number } = {},
  accessToken?: string,
): Promise<DeliverableGridResponse> {
  const qs = new URLSearchParams();
  if (params.sheet) qs.set("sheet", params.sheet);
  if (params.offset !== undefined) qs.set("offset", String(params.offset));
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/deliverables/${encodeURIComponent(filename)}/grid${suffix}`,
    { headers: authHeaders(accessToken) },
  );
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Derived grid load failed (HTTP ${res.status})`));
  }
  return (await res.json()) as DeliverableGridResponse;
}

export async function fetchDeliverableDiff(
  sessionId: string,
  filename: string,
  accessToken?: string,
): Promise<DeliverableDiffResponse> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/deliverables/${encodeURIComponent(filename)}/diff`,
    { headers: authHeaders(accessToken) },
  );
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Workbook diff load failed (HTTP ${res.status})`));
  }
  return (await res.json()) as DeliverableDiffResponse;
}

export async function promoteDeliverable(
  sessionId: string,
  params: {
    artifact_path: string;
    recalc_status?: string;
    allow_uncached_formulas?: boolean;
  },
  accessToken?: string,
): Promise<{
  ok: boolean;
  status: string;
  workbook?: WorkbookEntry;
  workbooks?: WorkbookEntry[];
  recalc_status?: string;
  uncached_formulas?: number;
}> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/workbooks/promote`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(accessToken),
    },
    body: JSON.stringify(params),
  });
  const data = (await res.json()) as {
    ok: boolean;
    status: string;
    workbook?: WorkbookEntry;
    workbooks?: WorkbookEntry[];
    recalc_status?: string;
    uncached_formulas?: number;
    error?: string;
  };
  if (!res.ok && res.status !== 409) {
    throw new Error(data.error || `Promote failed (HTTP ${res.status})`);
  }
  return data;
}

export async function fetchReportVersions(
  sessionId: string,
  accessToken?: string,
): Promise<{ activeVersion: number | null; versions: ReportVersionRecord[] }> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/reports/versions`,
    { headers: authHeaders(accessToken) },
  );
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Failed to load report versions (HTTP ${res.status})`));
  }
  return (await res.json()) as { activeVersion: number | null; versions: ReportVersionRecord[] };
}

export async function rollbackReportVersion(
  sessionId: string,
  version: number,
  accessToken?: string,
): Promise<{
  ok: boolean;
  activeVersion: number;
  version: number;
  filename: string;
  title: string;
  html: string;
  versions: ReportVersionRecord[];
}> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/reports/v${version}/rollback`,
    {
      method: "POST",
      headers: authHeaders(accessToken),
    },
  );
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Rollback failed (HTTP ${res.status})`));
  }
  return (await res.json()) as {
    ok: boolean;
    activeVersion: number;
    version: number;
    filename: string;
    title: string;
    html: string;
    versions: ReportVersionRecord[];
  };
}

export async function uploadReferenceStyle(
  sessionId: string,
  payload: { kind: "html" | "text" | "screenshot_description"; content: string; label?: string },
  accessToken?: string,
): Promise<{ ok: boolean; referenceStyle: ReferenceStyleSummary }> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/reference-style`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders(accessToken),
      },
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Reference style upload failed (HTTP ${res.status})`));
  }
  return (await res.json()) as { ok: boolean; referenceStyle: ReferenceStyleSummary };
}

export async function exportSessionRecipe(
  sessionId: string,
  payload: { name?: string; description?: string } = {},
  accessToken?: string,
): Promise<{ ok: boolean; filename: string; recipe: TableRecipeView }> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/recipe/export`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(accessToken),
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Recipe export failed (HTTP ${res.status})`));
  }
  return (await res.json()) as { ok: boolean; filename: string; recipe: TableRecipeView };
}

export async function applySessionRecipe(
  sessionId: string,
  recipe: TableRecipeView | string,
  accessToken?: string,
): Promise<{
  ok: boolean;
  applied: boolean;
  recipe: TableRecipeView;
  drift: RecipeSchemaDriftView;
  preloadedPlaybooks: string[];
}> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/recipe/apply`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(accessToken),
    },
    body: JSON.stringify({ recipe }),
  });
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Recipe apply failed (HTTP ${res.status})`));
  }
  return (await res.json()) as {
    ok: boolean;
    applied: boolean;
    recipe: TableRecipeView;
    drift: RecipeSchemaDriftView;
    preloadedPlaybooks: string[];
  };
}

export async function downloadSessionBundleZip(
  sessionId: string,
  accessToken?: string,
): Promise<{ filename: string }> {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/bundle.zip`;
  const res = await fetch(url, { headers: authHeaders(accessToken) });
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Bundle download failed (HTTP ${res.status})`));
  }
  const blob = await res.blob();
  const cd = res.headers.get("content-disposition") ?? "";
  const match = cd.match(/filename="([^"]+)"/i);
  const filename = match?.[1] || `sheetlens-bundle-${sessionId}.zip`;
  const objUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(objUrl);
  }
  return { filename };
}

export async function submitClarification(
  sessionId: string,
  optionId: string,
  note: string,
  accessToken?: string,
): Promise<void> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/clarify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(accessToken),
    },
    body: JSON.stringify({ optionId, note: note || undefined }),
  });
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Clarification failed (HTTP ${res.status})`));
  }
}

export async function abortSessionTurn(sessionId: string, accessToken?: string): Promise<void> {
  await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
    method: "POST",
    headers: authHeaders(accessToken),
  });
}

export async function fetchArtifactText(
  sessionId: string,
  filename: string,
  accessToken?: string,
): Promise<string> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(filename)}`,
    { headers: authHeaders(accessToken) },
  );
  if (!res.ok) throw new Error(`Artifact fetch failed: HTTP ${res.status}`);
  return res.text();
}

export async function streamChatTurn(
  sessionId: string,
  params: {
    prompt: string;
    settings: ByokSettings;
    reasoningEffort: string;
    verifyPolicy: string;
    preloadPlaybooks?: string[];
  },
  onFrame: (frame: SseFrame) => void,
  signal?: AbortSignal,
): Promise<void> {
  const body: Record<string, unknown> = {
    prompt: params.prompt,
    reasoningEffort: params.reasoningEffort,
    verifyPolicy: params.verifyPolicy,
    verify: params.verifyPolicy !== "off",
    locale: params.settings.locale,
    ...(params.preloadPlaybooks && params.preloadPlaybooks.length > 0
      ? { preloadPlaybooks: params.preloadPlaybooks }
      : {}),
  };
  if (params.settings.modelId.trim()) {
    body.provider = params.settings.provider;
    body.modelId = params.settings.modelId.trim();
    if (params.settings.baseUrl.trim()) body.baseUrl = params.settings.baseUrl.trim();
    if (params.settings.apiKey.trim()) body.apiKey = params.settings.apiKey.trim();
  }
  if (params.settings.reportModelId.trim()) {
    body.reportModel = {
      provider: params.settings.reportProvider || params.settings.provider,
      modelId: params.settings.reportModelId.trim(),
      ...(params.settings.reportBaseUrl.trim() ? { baseUrl: params.settings.reportBaseUrl.trim() } : {}),
      ...(params.settings.reportApiKey.trim() ? { apiKey: params.settings.reportApiKey.trim() } : {}),
    };
  }

  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...authHeaders(params.settings.accessToken),
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok || !res.body) {
    throw new Error(await extractHttpErrorMessage(res, `Chat request failed (HTTP ${res.status})`));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let splitIdx = buffer.indexOf("\n\n");
    while (splitIdx !== -1) {
      const rawBlock = buffer.slice(0, splitIdx).trim();
      buffer = buffer.slice(splitIdx + 2);
      splitIdx = buffer.indexOf("\n\n");

      if (!rawBlock) continue;
      let id: string | undefined;
      let event = "message";
      const dataLines: string[] = [];
      for (const line of rawBlock.split("\n")) {
        if (line.startsWith("id:")) id = line.slice(3).trim();
        else if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length > 0) {
        try {
          const data = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
          onFrame({ id, event, data });
        } catch (err) {
          console.warn("[SheetLens UI] Ignored malformed SSE chunk:", err);
        }
      }
    }
  }
}
