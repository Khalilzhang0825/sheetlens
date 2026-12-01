import {
  ERROR_CODES,
  type AmbiguityPointRecord,
  type AuditTableEntry,
  type GateOverrideRecord,
  type GateTrapItem,
  type Provenance,
  type QueryColumn,
  type ReconciliationMismatch,
} from "../contracts.js";
import type { SessionLedger } from "./ledger.js";

export interface ReportDesignPlan {
  palette: string;
  typography: string;
  layout_rhythm: string;
  chart_grammar: string;
  tone_and_style: string;
}

export interface PlannedChartSpec {
  title: string;
  chart_type: string;
  query_id?: string;
  question?: string;
}

export interface ReportOutlinePlan {
  audience: string;
  headline_conclusions: string[];
  planned_charts: PlannedChartSpec[];
  visual_direction: ReportDesignPlan;
}

export interface ReferenceStyleInput {
  kind: "html" | "text" | "screenshot_description";
  content: string;
  label?: string;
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

export interface VerifiedBundleWorkbook {
  workbook_id: string;
  filename: string;
  format: string;
  sheet_names: string[];
}

export interface VerifiedBundleQuery {
  query_id: string;
  sql: string;
  table_ids: string[];
  columns: QueryColumn[];
  total_rows: number;
  rows: Record<string, unknown>[];
  truncated: boolean;
  provenance: Provenance;
  query_traps: GateTrapItem[];
}

export interface VerifiedDataBundle {
  bundle_version: "1";
  session_id: string;
  generated_at: string;
  title?: string;
  workbooks: VerifiedBundleWorkbook[];
  tables: AuditTableEntry[];
  queries: VerifiedBundleQuery[];
  gate_overrides: GateOverrideRecord[];
  analytical_traps: GateTrapItem[];
  reconciliation_mismatches: ReconciliationMismatch[];
  ambiguity_points: AmbiguityPointRecord[];
  unverified_by_sql: boolean;
  brief: {
    user_brief?: string;
    audience?: string;
    language?: string;
    style_preferences?: string;
    outline?: ReportOutlinePlan;
    design_plan?: ReportDesignPlan;
  };
  reference_style_summary?: ReferenceStyleSummary;
}

export interface BuildVerifiedDataBundleOptions {
  ledger: SessionLedger;
  queryIds?: readonly string[];
  title?: string;
  userBrief?: string;
  audience?: string;
  language?: string;
  stylePreferences?: string;
  outline?: ReportOutlinePlan;
  designPlan?: ReportDesignPlan;
  referenceStyle?: ReferenceStyleInput | ReferenceStyleSummary;
  maxRowsPerQuery?: number;
}

const DEFAULT_MAX_ROWS_PER_QUERY = 50;

export function isReferenceStyleSummary(value: unknown): value is ReferenceStyleSummary {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as Partial<ReferenceStyleSummary>).distilled === true &&
    typeof (value as Partial<ReferenceStyleSummary>).palette === "object"
  );
}

function clampString(text: string, maxLen: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trim()}…`;
}

function normalizeHex(raw: string): string | null {
  const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(raw.trim());
  if (!m) return null;
  const digits = m[1];
  if (digits.length === 3) {
    return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`.toLowerCase();
  }
  return `#${digits.toLowerCase()}`;
}

function isLightHex(hex: string): boolean {
  const norm = normalizeHex(hex);
  if (!norm) return false;
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  return lum >= 225;
}

function isDarkNeutralHex(hex: string): boolean {
  const norm = normalizeHex(hex);
  if (!norm) return false;
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const spread = Math.max(r, g, b) - Math.min(r, g, b);
  return lum < 80 && spread < 40;
}

function isWarmAlertHex(hex: string): boolean {
  const norm = normalizeHex(hex);
  if (!norm) return false;
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  return r >= 150 && r - g >= 50 && r - b >= 50;
}

function extractCssVariables(css: string): Record<string, string> {
  const vars: Record<string, string> = {};
  const varRe = /--([a-zA-Z0-9_-]+)\s*:\s*([^;}{]+);/g;
  let m: RegExpExecArray | null;
  while ((m = varRe.exec(css)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (!/https?:\/\//i.test(val) && val.length <= 120) {
      vars[key] = val;
    }
  }
  return vars;
}

function extractCssVarHex(vars: Record<string, string>, patterns: readonly RegExp[]): string | null {
  for (const pat of patterns) {
    for (const [k, v] of Object.entries(vars)) {
      if (pat.test(k)) {
        const hexMatch = /#[0-9a-fA-F]{3,6}\b/.exec(v);
        if (hexMatch) {
          const norm = normalizeHex(hexMatch[0]);
          if (norm) return norm;
        }
      }
    }
  }
  return null;
}

function extractAllHexColors(text: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const hexRe = /#[0-9a-fA-F]{3,6}\b/g;
  let m: RegExpExecArray | null;
  while ((m = hexRe.exec(text)) !== null) {
    const norm = normalizeHex(m[0]);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      ordered.push(norm);
      if (ordered.length >= 16) break;
    }
  }
  return ordered;
}

function extractHtmlStyles(html: string): string {
  const chunks: string[] = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let m: RegExpExecArray | null;
  while ((m = styleRe.exec(html)) !== null) {
    chunks.push(m[1]);
    if (chunks.join("\n").length > 48_000) break;
  }
  return chunks.join("\n").slice(0, 48_000);
}

function extractHtmlHeadingsSample(html: string): string {
  const headings: string[] = [];
  const hRe = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gi;
  let m: RegExpExecArray | null;
  while ((m = hRe.exec(html)) !== null && headings.length < 6) {
    const clean = m[1].replace(/<[^>]+>/g, " ").replace(/https?:\/\/\S+/gi, "").trim();
    if (clean) {
      headings.push(clampString(clean, 80));
    }
  }
  return headings.join(" | ");
}

function countExternalUrls(raw: string): number {
  const matches = raw.match(/https?:\/\/[^\s"'<>)]+/gi);
  return matches ? matches.length : 0;
}

function stripUrlsAndTags(text: string): string {
  return text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/[^\s"'<>)]+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Distills an arbitrary uploaded reference HTML document (even 200KB+),
 * style guide text, or screenshot description into a compact 5-token
 * `ReferenceStyleSummary` safe for injection into `VerifiedDataBundle`.
 *
 * Guarantees:
 * - Never includes raw HTML markup, `<script>`, or external `http://`/`https://` URLs.
 * - Serialized output stays compact (< 2,500 chars) regardless of input size.
 */
export function distillReferenceStyle(input: ReferenceStyleInput): ReferenceStyleSummary {
  const raw = input.content ?? "";
  const originalBytes = Buffer.byteLength(raw, "utf8");
  const externalAssetsStripped = countExternalUrls(raw);

  const isHtml = input.kind === "html";
  const cssSource = isHtml ? extractHtmlStyles(raw) : raw.slice(0, 12_000);
  const cssVars = isHtml ? extractCssVariables(cssSource) : {};
  const textSample = isHtml
    ? extractHtmlHeadingsSample(raw)
    : clampString(stripUrlsAndTags(raw), 1500);
  const analysisCorpus = `${cssSource}\n${textSample}`;

  // 1. Palette token
  const hexes = extractAllHexColors(cssSource);
  const bgFromVar = extractCssVarHex(cssVars, [/^bg/, /background/, /canvas/, /page/]);
  const surfaceFromVar = extractCssVarHex(cssVars, [/surface/, /card/, /panel/]);
  const inkFromVar = extractCssVarHex(cssVars, [/ink/, /^text/, /fg/, /foreground/]);
  const accentFromVar = extractCssVarHex(cssVars, [/accent/, /primary/, /brand/]);
  const alertFromVar = extractCssVarHex(cssVars, [/alert/, /danger/, /warn/, /error/, /negative/]);
  const mutedFromVar = extractCssVarHex(cssVars, [/muted/, /subtle/, /secondary/]);

  const bgFromCss = (() => {
    const m = /background(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,6})/i.exec(cssSource);
    return m ? normalizeHex(m[1]) : null;
  })();
  const inkFromCss = (() => {
    const m = /(?:^|[;{]\s*)color\s*:\s*(#[0-9a-fA-F]{3,6})/i.exec(cssSource);
    return m ? normalizeHex(m[1]) : null;
  })();

  const lightHex = hexes.find((h) => isLightHex(h));
  const darkHex = hexes.find((h) => isDarkNeutralHex(h));
  const alertHex = hexes.find((h) => isWarmAlertHex(h));
  const chromaticAccent = hexes.find(
    (h) => !isLightHex(h) && !isDarkNeutralHex(h) && !isWarmAlertHex(h),
  );

  const lowerAll = analysisCorpus.toLowerCase();
  const namedAccent =
    /\bnavy\b|深蓝|海蓝/.test(lowerAll)
      ? "#102a43"
      : /\bemerald\b|\bgreen\b|墨绿|翡翠/.test(lowerAll)
        ? "#0f766e"
        : /\bburgundy\b|\bwine\b|酒红/.test(lowerAll)
          ? "#881337"
          : /\bamber\b|\bgold\b|琥珀|暖金/.test(lowerAll)
            ? "#b45309"
            : "#0f4c81";

  const background =
    bgFromVar ?? bgFromCss ?? lightHex ?? (/\bwhite\b|白底|纯白/.test(lowerAll) ? "#ffffff" : "#faf8f5");
  const surface = surfaceFromVar ?? (background === "#ffffff" ? "#f8fafc" : "#ffffff");
  const primaryInk = inkFromVar ?? inkFromCss ?? darkHex ?? "#1c2536";
  const accent = accentFromVar ?? chromaticAccent ?? namedAccent;
  const alert = alertFromVar ?? alertHex ?? "#c0392b";
  const muted = mutedFromVar ?? "#64748b";
  const detectedColors = [...new Set([background, surface, primaryInk, accent, alert, ...hexes])].slice(0, 6);

  // 2. Typography token
  const fontFamilyMatch = /font-family\s*:\s*([^;}{]+)/i.exec(cssSource);
  const rawFontStack = fontFamilyMatch
    ? clampString(fontFamilyMatch[1].replace(/https?:\/\/\S+/gi, "").replace(/['"]/g, ""), 90)
    : "";
  const isSerif = /\bserif\b|宋体|明体|georgia|times|editorial/i.test(
    `${rawFontStack} ${textSample}`,
  ) && !/sans-serif/i.test(rawFontStack || "");
  const fontFamilyHint = rawFontStack
    ? `${rawFontStack} (offline CJK/Latin fallback)`
    : isSerif
      ? "Editorial serif headings + offline system CJK/Latin sans body"
      : "Offline system CJK + Latin sans-serif (PingFang SC, Noto Sans CJK SC, Microsoft YaHei, system-ui)";

  const headingStyle = isSerif
    ? "High-contrast serif executive headings with tight tracking"
    : /font-weight\s*:\s*(700|800|bold)/i.test(cssSource) || /bold|醒目|加粗/i.test(lowerAll)
      ? "Bold sans-serif conclusion headlines with clear typographic hierarchy"
      : "Clean medium-bold editorial headings with restrained metadata captions";

  const hasTabular = /tabular-nums|等宽数字/i.test(analysisCorpus);
  const numericStyle = hasTabular
    ? "font-variant-numeric: tabular-nums; right-aligned numeric columns"
    : "font-variant-numeric: tabular-nums (enforced for financial legibility)";

  const density = /compact|dense|紧凑|高密度/i.test(lowerAll)
    ? "compact analytical density"
    : /generous|spacious|airy|留白|呼吸感/i.test(lowerAll)
      ? "generous editorial whitespace"
      : "balanced executive readability";

  // 3. Layout & Rhythm token
  const hasGrid = /display\s*:\s*grid|grid-template-columns|\bgrid\b|栅格|网格/i.test(analysisCorpus);
  const hasFlex = /display\s*:\s*flex|\bflex\b/i.test(analysisCorpus);
  const maxWidthMatch = /max-width\s*:\s*([0-9]+(?:px|rem|ch|%))/i.exec(cssSource);
  const structure = hasGrid
    ? "Multi-column CSS Grid KPI band + structured analytical sections"
    : hasFlex
      ? "Flexible horizontal summary strip + vertical narrative sections"
      : "Single-column executive memo with structured KPI header and visual blocks";
  const maxWidthHint = maxWidthMatch ? maxWidthMatch[1] : "1080px";
  const spacingDensity = /generous|spacious|留白/i.test(lowerAll)
    ? "generous section breathing room (24–32px rhythm)"
    : /compact|紧凑/i.test(lowerAll)
      ? "tight operational rhythm (12–16px rhythm)"
      : "balanced consulting rhythm (20–28px rhythm)";
  const sectionCadence = "Conclusion-first hero -> KPI strip -> baseline & visual evidence -> collapsible audit appendix";

  // 4. Card & Table style token
  const radiusMatch = /border-radius\s*:\s*([0-9]+(?:px|rem))/i.exec(cssSource);
  const hasShadow = /box-shadow\s*:\s*(?!none)[^;}{]+/i.test(cssSource) || /\bshadow\b|阴影/i.test(lowerAll);
  const hasHairline = /hairline|1px\s+solid|border-bottom|细线|极简线/i.test(analysisCorpus);
  const hasZebra = /nth-child\(even\)|nth-child\(odd\)|zebra|斑马纹/i.test(analysisCorpus);
  const cardSurface = hasShadow
    ? "Elevated surface cards with subtle depth shadow"
    : "Flat crisp surface cards with restrained 1px hairline dividers";
  const borderRadiusHint = radiusMatch ? `${radiusMatch[1]} rounded corners` : "8px restrained corner radius";
  const shadowHint = hasShadow ? "subtle ambient card shadow" : "flat hairline elevation (print-friendly)";
  const tableBorders = hasHairline
    ? hasZebra
      ? "crisp hairline horizontal borders with subtle zebra tint"
      : "crisp hairline horizontal table borders (no heavy vertical gridlines)"
    : hasZebra
      ? "clean borderless rows with subtle alternating row shading"
      : "clean horizontal divider rules with sticky header alignment";

  // 5. Tone token
  const hasCjk = /[\u4e00-\u9fff]/.test(textSample || raw.slice(0, 4000));
  const isBoard = /board|executive|mckinsey|cfo|ceo|董事|高管|管理层|决策|复盘/i.test(analysisCorpus);
  const isAudit = /audit|compliance|reconcil|审计|对账|风控|合规/i.test(analysisCorpus);
  const voice = isBoard
    ? hasCjk
      ? "中文管理层咨询顾问口径（结论先行、克制量化）"
      : "Executive consulting brief (conclusion-first, quantified)"
    : isAudit
      ? hasCjk
        ? "严谨财务审计口径（事实与判断分离、异常直述）"
        : "Rigorous financial audit tone (facts separated from recommendations)"
      : hasCjk
        ? "清晰业务分析简报口径（直指重点、行动导向）"
        : "Crisp business analysis briefing (insight-led, action-oriented)";
  const formality = isBoard
    ? "executive boardroom formal"
    : isAudit
      ? "formal audit precision"
      : "professional analytical";
  const headlineStyle = "Assertion-driven thesis headlines stating quantified takeaway + impact";

  const summary: ReferenceStyleSummary = {
    distilled: true,
    source_kind: input.kind,
    ...(input.label ? { label: clampString(input.label, 80) } : {}),
    original_bytes: originalBytes,
    distilled_chars: 0,
    external_assets_stripped: externalAssetsStripped,
    palette: {
      background,
      surface,
      primary_ink: primaryInk,
      accent,
      alert,
      muted,
      detected_colors: detectedColors,
    },
    typography: {
      font_family_hint: clampString(fontFamilyHint, 140),
      heading_style: clampString(headingStyle, 120),
      numeric_style: clampString(numericStyle, 100),
      density: clampString(density, 60),
    },
    layout_rhythm: {
      structure: clampString(structure, 120),
      spacing_density: clampString(spacingDensity, 100),
      max_width_hint: clampString(maxWidthHint, 24),
      section_cadence: clampString(sectionCadence, 120),
    },
    card_table_style: {
      card_surface: clampString(cardSurface, 100),
      border_radius_hint: clampString(borderRadiusHint, 60),
      shadow_hint: clampString(shadowHint, 80),
      table_borders: clampString(tableBorders, 110),
    },
    tone: {
      voice: clampString(voice, 100),
      formality: clampString(formality, 60),
      headline_style: clampString(headlineStyle, 100),
    },
  };

  summary.distilled_chars = JSON.stringify(summary).length;
  return summary;
}

function deduplicateTraps(traps: readonly GateTrapItem[]): GateTrapItem[] {
  const seen = new Set<string>();
  const out: GateTrapItem[] = [];
  for (const t of traps) {
    const key = `${t.kind}|${t.id}|${t.table_id ?? ""}|${t.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(structuredClone(t));
    }
  }
  return out;
}

/**
 * Packs a compact, authoritative `VerifiedDataBundle` from `SessionLedger`
 * containing ONLY verified cached query data, 3-tier Cell Provenance,
 * gate overrides, Analytical Traps, Reconciliation Mismatches, user brief,
 * and a distilled 5-token reference style summary.
 *
 * Never embeds raw analyst conversation transcripts, `peek_region` dumps,
 * or raw reference HTML documents.
 */
export function buildVerifiedDataBundle(options: BuildVerifiedDataBundleOptions): VerifiedDataBundle {
  const { ledger } = options;
  const maxRows = Math.max(1, options.maxRowsPerQuery ?? DEFAULT_MAX_ROWS_PER_QUERY);

  const requestedIds =
    options.queryIds && options.queryIds.length > 0
      ? [...new Set(options.queryIds.map((id) => id.trim()).filter(Boolean))]
      : [...ledger.executedQueries.keys()];

  const missingIds = requestedIds.filter((qid) => !ledger.hasQueryId(qid));
  if (missingIds.length > 0) {
    throw new Error(
      `${ERROR_CODES.UNKNOWN_QUERY_ID}: VerifiedDataBundle references unknown query_id(s): ${missingIds.join(", ")}.`,
    );
  }

  const queries: VerifiedBundleQuery[] = [];
  const referencedTableIds = new Set<string>();
  const collectedTraps: GateTrapItem[] = [];

  for (const qid of requestedIds) {
    const rec = ledger.executedQueries.get(qid)!;
    for (const tid of rec.table_ids) {
      referencedTableIds.add(tid);
    }
    const rows = rec.preview_rows.slice(0, maxRows).map((r) => structuredClone(r));
    const truncated = rec.truncated || rec.preview_rows.length > maxRows;
    queries.push({
      query_id: rec.query_id,
      sql: rec.sql,
      table_ids: [...rec.table_ids],
      columns: structuredClone(rec.columns),
      total_rows: rec.total_rows,
      rows,
      truncated,
      provenance: structuredClone(rec.provenance),
      query_traps: structuredClone(rec.query_traps),
    });
    collectedTraps.push(...rec.query_traps);
  }

  const scopedTables = referencedTableIds.size > 0 ? [...referencedTableIds] : undefined;
  const snapshot = ledger.buildAuditLedgerSnapshot(scopedTables);

  for (const table of snapshot.tables) {
    if (Array.isArray(table.table_traps)) {
      collectedTraps.push(...table.table_traps);
    }
  }

  const workbooks: VerifiedBundleWorkbook[] = [];
  if (ledger.workbooks.size > 0) {
    for (const wb of ledger.workbooks.values()) {
      workbooks.push({
        workbook_id: wb.workbook_id,
        filename: wb.filename,
        format: wb.format,
        sheet_names: [...(wb.sheet_names ?? [])],
      });
    }
  } else if (ledger.workbookMeta) {
    workbooks.push({
      workbook_id: ledger.workbookMeta.workbook_id ?? "wb_01",
      filename: ledger.workbookMeta.workbook_name,
      format: ledger.workbookMeta.format,
      sheet_names: ledger.workbookMeta.sheets.map((s) => s.name),
    });
  }

  const referenceStyleSummary = options.referenceStyle
    ? isReferenceStyleSummary(options.referenceStyle)
      ? structuredClone(options.referenceStyle)
      : distillReferenceStyle(options.referenceStyle)
    : undefined;

  return {
    bundle_version: "1",
    session_id: ledger.sessionId,
    generated_at: new Date().toISOString(),
    ...(options.title ? { title: options.title } : {}),
    workbooks,
    tables: structuredClone(snapshot.tables),
    queries,
    gate_overrides: structuredClone(snapshot.gate_overrides),
    analytical_traps: deduplicateTraps(collectedTraps),
    reconciliation_mismatches: structuredClone(snapshot.reconciliation_mismatches),
    ambiguity_points: structuredClone(snapshot.ambiguity_points),
    unverified_by_sql: queries.length === 0 || snapshot.unverified_by_sql,
    brief: {
      ...(options.userBrief ? { user_brief: options.userBrief } : {}),
      ...(options.audience ? { audience: options.audience } : {}),
      ...(options.language ? { language: options.language } : {}),
      ...(options.stylePreferences ? { style_preferences: options.stylePreferences } : {}),
      ...(options.outline ? { outline: structuredClone(options.outline) } : {}),
      ...(options.designPlan ? { design_plan: structuredClone(options.designPlan) } : {}),
    },
    ...(referenceStyleSummary ? { reference_style_summary: referenceStyleSummary } : {}),
  };
}
