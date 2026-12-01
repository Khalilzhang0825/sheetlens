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
