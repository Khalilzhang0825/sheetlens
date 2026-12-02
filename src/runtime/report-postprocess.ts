import type { VerifiedDataBundle } from "./report-bundle.js";

export const SHEETLENS_ENHANCEMENTS_START = "<!-- SHEETLENS_RUNTIME_ENHANCEMENTS_START -->";
export const SHEETLENS_ENHANCEMENTS_END = "<!-- SHEETLENS_RUNTIME_ENHANCEMENTS_END -->";

const ENHANCEMENTS_BLOCK_RE = new RegExp(
  `\\n?${escapeRegExp(SHEETLENS_ENHANCEMENTS_START)}[\\s\\S]*?${escapeRegExp(SHEETLENS_ENHANCEMENTS_END)}\\n?`,
  "g",
);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeJsonForScriptTag(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Removes any previously auto-injected SheetLens runtime block (Provenance Drawer,
 * `postMessage` bridge, Export PNG script) so re-injection is 100% idempotent and
 * `revise_report` edits clean report HTML.
 */
export function stripReportRuntimeEnhancements(html: string): string {
  if (!html) return "";
  return html.replace(ENHANCEMENTS_BLOCK_RE, (match, offset: number, full: string) => {
    const before = full.slice(0, offset);
    const after = full.slice(offset + match.length);
    if (!before || !after) return "";
    if (before.endsWith("\n") || after.startsWith("\n")) {
      return "";
    }
    return "\n";
  });
}

function buildInertProvenancePayload(bundle: VerifiedDataBundle): Record<string, unknown> {
  return {
    session_id: bundle.session_id,
    generated_at: bundle.generated_at,
    title: bundle.title ?? "",
    workbooks: bundle.workbooks.map((w) => ({
      workbook_id: w.workbook_id,
      filename: w.filename,
      format: w.format,
    })),
    queries: bundle.queries.map((q) => ({
      query_id: q.query_id,
      sql: q.sql,
      table_ids: q.table_ids,
      total_rows: q.total_rows,
      provenance: q.provenance,
      query_traps: q.query_traps,
    })),
    gate_overrides: bundle.gate_overrides,
    reconciliation_mismatches: bundle.reconciliation_mismatches,
    analytical_traps: bundle.analytical_traps,
  };
}

/**
 * Auto-injects into verified HTML Evidence Reports (100% offline, idempotent,
 * and strictly compatible with `sandbox="allow-scripts"` WITHOUT `allow-same-origin`):
 * 1. Standalone offline Provenance Drawer displaying bound `query_id` SQL & provenance.
 * 2. Strict whitelisted `postMessage` bridge (`sheetlens:jump_query` with `/^q_\d+$/`,
 *    plus `sheetlens:export_chart_png` relaying rendered PNG Data URLs to parent workbench
 *    when embedded, falling back to local `<a download>` when opened standalone offline).
 * 3. Per-chart Export PNG button rendered client-side via SVG -> offscreen `<canvas>`.
 */
export function injectReportRuntimeEnhancements(
  html: string,
  bundle: VerifiedDataBundle,
): string {
  const cleanHtml = stripReportRuntimeEnhancements(html);
  const provenanceJson = escapeJsonForScriptTag(buildInertProvenancePayload(bundle));

  const block = [
    SHEETLENS_ENHANCEMENTS_START,
    `<style id="sheetlens-runtime-styles">
  .sheetlens-no-print { font-family: "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, sans-serif; }
  [data-query-ref], [data-cell-ref] { cursor: pointer; }
  #sheetlens-provenance-toggle {
    position: fixed; right: 18px; bottom: 18px; z-index: 9998;
    background: #0f172a; color: #f8fafc; border: 1px solid #334155;
    border-radius: 999px; padding: 8px 14px; font-size: 12px; font-weight: 600;
    cursor: pointer; box-shadow: 0 4px 12px rgba(15, 23, 42, 0.22);
  }
  #sheetlens-provenance-toggle:hover { background: #1e293b; }
  #sheetlens-provenance-drawer {
    position: fixed; top: 0; right: 0; width: 380px; max-width: 92vw; height: 100vh;
    z-index: 9999; background: #ffffff; color: #0f172a;
    border-left: 1px solid #e2e8f0; box-shadow: -8px 0 24px rgba(15, 23, 42, 0.14);
    transform: translateX(100%); transition: transform 180ms ease;
    display: flex; flex-direction: column; overflow: hidden;
  }
  #sheetlens-provenance-drawer.sheetlens-open { transform: translateX(0); }
  .sheetlens-drawer-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 14px 16px; border-bottom: 1px solid #e2e8f0; background: #f8fafc;
  }
  .sheetlens-drawer-title { font-size: 14px; font-weight: 700; margin: 0; }
  .sheetlens-drawer-close {
    background: transparent; border: 1px solid #cbd5e1; border-radius: 6px;
    padding: 3px 9px; font-size: 12px; cursor: pointer; color: #334155;
  }
  .sheetlens-drawer-body { padding: 14px 16px; overflow-y: auto; flex: 1; font-size: 12px; line-height: 1.55; }
  .sheetlens-query-card {
    border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; margin-bottom: 12px; background: #f8fafc;
  }
  .sheetlens-query-card.sheetlens-active { border-color: #0f4c81; background: #eff6ff; }
  .sheetlens-query-sql {
    margin: 6px 0; padding: 8px; background: #0f172a; color: #e2e8f0;
    border-radius: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px; white-space: pre-wrap; word-break: break-word;
  }
  .sheetlens-chart-toolbar {
    display: flex; justify-content: flex-end; align-items: center; gap: 6px; margin: 6px 0 4px;
  }
  .sheetlens-export-png-btn {
    background: #ffffff; color: #1e293b; border: 1px solid #cbd5e1; border-radius: 6px;
    padding: 4px 10px; font-size: 11px; font-weight: 600; cursor: pointer;
  }
  .sheetlens-export-png-btn:hover { background: #f1f5f9; border-color: #94a3b8; }
  @media print {
    .sheetlens-no-print, #sheetlens-provenance-toggle, #sheetlens-provenance-drawer, .sheetlens-chart-toolbar {
      display: none !important;
    }
  }
</style>`,
    `<button id="sheetlens-provenance-toggle" class="sheetlens-no-print" type="button" aria-controls="sheetlens-provenance-drawer">溯源审计</button>`,
    `<aside id="sheetlens-provenance-drawer" class="sheetlens-no-print" aria-hidden="true">`,
    `  <div class="sheetlens-drawer-header">`,
    `    <h2 class="sheetlens-drawer-title">Cell Provenance &amp; SQL 溯源</h2>`,
    `    <button id="sheetlens-provenance-close" class="sheetlens-drawer-close" type="button">关闭</button>`,
    `  </div>`,
    `  <div id="sheetlens-provenance-body" class="sheetlens-drawer-body"></div>`,
    `</aside>`,
    `<script type="application/json" id="sheetlens-provenance-data">${provenanceJson}</script>`,
    `<script id="sheetlens-runtime-bridge">
(function () {
  var QUERY_ID_RE = /^q_\\d+$/;
  var dataEl = document.getElementById("sheetlens-provenance-data");
  var payload = { queries: [], gate_overrides: [], reconciliation_mismatches: [], analytical_traps: [] };
  if (dataEl && dataEl.textContent) {
    try { payload = JSON.parse(dataEl.textContent); } catch (_e) {}
  }

  var drawer = document.getElementById("sheetlens-provenance-drawer");
  var drawerBody = document.getElementById("sheetlens-provenance-body");
  var toggleBtn = document.getElementById("sheetlens-provenance-toggle");
  var closeBtn = document.getElementById("sheetlens-provenance-close");

  function isEmbedded() {
    try { return window.self !== window.top; } catch (_e) { return true; }
  }

  function extractQueryId(el) {
    if (!el || !el.getAttribute) return null;
    var qref = el.getAttribute("data-query-ref");
    if (qref && QUERY_ID_RE.test(qref.trim())) return qref.trim();
    var cref = el.getAttribute("data-cell-ref");
    if (cref) {
      var m = /^(q_\\d+)\\[/.exec(cref.trim());
      if (m && QUERY_ID_RE.test(m[1])) return m[1];
    }
    return null;
  }

  function renderDrawer(activeQueryId) {
    if (!drawerBody) return;
    while (drawerBody.firstChild) drawerBody.removeChild(drawerBody.firstChild);
    var queries = Array.isArray(payload.queries) ? payload.queries : [];
    if (queries.length === 0) {
      var emptyP = document.createElement("p");
      emptyP.textContent = "暂无绑定查询记录。";
      drawerBody.appendChild(emptyP);
      return;
    }
    queries.forEach(function (q) {
      var card = document.createElement("div");
      card.className = "sheetlens-query-card" + (activeQueryId && q.query_id === activeQueryId ? " sheetlens-active" : "");

      var head = document.createElement("div");
      var strong = document.createElement("strong");
      strong.textContent = q.query_id;
      head.appendChild(strong);
      var meta = document.createElement("span");
      meta.textContent = "  rows=" + String(q.total_rows || 0) + "  granularity=" + String((q.provenance && q.provenance.granularity) || "query_scoped");
      head.appendChild(meta);
      card.appendChild(head);

      var pre = document.createElement("pre");
      pre.className = "sheetlens-query-sql";
      pre.textContent = String(q.sql || "");
      card.appendChild(pre);

      if (q.provenance && Array.isArray(q.provenance.tables) && q.provenance.tables.length > 0) {
        var tablesP = document.createElement("div");
        tablesP.textContent = "Tables: " + q.provenance.tables.join(", ");
        card.appendChild(tablesP);
      }
      if (q.provenance && Array.isArray(q.provenance.excluded_summary_rows) && q.provenance.excluded_summary_rows.length > 0) {
        var sumP = document.createElement("div");
        sumP.textContent = "Excluded Summary Rows: " + q.provenance.excluded_summary_rows.map(function (r) { return "r" + r.row; }).join(", ");
        card.appendChild(sumP);
      }
      drawerBody.appendChild(card);
    });
  }

  function openDrawer(activeQueryId) {
    renderDrawer(activeQueryId);
    if (drawer) {
      drawer.classList.add("sheetlens-open");
      drawer.setAttribute("aria-hidden", "false");
    }
  }

  function closeDrawer() {
    if (drawer) {
      drawer.classList.remove("sheetlens-open");
      drawer.setAttribute("aria-hidden", "true");
    }
  }

  if (toggleBtn) {
    toggleBtn.addEventListener("click", function () {
      if (drawer && drawer.classList.contains("sheetlens-open")) {
        closeDrawer();
      } else {
        openDrawer(null);
      }
    });
  }
  if (closeBtn) {
    closeBtn.addEventListener("click", closeDrawer);
  }

  document.addEventListener("click", function (ev) {
    var target = ev.target;
    if (!target || typeof target.closest !== "function") return;
    if (target.closest("#sheetlens-provenance-drawer") || target.closest("#sheetlens-provenance-toggle") || target.closest(".sheetlens-export-png-btn")) {
      return;
    }
    var bound = target.closest("[data-query-ref], [data-cell-ref]");
    if (!bound) return;
    var qid = extractQueryId(bound);
    if (!qid || !QUERY_ID_RE.test(qid)) return;
    openDrawer(qid);
    if (isEmbedded() && window.parent && typeof window.parent.postMessage === "function") {
      window.parent.postMessage({ type: "sheetlens:jump_query", queryId: qid }, "*");
    }
  });

  function exportSvgToPng(svg, idx) {
    var clone = svg.cloneNode(true);
    if (!clone.getAttribute("xmlns")) {
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    }
    var vb = (svg.getAttribute("viewBox") || "").trim().split(/[\\s,]+/).map(Number);
    var width = (vb.length === 4 && vb[2] > 0) ? vb[2] : (svg.getBoundingClientRect().width || 640);
    var height = (vb.length === 4 && vb[3] > 0) ? vb[3] : (svg.getBoundingClientRect().height || 320);
    clone.setAttribute("width", String(width));
    clone.setAttribute("height", String(height));

    var serializer = new XMLSerializer();
    var svgMarkup = serializer.serializeToString(clone);
    var svgDataUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgMarkup);
    var qid = extractQueryId(svg) || ("chart_" + String(idx + 1));
    var filename = "sheetlens_" + qid + "_" + String(idx + 1) + ".png";

    var img = new Image();
    img.onload = function () {
      var scale = 2;
      var canvas = document.createElement("canvas");
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      var ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, width, height);
      var pngDataUrl = canvas.toDataURL("image/png");
      if (isEmbedded() && window.parent && typeof window.parent.postMessage === "function") {
        window.parent.postMessage({ type: "sheetlens:export_chart_png", filename: filename, dataUrl: pngDataUrl }, "*");
      } else {
        var a = document.createElement("a");
        a.href = pngDataUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
    };
    img.src = svgDataUrl;
  }

  function attachChartExportButtons() {
    var svgs = document.querySelectorAll("svg");
    for (var i = 0; i < svgs.length; i++) {
      var svg = svgs[i];
      if (svg.closest("#sheetlens-provenance-drawer") || svg.getAttribute("data-sheetlens-png-attached") === "1") {
        continue;
      }
      svg.setAttribute("data-sheetlens-png-attached", "1");
      var toolbar = document.createElement("div");
      toolbar.className = "sheetlens-chart-toolbar sheetlens-no-print";
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sheetlens-export-png-btn";
      btn.textContent = "导出 PNG";
      (function (targetSvg, chartIdx) {
        btn.addEventListener("click", function (ev) {
          ev.stopPropagation();
          exportSvgToPng(targetSvg, chartIdx);
        });
      })(svg, i);
      toolbar.appendChild(btn);
      if (svg.parentNode) {
        svg.parentNode.insertBefore(toolbar, svg);
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attachChartExportButtons);
  } else {
    attachChartExportButtons();
  }
})();
</script>`,
    SHEETLENS_ENHANCEMENTS_END,
  ].join("\n");

  const bodyCloseIdx = cleanHtml.search(/<\/body\s*>/i);
  if (bodyCloseIdx !== -1) {
    const prefix = cleanHtml.slice(0, bodyCloseIdx);
    const sep = prefix.endsWith("\n") ? "" : "\n";
    return `${prefix}${sep}${block}\n${cleanHtml.slice(bodyCloseIdx)}`;
  }
  const htmlCloseIdx = cleanHtml.search(/<\/html\s*>/i);
  if (htmlCloseIdx !== -1) {
    const prefix = cleanHtml.slice(0, htmlCloseIdx);
    const sep = prefix.endsWith("\n") ? "" : "\n";
    return `${prefix}${sep}${block}\n${cleanHtml.slice(htmlCloseIdx)}`;
  }
  const sep = cleanHtml.endsWith("\n") ? "" : "\n";
  return `${cleanHtml}${sep}${block}\n`;
}

function decodeHtmlEntitiesBasic(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n");
}

/**
 * Produces a 100% script-free HTML document safe for parent-window Print-to-PDF:
 * strips all `<script>` tags, inline `on*` event handler attributes (`onclick`,
 * `onload`, `onerror`, etc.), `javascript:` / `vbscript:` / `data:text/html` URLs,
 * and interactive SheetLens runtime chrome (Provenance Drawer & toggle button),
 * so client BYOK keys in browser storage can never be accessed during printing.
 */
export function sanitizeHtmlForPrint(html: string): string {
  if (!html) return "";
  let cleaned = stripReportRuntimeEnhancements(html);
  // Strip any remaining <script>...</script> blocks and stray <script> tags
  cleaned = cleaned.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
  cleaned = cleaned.replace(/<\/?script\b[^>]*>/gi, "");
  // Strip inline on* event handler attributes (double-quoted, single-quoted, or unquoted)
  cleaned = cleaned.replace(
    /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi,
    "",
  );
  // Neutralize javascript:, vbscript:, and data:text/html URLs in link/media/form attributes
  cleaned = cleaned.replace(
    /(\b(?:href|src|action|formaction|xlink:href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    (full, prefix: string, dq?: string, sq?: string, uq?: string) => {
      const rawVal = dq ?? sq ?? uq ?? "";
      const normalized = decodeHtmlEntitiesBasic(rawVal)
        .replace(/[\s\u0000-\u001f]+/g, "")
        .toLowerCase();
      if (
        normalized.startsWith("javascript:") ||
        normalized.startsWith("vbscript:") ||
        normalized.startsWith("data:text/html")
      ) {
        return `${prefix}"#"`;
      }
      return full;
    },
  );
  return cleaned;
}
