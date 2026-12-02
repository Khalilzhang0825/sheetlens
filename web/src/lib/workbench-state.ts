/**
 * Pure state & coordination helpers for SheetLens v2 Tri-Linked Live Canvas:
 * Source Grid (click/drag-to-chat + provenance highlighting)
 *   ↔ Derived Workbook Grid (formula + recalc inspector + diff + 4-bucket recon jumps)
 *   ↔ Sandboxed Report Preview (`[q_01]` postMessage linkage).
 *
 * Pure TypeScript so both the React UI and Vitest suites exercise the exact same logic.
 */

import type { UiLocale } from "./i18n.js";

export type RightInspectorTab = "source" | "derived" | "report" | "audit";

export interface GridSelectionInput {
  workbookId: string;
  sheet: string;
  startRow: number;
  endRow: number;
  startCol: number;
  endCol: number;
  isAnomaly?: boolean;
  anomalyReason?: string;
  previewText?: string;
}

export interface GridSelectionChip {
  id: string;
  workbookId: string;
  sheet: string;
  rangeRef: string;
  label: string;
  actionLabel: string;
  isAnomaly: boolean;
  anomalyReason?: string;
  previewText?: string;
}

export interface SourceProvenanceInput {
  query_id?: string;
  workbook_id?: string;
  sheet?: string;
  participating_rows?: number[];
  highlight_cells?: string[];
  excluded_summary_rows?: Array<{ row: number; level?: string; sheet?: string; workbook_id?: string }>;
  excluded_hidden_rows?: number[];
}

export interface SourceGridHighlightState {
  sourceLabel: string;
  queryId: string | null;
  targetWorkbookId: string;
  targetSheet: string;
  participatingRows: Set<number>;
  excludedSummaryRows: Set<number>;
  hiddenRows: Set<number>;
  highlightCells: Set<string>;
  scrollToRow: number | null;
}

export interface DerivedCellLike {
  col: number;
  coord: string;
  formula: string | null;
  cached_value: unknown;
  display_value: string;
  is_formula: boolean;
  number_format: string;
  recalc_status: string;
}

export interface ChangedCellSampleLike {
  sheet: string;
  cell: string;
  change_type: "added" | "modified" | "removed";
  before?: unknown;
  after?: unknown;
  formula?: string | null;
}

export interface InspectedDerivedCell {
  sheet: string;
  coord: string;
  isFormula: boolean;
  formula: string | null;
  cachedValue: unknown;
  displayValue: string;
  numberFormat: string;
  recalcStatus: string;
  changeType: "added" | "modified" | "removed" | null;
  beforeValue?: unknown;
}

export interface ReconSourceCoordLike {
  workbook_id: string;
  sheet: string;
  row: number;
  cell?: string | null;
}

export function colIndexToLetter(col: number): string {
  let n = Math.max(1, Math.floor(col));
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

export function formatA1Range(
  startRow: number,
  endRow: number,
  startCol: number,
  endCol: number,
): string {
  const r1 = Math.min(startRow, endRow);
  const r2 = Math.max(startRow, endRow);
  const c1 = Math.min(startCol, endCol);
  const c2 = Math.max(startCol, endCol);
  const topLeft = `${colIndexToLetter(c1)}${r1}`;
  const bottomRight = `${colIndexToLetter(c2)}${r2}`;
  return topLeft === bottomRight ? topLeft : `${topLeft}:${bottomRight}`;
}

export function formatGridSelectionChip(
  input: GridSelectionInput,
  locale: UiLocale = "zh",
): GridSelectionChip {
  const rangeRef = formatA1Range(input.startRow, input.endRow, input.startCol, input.endCol);
  const isAnomaly = Boolean(input.isAnomaly);
  const actionLabel = isAnomaly
    ? locale === "zh"
      ? "核对此异常"
      : "Verify Anomaly"
    : locale === "zh"
      ? "询问选区"
      : "Ask Selection";

  return {
    id: `${input.workbookId}:${input.sheet}:${rangeRef}:${isAnomaly ? "anom" : "sel"}`,
    workbookId: input.workbookId,
    sheet: input.sheet,
    rangeRef,
    label: `${input.workbookId}/${input.sheet}!${rangeRef}`,
    actionLabel,
    isAnomaly,
    ...(input.anomalyReason ? { anomalyReason: input.anomalyReason } : {}),
    ...(input.previewText ? { previewText: input.previewText } : {}),
  };
}

export function buildPromptWithSelections(
  userPrompt: string,
  selections: GridSelectionChip[],
): string {
  const trimmed = userPrompt.trim();
  if (!selections.length) return trimmed;
  const ctxLines = selections.map((sel) => {
    const tag = sel.isAnomaly ? "[Anomaly Cell]" : "[Selected Range]";
    const extra = sel.anomalyReason
      ? ` (${sel.anomalyReason})`
      : sel.previewText
        ? ` (${sel.previewText})`
        : "";
    return `${tag} ${sel.workbookId}/${sel.sheet}!${sel.rangeRef}${extra}`;
  });
  if (!trimmed) {
    return `${ctxLines.join("\n")}\n请分析以上选区数据与口径。`;
  }
  return `${ctxLines.join("\n")}\n\n${trimmed}`;
}

export function resolveProvenanceHighlights(
  prov: SourceProvenanceInput,
): SourceGridHighlightState {
  const participatingRows = new Set<number>(prov.participating_rows ?? []);
  const highlightCells = new Set<string>(prov.highlight_cells ?? []);
  const excludedSummaryRows = new Set<number>();
  const hiddenRows = new Set<number>(prov.excluded_hidden_rows ?? []);

  for (const s of prov.excluded_summary_rows ?? []) {
    if (typeof s.row === "number") {
      excludedSummaryRows.add(s.row);
    }
  }
  for (const cell of highlightCells) {
    const m = cell.match(/(\d+)$/);
    if (m) participatingRows.add(Number(m[1]));
  }

  const sortedParticipating = [...participatingRows].sort((a, b) => a - b);
  const sortedSummary = [...excludedSummaryRows].sort((a, b) => a - b);
  const scrollToRow = sortedParticipating[0] ?? sortedSummary[0] ?? null;

  return {
    sourceLabel: prov.query_id ? `[${prov.query_id}]` : "Provenance",
    queryId: prov.query_id ?? null,
    targetWorkbookId: prov.workbook_id || "wb_01",
    targetSheet: prov.sheet || "",
    participatingRows,
    excludedSummaryRows,
    hiddenRows,
    highlightCells,
    scrollToRow,
  };
}

export function resolveReconJump(
  coord: ReconSourceCoordLike,
  label?: string,
): SourceGridHighlightState {
  const participatingRows = new Set<number>([coord.row]);
  const highlightCells = new Set<string>();
  if (coord.cell) {
    highlightCells.add(coord.cell);
  }
  return {
    sourceLabel: label || `${coord.workbook_id}/${coord.sheet}!${coord.cell ?? `R${coord.row}`}`,
    queryId: null,
    targetWorkbookId: coord.workbook_id || "wb_01",
    targetSheet: coord.sheet,
    participatingRows,
    excludedSummaryRows: new Set<number>(),
    hiddenRows: new Set<number>(),
    highlightCells,
    scrollToRow: coord.row,
  };
}

export function inspectDerivedCell(
  cell: DerivedCellLike,
  sheet: string,
  diff?: { changed_cell_samples?: ChangedCellSampleLike[] } | null,
): InspectedDerivedCell {
  const match = diff?.changed_cell_samples?.find(
    (s) => s.sheet === sheet && s.cell.toUpperCase() === cell.coord.toUpperCase(),
  );
  return {
    sheet,
    coord: cell.coord,
    isFormula: cell.is_formula,
    formula: cell.formula,
    cachedValue: cell.cached_value,
    displayValue: cell.display_value,
    numberFormat: cell.number_format,
    recalcStatus: cell.recalc_status,
    changeType: match?.change_type ?? null,
    ...(match && match.before !== undefined ? { beforeValue: match.before } : {}),
  };
}

export function requiresUncachedPromoteConfirmation(recalcStatus: string | undefined): boolean {
  return recalcStatus === "static_only_uncached";
}

export function extractQueryBadgesFromText(text: string): string[] {
  const matches = text.match(/\[(q_\d+)\]/g) ?? [];
  const unique = new Set<string>();
  for (const m of matches) {
    unique.add(m.slice(1, -1));
  }
  return [...unique];
}

// ---------------------------------------------------------------------------
// Ticket 09: Lightweight @ Picker (@workbook / @sheet) & 5 Playbook Scenarios
// ---------------------------------------------------------------------------

export interface AtMentionWorkbookInput {
  workbook_id: string;
  filename: string;
  sheet_names?: string[];
}

export interface AtMentionCandidate {
  id: string;
  kind: "workbook" | "sheet";
  workbookId: string;
  filename: string;
  sheet?: string;
  token: string;
  label: string;
  detail: string;
}

export interface ActiveAtMention {
  start: number;
  end: number;
  query: string;
}

export interface PlaybookScenarioSpec {
  id:
    | "dirty-table-audit"
    | "multi-table-consolidate"
    | "reconciliation-check"
    | "excel-craft-builder"
    | "executive-report-design";
  zhLabel: string;
  enLabel: string;
  zhScaffold: string;
  enScaffold: string;
}

export const PLAYBOOK_SCENARIOS: readonly PlaybookScenarioSpec[] = [
  {
    id: "dirty-table-audit",
    zhLabel: "体检脏表",
    enLabel: "Dirty Audit",
    zhScaffold: "请对当前工作簿进行全面脏表体检：识别多级合并表头、小计/合计行混杂、隐藏行、单位混用与公式异常，并给出清晰口径清单。",
    enScaffold: "Audit the uploaded workbook(s) for messy spreadsheet hazards: merged headers, mixed subtotals, hidden rows, unit mismatches, and formula errors.",
  },
  {
    id: "multi-table-consolidate",
    zhLabel: "多表合并",
    enLabel: "Consolidate",
    zhScaffold: "请将工作区内的多张工作簿规范化后按统一口径合并汇总，明确展示列映射、口径差异与合并后的关键指标。",
    enScaffold: "Normalize and consolidate all loaded workbooks under a unified caliber, detailing column mappings and reconciled totals.",
  },
  {
    id: "reconciliation-check",
    zhLabel: "交叉对账",
    enLabel: "Reconcile",
    zhScaffold: "请对当前多张表格执行四桶交叉对账（左表独有、右表独有、数值差异、疑似键格式碰撞），验证对账桥接是否闭合并定位差异来源行。",
    enScaffold: "Run a 4-bucket cross-table reconciliation (left-only, right-only, value delta, key-format collisions) and verify bridge closure.",
  },
  {
    id: "excel-craft-builder",
    zhLabel: "生成成品表",
    enLabel: "Build Excel",
    zhScaffold: "请基于核验后的明细数据生成带真 Excel 公式与专业排版的成品工作簿（.xlsx），并通过写后公式重算与列宽行高校验。",
    enScaffold: "Build a formatted Derived Workbook (.xlsx) with live Excel formulas from verified data and run the full Post-Write Gate.",
  },
  {
    id: "executive-report-design",
    zhLabel: "定制分析报告",
    enLabel: "Custom Report",
    zhScaffold: "请先给我一份 3 秒可确认的报告大纲与视觉设计方案，确认后生成纯离线单文件 HTML 管理层证据报告（所有指标绑定可溯源查询）。",
    enScaffold: "First propose a concise Outline & Visual Plan, then generate a self-contained offline HTML Evidence Report with verifiable query bindings.",
  },
] as const;

export function buildAtMentionCandidates(
  workbooks: readonly AtMentionWorkbookInput[],
  rawQuery = "",
): AtMentionCandidate[] {
  const query = rawQuery.trim().toLowerCase();
  const candidates: AtMentionCandidate[] = [];

  for (const wb of workbooks) {
    const wbToken = `@${wb.workbook_id}(${wb.filename})`;
    candidates.push({
      id: `wb:${wb.workbook_id}`,
      kind: "workbook",
      workbookId: wb.workbook_id,
      filename: wb.filename,
      token: wbToken,
      label: wbToken,
      detail: `${wb.sheet_names?.length ?? 0} sheets`,
    });

    for (const sheet of wb.sheet_names ?? []) {
      const sheetToken = `@${wb.workbook_id}:${sheet}`;
      candidates.push({
        id: `sheet:${wb.workbook_id}:${sheet}`,
        kind: "sheet",
        workbookId: wb.workbook_id,
        filename: wb.filename,
        sheet,
        token: sheetToken,
        label: sheetToken,
        detail: wb.filename,
      });
    }
  }

  if (!query) return candidates;
  return candidates.filter((c) => {
    const hay = `${c.token} ${c.workbookId} ${c.filename} ${c.sheet ?? ""}`.toLowerCase();
    return hay.includes(query);
  });
}

export function detectActiveAtMention(text: string, cursorPos: number): ActiveAtMention | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const prefix = text.slice(0, safeCursor);
  const atIdx = prefix.lastIndexOf("@");
  if (atIdx === -1) return null;

  // Ignore email-like tokens where '@' is immediately preceded by an alphanumeric or dot/underscore
  if (atIdx > 0 && /[A-Za-z0-9._-]/.test(prefix[atIdx - 1])) {
    return null;
  }

  const query = prefix.slice(atIdx + 1);
  // Stop matching once whitespace or closing parenthesis appears after '@'
  if (/[\s)]/.test(query)) {
    return null;
  }

  return {
    start: atIdx,
    end: safeCursor,
    query,
  };
}

export function insertAtMentionToken(
  text: string,
  cursorPos: number,
  token: string,
): { nextText: string; nextCursor: number } {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const active = detectActiveAtMention(text, safeCursor);
  if (active) {
    const before = text.slice(0, active.start);
    const after = text.slice(active.end);
    const suffix = after.startsWith(" ") ? "" : " ";
    const nextText = `${before}${token}${suffix}${after}`;
    return {
      nextText,
      nextCursor: before.length + token.length + suffix.length,
    };
  }
  const before = text.slice(0, safeCursor);
  const after = text.slice(safeCursor);
  const lead = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const trail = after.startsWith(" ") ? "" : " ";
  const nextText = `${before}${lead}${token}${trail}${after}`;
  return {
    nextText,
    nextCursor: before.length + lead.length + token.length + trail.length,
  };
}

export function applyPlaybookScenarioScaffold(
  currentInput: string,
  scenarioId: string,
  locale: UiLocale = "zh",
): string {
  const scenario = PLAYBOOK_SCENARIOS.find((s) => s.id === scenarioId);
  if (!scenario) return currentInput;

  const trimmed = currentInput.trim();
  const isKnownScaffold =
    trimmed.length === 0 ||
    PLAYBOOK_SCENARIOS.some(
      (s) => trimmed === s.zhScaffold.trim() || trimmed === s.enScaffold.trim(),
    );

  if (!isKnownScaffold) {
    return currentInput;
  }
  return locale === "zh" ? scenario.zhScaffold : scenario.enScaffold;
}
