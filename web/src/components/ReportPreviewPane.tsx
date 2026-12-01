import React, { useEffect, useRef } from "react";
import type { DeliverableEntry } from "../lib/api";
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
  highlightedQueryId: string | null;
  onSelectDeliverable: (filename: string) => void;
  onJumpQuery: (queryId: string) => void;
}

export function ReportPreviewPane({
  sessionId,
  deliverables,
  selectedFilename,
  reportHtml,
  highlightedQueryId,
  onSelectDeliverable,
  onJumpQuery,
}: ReportPreviewPaneProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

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
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onJumpQuery]);

  const htmlReports = deliverables.filter((d) => d.filename.toLowerCase().endsWith(".html"));

  return (
    <section className="flex h-full w-[42%] min-w-[360px] flex-col border-l border-stone-200 bg-white">
      <div className="flex items-center justify-between gap-2 border-b border-stone-200 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-stone-900">Report Preview</span>
          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">
            sandbox={REPORT_IFRAME_SANDBOX}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {htmlReports.length > 0 && (
            <select
              value={selectedFilename ?? ""}
              onChange={(e) => onSelectDeliverable(e.target.value)}
              className="max-w-[160px] rounded border border-stone-300 px-2 py-1 text-[11px]"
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
            disabled={!reportHtml}
            onClick={() => printReportHtmlSafely(reportHtml)}
            className="rounded border border-stone-300 px-2 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-40"
          >
            Print PDF
          </button>
          {sessionId && selectedFilename && (
            <a
              href={`/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(selectedFilename)}?download=1`}
              className="rounded bg-stone-900 px-2 py-1 text-[11px] font-medium text-white hover:bg-stone-700"
            >
              Download
            </a>
          )}
        </div>
      </div>

      {highlightedQueryId && (
        <div className="flex items-center justify-between border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-900">
          <span>
            Provenance jump received from sandboxed report:{" "}
            <strong className="font-mono">{highlightedQueryId}</strong>
          </span>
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
            Generated HTML Evidence Reports render here inside a strictly isolated{" "}
            <code className="mx-1 rounded bg-stone-200 px-1 py-0.5 text-stone-700">
              sandbox="allow-scripts"
            </code>{" "}
            iframe.
          </div>
        )}
      </div>
    </section>
  );
}
