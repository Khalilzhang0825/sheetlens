/**
 * Self-contained single-page read-only Web Evidence Viewport UI.
 *
 * Strictly zero external CDN dependencies (no http:// or https:// assets).
 */
export function renderWebViewportHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>SheetLens — Autonomous Spreadsheet Investigation &amp; Evidence Viewport</title>
<style>
:root {
  --bg: #F4F7FB;
  --panel: #FFFFFF;
  --border: #D9E2EC;
  --text: #102A43;
  --muted: #486581;
  --primary: #0072B2;
  --primary-hover: #005A8D;
  --green: #009E73;
  --orange: #E69F00;
  --danger: #D64545;
  --participating-bg: #E3F9E5;
  --participating-border: #57AE5B;
  --summary-group-bg: #FFF3C4;
  --summary-total-bg: #FFE8D9;
  --hidden-row-bg: #F0F4F8;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
}
.topbar {
  background: #102A43;
  color: #FFFFFF;
  padding: 14px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid #243B53;
}
.topbar-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}
.topbar-brand h1 {
  margin: 0;
  font-size: 18px;
  letter-spacing: 0.2px;
}
.topbar-pill {
  font-size: 11px;
  background: #243B53;
  color: #9FB3C8;
  padding: 3px 9px;
  border-radius: 999px;
  font-family: monospace;
}
.layout {
  display: grid;
  grid-template-columns: 440px 1fr;
  gap: 16px;
  padding: 16px 20px;
  max-width: 1680px;
  margin: 0 auto;
}
@media (max-width: 1100px) {
  .layout { grid-template-columns: 1fr; }
}
.panel {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 16px 18px;
  margin-bottom: 14px;
  box-shadow: 0 1px 3px rgba(16, 42, 67, 0.05);
}
.panel-title {
  margin: 0 0 12px 0;
  font-size: 15px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.dropzone {
  border: 2px dashed #829AB1;
  border-radius: 8px;
  padding: 18px;
  text-align: center;
  background: #F8FAFC;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
  margin-bottom: 12px;
}
.dropzone.dragover {
  border-color: var(--primary);
  background: #E6F6FF;
}
.field-label {
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  margin-bottom: 4px;
}
.text-input {
  width: 100%;
  border: 1px solid #BCCCDC;
  border-radius: 6px;
  padding: 8px 10px;
  font-size: 13px;
  font-family: inherit;
  margin-bottom: 10px;
}
.controls-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}
.btn {
  background: var(--primary);
  color: #FFFFFF;
  border: none;
  border-radius: 6px;
  padding: 8px 14px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.btn:hover { background: var(--primary-hover); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-secondary {
  background: #E8EEF5;
  color: var(--text);
}
.btn-secondary:hover { background: #D9E2EC; }
.timeline {
  max-height: 460px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.step-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  background: #FAFCFF;
  font-size: 12px;
}
.step-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-weight: 600;
  margin-bottom: 4px;
}
.badge {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  font-family: monospace;
  background: #E8EEF5;
  color: #243B53;
}
.badge-ok { background: #E3F9E5; color: #0E5814; }
.badge-warn { background: #FFF3C4; color: #7C5E10; }
.badge-block { background: #FFE3E3; color: #9B1C1C; }
.badge-critic { background: #E6F6FF; color: #035388; }
.citation-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: #E6F6FF;
  border: 1px solid #62B0E8;
  color: #035388;
  border-radius: 999px;
  padding: 2px 9px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  margin: 0 2px;
}
.citation-badge:hover { background: #BAE3FF; }
.viewport-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
}
.legend-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 12px;
  margin-bottom: 10px;
  padding: 8px 10px;
  background: #F8FAFC;
  border-radius: 6px;
  border: 1px solid var(--border);
}
.legend-swatch {
  display: inline-block;
  width: 12px;
  height: 12px;
  border-radius: 3px;
  vertical-align: middle;
  margin-right: 5px;
  border: 1px solid rgba(0, 0, 0, 0.15);
}
.sheet-table-wrap {
  max-height: 440px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.sheet-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.sheet-table th, .sheet-table td {
  border: 1px solid var(--border);
  padding: 5px 8px;
  white-space: nowrap;
}
.sheet-table th {
  position: sticky;
  top: 0;
  background: #E8EEF5;
  z-index: 2;
  font-weight: 600;
}
.row-num-cell {
  background: #F0F4F8;
  font-family: monospace;
  color: var(--muted);
  text-align: right;
  font-weight: 600;
}
tr.sl-row-participating td {
  background: var(--participating-bg);
}
tr.sl-row-participating td.row-num-cell {
  background: #C1F2C7;
  color: #0E5814;
  border-left: 4px solid var(--participating-border);
}
td.sl-cell-participating {
  outline: 2px solid #0072B2;
  font-weight: 700;
}
tr.sl-row-summary-group td {
  background: var(--summary-group-bg);
  font-weight: 600;
}
tr.sl-row-summary-total td {
  background: var(--summary-total-bg);
  font-weight: 700;
}
tr.sl-row-hidden td {
  background: var(--hidden-row-bg);
  color: #829AB1;
  font-style: italic;
}
.deliverables-list {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.deliverable-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 14px;
  background: #F8FAFC;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 260px;
}
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(16, 42, 67, 0.55);
  display: none;
  align-items: center;
  justify-content: center;
  z-index: 9999;
}
.modal-backdrop.open { display: flex; }
.modal-card {
  background: #FFFFFF;
  border-radius: 10px;
  border: 2px solid var(--primary);
  width: 560px;
  max-width: calc(100vw - 32px);
  padding: 22px 24px;
  box-shadow: 0 18px 40px rgba(16, 42, 67, 0.28);
}
.option-item {
  display: block;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 8px;
  cursor: pointer;
}
.option-item:hover { background: #F0F4F8; }
.pre-code {
  background: #102A43;
  color: #F0F4F8;
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 11px;
  overflow-x: auto;
  margin: 6px 0 0 0;
}
</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-brand">
    <h1>SheetLens Evidence Viewport</h1>
    <span class="topbar-pill">7 Orthogonal Primitives · 5 Verification Gates · 3-Tier Provenance</span>
  </div>
  <div id="session-status-badge" class="topbar-pill">Idle — Upload a workbook to begin</div>
</header>

<main class="layout">
  <section class="left-col">
    <div class="panel">
      <h2 class="panel-title">1. Upload Workbook &amp; Start Investigation</h2>
      <form id="upload-form">
        <div id="dropzone" class="dropzone" tabindex="0" role="button" aria-label="Upload .xlsx or .csv workbook">
          <div id="dropzone-label"><strong>Drag &amp; drop <code>.xlsx</code> / <code>.csv</code> here</strong> or click to browse</div>
          <input id="file-input" type="file" accept=".xlsx,.xlsm,.csv" style="display:none"/>
        </div>
        <label class="field-label" for="question-input">Investigation Question</label>
        <textarea id="question-input" class="text-input" rows="3" placeholder="例如：请核实三季度各事业部营业收入合计，检查是否存在小计勾稽不平或隐藏行干扰，并生成取证报告。">请核实三季度各事业部营业收入合计，检查是否存在小计勾稽不平或隐藏行干扰，并生成取证报告。</textarea>
        <div class="controls-row">
          <label class="checkbox-label">
            <input id="verify-toggle" type="checkbox" checked/>
            Enable <code>--verify</code> (Independent Critic)
          </label>
          <button id="start-btn" type="submit" class="btn">Start Investigation</button>
        </div>
      </form>
    </div>

    <div class="panel">
      <h2 class="panel-title">
        <span>2. Live Autonomous Investigation Timeline</span>
        <span id="step-count-badge" class="badge">0 events</span>
      </h2>
      <div id="timeline" class="timeline">
        <div style="color:var(--muted);font-size:13px;">Waiting for session start...</div>
      </div>
    </div>

    <div class="panel">
      <h2 class="panel-title">3. Verification Gates &amp; Independent Critic</h2>
      <div id="gates-critic-panel" style="font-size:12px;color:var(--muted);">
        Gate verdicts, Analytical Traps, and Independent Critic findings appear here in real time.
      </div>
    </div>
  </section>

  <section class="right-col">
    <div class="panel">
      <h2 class="panel-title">
        <span>4. Read-Only Sheet Evidence Viewport &amp; Provenance Highlighter</span>
        <span id="active-provenance-label" class="badge">No citation selected</span>
      </h2>
      <div class="viewport-toolbar">
        <div style="display:flex;align-items:center;gap:8px;">
          <label class="field-label" for="sheet-select" style="margin:0;">Sheet:</label>
          <select id="sheet-select" class="text-input" style="width:auto;margin:0;padding:5px 8px;"></select>
          <label class="field-label" for="start-row-input" style="margin:0;">Rows:</label>
          <input id="start-row-input" type="number" min="1" value="1" class="text-input" style="width:74px;margin:0;padding:5px 6px;"/>
          <span>to</span>
          <input id="end-row-input" type="number" min="1" value="40" class="text-input" style="width:74px;margin:0;padding:5px 6px;"/>
          <button id="load-window-btn" type="button" class="btn btn-secondary">Load Rows</button>
        </div>
        <div id="citation-pills" style="display:flex;flex-wrap:wrap;gap:6px;"></div>
      </div>
      <div class="legend-bar">
        <span><span class="legend-swatch" style="background:var(--participating-bg);border-color:var(--participating-border);"></span>Participating Source Rows (<code>row_ranges</code> / <code>exact_cells</code>)</span>
        <span><span class="legend-swatch" style="background:var(--summary-group-bg);"></span>Excluded Group Subtotal (<code>summary_tag=group</code>)</span>
        <span><span class="legend-swatch" style="background:var(--summary-total-bg);"></span>Excluded Grand Total (<code>summary_tag=total</code>)</span>
        <span><span class="legend-swatch" style="background:var(--hidden-row-bg);"></span>Hidden Row (<code>is_hidden=true</code>)</span>
      </div>
      <div id="sheet-table-wrap" class="sheet-table-wrap">
        <table id="sheet-table" class="sheet-table">
          <thead><tr><th>Row</th><th>Status</th><th>Cells</th></tr></thead>
          <tbody><tr><td colspan="3" style="color:var(--muted);padding:16px;">Upload a workbook or click a <code>[q_01]</code> citation badge to inspect source cells.</td></tr></tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <h2 class="panel-title">5. Verified Answer &amp; Clickable Citations</h2>
      <div id="answer-box" style="font-size:13px;white-space:pre-wrap;background:#F8FAFC;border:1px solid var(--border);border-radius:8px;padding:14px;">
        Answer and clickable <code>[q_01]</code> provenance handles will stream here.
      </div>
    </div>

    <div class="panel">
      <h2 class="panel-title">6. Copy-on-Write Deliverables (One-Click Download &amp; Preview)</h2>
      <div id="deliverables-box" class="deliverables-list">
        <div style="font-size:12px;color:var(--muted);">No deliverables exported yet.</div>
      </div>
    </div>
  </section>
</main>

<div id="clarification-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="clarify-title">
  <div class="modal-card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
      <h3 id="clarify-title" style="margin:0;font-size:17px;">Human-in-the-Loop Clarification Required</h3>
      <span id="clarify-type-badge" class="badge badge-warn">ambiguity</span>
    </div>
    <p id="clarify-summary" style="font-size:13px;background:#FFF9DB;border-left:4px solid #F0B429;padding:10px 12px;border-radius:6px;"></p>
    <form id="clarify-form">
      <div id="clarify-options"></div>
      <label class="field-label" for="clarify-note">Optional Audit Note</label>
      <input id="clarify-note" type="text" class="text-input" placeholder="Add context or approval note for the SessionLedger..."/>
      <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:8px;">
        <button id="clarify-submit-btn" type="submit" class="btn">Confirm &amp; Resume Investigation</button>
      </div>
    </form>
  </div>
</div>

<script>
(function() {
  var state = {
    sessionId: null,
    selectedFile: null,
    eventSource: null,
    eventCount: 0,
    queries: {},
    tables: {},
    gatesAndTraps: [],
    criticVerdicts: [],
    activeHighlight: null
  };

  var dropzone = document.getElementById("dropzone");
  var dropzoneLabel = document.getElementById("dropzone-label");
  var fileInput = document.getElementById("file-input");
  var uploadForm = document.getElementById("upload-form");
  var questionInput = document.getElementById("question-input");
  var verifyToggle = document.getElementById("verify-toggle");
  var startBtn = document.getElementById("start-btn");
  var statusBadge = document.getElementById("session-status-badge");
  var timeline = document.getElementById("timeline");
  var stepCountBadge = document.getElementById("step-count-badge");
  var gatesCriticPanel = document.getElementById("gates-critic-panel");
  var sheetSelect = document.getElementById("sheet-select");
  var startRowInput = document.getElementById("start-row-input");
  var endRowInput = document.getElementById("end-row-input");
  var loadWindowBtn = document.getElementById("load-window-btn");
  var citationPills = document.getElementById("citation-pills");
  var activeProvLabel = document.getElementById("active-provenance-label");
  var sheetTable = document.getElementById("sheet-table");
  var answerBox = document.getElementById("answer-box");
  var deliverablesBox = document.getElementById("deliverables-box");
  var clarifyModal = document.getElementById("clarification-modal");
  var clarifyTypeBadge = document.getElementById("clarify-type-badge");
  var clarifySummary = document.getElementById("clarify-summary");
  var clarifyOptions = document.getElementById("clarify-options");
  var clarifyNote = document.getElementById("clarify-note");
  var clarifyForm = document.getElementById("clarify-form");

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  dropzone.addEventListener("click", function() { fileInput.click(); });
  dropzone.addEventListener("dragover", function(e) {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });
  dropzone.addEventListener("dragleave", function() {
    dropzone.classList.remove("dragover");
  });
  dropzone.addEventListener("drop", function(e) {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
      state.selectedFile = e.dataTransfer.files[0];
      dropzoneLabel.innerHTML = "Selected: <strong>" + esc(state.selectedFile.name) + "</strong>";
    }
  });
  fileInput.addEventListener("change", function() {
    if (fileInput.files && fileInput.files[0]) {
      state.selectedFile = fileInput.files[0];
      dropzoneLabel.innerHTML = "Selected: <strong>" + esc(state.selectedFile.name) + "</strong>";
    }
  });

  uploadForm.addEventListener("submit", function(e) {
    e.preventDefault();
    if (!state.selectedFile) {
      alert("Please select or drop an .xlsx or .csv workbook first.");
      return;
    }
    var fd = new FormData();
    fd.append("file", state.selectedFile, state.selectedFile.name);
    fd.append("question", questionInput.value.trim());
    fd.append("verify", verifyToggle.checked ? "true" : "false");

    startBtn.disabled = true;
    statusBadge.textContent = "Uploading & starting session...";
    timeline.innerHTML = "";
    state.eventCount = 0;
    state.queries = {};
    state.tables = {};
    state.gatesAndTraps = [];
    state.criticVerdicts = [];
    state.activeHighlight = null;

    fetch("/api/sessions", { method: "POST", body: fd })
      .then(function(r) { return r.json(); })
      .then(function(res) {
        if (!res.sessionId) {
          throw new Error(res.error || "Failed to start session");
        }
        state.sessionId = res.sessionId;
        statusBadge.textContent = "Session " + res.sessionId.slice(0, 8) + " · running";
        populateSheets(res.sheets || []);
        if (res.sheets && res.sheets[0]) {
          loadSheetWindow(res.sheets[0], 1, 40);
        }
        connectSse(res.sessionId);
      })
      .catch(function(err) {
        statusBadge.textContent = "Error: " + err.message;
        startBtn.disabled = false;
      });
  });

  function populateSheets(sheets) {
    sheetSelect.innerHTML = sheets.map(function(s) {
      return '<option value="' + esc(s) + '">' + esc(s) + "</option>";
    }).join("");
  }

  loadWindowBtn.addEventListener("click", function() {
    if (!state.sessionId || !sheetSelect.value) return;
    var sRow = parseInt(startRowInput.value, 10) || 1;
    var eRow = parseInt(endRowInput.value, 10) || 40;
    loadSheetWindow(sheetSelect.value, sRow, eRow);
  });

  function loadSheetWindow(sheetName, startRow, endRow, highlightSpec) {
    if (!state.sessionId) return Promise.resolve();
    sheetSelect.value = sheetName;
    startRowInput.value = String(startRow);
    endRowInput.value = String(endRow);
    var url = "/api/sessions/" + encodeURIComponent(state.sessionId) +
      "/sheet-window?sheet=" + encodeURIComponent(sheetName) +
      "&start_row=" + startRow + "&end_row=" + endRow;
    return fetch(url)
      .then(function(r) { return r.json(); })
      .then(function(env) {
        if (env && env.data && Array.isArray(env.data.rows)) {
          renderSheetTable(env.data, highlightSpec || state.activeHighlight);
        }
      });
  }

  function renderSheetTable(sliceData, highlight) {
    var rows = sliceData.rows || [];
    var maxCol = 0;
    rows.forEach(function(r) {
      (r.cells || []).forEach(function(c) {
        if (c.col > maxCol) maxCol = c.col;
      });
    });
    if (maxCol === 0) maxCol = 1;

    var participateRows = {};
    var participateCells = {};
    var excludedSummaryRows = {};
    if (highlight && (!highlight.sheet || highlight.sheet === sliceData.sheet)) {
      (highlight.rowRanges || []).forEach(function(rng) {
        for (var r = rng[0]; r <= rng[1]; r++) participateRows[r] = true;
      });
      (highlight.exactCells || []).forEach(function(coord) {
        participateCells[coord] = true;
        var m = String(coord).match(/([A-Z]+)(\\d+)$/);
        if (m) participateRows[parseInt(m[2], 10)] = true;
      });
      (highlight.excludedRows || []).forEach(function(r) {
        excludedSummaryRows[r] = true;
      });
    }

    function colLetter(n) {
      var s = "";
      while (n > 0) {
        var mod = (n - 1) % 26;
        s = String.fromCharCode(65 + mod) + s;
        n = Math.floor((n - mod) / 26);
      }
      return s;
    }

    var thead = "<tr><th>Row</th><th>Flags</th>";
    for (var c = 1; c <= maxCol; c++) {
      thead += "<th>" + colLetter(c) + "</th>";
    }
    thead += "</tr>";

    var firstParticipatingRowId = null;
    var tbody = rows.map(function(r) {
      var cellMap = {};
      (r.cells || []).forEach(function(cell) { cellMap[cell.col] = cell; });

      var classes = [];
      var flags = [];
      if (r.summary_tag === "group") {
        classes.push("sl-row-summary-group");
        flags.push('<span class="badge badge-warn">group subtotal (excluded)</span>');
      } else if (r.summary_tag === "total") {
        classes.push("sl-row-summary-total");
        flags.push('<span class="badge badge-block">grand total (excluded)</span>');
      } else if (excludedSummaryRows[r.row]) {
        classes.push("sl-row-summary-group");
        flags.push('<span class="badge badge-warn">excluded summary</span>');
      }
      if (r.is_hidden) {
        classes.push("sl-row-hidden");
        flags.push('<span class="badge">hidden</span>');
      }
      if (participateRows[r.row] && !r.summary_tag) {
        classes.push("sl-row-participating");
        flags.push('<span class="badge badge-ok">participating</span>');
        if (!firstParticipatingRowId) firstParticipatingRowId = "sl-viewport-row-" + r.row;
      }

      var tds = "";
      for (var c = 1; c <= maxCol; c++) {
        var cell = cellMap[c];
        var val = cell && cell.value != null ? String(cell.value) : "";
        var coord = cell ? cell.coord : (colLetter(c) + r.row);
        var cellCls = participateCells[coord] ? ' class="sl-cell-participating"' : "";
        tds += "<td" + cellCls + ' data-coord="' + esc(coord) + '">' + esc(val) + "</td>";
      }

      return '<tr id="sl-viewport-row-' + r.row + '" data-row="' + r.row + '" class="' + classes.join(" ") + '">' +
        '<td class="row-num-cell">' + r.row + "</td>" +
        "<td>" + (flags.join(" ") || "—") + "</td>" +
        tds + "</tr>";
    }).join("");

    sheetTable.innerHTML = "<thead>" + thead + "</thead><tbody>" + (tbody || '<tr><td colspan="3">Empty sheet</td></tr>') + "</tbody>";

    if (firstParticipatingRowId) {
      var rowEl = document.getElementById(firstParticipatingRowId);
      if (rowEl && rowEl.scrollIntoView) {
        rowEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
  }

  window.highlightSheetLensQuery = function(queryId) {
    var q = state.queries[queryId];
    if (!q || !q.provenance) return;
    var prov = q.provenance;
    var sheetName = sheetSelect.value;
    var rowRanges = [];
    var exactCells = [];
    var excludedRows = [];

    if (Array.isArray(prov.exact_cells) && prov.exact_cells.length > 0) {
      sheetName = prov.exact_cells[0].sheet || sheetName;
      prov.exact_cells.forEach(function(g) {
        if (g.row) rowRanges.push([g.row, g.row]);
        (g.cells || []).forEach(function(c) {
          var clean = String(c).includes("!") ? String(c).split("!")[1] : String(c);
          exactCells.push(clean);
        });
      });
    }
    if (Array.isArray(prov.group_ranges) && prov.group_ranges.length > 0) {
      sheetName = prov.group_ranges[0].sheet || sheetName;
      prov.group_ranges.forEach(function(gr) {
        (gr.row_ranges || []).forEach(function(rng) {
          if (Array.isArray(rng) && rng.length === 2) rowRanges.push(rng);
        });
      });
    }
    if (Array.isArray(prov.excluded_summary_rows)) {
      prov.excluded_summary_rows.forEach(function(s) {
        if (s.row) excludedRows.push(s.row);
        if (!sheetName && s.sheet) sheetName = s.sheet;
      });
    }

    var minRow = 1;
    var maxRow = 45;
    rowRanges.forEach(function(r) {
      if (r[0] < minRow) minRow = r[0];
      if (r[1] > maxRow) maxRow = r[1];
    });
    excludedRows.forEach(function(r) {
      if (r > maxRow) maxRow = r;
    });

    state.activeHighlight = {
      queryId: queryId,
      sheet: sheetName,
      granularity: prov.granularity,
      rowRanges: rowRanges,
      exactCells: exactCells,
      excludedRows: excludedRows
    };
    activeProvLabel.textContent = queryId + " · " + (prov.granularity || "query_scoped");
    loadSheetWindow(sheetName, Math.max(1, minRow - 3), maxRow + 5, state.activeHighlight);
  };

  function renderCitationPills() {
    var qids = Object.keys(state.queries);
    citationPills.innerHTML = qids.map(function(qid) {
      var q = state.queries[qid];
      var gran = (q.provenance && q.provenance.granularity) || "query_scoped";
      return '<button type="button" class="citation-badge" data-query-id="' + esc(qid) + '" onclick="window.highlightSheetLensQuery(\\'' + esc(qid) + '\\')">' +
        "[" + esc(qid) + "] · " + esc(gran) + "</button>";
    }).join("");
  }

  function formatAnswerWithCitations(text) {
    var escaped = esc(text || "");
    return escaped.replace(/\\[(q_\\d+)\\]/g, function(_, qid) {
      return '<button type="button" class="citation-badge" data-citation-handle="' + esc(qid) + '" onclick="window.highlightSheetLensQuery(\\'' + esc(qid) + '\\')">[' + esc(qid) + "]</button>";
    });
  }

  function renderGatesAndCritic() {
    var html = [];
    if (state.gatesAndTraps.length > 0) {
      html.push("<div style='margin-bottom:10px;'><strong>Verification Gates &amp; Analytical Traps:</strong></div>");
      state.gatesAndTraps.forEach(function(g) {
        var cls = g.severity === "HARD_BLOCK" ? "badge-block" : (g.severity === "SOFT_BLOCK" || g.severity === "WARN" ? "badge-warn" : "badge-ok");
        html.push(
          '<div class="step-card" style="margin-bottom:6px;">' +
          '<div class="step-card-header"><span>' + esc(g.id) + '</span><span class="badge ' + cls + '">' + esc(g.severity) + (g.overridden ? " (OVERRIDDEN)" : "") + "</span></div>" +
          "<div>" + esc(g.message) + "</div>" +
          "</div>"
        );
      });
    }
    if (state.criticVerdicts.length > 0) {
      html.push("<div style='margin:10px 0 6px 0;'><strong>Independent Critic (--verify):</strong></div>");
      state.criticVerdicts.forEach(function(v) {
        var cls = v.status === "PASS" ? "badge-ok" : (v.status === "WARN" ? "badge-warn" : "badge-block");
        var findingsHtml = (v.findings || []).map(function(f) {
          return "<li>[" + esc(f.severity) + "] <code>" + esc(f.kind) + "</code>: " + esc(f.detail) + "</li>";
        }).join("");
        html.push(
          '<div class="step-card" style="margin-bottom:6px;">' +
          '<div class="step-card-header"><span>Critic Attempt #' + esc(v.attempt) + '</span><span class="badge ' + cls + '">' + esc(v.status) + "</span></div>" +
          (findingsHtml ? "<ul style='margin:4px 0 0 16px;padding:0;'>" + findingsHtml + "</ul>" : "<div>All SQL claims verified against SessionLedger.</div>") +
          "</div>"
        );
      });
    }
    if (html.length > 0) {
      gatesCriticPanel.innerHTML = html.join("");
    }
  }

  function renderDeliverables(list) {
    if (!Array.isArray(list) || list.length === 0) {
      deliverablesBox.innerHTML = '<div style="font-size:12px;color:var(--muted);">No deliverables exported in this session.</div>';
      return;
    }
    deliverablesBox.innerHTML = list.map(function(d) {
      var isHtml = d.format === "html_report" || String(d.filename).endsWith(".html");
      return '<div class="deliverable-card">' +
        "<div>" +
        '<div><strong>' + esc(d.filename) + '</strong> <span class="badge">' + esc(d.format) + "</span></div>" +
        (d.degradedReason ? '<div style="font-size:11px;color:#9B1C1C;">Fallback: ' + esc(d.degradedReason) + "</div>" : "") +
        "</div>" +
        '<div style="display:flex;gap:6px;">' +
        (isHtml ? '<a class="btn btn-secondary" href="' + esc(d.previewUrl) + '" target="_blank" rel="noopener">Preview</a>' : "") +
        '<a class="btn" href="' + esc(d.downloadUrl) + '" download="' + esc(d.filename) + '">Download</a>' +
        "</div></div>";
    }).join("");
  }

  function appendStepCard(title, badgeText, badgeCls, bodyHtml) {
    state.eventCount += 1;
    stepCountBadge.textContent = state.eventCount + " events";
    var div = document.createElement("div");
    div.className = "step-card";
    div.innerHTML =
      '<div class="step-card-header"><span>' + esc(title) + '</span><span class="badge ' + (badgeCls || "") + '">' + esc(badgeText) + "</span></div>" +
      (bodyHtml ? "<div>" + bodyHtml + "</div>" : "");
    timeline.appendChild(div);
    timeline.scrollTop = timeline.scrollHeight;
  }

  function connectSse(sessionId) {
    if (state.eventSource) {
      state.eventSource.close();
    }
    var es = new EventSource("/api/sessions/" + encodeURIComponent(sessionId) + "/events");
    state.eventSource = es;

    es.addEventListener("tool_execution_start", function(e) {
      var data = JSON.parse(e.data);
      appendStepCard(
        "[" + (data.actor || "analyst") + "] -> " + data.toolName,
        "running",
        "badge-critic",
        '<pre class="pre-code">' + esc(JSON.stringify(data.args || {}, null, 2)) + "</pre>"
      );
    });

    es.addEventListener("tool_execution_end", function(e) {
      var data = JSON.parse(e.data);
      var env = data.envelope;
      if (env && data.toolName === "inspect_workbook" && env.data && Array.isArray(env.data.sheets)) {
        var names = env.data.sheets.map(function(s) { return s.name; });
        if (names.length > 0) populateSheets(names);
      }
      if (env && data.toolName === "query_canonical" && env.data && env.data.query_id) {
        state.queries[env.data.query_id] = env.data;
        renderCitationPills();
      }
      if (Array.isArray(data.gatesAndTraps) && data.gatesAndTraps.length > 0) {
        data.gatesAndTraps.forEach(function(g) { state.gatesAndTraps.push(g); });
        renderGatesAndCritic();
      }
      var cls = data.status === "ok" ? "badge-ok" : (data.status === "hard_blocked" || data.isError ? "badge-block" : "badge-warn");
      appendStepCard(
        "[" + (data.actor || "analyst") + "] <- " + data.toolName,
        (data.status || "ok") + (data.durationMs != null ? " (" + data.durationMs + "ms)" : ""),
        cls,
        ""
      );
    });

    es.addEventListener("message_update", function(e) {
      var data = JSON.parse(e.data);
      if (data.fullText) {
        answerBox.innerHTML = formatAnswerWithCitations(data.fullText);
      }
    });

    es.addEventListener("clarification_requested", function(e) {
      var data = JSON.parse(e.data);
      statusBadge.textContent = "Session paused — awaiting clarification";
      clarifyTypeBadge.textContent = data.ambiguity_type || "clarification";
      clarifySummary.textContent = data.summary_with_findings || "";
      clarifyNote.value = "";
      clarifyOptions.innerHTML = (data.options || []).map(function(opt) {
        var checked = opt.id === data.default_option_id ? " checked" : "";
        var defTag = opt.id === data.default_option_id ? ' <span class="badge badge-ok">Default</span>' : "";
        return '<label class="option-item">' +
          '<input type="radio" name="clarify_option" value="' + esc(opt.id) + '"' + checked + "/> " +
          "<strong>" + esc(opt.label) + "</strong>" + defTag +
          '<div style="font-size:12px;color:var(--muted);margin-top:2px;">Impact: ' + esc(opt.impact) + "</div>" +
          "</label>";
      }).join("");
      clarifyModal.classList.add("open");
      appendStepCard("Clarification Requested", data.ambiguity_type, "badge-warn", esc(data.summary_with_findings));
    });

    es.addEventListener("clarification_resolved", function(e) {
      var data = JSON.parse(e.data);
      clarifyModal.classList.remove("open");
      statusBadge.textContent = "Clarification resolved — resuming investigation...";
      appendStepCard("Clarification Resolved", data.selected_option_id, "badge-ok", data.note ? esc(data.note) : "");
    });

    es.addEventListener("critic_verdict", function(e) {
      var data = JSON.parse(e.data);
      if (Array.isArray(data.allVerdicts)) {
        state.criticVerdicts = data.allVerdicts;
      } else if (data.verdict) {
        state.criticVerdicts.push(data.verdict);
      }
      renderGatesAndCritic();
    });

    es.addEventListener("session_complete", function(e) {
      var data = JSON.parse(e.data);
      statusBadge.textContent = "Completed";
      startBtn.disabled = false;
      if (data.answerText) {
        answerBox.innerHTML = formatAnswerWithCitations(data.answerText);
      }
      if (data.deliverables) {
        renderDeliverables(data.deliverables);
      }
      var qids = Object.keys(state.queries);
      if (qids.length > 0 && !state.activeHighlight) {
        window.highlightSheetLensQuery(qids[0]);
      }
      es.close();
    });

    es.addEventListener("session_error", function(e) {
      var data = JSON.parse(e.data);
      statusBadge.textContent = "Error: " + (data.error || "unknown");
      startBtn.disabled = false;
      appendStepCard("Session Error", "error", "badge-block", esc(data.error));
      es.close();
    });
  }

  clarifyForm.addEventListener("submit", function(e) {
    e.preventDefault();
    if (!state.sessionId) return;
    var checked = clarifyOptions.querySelector('input[name="clarify_option"]:checked');
    if (!checked) return;
    var payload = {
      optionId: checked.value,
      note: clarifyNote.value.trim() || null
    };
    fetch("/api/sessions/" + encodeURIComponent(state.sessionId) + "/clarify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function(r) {
      if (r.ok) {
        clarifyModal.classList.remove("open");
      }
    });
  });
})();
</script>
</body>
</html>`;
}
