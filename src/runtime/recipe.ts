import fs from "node:fs";
import path from "node:path";
import type {
  AmbiguityType,
  ColumnInferredType,
  UnpivotSpec,
  WorkbookFormat,
} from "../contracts.js";
import type { SessionLedger } from "./ledger.js";
import type { ReportDesignPlan } from "./report-bundle.js";
import type { ActiveRecipeHook } from "./report-designer.js";

export const TABLE_RECIPE_VERSION = "1" as const;

export interface RecipeSheetSchema {
  sheet: string;
  columns: string[];
  row_count?: number;
  source_range?: string;
}

export interface RecipeSourceSchema {
  workbook_id: string;
  filename: string;
  format?: WorkbookFormat;
  sheet_names: string[];
  sheets: RecipeSheetSchema[];
}

export interface RecipeCurrentWorkbookSchema {
  workbook_id: string;
  filename?: string;
  sheet_names: string[];
  sheets: Array<{ sheet: string; columns: string[] }>;
}

export interface RecipeConfirmedCaliber {
  ambiguity_type: AmbiguityType;
  summary_with_findings: string;
  selected_option_id: string | null;
  selected_label?: string;
  assumed: boolean;
  free_text?: string | null;
}

export interface RecipeStructuralOverride {
  workbook_id: string;
  table_name: string;
  sheet: string;
  region_id?: string;
  source_range?: string;
  header_rows?: number[];
  unit_map?: Record<string, string>;
  exclude_rows?: number[];
  include_hidden_rows?: boolean;
  summary_row_strategy?: "auto" | "explicit" | "none";
  transpose?: boolean;
  row_header_cols?: number[];
  hierarchy_col?: number;
  unpivot?: UnpivotSpec;
}

export interface RecipeColumnMappingItem {
  canonical_name: string;
  source_column?: string | null;
  header_cells?: string[];
  inferred_type?: ColumnInferredType;
  declared_unit?: string | null;
}

export interface RecipeColumnMapping {
  workbook_id: string;
  table_name: string;
  sheet: string;
  columns: RecipeColumnMappingItem[];
}

export interface RecipeGatePolicy {
  table_id: string;
  gate_id: string;
  action: "override";
  reason: string;
}

export interface TableRecipe extends ActiveRecipeHook {
  version: typeof TABLE_RECIPE_VERSION;
  name: string;
  description?: string;
  created_at: string;
  source_schemas: RecipeSourceSchema[];
  confirmed_calibers: RecipeConfirmedCaliber[];
  structural_overrides: RecipeStructuralOverride[];
  column_mappings: RecipeColumnMapping[];
  gate_policies: RecipeGatePolicy[];
  playbooks: string[];
  reportDesignPlan?: ReportDesignPlan;
}

export type RecipeDriftSeverity = "none" | "warn" | "breaking";

export type RecipeDriftKind =
  | "missing_workbook"
  | "missing_sheet"
  | "removed_column"
  | "added_column"
  | "suspected_renamed_column";

export interface RecipeDriftItem {
  kind: RecipeDriftKind;
  severity: "warn" | "breaking";
  workbook_id: string;
  sheet?: string;
  expected?: string;
  actual?: string;
  similarity?: number;
  message: string;
}

export interface RecipeSchemaDriftReport {
  has_drift: boolean;
  severity: RecipeDriftSeverity;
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
  items: RecipeDriftItem[];
  summary: string;
}

export interface ExportTableRecipeInput {
  ledger: SessionLedger;
  name?: string;
  description?: string;
  playbooks?: readonly string[];
  reportDesignPlan?: ReportDesignPlan;
}

// ---------------------------------------------------------------------------
// Export & Serialization
// ---------------------------------------------------------------------------

export function exportTableRecipe(input: ExportTableRecipeInput): TableRecipe {
  const { ledger } = input;
  const activeTables = [...ledger.activeTables.values()];

  // Group normalized sheet column schemas by workbook_id
  const sheetsByWorkbook = new Map<string, Map<string, RecipeSheetSchema>>();
  for (const tbl of activeTables) {
    const wbId = tbl.workbook_id || "wb_01";
    let sheetMap = sheetsByWorkbook.get(wbId);
    if (!sheetMap) {
      sheetMap = new Map<string, RecipeSheetSchema>();
      sheetsByWorkbook.set(wbId, sheetMap);
    }
    const colNames = tbl.columns.map((c) => c.name);
    const existing = sheetMap.get(tbl.sheet);
    if (!existing) {
      sheetMap.set(tbl.sheet, {
        sheet: tbl.sheet,
        columns: colNames,
        row_count: tbl.row_count,
        source_range: tbl.source_range,
      });
    } else {
      const merged = [...existing.columns];
      for (const name of colNames) {
        if (!merged.includes(name)) merged.push(name);
      }
      existing.columns = merged;
    }
  }

  // Build ordered workbook_ids from ledger workbooks, workbookMetas, and activeTables
  const workbookIdSet = new Set<string>();
  for (const wbId of ledger.workbooks.keys()) workbookIdSet.add(wbId);
  for (const wbId of ledger.workbookMetas.keys()) workbookIdSet.add(wbId);
  for (const wbId of sheetsByWorkbook.keys()) workbookIdSet.add(wbId);
  if (workbookIdSet.size === 0 && ledger.workbookMeta) {
    workbookIdSet.add(ledger.workbookMeta.workbook_id ?? "wb_01");
  }

  const source_schemas: RecipeSourceSchema[] = [...workbookIdSet]
    .sort((a, b) => a.localeCompare(b))
    .map((wbId) => {
      const entry = ledger.workbooks.get(wbId);
      const meta = ledger.getWorkbookMeta(wbId);
      const sheetMap = sheetsByWorkbook.get(wbId) ?? new Map<string, RecipeSheetSchema>();

      const sheetNameSet = new Set<string>();
      for (const s of entry?.sheet_names ?? []) sheetNameSet.add(s);
      for (const s of meta?.sheets ?? []) sheetNameSet.add(s.name);
      for (const s of sheetMap.keys()) sheetNameSet.add(s);

      return {
        workbook_id: wbId,
        filename: entry?.filename ?? meta?.workbook_name ?? `${wbId}.xlsx`,
        ...(entry?.format ?? meta?.format ? { format: entry?.format ?? meta?.format } : {}),
        sheet_names: [...sheetNameSet],
        sheets: [...sheetMap.values()],
      };
    });

  const confirmed_calibers: RecipeConfirmedCaliber[] = ledger.clarifications.map((c) => {
    const selectedOpt = c.options.find((o) => o.id === c.selected_option_id);
    return {
      ambiguity_type: c.ambiguity_type,
      summary_with_findings: c.summary_with_findings,
      selected_option_id: c.selected_option_id,
      ...(selectedOpt ? { selected_label: selectedOpt.label } : {}),
      assumed: c.assumed,
    };
  });

  const structural_overrides: RecipeStructuralOverride[] = activeTables.map((tbl) => {
    const p = tbl.normalize_params;
    const excludeRows =
      p?.exclude_rows && p.exclude_rows.length > 0
        ? [...p.exclude_rows]
        : tbl.excluded_rows.length > 0
          ? [...tbl.excluded_rows]
          : undefined;

    return {
      workbook_id: tbl.workbook_id || "wb_01",
      table_name: tbl.table_name,
      sheet: tbl.sheet,
      ...(tbl.region_id ? { region_id: tbl.region_id } : {}),
      ...(tbl.source_range ? { source_range: tbl.source_range } : {}),
      ...(p?.header_rows && p.header_rows.length > 0 ? { header_rows: [...p.header_rows] } : {}),
      ...(p?.unit_map && Object.keys(p.unit_map).length > 0 ? { unit_map: { ...p.unit_map } } : {}),
      ...(excludeRows ? { exclude_rows: excludeRows } : {}),
      ...(p?.include_hidden_rows !== undefined ? { include_hidden_rows: p.include_hidden_rows } : {}),
      ...(p?.summary_row_strategy ? { summary_row_strategy: p.summary_row_strategy } : {}),
      ...(p?.transpose ? { transpose: true } : {}),
      ...(p?.row_header_cols && p.row_header_cols.length > 0
        ? { row_header_cols: [...p.row_header_cols] }
        : {}),
      ...(p?.hierarchy_col !== undefined ? { hierarchy_col: p.hierarchy_col } : {}),
      ...(p?.unpivot ? { unpivot: structuredClone(p.unpivot) } : {}),
    };
  });

  const column_mappings: RecipeColumnMapping[] = activeTables.map((tbl) => ({
    workbook_id: tbl.workbook_id || "wb_01",
    table_name: tbl.table_name,
    sheet: tbl.sheet,
    columns: tbl.columns.map((col) => ({
      canonical_name: col.name,
      ...(col.source_column !== undefined ? { source_column: col.source_column } : {}),
      ...(col.header_cells && col.header_cells.length > 0 ? { header_cells: [...col.header_cells] } : {}),
      inferred_type: col.inferred_type,
      ...(col.declared_unit !== undefined && col.declared_unit !== null
        ? { declared_unit: col.declared_unit }
        : {}),
    })),
  }));

  const gate_policies: RecipeGatePolicy[] = [];
  for (const tbl of activeTables) {
    for (const ov of tbl.gate_overrides) {
      gate_policies.push({
        table_id: ov.table_id,
        gate_id: ov.gate_id,
        action: "override",
        reason: ov.reason,
      });
    }
  }

  const playbooks = [...new Set((input.playbooks ?? []).map((p) => p.trim()).filter(Boolean))];
  const designPlan = input.reportDesignPlan ?? ledger.lastReportDesignPlan ?? undefined;
  const fallbackName =
    source_schemas[0]?.filename.replace(/\.[^.]+$/, "") || `recipe_${ledger.sessionId}`;

  return {
    version: TABLE_RECIPE_VERSION,
    name: input.name?.trim() || fallbackName,
    ...(input.description?.trim() ? { description: input.description.trim() } : {}),
    created_at: new Date().toISOString(),
    source_schemas,
    confirmed_calibers,
    structural_overrides,
    column_mappings,
    gate_policies,
    playbooks,
    ...(designPlan ? { reportDesignPlan: structuredClone(designPlan) } : {}),
  };
}

export function parseTableRecipe(raw: string | unknown): TableRecipe {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid Table Recipe JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("Invalid Table Recipe: expected a JSON object.");
  }
  const rec = obj as Record<string, unknown>;
  if (rec.version !== TABLE_RECIPE_VERSION) {
    throw new Error(`Unsupported Table Recipe version '${String(rec.version)}' (expected '${TABLE_RECIPE_VERSION}').`);
  }
  if (typeof rec.name !== "string" || rec.name.trim().length === 0) {
    throw new Error("Invalid Table Recipe: missing non-empty string 'name'.");
  }
  if (!Array.isArray(rec.source_schemas)) {
    throw new Error("Invalid Table Recipe: 'source_schemas' must be an array.");
  }

  return {
    version: TABLE_RECIPE_VERSION,
    name: rec.name.trim(),
    ...(typeof rec.description === "string" && rec.description.trim() ? { description: rec.description.trim() } : {}),
    created_at: typeof rec.created_at === "string" ? rec.created_at : new Date().toISOString(),
    source_schemas: structuredClone(rec.source_schemas as RecipeSourceSchema[]),
    confirmed_calibers: Array.isArray(rec.confirmed_calibers)
      ? structuredClone(rec.confirmed_calibers as RecipeConfirmedCaliber[])
      : [],
    structural_overrides: Array.isArray(rec.structural_overrides)
      ? structuredClone(rec.structural_overrides as RecipeStructuralOverride[])
      : [],
    column_mappings: Array.isArray(rec.column_mappings)
      ? structuredClone(rec.column_mappings as RecipeColumnMapping[])
      : [],
    gate_policies: Array.isArray(rec.gate_policies)
      ? structuredClone(rec.gate_policies as RecipeGatePolicy[])
      : [],
    playbooks: Array.isArray(rec.playbooks)
      ? rec.playbooks.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : [],
    ...(rec.reportDesignPlan && typeof rec.reportDesignPlan === "object"
      ? { reportDesignPlan: structuredClone(rec.reportDesignPlan as ReportDesignPlan) }
      : {}),
  };
}

export function saveTableRecipeToFile(recipe: TableRecipe, filePath: string): string {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(recipe, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, resolved);
  return resolved;
}

export function loadTableRecipeFromFile(filePath: string): TableRecipe {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Table Recipe file not found: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, "utf8");
  return parseTableRecipe(raw);
}

// ---------------------------------------------------------------------------
// Deterministic Schema-Drift Detection
// ---------------------------------------------------------------------------

function normalizeColumnToken(col: string): string {
  return col
    .trim()
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, " ")
    .replace(/[\s\-_./\\:：]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function compactColumnString(col: string): string {
  return normalizeColumnToken(col).replace(/_/g, "");
}

function bigrams(s: string): Map<string, number> {
  const map = new Map<string, number>();
  if (s.length < 2) {
    if (s.length === 1) map.set(s, 1);
    return map;
  }
  for (let i = 0; i < s.length - 1; i++) {
    const bg = s.slice(i, i + 2);
    map.set(bg, (map.get(bg) ?? 0) + 1);
  }
  return map;
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ba = bigrams(a);
  const bb = bigrams(b);
  let overlap = 0;
  let totalA = 0;
  let totalB = 0;
  for (const [k, cnt] of ba.entries()) {
    totalA += cnt;
    const other = bb.get(k) ?? 0;
    overlap += Math.min(cnt, other);
  }
  for (const cnt of bb.values()) totalB += cnt;
  if (totalA + totalB === 0) return 0;
  return (2 * overlap) / (totalA + totalB);
}

const COMMON_ABBREV_MAP: Record<string, string> = {
  amt: "amount",
  qty: "quantity",
  rev: "revenue",
  dept: "department",
  cust: "customer",
  prod: "product",
  num: "number",
  no: "number",
  pct: "percent",
  dt: "date",
  desc: "description",
  cat: "category",
  mgr: "manager",
  org: "organization",
  acct: "account",
  inv: "invoice",
  ord: "order",
};

function expandColumnTokens(norm: string): string[] {
  return norm
    .split("_")
    .filter(Boolean)
    .map((tok) => COMMON_ABBREV_MAP[tok] ?? tok);
}

export function computeColumnRenameSimilarity(expectedCol: string, actualCol: string): number {
  const normA = normalizeColumnToken(expectedCol);
  const normB = normalizeColumnToken(actualCol);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1.0;

  const compA = compactColumnString(expectedCol);
  const compB = compactColumnString(actualCol);
  if (compA === compB) return 0.98;

  const tokA = expandColumnTokens(normA);
  const tokB = expandColumnTokens(normB);
  const expCompactA = tokA.join("");
  const expCompactB = tokB.join("");
  if (expCompactA === expCompactB) return 0.95;

  const setA = new Set(tokA);
  const setB = new Set(tokB);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection += 1;
  }
  const unionSize = new Set([...setA, ...setB]).size;
  const jaccard = unionSize > 0 ? intersection / unionSize : 0;

  const diceRaw = diceSimilarity(compA, compB);
  const diceExp = diceSimilarity(expCompactA, expCompactB);

  let prefixBonus = 0;
  if (compA.length >= 3 && compB.length >= 3 && (compA.includes(compB) || compB.includes(compA))) {
    const shorter = Math.min(compA.length, compB.length);
    const longer = Math.max(compA.length, compB.length);
    prefixBonus = 0.6 + 0.35 * (shorter / longer);
  }

  return Number(Math.max(jaccard, diceRaw, diceExp, prefixBonus).toFixed(4));
}

const RENAME_SIMILARITY_THRESHOLD = 0.55;

export function detectRecipeSchemaDrift(
  recipe: TableRecipe,
  currentWorkbooks: readonly RecipeCurrentWorkbookSchema[],
): RecipeSchemaDriftReport {
  const items: RecipeDriftItem[] = [];
  const missing_sheets: Array<{ workbook_id: string; sheet: string }> = [];
  const added_columns: Array<{ workbook_id: string; sheet: string; column: string }> = [];
  const removed_columns: Array<{ workbook_id: string; sheet: string; column: string }> = [];
  const suspected_renamed_columns: Array<{
    workbook_id: string;
    sheet: string;
    from: string;
    to: string;
    similarity: number;
  }> = [];

  const currentById = new Map<string, RecipeCurrentWorkbookSchema>();
  for (const cw of currentWorkbooks) {
    currentById.set(cw.workbook_id, cw);
  }

  for (let idx = 0; idx < recipe.source_schemas.length; idx++) {
    const expectedWb = recipe.source_schemas[idx];
    const currentWb = currentById.get(expectedWb.workbook_id) ?? currentWorkbooks[idx];

    if (!currentWb) {
      items.push({
        kind: "missing_workbook",
        severity: "breaking",
        workbook_id: expectedWb.workbook_id,
        expected: expectedWb.filename,
        message: `Expected workbook slot '${expectedWb.workbook_id}' (${expectedWb.filename}) is missing from the current workspace.`,
      });
      continue;
    }

    const currentSheetSet = new Set(currentWb.sheet_names);
    const currentSheetsByName = new Map<string, string[]>();
    for (const s of currentWb.sheets) {
      currentSheetsByName.set(s.sheet, s.columns);
      currentSheetSet.add(s.sheet);
    }

    const expectedSheetNames = new Set<string>(expectedWb.sheet_names);
    for (const s of expectedWb.sheets) {
      expectedSheetNames.add(s.sheet);
    }

    for (const sheetName of expectedSheetNames) {
      if (!currentSheetSet.has(sheetName)) {
        missing_sheets.push({ workbook_id: expectedWb.workbook_id, sheet: sheetName });
        items.push({
          kind: "missing_sheet",
          severity: "breaking",
          workbook_id: expectedWb.workbook_id,
          sheet: sheetName,
          expected: sheetName,
          message: `Missing expected sheet '${sheetName}' in ${expectedWb.workbook_id}.`,
        });
      }
    }

    for (const expectedSheet of expectedWb.sheets) {
      if (!currentSheetSet.has(expectedSheet.sheet)) {
        continue;
      }
      const actualCols = currentSheetsByName.get(expectedSheet.sheet);
      if (!actualCols) {
        continue;
      }

      const expectedList = expectedSheet.columns.filter((c) => c.trim().length > 0);
      const actualList = actualCols.filter((c) => c.trim().length > 0);

      // Exact case-insensitive matches
      const actualLowerMap = new Map<string, string>();
      for (const ac of actualList) {
        actualLowerMap.set(ac.trim().toLowerCase(), ac);
      }
      const expectedLowerSet = new Set(expectedList.map((c) => c.trim().toLowerCase()));

      const unmatchedExpected = expectedList.filter((ec) => !actualLowerMap.has(ec.trim().toLowerCase()));
      const unmatchedActual = actualList.filter((ac) => !expectedLowerSet.has(ac.trim().toLowerCase()));

      // Greedily pair suspected renamed columns by highest deterministic similarity
      const candidatePairs: Array<{ from: string; to: string; similarity: number }> = [];
      for (const ec of unmatchedExpected) {
        for (const ac of unmatchedActual) {
          const sim = computeColumnRenameSimilarity(ec, ac);
          if (sim >= RENAME_SIMILARITY_THRESHOLD) {
            candidatePairs.push({ from: ec, to: ac, similarity: sim });
          }
        }
      }
      candidatePairs.sort((a, b) => b.similarity - a.similarity || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

      const matchedFrom = new Set<string>();
      const matchedTo = new Set<string>();
      for (const pair of candidatePairs) {
        if (matchedFrom.has(pair.from) || matchedTo.has(pair.to)) {
          continue;
        }
        matchedFrom.add(pair.from);
        matchedTo.add(pair.to);
        suspected_renamed_columns.push({
          workbook_id: expectedWb.workbook_id,
          sheet: expectedSheet.sheet,
          from: pair.from,
          to: pair.to,
          similarity: pair.similarity,
        });
        items.push({
          kind: "suspected_renamed_column",
          severity: "warn",
          workbook_id: expectedWb.workbook_id,
          sheet: expectedSheet.sheet,
          expected: pair.from,
          actual: pair.to,
          similarity: pair.similarity,
          message: `Suspected renamed column on ${expectedWb.workbook_id}!${expectedSheet.sheet}: '${pair.from}' -> '${pair.to}' (similarity=${pair.similarity}).`,
        });
      }

      for (const ec of unmatchedExpected) {
        if (matchedFrom.has(ec)) continue;
        removed_columns.push({ workbook_id: expectedWb.workbook_id, sheet: expectedSheet.sheet, column: ec });
        items.push({
          kind: "removed_column",
          severity: "breaking",
          workbook_id: expectedWb.workbook_id,
          sheet: expectedSheet.sheet,
          expected: ec,
          message: `Removed column '${ec}' on ${expectedWb.workbook_id}!${expectedSheet.sheet}.`,
        });
      }

      for (const ac of unmatchedActual) {
        if (matchedTo.has(ac)) continue;
        added_columns.push({ workbook_id: expectedWb.workbook_id, sheet: expectedSheet.sheet, column: ac });
        items.push({
          kind: "added_column",
          severity: "warn",
          workbook_id: expectedWb.workbook_id,
          sheet: expectedSheet.sheet,
          actual: ac,
          message: `Added column '${ac}' on ${expectedWb.workbook_id}!${expectedSheet.sheet}.`,
        });
      }
    }
  }

  const hasBreaking = items.some((i) => i.severity === "breaking");
  const hasWarn = items.some((i) => i.severity === "warn");
  const severity: RecipeDriftSeverity = hasBreaking ? "breaking" : hasWarn ? "warn" : "none";
  const has_drift = items.length > 0;

  const summary = !has_drift
    ? `No schema drift detected for recipe '${recipe.name}'.`
    : `Schema drift (${severity.toUpperCase()}) detected for recipe '${recipe.name}': ` +
      `missing_sheets=${missing_sheets.length}, removed_columns=${removed_columns.length}, ` +
      `suspected_renamed_columns=${suspected_renamed_columns.length}, added_columns=${added_columns.length}.`;

  return {
    has_drift,
    severity,
    missing_sheets,
    added_columns,
    removed_columns,
    suspected_renamed_columns,
    items,
    summary,
  };
}

export function formatRecipeContextMessage(
  recipe: TableRecipe,
  driftReport: RecipeSchemaDriftReport,
): string {
  const lines: string[] = [
    `[Active Table Recipe: ${recipe.name} (v${recipe.version})]`,
    "Apply the confirmed business calibers, structural overrides, column mappings, and design tokens below when replaying this periodic workflow. All deterministic SheetLens Verification Gates (G1–G5) remain strictly enforced.",
  ];

  if (recipe.confirmed_calibers.length > 0) {
    lines.push("", "### Confirmed Business Calibers");
    for (const c of recipe.confirmed_calibers) {
      lines.push(
        `- [${c.ambiguity_type}] selected=${c.selected_option_id ?? "none"}${c.selected_label ? ` (${c.selected_label})` : ""}: ${c.summary_with_findings}`,
      );
    }
  }

  if (recipe.structural_overrides.length > 0) {
    lines.push("", "### Structural Overrides");
    for (const ov of recipe.structural_overrides) {
      const parts: string[] = [`${ov.workbook_id}!${ov.sheet} -> ${ov.table_name}`];
      if (ov.header_rows?.length) parts.push(`header_rows=${JSON.stringify(ov.header_rows)}`);
      if (ov.exclude_rows?.length) parts.push(`exclude_rows=${JSON.stringify(ov.exclude_rows)}`);
      if (ov.unit_map && Object.keys(ov.unit_map).length > 0) parts.push(`unit_map=${JSON.stringify(ov.unit_map)}`);
      if (ov.include_hidden_rows !== undefined) parts.push(`include_hidden_rows=${String(ov.include_hidden_rows)}`);
      if (ov.summary_row_strategy) parts.push(`summary_row_strategy=${ov.summary_row_strategy}`);
      lines.push(`- ${parts.join(" | ")}`);
    }
  }

  if (recipe.gate_policies.length > 0) {
    lines.push("", "### Prior Gate Policies (re-verify source evidence before overriding)");
    for (const gp of recipe.gate_policies) {
      lines.push(`- ${gp.table_id} / ${gp.gate_id} (${gp.action}): ${gp.reason}`);
    }
  }

  if (recipe.reportDesignPlan) {
    lines.push("", "### Report 5-Token Visual Design Plan (attached to activeRecipe)");
    lines.push(`- palette: ${recipe.reportDesignPlan.palette}`);
    lines.push(`- typography: ${recipe.reportDesignPlan.typography}`);
    lines.push(`- layout_rhythm: ${recipe.reportDesignPlan.layout_rhythm}`);
    lines.push(`- chart_grammar: ${recipe.reportDesignPlan.chart_grammar}`);
    lines.push(`- tone_and_style: ${recipe.reportDesignPlan.tone_and_style}`);
  }

  lines.push("", `### Upfront Schema-Drift Detection: ${driftReport.severity.toUpperCase()}`);
  lines.push(driftReport.summary);
  if (driftReport.has_drift) {
    for (const item of driftReport.items) {
      lines.push(`- [${item.severity.toUpperCase()}][${item.kind}] ${item.message}`);
    }
    lines.push(
      "Review the schema drift above before normalizing or joining tables; adjust column mappings or confirm with the user if breaking drift impacts requested metrics.",
    );
  }

  return lines.join("\n");
}
