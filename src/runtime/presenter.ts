import {
  GATE_FORMULA_FIDELITY,
  GATE_HIDDEN_FILTER,
  GATE_POST_WRITE_XLSX,
  GATE_STRUCTURE,
  GATE_SUMMARY_RECONCILIATION,
  GATE_UNIT_SCALE,
  NOTICE_CAP_CLAMPED,
  TRAP_GHOST_GROUP,
  TRAP_INCOMPLETE_TRAILING_PERIOD,
  TRAP_SMALL_BASE,
  TRAP_TABLE_SKEW,
  TRAP_TIME_SERIES_GAP,
  TRAP_TOP1_CONCENTRATION,
  TRAP_WHERE_GHOST_GROUP,
  type CriticVerdictRecord,
  type ExportDeliverableData,
  type GateTrapItem,
  type GateVerdict,
  type InspectWorkbookData,
  type NormalizeRegionData,
  type PeekRegionData,
  type QueryCanonicalData,
  type RequestClarificationData,
  type SearchWorkbookData,
  type ToolEnvelope,
  type TransformWorkbookData,
} from "../contracts.js";

export type PresenterLocale = "zh-CN" | "en-US";

export type SemanticCategory =
  | "explore"
  | "normalize"
  | "query"
  | "export"
  | "clarify"
  | "plan"
  | "other";

export interface SemanticToolStart {
  title: string;
  subtitle: string;
  category: SemanticCategory;
  icon: string;
}

export interface SemanticMetric {
  label: string;
  value: string;
}

export interface FocusTarget {
  sheet: string;
  startRow?: number;
  endRow?: number;
}

export interface SemanticToolEnd {
  title: string;
  summaryBadge: string;
  metrics: SemanticMetric[];
  focusTarget?: FocusTarget;
}

export interface SemanticGateOrTrap {
  label: string;
  severityLabel: string;
  description: string;
}

export interface SemanticCriticVerdict {
  label: string;
  statusLabel: string;
  summary: string;
  findings: Array<{
    label: string;
    severityLabel: string;
    detail: string;
    evidenceQueryId?: string | null;
  }>;
}

export function normalizeLocale(locale?: string): PresenterLocale {
  if (!locale) return "zh-CN";
  const lower = locale.trim().toLowerCase();
  if (lower.startsWith("en")) return "en-US";
  return "zh-CN";
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function truncateText(text: string, maxLen = 64): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return singleLine.slice(0, maxLen - 1) + "…";
}

export function parseRangeFocusTarget(sheet?: string, range?: string): FocusTarget | undefined {
  if (!sheet && !range) return undefined;
  let resolvedSheet = sheet ?? "";
  let rangePart = range ?? "";

  if (rangePart.includes("!")) {
    const bangIdx = rangePart.lastIndexOf("!");
    const rawSheet = rangePart.slice(0, bangIdx).replace(/^'(.*)'$/, "$1");
    if (!resolvedSheet) resolvedSheet = rawSheet;
    rangePart = rangePart.slice(bangIdx + 1);
  }

  if (!resolvedSheet) return undefined;

  const match = /([A-Z]{1,3})(\d+)(?::([A-Z]{1,3})(\d+))?/i.exec(rangePart);
  if (!match) {
    return { sheet: resolvedSheet };
  }
  const startRow = Number(match[2]);
  const endRow = match[4] ? Number(match[4]) : startRow;
  return {
    sheet: resolvedSheet,
    ...(Number.isFinite(startRow) ? { startRow } : {}),
    ...(Number.isFinite(endRow) ? { endRow } : {}),
  };
}

const TOOL_META: Record<
  string,
  { zhTitle: string; enTitle: string; category: SemanticCategory; icon: string }
> = {
  inspect_workbook: {
    zhTitle: "透视工作簿结构",
    enTitle: "Inspect workbook structure",
    category: "explore",
    icon: "compass",
  },
  search_workbook: {
    zhTitle: "跨表检索内容",
    enTitle: "Search workbook",
    category: "explore",
    icon: "search",
  },
  peek_region: {
    zhTitle: "查看局部单元格",
    enTitle: "Peek region",
    category: "explore",
    icon: "eye",
  },
  normalize_region: {
    zhTitle: "规范化数据区域",
    enTitle: "Normalize region",
    category: "normalize",
    icon: "table",
  },
  query_canonical: {
    zhTitle: "执行只读 SQL 取证",
    enTitle: "Query canonical tables",
    category: "query",
    icon: "database",
  },
  export_deliverable: {
    zhTitle: "导出分析交付物",
    enTitle: "Export deliverable",
    category: "export",
    icon: "file-export",
  },
  transform_workbook: {
    zhTitle: "隔离沙箱生成衍生工作簿",
    enTitle: "Transform workbook (sandboxed)",
    category: "export",
    icon: "file-spreadsheet",
  },
  request_clarification: {
    zhTitle: "请求业务口径确认",
    enTitle: "Request clarification",
    category: "clarify",
    icon: "help-circle",
  },
  update_plan: {
    zhTitle: "更新调查计划",
    enTitle: "Update investigation plan",
    category: "plan",
    icon: "list-checks",
  },
};

export function presentToolStart(
  toolName: string,
  args: unknown,
  locale: PresenterLocale | string = "zh-CN",
): SemanticToolStart {
  const loc = normalizeLocale(locale);
  const a = asObj(args);
  const meta = TOOL_META[toolName] ?? {
    zhTitle: toolName,
    enTitle: toolName,
    category: "other" as SemanticCategory,
    icon: "wrench",
  };
  const title = loc === "zh-CN" ? meta.zhTitle : meta.enTitle;

  let subtitle = "";
  switch (toolName) {
    case "inspect_workbook": {
      const sheets = Array.isArray(a.sheets) ? (a.sheets as string[]) : [];
      subtitle =
        sheets.length > 0
          ? loc === "zh-CN"
            ? `工作表: ${sheets.join(", ")}`
            : `Sheets: ${sheets.join(", ")}`
          : loc === "zh-CN"
            ? "扫描全部工作表与候选区域"
            : "Scanning all sheets and candidate regions";
      break;
    }
    case "search_workbook": {
      const q = typeof a.query === "string" ? truncateText(a.query, 40) : "";
      subtitle = loc === "zh-CN" ? `关键词 "${q}"` : `Query "${q}"`;
      break;
    }
    case "peek_region": {
      const sheet = typeof a.sheet === "string" ? a.sheet : "";
      const range = typeof a.range === "string" ? a.range : "";
      subtitle = sheet && range ? `${sheet}!${range}` : sheet || range;
      break;
    }
    case "normalize_region": {
      const sheet = typeof a.sheet === "string" ? a.sheet : "";
      const target =
        typeof a.data_range === "string"
          ? a.data_range
          : typeof a.region_id === "string"
            ? a.region_id
            : "";
      const tableName = typeof a.table_name === "string" ? a.table_name : "";
      const src = sheet && target ? `${sheet}!${target}` : sheet || target;
      subtitle = tableName ? `${src} → ${tableName}` : src;
      break;
    }
    case "query_canonical": {
      const sql = typeof a.sql === "string" ? truncateText(a.sql, 64) : "";
      subtitle = sql;
      break;
    }
    case "export_deliverable": {
      const fmt = typeof a.format === "string" ? a.format : "deliverable";
      const out = typeof a.output_name === "string" ? a.output_name : "";
      subtitle = out ? `${fmt} (${out})` : fmt;
      break;
    }
    case "transform_workbook": {
      const out = typeof a.output_filename === "string" ? a.output_filename : "derived.xlsx";
      const mode = typeof a.write_mode === "string" ? a.write_mode : "clean_rebuild";
      subtitle = `${out} (${mode})`;
      break;
    }
    case "request_clarification": {
      const amb = typeof a.ambiguity_type === "string" ? a.ambiguity_type : "caliber";
      const summary = typeof a.summary_with_findings === "string" ? truncateText(a.summary_with_findings, 48) : "";
      subtitle = summary ? `${amb}: ${summary}` : amb;
      break;
    }
    case "update_plan": {
      const steps = Array.isArray(a.steps) ? a.steps : [];
      const active = steps.find((s) => asObj(s).status === "in_progress");
      const activeTitle = active ? String(asObj(active).title ?? "") : "";
      subtitle =
        loc === "zh-CN"
          ? activeTitle
            ? `${steps.length} 步 · 当前: ${truncateText(activeTitle, 36)}`
            : `${steps.length} 个步骤`
          : activeTitle
            ? `${steps.length} steps · active: ${truncateText(activeTitle, 36)}`
            : `${steps.length} step(s)`;
      break;
    }
  }

  return {
    title,
    subtitle,
    category: meta.category,
    icon: meta.icon,
  };
}

export function presentToolEnd(
  toolName: string,
  args: unknown,
  envelope: ToolEnvelope<any> | undefined,
  durationMs: number | undefined,
  locale: PresenterLocale | string = "zh-CN",
): SemanticToolEnd {
  const loc = normalizeLocale(locale);
  const a = asObj(args);
  const meta = TOOL_META[toolName] ?? {
    zhTitle: toolName,
    enTitle: toolName,
    category: "other" as SemanticCategory,
    icon: "wrench",
  };
  const title = loc === "zh-CN" ? meta.zhTitle : meta.enTitle;
  const metrics: SemanticMetric[] = [];
  let focusTarget: FocusTarget | undefined;

  if (durationMs !== undefined && Number.isFinite(durationMs)) {
    metrics.push({
      label: loc === "zh-CN" ? "耗时" : "Duration",
      value: `${Math.round(durationMs)}ms`,
    });
  }

  if (toolName === "update_plan") {
    const steps = Array.isArray(a.steps) ? a.steps : [];
    const completed = steps.filter((s) => asObj(s).status === "completed").length;
    metrics.unshift({
      label: loc === "zh-CN" ? "进度" : "Progress",
      value: `${completed}/${steps.length}`,
    });
    return {
      title,
      summaryBadge:
        loc === "zh-CN"
          ? `计划已更新 (${completed}/${steps.length})`
          : `Plan updated (${completed}/${steps.length})`,
      metrics,
    };
  }

  if (!envelope) {
    return {
      title,
      summaryBadge: loc === "zh-CN" ? "已完成" : "Completed",
      metrics,
    };
  }

  if (envelope.status === "error" || envelope.status === "hard_blocked") {
    const errCode = envelope.error_code ?? envelope.status;
    const gateCount = envelope.gates_and_traps?.length ?? 0;
    if (gateCount > 0) {
      metrics.unshift({
        label: loc === "zh-CN" ? "门禁告警" : "Gate alerts",
        value: String(gateCount),
      });
    }
    if (toolName === "normalize_region" || toolName === "peek_region") {
      focusTarget = parseRangeFocusTarget(
        typeof a.sheet === "string" ? a.sheet : undefined,
        typeof a.data_range === "string"
          ? a.data_range
          : typeof a.range === "string"
            ? a.range
            : undefined,
      );
    }
    return {
      title,
      summaryBadge:
        envelope.status === "hard_blocked"
          ? loc === "zh-CN"
            ? `硬阻断 (${errCode})`
            : `Hard blocked (${errCode})`
          : loc === "zh-CN"
            ? `失败 (${errCode})`
            : `Error (${errCode})`,
      metrics,
      ...(focusTarget ? { focusTarget } : {}),
    };
  }

  switch (toolName) {
    case "inspect_workbook": {
      const d = envelope.data as InspectWorkbookData;
      const sheets = d.sheets ?? [];
      const hiddenTotal = sheets.reduce((acc, s) => acc + (s.hidden_rows ?? 0), 0);
      const formulaIssues = sheets.reduce(
        (acc, s) => acc + (s.formula_errors ?? 0) + (s.uncached_formulas ?? 0),
        0,
      );
      metrics.unshift(
        { label: loc === "zh-CN" ? "工作表" : "Sheets", value: String(sheets.length) },
        { label: loc === "zh-CN" ? "隐藏行" : "Hidden rows", value: String(hiddenTotal) },
        { label: loc === "zh-CN" ? "公式异常" : "Formula issues", value: String(formulaIssues) },
      );
      const summaryBadge =
        loc === "zh-CN"
          ? `${sheets.length} 张表 · ${hiddenTotal} 处隐藏行 · ${formulaIssues} 处公式异常`
          : `${sheets.length} sheet(s) · ${hiddenTotal} hidden · ${formulaIssues} formula issue(s)`;
      return { title, summaryBadge, metrics };
    }

    case "search_workbook": {
      const d = envelope.data as SearchWorkbookData;
      const count = d.total_matches ?? 0;
      const first = d.matches?.[0];
      if (first) {
        focusTarget = parseRangeFocusTarget(first.sheet, first.cell);
      }
      metrics.unshift({
        label: loc === "zh-CN" ? "命中数" : "Matches",
        value: d.truncated ? `${count}+` : String(count),
      });
      return {
        title,
        summaryBadge:
          loc === "zh-CN"
            ? `命中 ${count} 处${d.truncated ? "（已截断）" : ""}`
            : `${count} match(es)${d.truncated ? " (truncated)" : ""}`,
        metrics,
        ...(focusTarget ? { focusTarget } : {}),
      };
    }

    case "peek_region": {
      const d = envelope.data as PeekRegionData;
      const rowsReturned = d.rows_returned ?? 0;
      const hazardCount =
        (d.hazards?.hidden_rows ?? 0) +
        (d.hazards?.formula_errors ?? 0) +
        (d.hazards?.uncached_formulas ?? 0);
      focusTarget = parseRangeFocusTarget(d.sheet, d.range ?? (a.range as string | undefined));
      metrics.unshift(
        { label: loc === "zh-CN" ? "返回行数" : "Rows", value: String(rowsReturned) },
        { label: loc === "zh-CN" ? "区域隐患" : "Hazards", value: String(hazardCount) },
      );
      return {
        title,
        summaryBadge:
          loc === "zh-CN"
            ? `${d.sheet}!${d.range} · ${rowsReturned} 行 · ${hazardCount} 处隐患`
            : `${d.sheet}!${d.range} · ${rowsReturned} rows · ${hazardCount} hazard(s)`,
        metrics,
        ...(focusTarget ? { focusTarget } : {}),
      };
    }

    case "normalize_region": {
      const d = envelope.data as NormalizeRegionData;
      const excludedSummary = d.excluded_summary_rows?.length ?? 0;
      const excludedHidden = d.excluded_hidden_rows?.length ?? 0;
      const basisLabel =
        d.verification_basis === "reconciled"
          ? loc === "zh-CN"
            ? "勾稽通过"
            : "reconciled"
          : d.verification_basis === "mismatch"
            ? loc === "zh-CN"
              ? "存在勾稽差异"
              : "reconciliation mismatch"
            : loc === "zh-CN"
              ? "无源合计行"
              : "no source checksum";
      focusTarget = parseRangeFocusTarget(d.sheet, d.source_range);
      metrics.unshift(
        { label: loc === "zh-CN" ? "规范表" : "Table", value: d.table_id },
        { label: loc === "zh-CN" ? "数据行" : "Rows", value: String(d.row_count) },
        { label: loc === "zh-CN" ? "排除小计" : "Summaries excluded", value: String(excludedSummary) },
        { label: loc === "zh-CN" ? "排除隐藏" : "Hidden excluded", value: String(excludedHidden) },
      );
      const statusTag =
        envelope.status === "soft_blocked"
          ? loc === "zh-CN"
            ? "软阻断"
            : "soft_blocked"
          : basisLabel;
      return {
        title,
        summaryBadge:
          loc === "zh-CN"
            ? `${d.table_id} · ${d.row_count} 行 · 排除 ${excludedSummary} 条小计 · ${statusTag}`
            : `${d.table_id} · ${d.row_count} rows · ${excludedSummary} summaries excluded · ${statusTag}`,
        metrics,
        ...(focusTarget ? { focusTarget } : {}),
      };
    }

    case "query_canonical": {
      const d = envelope.data as QueryCanonicalData;
      const gran = d.provenance?.granularity ?? "query_scoped";
      const trapsCount = d.query_traps?.length ?? 0;
      metrics.unshift(
        { label: loc === "zh-CN" ? "句柄" : "Handle", value: `[${d.query_id}]` },
        { label: loc === "zh-CN" ? "结果行数" : "Rows", value: String(d.total_rows) },
        { label: loc === "zh-CN" ? "溯源粒度" : "Provenance", value: gran },
      );
      if (trapsCount > 0) {
        metrics.push({ label: loc === "zh-CN" ? "陷阱提示" : "Traps", value: String(trapsCount) });
      }
      return {
        title,
        summaryBadge:
          loc === "zh-CN"
            ? `[${d.query_id}] ${d.total_rows} 行 · ${gran}${trapsCount > 0 ? ` · ${trapsCount} 项陷阱提示` : ""}`
            : `[${d.query_id}] ${d.total_rows} row(s) · ${gran}${trapsCount > 0 ? ` · ${trapsCount} trap(s)` : ""}`,
        metrics,
      };
    }

    case "export_deliverable": {
      const d = envelope.data as ExportDeliverableData;
      metrics.unshift({
        label: loc === "zh-CN" ? "格式" : "Format",
        value: d.format,
      });
      if (d.degraded_reason) {
        metrics.push({
          label: loc === "zh-CN" ? "降级说明" : "Degraded",
          value: d.degraded_reason,
        });
      }
      return {
        title,
        summaryBadge:
          loc === "zh-CN"
            ? `已导出 ${d.format}${d.degraded_reason ? "（安全副本降级）" : ""}`
            : `Exported ${d.format}${d.degraded_reason ? " (degraded)" : ""}`,
        metrics,
      };
    }

    case "transform_workbook": {
      const d = envelope.data as Partial<TransformWorkbookData>;
      const gateStatus = d.post_write_gate?.status ?? "WARN";
      const recalc = d.recalc_status ?? "no_formulas";
      metrics.unshift(
        { label: loc === "zh-CN" ? "写后门禁" : "Post-Write Gate", value: gateStatus },
        { label: loc === "zh-CN" ? "重算状态" : "Recalc", value: recalc },
      );
      return {
        title,
        summaryBadge:
          loc === "zh-CN"
            ? `${d.filename ?? "衍生表"} · 门禁 ${gateStatus} · ${recalc}`
            : `${d.filename ?? "derived.xlsx"} · Gate ${gateStatus} · ${recalc}`,
        metrics,
      };
    }

    case "request_clarification": {
      const d = envelope.data as RequestClarificationData;
      metrics.unshift(
        { label: loc === "zh-CN" ? "已选口径" : "Selected", value: d.selected_option_id },
        { label: loc === "zh-CN" ? "模式" : "Mode", value: d.mode },
      );
      return {
        title,
        summaryBadge:
          loc === "zh-CN"
            ? `已确认口径: ${d.selected_option_id}${d.assumed ? " (默认假设)" : ""}`
            : `Clarified: ${d.selected_option_id}${d.assumed ? " (assumed)" : ""}`,
        metrics,
      };
    }

    default:
      return {
        title,
        summaryBadge: String(envelope.status),
        metrics,
      };
  }
}

const GATE_TRAP_LABELS: Record<string, { zh: string; en: string }> = {
  [GATE_STRUCTURE]: { zh: "G1 结构与多级表头门禁", en: "G1 Structure & Multi-Level Headers" },
  [GATE_SUMMARY_RECONCILIATION]: { zh: "G2 分层小计隔离与账实勾稽", en: "G2 Summary Isolation & Reconciliation" },
  [GATE_HIDDEN_FILTER]: { zh: "G3 隐藏行列与筛选态披露", en: "G3 Hidden Rows/Cols & Filter Disclosure" },
  [GATE_FORMULA_FIDELITY]: { zh: "G4 公式保真与编码/日期保护", en: "G4 Formula Fidelity & Date/ID Protection" },
  [GATE_UNIT_SCALE]: { zh: "G5 单位与量纲冲突检测", en: "G5 Unit & Scale Consistency" },
  [TRAP_GHOST_GROUP]: { zh: "分析陷阱：幽灵分组（空格/大小写/全半角差异）", en: "Trap: Ghost Group (whitespace/case/width)" },
  [TRAP_WHERE_GHOST_GROUP]: { zh: "查询陷阱：WHERE 过滤漏掉幽灵变体", en: "Trap: WHERE Filter Missed Ghost Variants" },
  [TRAP_TIME_SERIES_GAP]: { zh: "分析陷阱：时间序列断档", en: "Trap: Time-Series Gap" },
  [TRAP_INCOMPLETE_TRAILING_PERIOD]: { zh: "分析陷阱：末尾周期数据不完整", en: "Trap: Incomplete Trailing Period" },
  [TRAP_TABLE_SKEW]: { zh: "分析陷阱：数值分布严重偏态", en: "Trap: Severe Distribution Skew" },
  [TRAP_SMALL_BASE]: { zh: "分析陷阱：小基数比例（N < 30）", en: "Trap: Small-Base Rate (N < 30)" },
  [TRAP_TOP1_CONCENTRATION]: { zh: "分析陷阱：头部集中度过高（> 60%）", en: "Trap: High Top-1 Concentration (> 60%)" },
  [NOTICE_CAP_CLAMPED]: { zh: "系统提示：返回行数已按安全上限截断", en: "Notice: Output Clamped to Safe Cap" },
  [GATE_POST_WRITE_XLSX]: { zh: "写后门禁：衍生工作簿版式与公式校验", en: "Post-Write Gate: Derived Workbook Layout & Formula Verification" },
};

const SEVERITY_LABELS: Record<string, { zh: string; en: string }> = {
  HARD_BLOCK: { zh: "硬阻断", en: "Hard Block" },
  SOFT_BLOCK: { zh: "软阻断", en: "Soft Block" },
  CLARIFY: { zh: "需确认", en: "Clarify" },
  WARN: { zh: "警告", en: "Warning" },
  INFO: { zh: "提示", en: "Info" },
  PASS: { zh: "通过", en: "Pass" },
  FAIL: { zh: "不通过", en: "Fail" },
  HIGH: { zh: "高风险", en: "High" },
  MEDIUM: { zh: "中风险", en: "Medium" },
  LOW: { zh: "低风险", en: "Low" },
};

export function presentGateOrTrap(
  item: GateTrapItem | GateVerdict,
  locale: PresenterLocale | string = "zh-CN",
): SemanticGateOrTrap {
  const loc = normalizeLocale(locale);
  const isGateVerdict = "gate_id" in item;
  const id = isGateVerdict ? item.gate_id : item.id;
  const rawSeverity = isGateVerdict ? item.verdict : item.severity;

  const knownLabel = GATE_TRAP_LABELS[id];
  const label = knownLabel ? (loc === "zh-CN" ? knownLabel.zh : knownLabel.en) : id;

  const sevKey = String(rawSeverity).toUpperCase();
  const knownSev = SEVERITY_LABELS[sevKey];
  let severityLabel = knownSev ? (loc === "zh-CN" ? knownSev.zh : knownSev.en) : sevKey;
  if (item.overridden) {
    severityLabel += loc === "zh-CN" ? "（已覆写）" : " (Overridden)";
  }

  let description = item.message ?? label;
  if (item.overridden && item.override_reason) {
    description +=
      loc === "zh-CN"
        ? ` [覆写理由: ${item.override_reason}]`
        : ` [Override: ${item.override_reason}]`;
  }

  return {
    label,
    severityLabel,
    description,
  };
}

const CRITIC_FINDING_LABELS: Record<string, { zh: string; en: string }> = {
  claim_sql_mismatch: { zh: "结论与 SQL 结果不一致", en: "Claim-SQL Mismatch" },
  unexecuted_caliber: { zh: "口径未通过 SQL 执行验证", en: "Unexecuted Caliber" },
  sample_overlap: { zh: "样本重叠或重复计数风险", en: "Sample Overlap / Double Counting" },
  derived_or_window_bias: { zh: "派生指标或时间窗口偏差", en: "Derived Metric / Window Bias" },
};

export function presentCriticVerdict(
  verdict: CriticVerdictRecord,
  locale: PresenterLocale | string = "zh-CN",
): SemanticCriticVerdict {
  const loc = normalizeLocale(locale);
  const statusKey = verdict.status.toUpperCase();
  const statusLabel = SEVERITY_LABELS[statusKey]
    ? loc === "zh-CN"
      ? SEVERITY_LABELS[statusKey].zh
      : SEVERITY_LABELS[statusKey].en
    : verdict.status;

  const label =
    loc === "zh-CN"
      ? `独立 Critic 质控（第 ${verdict.attempt} 轮）`
      : `Independent Critic Verification (Attempt ${verdict.attempt})`;

  const summary =
    loc === "zh-CN"
      ? `判定: ${statusLabel} · 发现 ${verdict.findings.length} 项`
      : `Verdict: ${statusLabel} · ${verdict.findings.length} finding(s)`;

  const findings = verdict.findings.map((f) => {
    const fMeta = CRITIC_FINDING_LABELS[f.kind];
    const fLabel = fMeta ? (loc === "zh-CN" ? fMeta.zh : fMeta.en) : f.kind;
    const sevKey = f.severity.toUpperCase();
    const fSev = SEVERITY_LABELS[sevKey]
      ? loc === "zh-CN"
        ? SEVERITY_LABELS[sevKey].zh
        : SEVERITY_LABELS[sevKey].en
      : f.severity;
    return {
      label: fLabel,
      severityLabel: fSev,
      detail: f.detail,
      evidenceQueryId: f.evidence_query_id ?? null,
    };
  });

  return {
    label,
    statusLabel,
    summary,
    findings,
  };
}
