import React, { useMemo, useState } from "react";
import {
  withClientIdParam,
  type AuditTrailerView,
  type CriticVerdictRecord,
  type DeliverableEntry,
  type LedgerTableView,
} from "../lib/api";
import { t, type UiLocale } from "../lib/i18n";

interface AuditRiskTabProps {
  sessionId: string | null;
  deliverables: DeliverableEntry[];
  auditTrailer: AuditTrailerView | null;
  tables: Record<string, LedgerTableView>;
  criticVerdicts: CriticVerdictRecord[];
  locale: UiLocale;
  onJumpQuery: (queryId: string) => void;
  onDownloadBundleZip: () => Promise<void>;
}

interface RiskCard {
  id: string;
  severity: "high" | "medium" | "low";
  category: string;
  title: string;
  detail: string;
}

export function AuditRiskTab({
  sessionId,
  deliverables,
  auditTrailer,
  tables,
  criticVerdicts,
  locale,
  onJumpQuery,
  onDownloadBundleZip,
}: AuditRiskTabProps) {
  const [bundling, setBundling] = useState(false);
  const [bundleError, setBundleError] = useState<string | null>(null);
  const latestCritic = criticVerdicts.length > 0 ? criticVerdicts[criticVerdicts.length - 1] : null;

  const handleBundleClick = async () => {
    if (!sessionId || bundling) return;
    setBundling(true);
    setBundleError(null);
    try {
      await onDownloadBundleZip();
    } catch (err) {
      console.warn("[SheetLens UI] Failed to download deliverable bundle.zip:", err);
      setBundleError(err instanceof Error ? err.message : String(err));
    } finally {
      setBundling(false);
    }
  };

  const riskCards = useMemo<RiskCard[]>(() => {
    const cards: RiskCard[] = [];

    // 1. Reconciliation mismatches
    for (const [idx, m] of (auditTrailer?.reconciliation_mismatches ?? []).entries()) {
      cards.push({
        id: `recon-${idx}`,
        severity: "high",
        category: locale === "zh" ? "汇总行对账偏差" : "Reconciliation Mismatch",
        title: `${m.table_id} · Row ${m.summary_row} (${m.column})`,
        detail:
          locale === "zh"
            ? `表内原记录汇总值 ${m.recorded ?? "空"} 与明细重算和 ${m.recomputed} 不一致。`
            : `Recorded summary ${m.recorded ?? "null"} differs from recomputed detail sum ${m.recomputed}.`,
      });
    }

    // 2. Hidden rows excluded
    for (const tbl of Object.values(tables)) {
      const hiddenCount = tbl.excluded_hidden_rows?.length ?? 0;
      if (hiddenCount > 0) {
        cards.push({
          id: `hidden-${tbl.table_id}`,
          severity: "medium",
          category: locale === "zh" ? "隐藏行隔离 (G3)" : "Hidden Rows (G3)",
          title: `${tbl.sheet} · ${tbl.table_id}`,
          detail:
            locale === "zh"
              ? `检测到 ${hiddenCount} 行隐藏数据，默认已排除在明细计算之外，请确认口径。`
              : `${hiddenCount} hidden row(s) detected and excluded from detail aggregation by default.`,
        });
      }

      for (const [oi, ov] of (tbl.gate_overrides ?? []).entries()) {
        cards.push({
          id: `override-${tbl.table_id}-${oi}`,
          severity: "medium",
          category: locale === "zh" ? "门禁豁免披露" : "Gate Override",
          title: `${ov.gate_id} · ${tbl.table_id}`,
          detail: ov.reason,
        });
      }

      for (const [ti, trap] of (tbl.table_traps ?? []).entries()) {
        cards.push({
          id: `trap-${tbl.table_id}-${ti}`,
          severity: trap.severity === "HARD_BLOCK" || trap.severity === "SOFT_BLOCK" ? "high" : "low",
          category: locale === "zh" ? "分析陷阱预警" : "Analytical Trap",
          title: `${trap.id} · ${tbl.table_id}`,
          detail: trap.message,
        });
      }
    }

    // 3. Audit trailer traps
    for (const [ti, trap] of (auditTrailer?.traps ?? []).entries()) {
      const dupId = `trailer-trap-${ti}`;
      if (!cards.some((c) => c.detail === trap.message)) {
        cards.push({
          id: dupId,
          severity: trap.severity === "WARN" ? "medium" : "low",
          category: locale === "zh" ? "查询陷阱预警" : "Query Trap",
          title: trap.id,
          detail: trap.message,
        });
      }
    }

    // 4. Deliverable degradation / warnings
    for (const d of deliverables) {
      if (d.degradedReason) {
        cards.push({
          id: `degraded-${d.filename}`,
          severity: "medium",
          category: locale === "zh" ? "写表降级披露" : "Write-Gate Notice",
          title: d.filename,
          detail: d.degradedReason,
        });
      }
    }

    return cards;
  }, [auditTrailer, tables, deliverables, locale]);

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto bg-stone-50/50 p-4 text-xs">
      {/* Independent Critic Verdict Card */}
      <section className="rounded-xl border border-stone-200 bg-white p-3.5 shadow-2xs">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-stone-900">{t(locale, "audit.criticVerdict")}</h3>
          {latestCritic ? (
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                latestCritic.status === "PASS"
                  ? "bg-emerald-100 text-emerald-800"
                  : latestCritic.status === "WARN"
                    ? "bg-amber-100 text-amber-900"
                    : "bg-rose-100 text-rose-800"
              }`}
            >
              {latestCritic.status === "PASS"
                ? locale === "zh"
                  ? "✓ 核验通过"
                  : "✓ Verified"
                : latestCritic.status === "WARN"
                  ? locale === "zh"
                    ? "⚠ 需复查"
                    : "⚠ Warning"
                  : locale === "zh"
                    ? "✕ 发现偏差"
                    : "✕ Mismatch"}
            </span>
          ) : (
            <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[10px] text-stone-500">
              {locale === "zh" ? "尚未触发复核" : "Not run yet"}
            </span>
          )}
        </div>

        {latestCritic && latestCritic.findings.length > 0 ? (
          <ul className="mt-2.5 space-y-2">
            {latestCritic.findings.map((f, i) => (
              <li
                key={i}
                className="rounded-lg border border-stone-200 bg-stone-50 p-2.5 text-[11px]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-stone-800">
                    [{f.severity.toUpperCase()}] {f.kind}
                  </span>
                  {f.evidence_query_id && (
                    <button
                      type="button"
                      onClick={() => onJumpQuery(f.evidence_query_id!)}
                      className="rounded bg-emerald-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-800 hover:bg-emerald-200"
                    >
                      [{f.evidence_query_id}]
                    </button>
                  )}
                </div>
                <p className="mt-1 text-stone-600">{f.summary || f.detail}</p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-[11px] text-stone-500">
            {latestCritic
              ? locale === "zh"
                ? "所有核心数值与执行口径均通过零先验复核。"
                : "All headline claims and executed calibers passed zero-prior Critic verification."
              : locale === "zh"
                ? "在底部工具栏将复核策略设为 smart 或 strict，系统将自动启用独立复核。"
                : "Set Verify Policy to smart or strict in the composer bar to run Independent Critic."}
          </p>
        )}
      </section>

      {/* Plain-Language Risk Cards */}
      <section className="rounded-xl border border-stone-200 bg-white p-3.5 shadow-2xs">
        <h3 className="text-xs font-semibold text-stone-900">
          {t(locale, "audit.riskCards")} ({riskCards.length})
        </h3>
        {riskCards.length === 0 ? (
          <p className="mt-2 text-[11px] text-stone-500">{t(locale, "audit.noRisks")}</p>
        ) : (
          <div className="mt-2.5 space-y-2">
            {riskCards.map((card) => (
              <div
                key={card.id}
                className={`rounded-lg border p-2.5 ${
                  card.severity === "high"
                    ? "border-rose-200 bg-rose-50/70"
                    : card.severity === "medium"
                      ? "border-amber-200 bg-amber-50/70"
                      : "border-stone-200 bg-stone-50"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-stone-900">{card.title}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                      card.severity === "high"
                        ? "bg-rose-200 text-rose-900"
                        : card.severity === "medium"
                          ? "bg-amber-200 text-amber-900"
                          : "bg-stone-200 text-stone-700"
                    }`}
                  >
                    {card.category}
                  </span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-stone-700">{card.detail}</p>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* One-Click Deliverable Downloads & .zip Bundle */}
      <section className="rounded-xl border border-stone-200 bg-white p-3.5 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-stone-900">
            {t(locale, "audit.deliverables")} ({deliverables.length})
          </h3>
          {sessionId && (
            <button
              type="button"
              disabled={bundling}
              onClick={() => void handleBundleClick()}
              className="rounded-md bg-emerald-700 px-3 py-1.5 text-[11px] font-semibold text-white shadow-2xs hover:bg-emerald-800 disabled:opacity-50"
            >
              {bundling ? t(locale, "audit.bundling") : `📦 ${t(locale, "audit.downloadBundleZip")}`}
            </button>
          )}
        </div>
        {bundleError && (
          <p className="mt-2 rounded bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700">
            {bundleError}
          </p>
        )}
        {deliverables.length === 0 ? (
          <p className="mt-2 text-[11px] text-stone-400">
            {locale === "zh" ? "暂无已生成的交付文件。" : "No deliverables generated yet."}
          </p>
        ) : (
          (() => {
            const isMeta = (name: string) =>
              name.toLowerCase().endsWith(".diff.json") || /^probe\d*\./i.test(name);
            const mainFiles = deliverables.filter((d) => !isMeta(d.filename));
            const techFiles = deliverables.filter((d) => isMeta(d.filename));
            const fileBadge = (name: string) => {
              const l = name.toLowerCase();
              if (l.endsWith(".xlsx") || l.endsWith(".xlsm"))
                return locale === "zh" ? "Excel 成品表" : "Excel Workbook";
              if (l.endsWith(".html")) return locale === "zh" ? "离线分析报告" : "HTML Report";
              if (l.endsWith(".csv")) return locale === "zh" ? "CSV 数据表" : "CSV Table";
              return locale === "zh" ? "附件" : "File";
            };
            return (
              <div className="mt-2.5 space-y-2.5">
                {mainFiles.length > 0 && (
                  <ul className="space-y-1.5">
                    {mainFiles.map((d) => (
                      <li
                        key={d.filename}
                        className="flex items-center justify-between gap-2 rounded-xl border border-stone-200 bg-stone-50/80 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-stone-900">
                            {d.filename}
                          </div>
                          <div className="text-[10px] text-stone-500">{fileBadge(d.filename)}</div>
                        </div>
                        {sessionId && (
                          <a
                            href={withClientIdParam(
                              `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(d.filename)}?download=1`,
                            )}
                            className="shrink-0 rounded-lg bg-stone-900 px-3 py-1 text-[11px] font-medium text-white hover:bg-stone-700"
                          >
                            {locale === "zh" ? "下载" : "Download"}
                          </a>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {techFiles.length > 0 && (
                  <details className="rounded-lg border border-stone-200/80 bg-stone-50/60 px-3 py-2">
                    <summary className="cursor-pointer text-[11px] font-medium text-stone-500 select-none hover:text-stone-800">
                      {locale === "zh"
                        ? `查看中间产物与技术附件 (${techFiles.length})`
                        : `Technical & intermediate files (${techFiles.length})`}
                    </summary>
                    <ul className="mt-2 space-y-1">
                      {techFiles.map((d) => (
                        <li
                          key={d.filename}
                          className="flex items-center justify-between gap-2 rounded-md bg-white px-2.5 py-1.5 ring-1 ring-stone-200/70"
                        >
                          <span className="truncate font-mono text-[11px] text-stone-600">
                            {d.filename}
                          </span>
                          {sessionId && (
                            <a
                              href={withClientIdParam(
                                `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(d.filename)}?download=1`,
                              )}
                              className="shrink-0 text-[11px] font-medium text-stone-700 hover:underline"
                            >
                              {locale === "zh" ? "下载" : "Download"}
                            </a>
                          )}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            );
          })()
        )}
      </section>
    </div>
  );
}
