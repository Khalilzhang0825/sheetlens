import React, { useEffect, useRef, useState } from "react";
import { withClientIdParam, type DeliverableEntry, type ReportVersionRecord } from "../lib/api";
import { t, type UiLocale } from "../lib/i18n";
import {
  REPORT_IFRAME_SANDBOX,
  parseVerifiedReportMessage,
  printReportHtmlSafely,
} from "../lib/report-security";

interface ReportPreviewPaneProps {
  sessionId: string | null;
  deliverables: DeliverableEntry[];
  selectedFilename: string | null;
  reportHtml: string;
  reportVersions: ReportVersionRecord[];
  activeReportVersion: number | null;
  highlightedQueryId: string | null;
  locale: UiLocale;
  onSelectDeliverable: (filename: string) => void;
  onRollbackVersion: (version: number) => Promise<void>;
  onJumpQuery: (queryId: string) => void;
}

export function ReportPreviewPane({
  sessionId,
  deliverables,
  selectedFilename,
  reportHtml,
  reportVersions,
  activeReportVersion,
  highlightedQueryId,
  locale,
  onSelectDeliverable,
  onRollbackVersion,
  onJumpQuery,
}: ReportPreviewPaneProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | "">("");
  const [rollingBack, setRollingBack] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  useEffect(() => {
    if (activeReportVersion !== null) {
      setSelectedVersion(activeReportVersion);
    } else if (reportVersions.length > 0) {
      setSelectedVersion(reportVersions[reportVersions.length - 1].version);
    } else {
      setSelectedVersion("");
    }
  }, [activeReportVersion, reportVersions]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const verified = parseVerifiedReportMessage(event, iframeRef.current?.contentWindow);
      if (!verified) return;

      if (verified.type === "sheetlens:jump_query") {
        onJumpQuery(verified.queryId);
      } else if (verified.type === "sheetlens:export_chart_png") {
        const a = document.createElement("a");
        a.href = verified.dataUrl;
        a.download = verified.filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setStatusNote(
          locale === "zh" ? `已导出图表 PNG：${verified.filename}` : `Exported PNG: ${verified.filename}`,
        );
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onJumpQuery, locale]);

  const htmlReports = deliverables.filter((d) => d.filename.toLowerCase().endsWith(".html"));

  const handleVersionChange = (val: string) => {
    const num = Number(val);
    if (!Number.isInteger(num) || num < 1) return;
    setSelectedVersion(num);
    const rec = reportVersions.find((v) => v.version === num);
    if (rec) {
      onSelectDeliverable(rec.filename);
    }
  };

  const handleRollback = async () => {
    if (typeof selectedVersion !== "number") return;
    setRollingBack(true);
    setStatusNote(null);
    try {
      await onRollbackVersion(selectedVersion);
      setStatusNote(
        locale === "zh"
          ? `已零成本回滚至 v${selectedVersion}`
          : `Rolled back active report to v${selectedVersion} (zero LLM calls)`,
      );
    } catch (err) {
      console.error("[SheetLens UI] Failed to rollback report version:", err);
      setStatusNote(err instanceof Error ? err.message : String(err));
    } finally {
      setRollingBack(false);
    }
  };

  const containerClass = fullscreen
    ? "fixed inset-0 z-50 flex flex-col bg-white"
    : "flex h-full flex-col bg-white";

  return (
    <div className={containerClass}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-stone-200 bg-stone-50/70 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-stone-900">{t(locale, "report.title")}</span>
          <span
            title={`sandbox=${REPORT_IFRAME_SANDBOX}`}
            className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700"
          >
            🔒 {locale === "zh" ? "离线安全预览" : "Isolated Preview"}
          </span>

          {reportVersions.length > 0 && (
            <div className="flex items-center gap-1">
              <select
                aria-label="Report Version"
                value={selectedVersion}
                onChange={(e) => handleVersionChange(e.target.value)}
                className="rounded border border-stone-300 bg-white px-2 py-0.5 text-[11px]"
              >
                {reportVersions.map((v) => (
                  <option key={v.version} value={v.version}>
                    v{v.version}
                    {v.version === activeReportVersion ? " ★" : ""} · {v.title.slice(0, 22)}
                  </option>
                ))}
              </select>
              {typeof selectedVersion === "number" && selectedVersion !== activeReportVersion && (
                <button
                  type="button"
                  disabled={rollingBack}
                  onClick={() => void handleRollback()}
                  className="rounded border border-amber-500 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-40"
                >
                  {t(locale, "report.rollback")}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {reportVersions.length === 0 && htmlReports.length > 0 && (
            <select
              aria-label="HTML Report File"
              value={selectedFilename ?? ""}
              onChange={(e) => onSelectDeliverable(e.target.value)}
              className="max-w-[150px] rounded border border-stone-300 bg-white px-2 py-1 text-[11px]"
            >
              {htmlReports.map((r) => (
                <option key={r.filename} value={r.filename}>
                  {r.filename}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={() => setFullscreen((v) => !v)}
            className="rounded border border-stone-300 bg-white px-2 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-100"
          >
            {fullscreen ? t(locale, "report.exitFullscreen") : t(locale, "report.fullscreen")}
          </button>
          <button
            type="button"
            disabled={!reportHtml}
            onClick={() => printReportHtmlSafely(reportHtml)}
            className="rounded border border-stone-300 bg-white px-2 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-40"
          >
            {t(locale, "report.printPdf")}
          </button>
          {sessionId && selectedFilename && (
            <a
              href={withClientIdParam(
                `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(selectedFilename)}?download=1`,
              )}
              className="rounded bg-stone-900 px-2 py-1 text-[11px] font-medium text-white hover:bg-stone-700"
            >
              {t(locale, "report.exportHtml")}
            </a>
          )}
        </div>
      </div>

      {highlightedQueryId && (
        <div className="flex items-center justify-between border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-900">
          <span>
            Provenance jump from report: <strong className="font-mono">{highlightedQueryId}</strong>
          </span>
        </div>
      )}

      {statusNote && (
        <div className="border-b border-emerald-200 bg-emerald-50 px-3 py-1 text-[11px] text-emerald-800">
          {statusNote}
        </div>
      )}

      <div className="relative flex-1 bg-stone-100">
        {reportHtml ? (
          <iframe
            ref={iframeRef}
            title="SheetLens Sandboxed Evidence Report"
            sandbox={REPORT_IFRAME_SANDBOX}
            srcDoc={reportHtml}
            className="h-full w-full border-0 bg-white"
          />
        ) : (
          <div className="flex h-full items-center justify-center p-8 text-center text-xs text-stone-400">
            {t(locale, "report.empty")}
          </div>
        )}
      </div>
    </div>
  );
}
