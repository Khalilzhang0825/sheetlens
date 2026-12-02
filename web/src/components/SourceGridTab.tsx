import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  fetchViewportSlice,
  type LedgerTableView,
  type ViewportRow,
  type ViewportSliceResponse,
  type WorkbookEntry,
} from "../lib/api";
import { t, type UiLocale } from "../lib/i18n";
import {
  colIndexToLetter,
  formatGridSelectionChip,
  type GridSelectionChip,
  type SourceGridHighlightState,
} from "../lib/workbench-state";

interface SourceGridTabProps {
  sessionId: string | null;
  workbooks: WorkbookEntry[];
  tables: Record<string, LedgerTableView>;
  highlight: SourceGridHighlightState | null;
  accessToken?: string;
  locale: UiLocale;
  onAddSelectionChip: (chip: GridSelectionChip) => void;
  onClearHighlight: () => void;
}

const PAGE_SIZE = 50;

interface DragSelection {
  startRow: number;
  endRow: number;
  startCol: number;
  endCol: number;
  isAnomaly?: boolean;
  anomalyReason?: string;
  previewText?: string;
}

export function SourceGridTab({
  sessionId,
  workbooks,
  tables,
  highlight,
  accessToken,
  locale,
  onAddSelectionChip,
  onClearHighlight,
}: SourceGridTabProps) {
  const [selectedWorkbookId, setSelectedWorkbookId] = useState<string>("");
  const [selectedSheet, setSelectedSheet] = useState<string>("");
  const [pageStartRow, setPageStartRow] = useState<number>(1);
  const [slice, setSlice] = useState<ViewportSliceResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragSel, setDragSel] = useState<DragSelection | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const rowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());

  // Sync default workbook / sheet when workbooks change
  useEffect(() => {
    if (workbooks.length === 0) {
      setSelectedWorkbookId("");
      setSelectedSheet("");
      setSlice(null);
      return;
    }
    const existing = workbooks.find((w) => w.workbook_id === selectedWorkbookId);
    const activeWb = existing ?? workbooks[0];
    if (activeWb.workbook_id !== selectedWorkbookId) {
      setSelectedWorkbookId(activeWb.workbook_id);
      setSelectedSheet(activeWb.sheet_names[0] ?? "");
      setPageStartRow(1);
    } else if (!selectedSheet || !activeWb.sheet_names.includes(selectedSheet)) {
      setSelectedSheet(activeWb.sheet_names[0] ?? "");
      setPageStartRow(1);
    }
  }, [workbooks, selectedWorkbookId, selectedSheet]);

  // Follow incoming provenance or reconciliation jump highlight
  useEffect(() => {
    if (!highlight) return;
    const wb = workbooks.find((w) => w.workbook_id === highlight.targetWorkbookId) ?? workbooks[0];
    if (wb) {
      setSelectedWorkbookId(wb.workbook_id);
      if (highlight.targetSheet && wb.sheet_names.includes(highlight.targetSheet)) {
        setSelectedSheet(highlight.targetSheet);
      } else if (highlight.targetSheet) {
        setSelectedSheet(highlight.targetSheet);
      }
    }
    if (highlight.scrollToRow && highlight.scrollToRow >= 1) {
      const targetPageStart = Math.floor((highlight.scrollToRow - 1) / PAGE_SIZE) * PAGE_SIZE + 1;
      setPageStartRow(targetPageStart);
    }
  }, [highlight, workbooks]);

  // Fetch viewport slice
  useEffect(() => {
    if (!sessionId || !selectedWorkbookId || !selectedSheet) {
      setSlice(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fetchViewportSlice(
      sessionId,
      {
        workbookId: selectedWorkbookId,
        sheet: selectedSheet,
        startRow: pageStartRow,
        endRow: pageStartRow + PAGE_SIZE - 1,
      },
      accessToken,
    )
      .then((res) => {
        if (!cancelled) {
          setSlice(res);
          setDragSel(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, selectedWorkbookId, selectedSheet, pageStartRow, accessToken]);

  // Auto-scroll to highlighted row when slice loads
  useEffect(() => {
    if (!highlight?.scrollToRow || !slice) return;
    const el = rowRefs.current.get(highlight.scrollToRow);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [highlight, slice]);

  useEffect(() => {
    const onMouseUp = () => setIsDragging(false);
    window.addEventListener("mouseup", onMouseUp);
    return () => window.removeEventListener("mouseup", onMouseUp);
  }, []);

  // Build map of red-flagged anomaly cells for the active workbook/sheet
  const anomalyCellMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const tbl of Object.values(tables)) {
      if ((tbl.workbook_id || "wb_01") !== selectedWorkbookId) continue;
      if (tbl.sheet !== selectedSheet) continue;
      for (const gv of tbl.gate_verdicts ?? []) {
        if (gv.verdict === "PASS") continue;
        for (const rawCell of gv.cells ?? []) {
          const coord = rawCell.includes("!") ? rawCell.split("!").pop()! : rawCell;
          map.set(coord.toUpperCase(), `${gv.gate_id}: ${gv.message}`);
        }
      }
      for (const trap of tbl.table_traps ?? []) {
        for (const rawCell of trap.cells ?? []) {
          const coord = rawCell.includes("!") ? rawCell.split("!").pop()! : rawCell;
          if (!map.has(coord.toUpperCase())) {
            map.set(coord.toUpperCase(), `${trap.id}: ${trap.message}`);
          }
        }
      }
    }
    return map;
  }, [tables, selectedWorkbookId, selectedSheet]);

  const activeWorkbook = workbooks.find((w) => w.workbook_id === selectedWorkbookId) ?? null;

  const maxCol = useMemo(() => {
    if (!slice || slice.rows.length === 0) return 0;
    let m = 0;
    for (const r of slice.rows) {
      for (const c of r.cells) {
        if (c.col > m) m = c.col;
      }
    }
    return Math.min(Math.max(m, 1), 60);
  }, [slice]);

  const isCellSelected = (row: number, col: number): boolean => {
    if (!dragSel) return false;
    const r1 = Math.min(dragSel.startRow, dragSel.endRow);
    const r2 = Math.max(dragSel.startRow, dragSel.endRow);
    const c1 = Math.min(dragSel.startCol, dragSel.endCol);
    const c2 = Math.max(dragSel.startCol, dragSel.endCol);
    return row >= r1 && row <= r2 && col >= c1 && col <= c2;
  };

  const activeSelectionChip = useMemo(() => {
    if (!dragSel || !selectedWorkbookId || !selectedSheet) return null;
    return formatGridSelectionChip(
      {
        workbookId: selectedWorkbookId,
        sheet: selectedSheet,
        startRow: dragSel.startRow,
        endRow: dragSel.endRow,
        startCol: dragSel.startCol,
        endCol: dragSel.endCol,
        isAnomaly: dragSel.isAnomaly,
        anomalyReason: dragSel.anomalyReason,
        previewText: dragSel.previewText,
      },
      locale,
    );
  }, [dragSel, selectedWorkbookId, selectedSheet, locale]);

  const handleRowSelect = (rowObj: ViewportRow) => {
    const endCol = Math.max(1, maxCol);
    const preview = rowObj.cells
      .slice(0, 3)
      .map((c) => `${c.coord}=${c.value ?? ""}`)
      .join(", ");
    setDragSel({
      startRow: rowObj.row,
      endRow: rowObj.row,
      startCol: 1,
      endCol,
      previewText: preview,
    });
  };

  const highlightMatchesSheet =
    highlight &&
    highlight.targetWorkbookId === selectedWorkbookId &&
    (!highlight.targetSheet || highlight.targetSheet === selectedSheet);

  if (workbooks.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-center text-xs text-stone-400">
        {t(locale, "source.empty")}
      </div>
    );
  }

  return (
    <div className="relative flex h-full flex-col bg-white">
      {/* Multi-workbook & Multi-sheet Switcher + Pagination */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-stone-50/70 px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1 text-[11px] text-stone-600">
            <span>{t(locale, "source.workbook")}:</span>
            <select
              aria-label="Source Workbook"
              value={selectedWorkbookId}
              onChange={(e) => {
                const nextWb = workbooks.find((w) => w.workbook_id === e.target.value);
                setSelectedWorkbookId(e.target.value);
                setSelectedSheet(nextWb?.sheet_names[0] ?? "");
                setPageStartRow(1);
                setDragSel(null);
              }}
              className="max-w-[160px] rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
            >
              {workbooks.map((wb) => (
                <option key={wb.workbook_id} value={wb.workbook_id}>
                  {wb.workbook_id} · {wb.filename}
                </option>
              ))}
            </select>
          </label>

          <label className="flex items-center gap-1 text-[11px] text-stone-600">
            <span>{t(locale, "source.sheet")}:</span>
            <select
              aria-label="Source Sheet"
              value={selectedSheet}
              onChange={(e) => {
                setSelectedSheet(e.target.value);
                setPageStartRow(1);
                setDragSel(null);
              }}
              className="max-w-[140px] rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
            >
              {(activeWorkbook?.sheet_names ?? []).map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>

          {activeWorkbook?.fast_path && (
            <span className="rounded bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 ring-1 ring-sky-200">
              fast-path
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 text-[11px] text-stone-600">
          {slice && (
            <span>
              R{slice.start_row}–{slice.end_row} / {slice.total_rows} {t(locale, "source.rows")}
            </span>
          )}
          <button
            type="button"
            disabled={pageStartRow <= 1 || loading}
            onClick={() => setPageStartRow((r) => Math.max(1, r - PAGE_SIZE))}
            className="rounded border border-stone-300 bg-white px-2 py-0.5 text-[11px] hover:bg-stone-100 disabled:opacity-40"
          >
            {t(locale, "source.prevPage")}
          </button>
          <button
            type="button"
            disabled={!slice?.has_more || loading}
            onClick={() => setPageStartRow((r) => r + PAGE_SIZE)}
            className="rounded border border-stone-300 bg-white px-2 py-0.5 text-[11px] hover:bg-stone-100 disabled:opacity-40"
          >
            {t(locale, "source.nextPage")}
          </button>
        </div>
      </div>

      {/* Provenance Highlight Banner + Legend */}
      {highlight && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-200 bg-emerald-50/70 px-3 py-1.5 text-[11px] text-emerald-900">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">
              {t(locale, "source.provenanceActive")}: {highlight.sourceLabel}
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-xs bg-emerald-400" />
              {t(locale, "source.legendParticipating")} ({highlight.participatingRows.size})
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-xs bg-amber-400" />
              {t(locale, "source.legendSummary")} ({highlight.excludedSummaryRows.size})
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2.5 w-2.5 rounded-xs bg-stone-400" />
              {t(locale, "source.legendHidden")} ({highlight.hiddenRows.size})
            </span>
          </div>
          <button
            type="button"
            onClick={onClearHighlight}
            className="rounded border border-emerald-300 bg-white px-2 py-0.5 text-[10px] font-medium text-emerald-800 hover:bg-emerald-100"
          >
            {t(locale, "source.clearHighlight")}
          </button>
        </div>
      )}

      {error && (
        <div className="border-b border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700">
          {error}
        </div>
      )}

      {/* Interactive Spreadsheet Grid */}
      <div className="relative flex-1 overflow-auto select-none">
        {loading && !slice ? (
          <div className="p-6 text-center text-xs text-stone-400">Loading...</div>
        ) : slice && slice.rows.length > 0 ? (
          <table className="w-full border-collapse text-left font-mono text-[11px]">
            <thead className="sticky top-0 z-10 bg-stone-100 text-stone-600">
              <tr>
                <th className="w-11 border-b border-r border-stone-200 px-2 py-1 text-center font-sans text-[10px]">
                  #
                </th>
                {Array.from({ length: maxCol }, (_, idx) => (
                  <th
                    key={idx}
                    className="min-w-[84px] border-b border-r border-stone-200 px-2 py-1 text-center font-medium"
                  >
                    {colIndexToLetter(idx + 1)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {slice.rows.map((rowObj) => {
                const cellByCol = new Map(rowObj.cells.map((c) => [c.col, c]));
                const isParticipating = Boolean(
                  highlightMatchesSheet && highlight?.participatingRows.has(rowObj.row),
                );
                const isExcludedSummary = Boolean(
                  (highlightMatchesSheet && highlight?.excludedSummaryRows.has(rowObj.row)) ||
                    rowObj.summary_tag !== null,
                );
                const isHiddenRow = Boolean(
                  rowObj.is_hidden || (highlightMatchesSheet && highlight?.hiddenRows.has(rowObj.row)),
                );

                const rowClass = isHiddenRow
                  ? "bg-stone-200/75 text-stone-500 italic"
                  : isParticipating
                    ? "bg-emerald-50/90 text-stone-900"
                    : isExcludedSummary
                      ? "bg-amber-50/90 text-amber-950"
                      : "bg-white hover:bg-stone-50";

                const rowGutterClass = isHiddenRow
                  ? "border-l-4 border-l-stone-400 bg-stone-200 text-stone-600"
                  : isParticipating
                    ? "border-l-4 border-l-emerald-500 bg-emerald-100/70 text-emerald-900 font-semibold"
                    : isExcludedSummary
                      ? "border-l-4 border-l-amber-500 bg-amber-100/70 text-amber-900 font-semibold"
                      : "bg-stone-50 text-stone-500 hover:bg-stone-200";

                return (
                  <tr
                    key={rowObj.row}
                    ref={(el) => {
                      if (el) rowRefs.current.set(rowObj.row, el);
                      else rowRefs.current.delete(rowObj.row);
                    }}
                    className={rowClass}
                  >
                    <td
                      onClick={() => handleRowSelect(rowObj)}
                      title={locale === "zh" ? "点击整行向 AI 提问" : "Click row to ask AI"}
                      className={`cursor-pointer border-b border-r border-stone-200 px-2 py-1 text-center ${rowGutterClass}`}
                    >
                      <span>{rowObj.row}</span>
                      {rowObj.summary_tag && (
                        <span className="ml-1 rounded bg-amber-200/80 px-1 text-[9px] font-sans uppercase text-amber-900">
                          Σ
                        </span>
                      )}
                      {rowObj.is_hidden && (
                        <span className="ml-1 text-[9px] font-sans text-stone-500">H</span>
                      )}
                    </td>

                    {Array.from({ length: maxCol }, (_, idx) => {
                      const colNum = idx + 1;
                      const cell = cellByCol.get(colNum);
                      const coord = cell?.coord ?? `${colIndexToLetter(colNum)}${rowObj.row}`;
                      const anomalyReason =
                        anomalyCellMap.get(coord.toUpperCase()) ??
                        (cell?.data_type === "error" ? `Formula/Cell Error: ${String(cell.value ?? "")}` : undefined);
                      const isAnomaly = Boolean(anomalyReason);
                      const selected = isCellSelected(rowObj.row, colNum);
                      const isProvCell = Boolean(
                        highlightMatchesSheet && highlight?.highlightCells.has(coord),
                      );

                      return (
                        <td
                          key={colNum}
                          onMouseDown={() => {
                            setIsDragging(true);
                            setDragSel({
                              startRow: rowObj.row,
                              endRow: rowObj.row,
                              startCol: colNum,
                              endCol: colNum,
                              isAnomaly,
                              anomalyReason,
                              previewText: `${coord}=${cell?.value ?? ""}`,
                            });
                          }}
                          onMouseEnter={() => {
                            if (!isDragging) return;
                            setDragSel((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    endRow: rowObj.row,
                                    endCol: colNum,
                                    isAnomaly: prev.isAnomaly || isAnomaly,
                                    anomalyReason: prev.anomalyReason ?? anomalyReason,
                                  }
                                : null,
                            );
                          }}
                          title={anomalyReason ?? coord}
                          className={`max-w-[200px] cursor-cell truncate border-b border-r border-stone-200 px-2 py-1 ${
                            selected
                              ? "bg-sky-100 ring-1 ring-inset ring-sky-500"
                              : isAnomaly
                                ? "bg-rose-50 text-rose-800 ring-1 ring-inset ring-rose-300"
                                : isProvCell
                                  ? "bg-emerald-100/80 font-semibold"
                                  : ""
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="truncate">
                              {cell?.value === null || cell?.value === undefined ? "" : String(cell.value)}
                            </span>
                            {isAnomaly && (
                              <span className="shrink-0 rounded bg-rose-600 px-1 text-[9px] font-sans font-bold text-white">
                                !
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
          <div className="p-6 text-center text-xs text-stone-400">Empty sheet</div>
        )}
      </div>

      {/* Subtle interaction hint when no cells selected */}
      {!activeSelectionChip && slice && slice.rows.length > 0 && (
        <div className="border-t border-stone-100 bg-stone-50/70 px-3 py-1.5 text-[11px] text-stone-400">
          {locale === "zh"
            ? "💡 提示：点击任意单元格或拖动框选区域，可直接针对该处数据向 AI 提问。"
            : "Tip: click a row or drag across cells to ask AI directly about that range."}
        </div>
      )}

      {/* Floating Grid-to-Chat Action Pill */}
      {activeSelectionChip && (
        <div className="pointer-events-auto absolute bottom-3 right-4 z-20 flex items-center gap-2 rounded-full border border-stone-300 bg-stone-900 px-3.5 py-1.5 text-xs text-white shadow-lg">
          <span className="font-mono text-[11px] text-amber-300">{activeSelectionChip.label}</span>
          <button
            type="button"
            onClick={() => {
              onAddSelectionChip(activeSelectionChip);
              setDragSel(null);
            }}
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
              activeSelectionChip.isAnomaly
                ? "bg-rose-500 text-white hover:bg-rose-400"
                : "bg-emerald-500 text-stone-950 hover:bg-emerald-400"
            }`}
          >
            {activeSelectionChip.actionLabel}
          </button>
          <button
            type="button"
            onClick={() => setDragSel(null)}
            className="text-stone-400 hover:text-white"
            aria-label="Clear selection"
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}
