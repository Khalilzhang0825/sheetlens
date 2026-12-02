import React, { useEffect, useMemo, useState } from "react";
import {
  fetchDeliverableDiff,
  fetchDeliverableGrid,
  promoteDeliverable,
  withClientIdParam,
  type DeliverableEntry,
  type DeliverableGridResponse,
  type SourceCellCoord,
  type WorkbookDiffView,
  type WorkbookEntry,
} from "../lib/api";
import { t, type UiLocale } from "../lib/i18n";
import {
  colIndexToLetter,
  inspectDerivedCell,
  requiresUncachedPromoteConfirmation,
  type InspectedDerivedCell,
} from "../lib/workbench-state";

interface DerivedGridTabProps {
  sessionId: string | null;
  deliverables: DeliverableEntry[];
  accessToken?: string;
  locale: UiLocale;
  onPromotedWorkbooks: (workbooks: WorkbookEntry[]) => void;
  onJumpToSourceCoord: (coord: SourceCellCoord, label?: string) => void;
}

const GRID_LIMIT = 50;

export function DerivedGridTab({
  sessionId,
  deliverables,
  accessToken,
  locale,
  onPromotedWorkbooks,
  onJumpToSourceCoord,
}: DerivedGridTabProps) {
  const spreadsheetDeliverables = useMemo(() => {
    const all = deliverables.filter((d) => {
      const lower = d.filename.toLowerCase();
      return lower.endsWith(".xlsx") || lower.endsWith(".xlsm") || lower.endsWith(".csv");
    });
    // Put real output workbooks ahead of scratch probe*.xlsx files
    const isScratch = (name: string) => /^probe\d*\./i.test(name);
    const primary = all.filter((d) => !isScratch(d.filename));
    const scratch = all.filter((d) => isScratch(d.filename));
    return [...primary, ...scratch];
  }, [deliverables]);

  const [selectedFile, setSelectedFile] = useState<string>("");
  const [selectedSheet, setSelectedSheet] = useState<string>("");
  const [offset, setOffset] = useState<number>(0);
  const [grid, setGrid] = useState<DeliverableGridResponse | null>(null);
  const [diff, setDiff] = useState<WorkbookDiffView | null>(null);
  const [inspected, setInspected] = useState<InspectedDerivedCell | null>(null);
  const [reconBucket, setReconBucket] = useState<
    "left_only" | "right_only" | "value_delta" | "suspected_key_collision"
  >("value_delta");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [promoteConfirmOpen, setPromoteConfirmOpen] = useState(false);
  const [promoteFeedback, setPromoteFeedback] = useState<string | null>(null);
  const [promoting, setPromoting] = useState(false);

  useEffect(() => {
    if (spreadsheetDeliverables.length === 0) {
      setSelectedFile("");
      setGrid(null);
      setDiff(null);
      setInspected(null);
      return;
    }
    if (!selectedFile || !spreadsheetDeliverables.some((d) => d.filename === selectedFile)) {
      const primary = spreadsheetDeliverables.filter((d) => !/^probe\d*\./i.test(d.filename));
      const pool = primary.length > 0 ? primary : spreadsheetDeliverables;
      const latest = pool[pool.length - 1];
      setSelectedFile(latest.filename);
      setSelectedSheet("");
      setOffset(0);
    }
  }, [spreadsheetDeliverables, selectedFile]);

  // Load grid
  useEffect(() => {
    if (!sessionId || !selectedFile) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fetchDeliverableGrid(
      sessionId,
      selectedFile,
      { sheet: selectedSheet || undefined, offset, limit: GRID_LIMIT },
      accessToken,
    )
      .then((res) => {
        if (!cancelled) {
          setGrid(res);
          if (!selectedSheet && res.active_sheet) {
            setSelectedSheet(res.active_sheet);
          }
          // Auto-select first formula cell for immediate Formula Inspector preview
          const firstFormula = res.rows
            .flatMap((r) => r.cells)
            .find((c) => c.is_formula);
          if (firstFormula) {
            setInspected(inspectDerivedCell(firstFormula, res.active_sheet, diff));
          }
        }
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, selectedFile, selectedSheet, offset, accessToken]);

  // Load diff & reconciliation summary when selectedFile changes
  useEffect(() => {
    if (!sessionId || !selectedFile || selectedFile.toLowerCase().endsWith(".csv")) {
      setDiff(null);
      return;
    }
    let cancelled = false;
    void fetchDeliverableDiff(sessionId, selectedFile, accessToken)
      .then((res) => {
        if (!cancelled) {
          setDiff(res.diff);
        }
      })
      .catch((err) => {
        console.warn("[SheetLens UI] Diff fetch skipped:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, selectedFile, accessToken]);

  const changedCoordMap = useMemo(() => {
    const map = new Map<string, "added" | "modified" | "removed">();
    if (!diff?.changed_cell_samples || !grid?.active_sheet) return map;
    for (const s of diff.changed_cell_samples) {
      if (s.sheet === grid.active_sheet) {
        map.set(s.cell.toUpperCase(), s.change_type);
      }
    }
    return map;
  }, [diff, grid?.active_sheet]);

  const maxCol = useMemo(() => {
    if (!grid || grid.rows.length === 0) return 0;
    let m = 0;
    for (const r of grid.rows) {
      for (const c of r.cells) {
        if (c.col > m) m = c.col;
      }
    }
    return Math.min(Math.max(m, 1), 60);
  }, [grid]);

  const handlePromoteClick = async (allowUncached = false) => {
    if (!sessionId || !selectedFile) return;
    if (!allowUncached && requiresUncachedPromoteConfirmation(grid?.recalc_status)) {
      setPromoteConfirmOpen(true);
      return;
    }
    setPromoting(true);
    setPromoteFeedback(null);
    setPromoteConfirmOpen(false);
    try {
      const res = await promoteDeliverable(
        sessionId,
        {
          artifact_path: selectedFile,
          recalc_status: grid?.recalc_status,
          allow_uncached_formulas: allowUncached,
        },
        accessToken,
      );
      if (res.status === "soft_blocked") {
        setPromoteConfirmOpen(true);
      } else if (res.ok && res.workbooks) {
        onPromotedWorkbooks(res.workbooks);
        setPromoteFeedback(
          locale === "zh"
            ? `已转正为 ${res.workbook?.workbook_id ?? "wb_N"}，可在源表网格与对话中直接引用。`
            : `Promoted as ${res.workbook?.workbook_id ?? "wb_N"} into Workbook Workspace.`,
        );
      }
    } catch (err) {
      console.error("[SheetLens UI] Failed to promote deliverable:", err);
      setPromoteFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setPromoting(false);
    }
  };

  if (spreadsheetDeliverables.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-center text-xs text-stone-400">
        {t(locale, "derived.empty")}
      </div>
    );
  }

  const recalcBadge =
    grid?.recalc_status === "recalculated_verified" ? (
      <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-800">
        ✓ {locale === "zh" ? "公式已校验" : "Formulas Verified"}
      </span>
    ) : grid?.recalc_status === "static_only_uncached" ? (
      <span
        title={t(locale, "derived.staticUncached")}
        className="rounded-full bg-amber-100/90 px-2.5 py-0.5 text-[10px] font-medium text-amber-900"
      >
        ✓ {locale === "zh" ? "含真公式 · Excel 打开自动算" : "Live Formulas · Opens in Excel"}
      </span>
    ) : (
      <span className="rounded-full bg-stone-200 px-2.5 py-0.5 text-[10px] font-medium text-stone-700">
        {t(locale, "derived.noFormulas")}
      </span>
    );

  const recon = diff?.reconciliation_summary ?? null;

  return (
    <div className="flex h-full flex-col overflow-hidden bg-white">
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-stone-50/80 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Derived Deliverable"
            value={selectedFile}
            onChange={(e) => {
              setSelectedFile(e.target.value);
              setSelectedSheet("");
              setOffset(0);
              setPromoteFeedback(null);
            }}
            className="max-w-[180px] rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
          >
            {spreadsheetDeliverables.map((d) => (
              <option key={d.filename} value={d.filename}>
                {d.filename}
              </option>
            ))}
          </select>

          {grid && grid.sheets.length > 0 && (
            <select
              aria-label="Derived Sheet"
              value={grid.active_sheet}
              onChange={(e) => {
                setSelectedSheet(e.target.value);
                setOffset(0);
              }}
              className="max-w-[130px] rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
            >
              {grid.sheets.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          )}

          {grid && recalcBadge}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={promoting}
            onClick={() => void handlePromoteClick(false)}
            className="rounded border border-emerald-600 bg-emerald-50 px-2.5 py-1 text-[11px] font-medium text-emerald-800 hover:bg-emerald-100 disabled:opacity-40"
          >
            {t(locale, "derived.promote")}
          </button>
          {sessionId && selectedFile && (
            <a
              href={withClientIdParam(
                `/api/sessions/${encodeURIComponent(sessionId)}/deliverables/${encodeURIComponent(selectedFile)}?download=1`,
              )}
              className="rounded bg-stone-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-stone-700"
            >
              {t(locale, "derived.downloadXlsx")}
            </a>
          )}
        </div>
      </div>

      {/* Uncached Formula Promote Guard Modal/Banner */}
      {promoteConfirmOpen && (
        <div className="border-b border-amber-300 bg-amber-50 px-3 py-2.5 text-xs text-amber-950">
          <div className="font-semibold">{t(locale, "derived.promoteWarnTitle")}</div>
          <p className="mt-1 text-[11px] leading-relaxed">{t(locale, "derived.promoteWarnBody")}</p>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handlePromoteClick(true)}
              className="rounded bg-amber-700 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-800"
            >
              {t(locale, "derived.promoteConfirm")}
            </button>
            <button
              type="button"
              onClick={() => setPromoteConfirmOpen(false)}
              className="rounded border border-stone-300 bg-white px-2.5 py-1 text-[11px] text-stone-700 hover:bg-stone-100"
            >
              {t(locale, "derived.promoteCancel")}
            </button>
          </div>
        </div>
      )}

      {promoteFeedback && (
        <div className="border-b border-emerald-200 bg-emerald-50 px-3 py-1.5 text-[11px] text-emerald-900">
          {promoteFeedback}
        </div>
      )}

      {/* Formula Inspector Bar */}
      <div className="border-b border-stone-200 bg-stone-900 px-3 py-2 font-mono text-[11px] text-stone-100">
        {inspected ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-stone-700 px-1.5 py-0.5 font-semibold text-amber-300">
                {inspected.sheet}!{inspected.coord}
              </span>
              {inspected.isFormula ? (
                <span className="text-emerald-300">
                  fx: <strong>{inspected.formula}</strong>
                </span>
              ) : (
                <span className="text-stone-400">
                  {t(locale, "derived.displayValue")}: {inspected.displayValue || "(empty)"}
                </span>
              )}
              {inspected.changeType && (
                <span className="rounded bg-sky-800 px-1.5 py-0.5 font-sans text-[10px] uppercase text-sky-100">
                  {inspected.changeType}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 font-sans text-[11px]">
              {inspected.cachedValue !== null && inspected.cachedValue !== undefined ? (
                <span>
                  {locale === "zh" ? "计算结果" : "Value"}:{" "}
                  <strong className="font-mono text-white">{String(inspected.cachedValue)}</strong>
                </span>
              ) : inspected.isFormula ? (
                <span className="rounded bg-stone-700/90 px-2 py-0.5 text-[10px] text-amber-200">
                  {locale === "zh" ? "用 Excel / WPS 打开后自动显示结果" : "Calculates automatically in Excel"}
                </span>
              ) : null}
            </div>
          </div>
        ) : (
          <span className="font-sans text-stone-400">
            {t(locale, "derived.formulaInspector")}: click any cell (fx) to inspect raw Excel formula and LibreOffice cached value.
          </span>
        )}
      </div>

      {error && (
        <div className="border-b border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700">
          {error}
        </div>
      )}

      {/* Split Content: Interactive Grid + Business Diff & 4-Bucket Reconciliation */}
      <div className="flex flex-1 flex-col overflow-hidden">
        {/* Online Derived Grid */}
        <div className="min-h-[200px] flex-1 overflow-auto border-b border-stone-200">
          {loading && !grid ? (
            <div className="p-6 text-center text-xs text-stone-400">Loading...</div>
          ) : grid && grid.rows.length > 0 ? (
            <table className="w-full border-collapse text-left font-mono text-[11px]">
              <thead className="sticky top-0 z-10 bg-stone-100 text-stone-600">
                <tr>
                  <th className="w-10 border-b border-r border-stone-200 px-2 py-1 text-center font-sans text-[10px]">
                    #
                  </th>
                  {Array.from({ length: maxCol }, (_, idx) => (
                    <th
                      key={idx}
                      className="min-w-[88px] border-b border-r border-stone-200 px-2 py-1 text-center font-medium"
                    >
                      {colIndexToLetter(idx + 1)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {grid.rows.map((rowObj) => {
                  const byCol = new Map(rowObj.cells.map((c) => [c.col, c]));
                  return (
                    <tr key={rowObj.row} className="hover:bg-stone-50">
                      <td className="border-b border-r border-stone-200 bg-stone-50 px-2 py-1 text-center text-stone-500">
                        {rowObj.row}
                      </td>
                      {Array.from({ length: maxCol }, (_, idx) => {
                        const colNum = idx + 1;
                        const cell = byCol.get(colNum);
                        const coord = cell?.coord ?? `${colIndexToLetter(colNum)}${rowObj.row}`;
                        const changeType = changedCoordMap.get(coord.toUpperCase()) ?? null;
                        const isSelected = inspected?.coord === coord && inspected?.sheet === grid.active_sheet;
                        const isFormula = Boolean(cell?.is_formula);
                        const isUncached = cell?.recalc_status === "static_only_uncached";

                        return (
                          <td
                            key={colNum}
                            onClick={() => {
                              if (cell) {
                                setInspected(inspectDerivedCell(cell, grid.active_sheet, diff));
                              }
                            }}
                            title={
                              isFormula
                                ? `${cell?.formula ?? ""} => ${cell?.display_value || "(uncached)"}`
                                : coord
                            }
                            className={`max-w-[200px] cursor-pointer truncate border-b border-r border-stone-200 px-2 py-1 ${
                              isSelected
                                ? "bg-sky-100 ring-2 ring-inset ring-sky-500"
                                : changeType === "added"
                                  ? "bg-emerald-50/80"
                                  : changeType === "modified"
                                    ? "bg-amber-50/80"
                                    : isFormula
                                      ? "bg-indigo-50/40"
                                      : ""
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="truncate">
                                {isUncached
                                  ? cell?.formula || ""
                                  : cell?.display_value || ""}
                              </span>
                              {isFormula && (
                                <span
                                  className={`shrink-0 rounded px-1 text-[9px] font-sans font-bold ${
                                    isUncached
                                      ? "bg-amber-200 text-amber-900"
                                      : "bg-indigo-100 text-indigo-800"
                                  }`}
                                >
                                  fx
                                </span>
                              )}
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <div className="p-6 text-center text-xs text-stone-400">No rows in sheet.</div>
          )}
        </div>

        {/* Paging Strip */}
        {grid && (grid.has_more || offset > 0) && (
          <div className="flex items-center justify-end gap-2 border-b border-stone-200 bg-stone-50 px-3 py-1 text-[11px] text-stone-600">
            <span>
              {offset + 1}–{Math.min(offset + GRID_LIMIT, grid.total_rows)} / {grid.total_rows}
            </span>
            <button
              type="button"
              disabled={offset <= 0}
              onClick={() => setOffset((o) => Math.max(0, o - GRID_LIMIT))}
              className="rounded border border-stone-300 bg-white px-2 py-0.5 disabled:opacity-40"
            >
              {t(locale, "source.prevPage")}
            </button>
            <button
              type="button"
              disabled={!grid.has_more}
              onClick={() => setOffset((o) => o + GRID_LIMIT)}
              className="rounded border border-stone-300 bg-white px-2 py-0.5 disabled:opacity-40"
            >
              {t(locale, "source.nextPage")}
            </button>
          </div>
        )}

        {/* Business Workbook Diff + 4-Bucket Reconciliation Summary Drawer */}
        {diff && (
          <div className="max-h-[45%] overflow-y-auto bg-stone-50/60 p-3 text-xs">
            <div className="font-semibold text-stone-900">{t(locale, "derived.diffSummary")}</div>
            {diff.summary && <p className="mt-1 text-[11px] text-stone-600">{diff.summary}</p>}

            {/* Formula Templates & Caliber Checks */}
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {diff.formula_template_groups && diff.formula_template_groups.length > 0 && (
                <div className="rounded-lg border border-stone-200 bg-white p-2.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-stone-500">
                    {t(locale, "derived.formulaGroups")}
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {diff.formula_template_groups.map((grp, i) => (
                      <span
                        key={i}
                        title={grp.sample_formula ?? ""}
                        className="rounded bg-indigo-50 px-2 py-0.5 font-mono text-[11px] font-medium text-indigo-800 ring-1 ring-indigo-200"
                      >
                        {grp.label}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {diff.caliber_comparisons && diff.caliber_comparisons.length > 0 && (
                <div className="rounded-lg border border-stone-200 bg-white p-2.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-stone-500">
                    {t(locale, "derived.calibers")}
                  </div>
                  <ul className="mt-1.5 space-y-1 text-[11px]">
                    {diff.caliber_comparisons.map((c, i) => {
                      const pendingExcel =
                        !c.matched &&
                        (c.derived_value === null || c.derived_value === undefined) &&
                        grid?.recalc_status === "static_only_uncached";
                      return (
                        <li key={i} className="flex items-center justify-between gap-2">
                          <span className="truncate text-stone-700">{c.label}</span>
                          {pendingExcel ? (
                            <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] text-stone-500">
                              {locale === "zh" ? "待 Excel 重算" : "Pending Excel"}
                            </span>
                          ) : (
                            <span
                              className={`font-mono font-semibold ${
                                c.matched ? "text-emerald-700" : "text-rose-700"
                              }`}
                            >
                              {c.derived_value ?? "—"} ({c.matched ? "✓" : `Δ ${c.delta ?? "?"}`})
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>

            {/* 4-Bucket Reconciliation Summary */}
            {recon && (
              <div className="mt-3 rounded-lg border border-stone-200 bg-white p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-stone-900">
                    {t(locale, "derived.reconSummary")} ({recon.left_table} ↔ {recon.right_table})
                  </span>
                  <span
                    className={`rounded px-2 py-0.5 text-[10px] font-semibold ${
                      recon.bridge.closed
                        ? "bg-emerald-100 text-emerald-800"
                        : "bg-rose-100 text-rose-800"
                    }`}
                  >
                    {recon.bridge.closed
                      ? t(locale, "recon.bridgeClosed")
                      : `${t(locale, "recon.bridgeOpen")} (residual=${recon.bridge.residual})`}
                  </span>
                </div>

                {/* 4 Bucket Selector Cards */}
                <div className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                  {(
                    [
                      {
                        key: "left_only",
                        label: t(locale, "recon.leftOnly"),
                        count: recon.left_only.count,
                        sub: `Σ ${recon.left_only.total_amount}`,
                      },
                      {
                        key: "right_only",
                        label: t(locale, "recon.rightOnly"),
                        count: recon.right_only.count,
                        sub: `Σ ${recon.right_only.total_amount}`,
                      },
                      {
                        key: "value_delta",
                        label: t(locale, "recon.valueDelta"),
                        count: recon.value_delta.count,
                        sub: `Δ ${recon.value_delta.net_delta}`,
                      },
                      {
                        key: "suspected_key_collision",
                        label: t(locale, "recon.keyCollision"),
                        count: recon.suspected_key_collision.count,
                        sub: `Δ ${recon.suspected_key_collision.net_delta}`,
                      },
                    ] as const
                  ).map((b) => (
                    <button
                      key={b.key}
                      type="button"
                      onClick={() => setReconBucket(b.key)}
                      className={`rounded-md border p-2 text-left transition ${
                        reconBucket === b.key
                          ? "border-stone-900 bg-stone-900 text-white"
                          : "border-stone-200 bg-stone-50 text-stone-800 hover:bg-stone-100"
                      }`}
                    >
                      <div className="text-[10px] opacity-80">{b.label}</div>
                      <div className="mt-0.5 font-mono text-sm font-bold">{b.count}</div>
                      <div className="font-mono text-[10px] opacity-75">{b.sub}</div>
                    </button>
                  ))}
                </div>

                {/* Bucket Samples with Click-to-Source Navigation */}
                <div className="mt-2 space-y-1">
                  {reconBucket === "left_only" &&
                    recon.left_only.samples.map((s, idx) => (
                      <div
                        key={idx}
                        className="flex items-center justify-between rounded bg-stone-50 px-2 py-1 text-[11px]"
                      >
                        <span className="font-mono">
                          {s.key} · {s.amount}
                        </span>
                        <div className="flex gap-1">
                          {(s.coords ?? []).slice(0, 2).map((c, ci) => (
                            <button
                              key={ci}
                              type="button"
                              onClick={() => onJumpToSourceCoord(c, `${t(locale, "recon.leftOnly")}: ${s.key}`)}
                              className="rounded bg-sky-100 px-1.5 py-0.5 font-mono text-[10px] text-sky-800 hover:bg-sky-200"
                            >
                              {c.workbook_id}/{c.sheet}!{c.cell ?? `R${c.row}`}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}

                  {reconBucket === "right_only" &&
                    recon.right_only.samples.map((s, idx) => (
                      <div
                        key={idx}
                        className="flex items-center justify-between rounded bg-stone-50 px-2 py-1 text-[11px]"
                      >
                        <span className="font-mono">
                          {s.key} · {s.amount}
                        </span>
                        <div className="flex gap-1">
                          {(s.coords ?? []).slice(0, 2).map((c, ci) => (
                            <button
                              key={ci}
                              type="button"
                              onClick={() => onJumpToSourceCoord(c, `${t(locale, "recon.rightOnly")}: ${s.key}`)}
                              className="rounded bg-sky-100 px-1.5 py-0.5 font-mono text-[10px] text-sky-800 hover:bg-sky-200"
                            >
                              {c.workbook_id}/{c.sheet}!{c.cell ?? `R${c.row}`}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}

                  {reconBucket === "value_delta" &&
                    recon.value_delta.samples.map((s, idx) => (
                      <div
                        key={idx}
                        className="flex flex-wrap items-center justify-between gap-1 rounded bg-stone-50 px-2 py-1 text-[11px]"
                      >
                        <span className="font-mono">
                          {s.key}: {s.left_amount} vs {s.right_amount} (Δ {s.delta})
                        </span>
                        <div className="flex gap-1">
                          {[...(s.left_coords ?? []).slice(0, 1), ...(s.right_coords ?? []).slice(0, 1)].map(
                            (c, ci) => (
                              <button
                                key={ci}
                                type="button"
                                onClick={() => onJumpToSourceCoord(c, `${t(locale, "recon.valueDelta")}: ${s.key}`)}
                                className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[10px] text-amber-900 hover:bg-amber-200"
                              >
                                {c.workbook_id}/{c.sheet}!{c.cell ?? `R${c.row}`}
                              </button>
                            ),
                          )}
                        </div>
                      </div>
                    ))}

                  {reconBucket === "suspected_key_collision" &&
                    recon.suspected_key_collision.samples.map((s, idx) => (
                      <div
                        key={idx}
                        className="flex flex-wrap items-center justify-between gap-1 rounded bg-stone-50 px-2 py-1 text-[11px]"
                      >
                        <span className="font-mono">
                          {s.normalized_key} [{s.collision_type}]: {s.left_keys.join(",")} ↔{" "}
                          {s.right_keys.join(",")}
                        </span>
                        <div className="flex gap-1">
                          {[...(s.left_coords ?? []).slice(0, 1), ...(s.right_coords ?? []).slice(0, 1)].map(
                            (c, ci) => (
                              <button
                                key={ci}
                                type="button"
                                onClick={() =>
                                  onJumpToSourceCoord(c, `${t(locale, "recon.keyCollision")}: ${s.normalized_key}`)
                                }
                                className="rounded bg-rose-100 px-1.5 py-0.5 font-mono text-[10px] text-rose-900 hover:bg-rose-200"
                              >
                                {c.workbook_id}/{c.sheet}!{c.cell ?? `R${c.row}`}
                              </button>
                            ),
                          )}
                        </div>
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
