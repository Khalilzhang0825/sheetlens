import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { createWebServer, type WebServerInstance } from "../../src/web/server.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";
import {
  REPORT_IFRAME_SANDBOX,
  parseVerifiedReportMessage,
  sanitizeHtmlForPrint,
} from "../../web/src/lib/report-security.js";
import {
  PROVIDER_PRESETS,
  clearAllByokKeys,
  loadStoredSettings,
  saveStoredSettings,
  type StorageLike,
} from "../../web/src/lib/settings-store.js";
import { t, toggleLocale } from "../../web/src/lib/i18n.js";
import {
  buildPromptWithSelections,
  extractQueryBadgesFromText,
  formatGridSelectionChip,
  inspectDerivedCell,
  requiresUncachedPromoteConfirmation,
  resolveProvenanceHighlights,
  resolveReconJump,
} from "../../web/src/lib/workbench-state.js";

function findPythonExe(): string {
  const venvPy = path.resolve(process.cwd(), ".venv/bin/python");
  if (fs.existsSync(venvPy)) return venvPy;
  return "python3";
}

function makeWorkbookViaPython(outPath: string, script: string): Buffer {
  execFileSync(findPythonExe(), ["-c", script, outPath], { stdio: "pipe" });
  return fs.readFileSync(outPath);
}

describe("Ticket 08 — M3 Tri-Linked Canvas Backend Endpoints", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startServerWithTwoWorkbooks() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-t08-"));
    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    let llmCalls = 0;
    const analyst = createScriptedStream([]);
    const countingStream: typeof analyst.streamFn = (model, context, options) => {
      llmCalls += 1;
      return analyst.streamFn(model, context, options);
    };

    const server: WebServerInstance = await createWebServer({
      port: 0,
      host: "127.0.0.1",
      sessionsDir: path.join(tmpDir, "sessions"),
      model: analyst.model,
      streamFn: countingStream,
      staticDir: null,
    });
    cleanups.push(() => server.close());

    const wb1Buf = makeWorkbookViaPython(
      path.join(tmpDir, "sales_q1.xlsx"),
      `
import sys, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Q1Sales"
ws.append(["OrderID", "Region", "Amount"])
ws.append(["ORD-001", "East", 100])
ws.append(["ORD-002", "West", 250])
ws.append(["Total", "", 350])
ws.row_dimensions[5].hidden = True
ws.append(["ORD-999", "Hidden", 999])
wb.save(sys.argv[1])
`,
    );

    const wb2Buf = makeWorkbookViaPython(
      path.join(tmpDir, "ledger_q1.xlsx"),
      `
import sys, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "BankLedger"
ws.append(["OrderID", "Settled"])
ws.append(["ORD-001", 100])
ws.append(["ORD-002", 240])
ws.append(["ORD-003", 50])
wb.save(sys.argv[1])
`,
    );

    const createRes = await fetch(`${server.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "M3 Tri-Linked Test",
        files: [
          { filename: "sales_q1.xlsx", contentBase64: wb1Buf.toString("base64") },
          { filename: "ledger_q1.xlsx", contentBase64: wb2Buf.toString("base64") },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      sessionId: string;
      workbooks: Array<{ workbook_id: string; filename: string; sheet_names: string[] }>;
    };
    const session = server.manager.getSession(created.sessionId)!;

    return { server, tmpDir, session, sessionId: created.sessionId, getLlmCalls: () => llmCalls };
  }

  it("serves Derived Workbook grid with formulas, cached values, recalc_status, pagination, and rejects symlinks/traversal", async () => {
    const { server, tmpDir, session, sessionId } = await startServerWithTwoWorkbooks();
    const deliverablesDir = path.join(session.sessionDir, "deliverables");
    fs.mkdirSync(deliverablesDir, { recursive: true });

    const derivedPath = path.join(deliverablesDir, "q1_derived.xlsx");
    makeWorkbookViaPython(
      derivedPath,
      `
import sys, openpyxl, zipfile, xml.etree.ElementTree as ET
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Consolidated"
ws.append(["Region", "Sales", "Tax"])
ws.append(["East", 100, "=B2*0.1"])
ws.append(["West", 250, "=B3*0.1"])
ws.append(["Total", "=SUM(B2:B3)", "=SUM(C2:C3)"])
ws["B4"].number_format = "#,##0"
ws["C2"].number_format = "#,##0.00"
wb.save(sys.argv[1])

ns = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
ET.register_namespace("", ns)
cached = {"C2": "10.0", "C3": "25.0", "B4": "350", "C4": "35.0"}
tmp = sys.argv[1] + ".tmp"
with zipfile.ZipFile(sys.argv[1], "r") as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        raw = zin.read(item.filename)
        if item.filename == "xl/worksheets/sheet1.xml":
            root = ET.fromstring(raw)
            for c_el in root.iter(f"{{{ns}}}c"):
                ref = c_el.attrib.get("r")
                if ref in cached:
                    v_el = c_el.find(f"{{{ns}}}v")
                    if v_el is None:
                        v_el = ET.SubElement(c_el, f"{{{ns}}}v")
                    v_el.text = cached[ref]
            raw = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        zout.writestr(item, raw)
import os
os.replace(tmp, sys.argv[1])
`,
    );

    const outsidePath = path.join(tmpDir, "secret.xlsx");
    fs.copyFileSync(derivedPath, outsidePath);
    fs.symlinkSync(outsidePath, path.join(deliverablesDir, "link_escape.xlsx"));

    const gridRes = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/deliverables/q1_derived.xlsx/grid?sheet=Consolidated&offset=0&limit=10`,
    );
    expect(gridRes.status).toBe(200);
    const grid = (await gridRes.json()) as {
      filename: string;
      sheets: string[];
      active_sheet: string;
      total_rows: number;
      has_more: boolean;
      recalc_status: string;
      rows: Array<{
        row: number;
        cells: Array<{
          coord: string;
          formula: string | null;
          cached_value: unknown;
          display_value: string;
          is_formula: boolean;
          number_format: string;
          recalc_status: string;
        }>;
      }>;
    };
    expect(grid.filename).toBe("q1_derived.xlsx");
    expect(grid.sheets).toEqual(["Consolidated"]);
    expect(grid.active_sheet).toBe("Consolidated");
    expect(grid.total_rows).toBe(4);
    expect(grid.has_more).toBe(false);
    expect(grid.recalc_status).toBe("recalculated_verified");

    const row4 = grid.rows.find((r) => r.row === 4)!;
    const b4 = row4.cells.find((c) => c.coord === "B4")!;
    expect(b4.is_formula).toBe(true);
    expect(b4.formula).toBe("=SUM(B2:B3)");
    expect(b4.cached_value).toBe(350);
    expect(b4.display_value).toBe("350");
    expect(b4.recalc_status).toBe("recalculated_verified");

    // Symlink confinement check
    const symRes = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/deliverables/link_escape.xlsx/grid`,
    );
    expect(symRes.status).toBe(403);

    // Path traversal check
    const travRes = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/deliverables/..%2Fsecret.xlsx/grid`,
    );
    expect(travRes.status).toBe(403);

    // Missing file check
    const missingRes = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/deliverables/nope.xlsx/grid`,
    );
    expect(missingRes.status).toBe(404);
  });

  it("serves Workbook Diff and attached 4-bucket Reconciliation Summary JSON via /deliverables/:filename/diff", async () => {
    const { server, session, sessionId } = await startServerWithTwoWorkbooks();
    const deliverablesDir = path.join(session.sessionDir, "deliverables");
    fs.mkdirSync(deliverablesDir, { recursive: true });

    const derivedPath = path.join(deliverablesDir, "reconciled.xlsx");
    makeWorkbookViaPython(
      derivedPath,
      `
import sys, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Summary"
ws.append(["OrderID", "Total"])
ws.append(["ORD-001", "=100+0"])
ws.append(["ORD-002", "=250-10"])
wb.save(sys.argv[1])
`,
    );

    // Persist a diff sidecar with a 4-bucket reconciliation_summary
    const sidecarPath = path.join(deliverablesDir, "reconciled.xlsx.diff.json");
    fs.writeFileSync(
      sidecarPath,
      JSON.stringify({
        status: "computed",
        base_workbook_id: "wb_01",
        source_workbook_ids: ["wb_01", "wb_02"],
        added_sheets: ["Summary"],
        modified_sheets: [],
        removed_sheets: [],
        formula_cells_count: 2,
        formula_template_groups: [
          { pattern: "ARITHMETIC", label: "ARITHMETIC × 2", count: 2, sample_formula: "=100+0", sample_cells: ["Summary!B2", "Summary!B3"] },
        ],
        changed_cell_samples: [
          { sheet: "Summary", cell: "B2", change_type: "added", before: null, after: 100, formula: "=100+0" },
        ],
        changed_cells_total: 1,
        changed_cells_truncated: false,
        caliber_comparisons: [
          { label: "Total Amount", source_value: 350, derived_value: 340, delta: -10, matched: false },
        ],
        reconciliation_summary: {
          left_table: "sales_q1",
          right_table: "ledger_q1",
          left_key: "order_id",
          right_key: "order_id",
          left_value: "amount",
          right_value: "settled",
          left_row_count: 2,
          right_row_count: 3,
          left_distinct_keys: 2,
          right_distinct_keys: 3,
          left_total: 350,
          right_total: 390,
          raw_difference: -40,
          matched_exact_count: 1,
          matched_exact_amount: 100,
          left_only: { count: 0, row_count: 0, total_amount: 0, truncated: false, samples: [] },
          right_only: {
            count: 1,
            row_count: 1,
            total_amount: 50,
            truncated: false,
            samples: [{ key: "ORD-003", amount: 50, row_count: 1, coords: [{ workbook_id: "wb_02", sheet: "BankLedger", row: 4, cell: "A4" }] }],
          },
          value_delta: {
            count: 1,
            net_delta: 10,
            abs_delta: 10,
            left_amount: 250,
            right_amount: 240,
            truncated: false,
            samples: [
              {
                key: "ORD-002",
                left_amount: 250,
                right_amount: 240,
                delta: 10,
                left_row_count: 1,
                right_row_count: 1,
                left_coords: [{ workbook_id: "wb_01", sheet: "Q1Sales", row: 3, cell: "C3" }],
                right_coords: [{ workbook_id: "wb_02", sheet: "BankLedger", row: 3, cell: "B3" }],
              },
            ],
          },
          suspected_key_collision: { count: 0, net_delta: 0, abs_delta: 0, left_amount: 0, right_amount: 0, truncated: false, samples: [] },
          bridge: { left_total: 350, right_total: 390, raw_difference: -40, explained_difference: -40, residual: 0, closed: true },
          summary: "1 value delta, 1 right-only row; bridge closed.",
        },
        summary: "Derived Workbook reconciled with 1 value delta.",
      }),
      "utf8",
    );

    const res = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/deliverables/reconciled.xlsx/diff`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      filename: string;
      diff: {
        formula_cells_count: number;
        formula_template_groups: Array<{ label: string }>;
        reconciliation_summary: {
          value_delta: { count: number };
          right_only: { count: number };
          bridge: { closed: boolean };
        };
      };
      reconciliation_summary: {
        value_delta: { count: number };
        right_only: { count: number };
      };
    };
    expect(body.filename).toBe("reconciled.xlsx");
    expect(body.diff.formula_cells_count).toBe(2);
    expect(body.diff.formula_template_groups[0]?.label).toBe("ARITHMETIC × 2");
    expect(body.reconciliation_summary.value_delta.count).toBe(1);
    expect(body.reconciliation_summary.right_only.count).toBe(1);
    expect(body.diff.reconciliation_summary.bridge.closed).toBe(true);
  });

  it("lists report versions and rolls back to an earlier version with zero LLM calls", async () => {
    const { server, session, sessionId, getLlmCalls } = await startServerWithTwoWorkbooks();

    session.runtime.reportVersions.saveNewVersion({
      html: "<!doctype html><html><body><h1>Report v1</h1><span data-query-ref='q_01' data-raw-value='350'>350</span></body></html>",
      title: "Q1 Report v1",
      prompt: "Create Q1 report",
      gateVerdict: "PASS",
      queryIds: ["q_01"],
    });
    session.runtime.reportVersions.saveNewVersion({
      html: "<!doctype html><html><body><h1>Report v2</h1><span data-query-ref='q_01' data-raw-value='350'>350</span></body></html>",
      title: "Q1 Report v2",
      prompt: "Make chart blue",
      revisionOf: 1,
      gateVerdict: "PASS",
      queryIds: ["q_01"],
    });

    const listRes = await fetch(`${server.baseUrl}/api/sessions/${sessionId}/reports/versions`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      activeVersion: number;
      versions: Array<{ version: number; filename: string; title: string }>;
    };
    expect(listBody.activeVersion).toBe(2);
    expect(listBody.versions.map((v) => v.version)).toEqual([1, 2]);

    const callsBefore = getLlmCalls();
    const rbRes = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/reports/v1/rollback`,
      { method: "POST" },
    );
    expect(rbRes.status).toBe(200);
    const rbBody = (await rbRes.json()) as {
      ok: boolean;
      activeVersion: number;
      version: number;
      filename: string;
      html: string;
    };
    expect(rbBody.ok).toBe(true);
    expect(rbBody.activeVersion).toBe(1);
    expect(rbBody.version).toBe(1);
    expect(rbBody.filename).toBe("report_v1.html");
    expect(rbBody.html).toContain("Report v1");
    expect(getLlmCalls()).toBe(callsBefore);
  });

  it("distills uploaded reference HTML/text into a compact 5-token style summary via POST /reference-style", async () => {
    const { server, session, sessionId } = await startServerWithTwoWorkbooks();

    const refHtml = `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="https://cdn.example.com/theme.css">
  <style>
    :root { --bg: #faf8f5; --ink: #1c2536; --accent: #0f766e; --alert: #c0392b; }
    body { font-family: Georgia, serif; background: #faf8f5; color: #1c2536; }
  </style>
  <script>alert("xss")</script>
</head>
<body><h1>Executive Quarterly Briefing</h1></body>
</html>`;

    const res = await fetch(`${server.baseUrl}/api/sessions/${sessionId}/reference-style`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "html", content: refHtml, label: "board-template.html" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      referenceStyle: {
        distilled: true;
        palette: { accent: string; background: string };
        typography: { font_family_hint: string };
        layout_rhythm: { structure: string };
        card_table_style: { card_surface: string };
        tone: { voice: string };
        external_assets_stripped: number;
      };
    };
    expect(body.ok).toBe(true);
    expect(body.referenceStyle.distilled).toBe(true);
    expect(body.referenceStyle.palette.accent).toBe("#0f766e");
    expect(body.referenceStyle.external_assets_stripped).toBeGreaterThanOrEqual(1);
    const serialized = JSON.stringify(body.referenceStyle);
    expect(serialized).not.toContain("<script");
    expect(serialized).not.toContain("https://cdn.example.com");
    expect(session.runtime.getReferenceStyle()).toEqual(body.referenceStyle);
  });

  it("supports multi-workbook viewport switching (?workbook_id=wb_02) and query provenance lookup (/provenance/:queryId)", async () => {
    const { server, session, sessionId } = await startServerWithTwoWorkbooks();

    // Multi-workbook viewport slice on wb_02
    const vpRes = await fetch(
      `${server.baseUrl}/api/sessions/${sessionId}/viewport?workbook_id=wb_02&sheet=BankLedger&start_row=1&end_row=10`,
    );
    expect(vpRes.status).toBe(200);
    const vp = (await vpRes.json()) as {
      workbook_id: string;
      sheet: string;
      total_rows: number;
      rows: Array<{ row: number; cells: Array<{ coord: string; value: unknown }> }>;
    };
    expect(vp.workbook_id).toBe("wb_02");
    expect(vp.sheet).toBe("BankLedger");
    expect(vp.total_rows).toBe(4);
    expect(vp.rows[1]?.cells[0]?.value).toBe("ORD-001");

    // Normalize wb_01 Q1Sales and run a query so ledger has provenance for q_01
    const normParams = {
      workbook_id: "wb_01",
      sheet: "Q1Sales",
      data_range: "A1:C5",
      table_name: "sales_q1",
    };
    const normRes = await session.runtime.supervisor.call("normalize_region", normParams);
    expect(normRes.status).toBe("ok");
    session.runtime.ledger.recordToolResult("normalize_region", normParams, normRes, "tc-norm-1");

    const qParams = {
      sql: "SELECT region, SUM(amount) AS total_amt FROM sales_q1 GROUP BY region ORDER BY region",
    };
    const qRes = await session.runtime.supervisor.call(
      "query_canonical",
      qParams,
      { allowed_tables: ["sales_q1"] },
    );
    expect(qRes.status).toBe("ok");
    session.runtime.ledger.recordToolResult("query_canonical", qParams, qRes, "tc-query-1");
    const qid = (qRes.data as { query_id: string }).query_id;

    const provRes = await fetch(`${server.baseUrl}/api/sessions/${sessionId}/provenance/${qid}`);
    expect(provRes.status).toBe(200);
    const prov = (await provRes.json()) as {
      query_id: string;
      workbook_id: string;
      sheet: string;
      participating_rows: number[];
      excluded_summary_rows: Array<{ row: number; level: string }>;
      excluded_hidden_rows: number[];
    };
    expect(prov.query_id).toBe(qid);
    expect(prov.workbook_id).toBe("wb_01");
    expect(prov.sheet).toBe("Q1Sales");
    expect(prov.participating_rows).toEqual(expect.arrayContaining([2, 3]));
    expect(prov.excluded_summary_rows.some((r) => r.row === 4)).toBe(true);
    expect(prov.excluded_hidden_rows).toContain(5);
  });
});

function createMemoryStorage(): StorageLike & { dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe("Ticket 08 — Frontend State, Tri-Linked Linkage, Formula Inspector, Settings & i18n", () => {
  it("enforces strict iframe sandbox, verified postMessage linkage, and provenance row color-coding", () => {
    expect(REPORT_IFRAME_SANDBOX).toBe("allow-scripts");
    expect(REPORT_IFRAME_SANDBOX).not.toContain("allow-same-origin");

    const iframeWin = { tag: "report-iframe" };
    // Reject mismatched origin or source
    expect(
      parseVerifiedReportMessage(
        { source: iframeWin, origin: "http://localhost:3456", data: { type: "sheetlens:jump_query", queryId: "q_01" } },
        iframeWin,
      ),
    ).toBeNull();
    expect(
      parseVerifiedReportMessage(
        { source: { tag: "other" }, origin: "null", data: { type: "sheetlens:jump_query", queryId: "q_01" } },
        iframeWin,
      ),
    ).toBeNull();

    // Accept verified opaque-origin postMessage from exact iframe window
    const msg = parseVerifiedReportMessage(
      { source: iframeWin, origin: "null", data: { type: "sheetlens:jump_query", queryId: "q_01" } },
      iframeWin,
    );
    expect(msg).toEqual({ type: "sheetlens:jump_query", queryId: "q_01" });

    // Script-free print sanitization strips <script> and inline event handlers
    const safePrint = sanitizeHtmlForPrint(
      `<html><body onload="steal()"><script>alert(1)</script><h1 onclick="bad()">OK</h1></body></html>`,
    );
    expect(safePrint).not.toMatch(/<script/i);
    expect(safePrint).not.toMatch(/onload=/i);
    expect(safePrint).not.toMatch(/onclick=/i);
    expect(safePrint).toContain("OK");

    // Map provenance payload to Source Grid green/amber/grey highlights
    const hl = resolveProvenanceHighlights({
      query_id: "q_01",
      workbook_id: "wb_01",
      sheet: "Q1Sales",
      participating_rows: [2, 3],
      highlight_cells: ["B2", "C2", "B3", "C3"],
      excluded_summary_rows: [{ row: 4, level: "total" }],
      excluded_hidden_rows: [5],
    });
    expect(hl.targetWorkbookId).toBe("wb_01");
    expect(hl.targetSheet).toBe("Q1Sales");
    expect(hl.participatingRows.has(2)).toBe(true);
    expect(hl.participatingRows.has(3)).toBe(true);
    expect(hl.excludedSummaryRows.has(4)).toBe(true);
    expect(hl.hiddenRows.has(5)).toBe(true);
    expect(hl.scrollToRow).toBe(2);

    // Chat [q_01] badge extraction
    expect(extractQueryBadgesFromText("Total revenue is 350 [q_01], net margin 22% [q_02].")).toEqual([
      "q_01",
      "q_02",
    ]);
  });

  it("formats Grid-to-Chat range and anomaly selections into composer chips and prompt context", () => {
    const rangeChip = formatGridSelectionChip(
      {
        workbookId: "wb_01",
        sheet: "Q1Sales",
        startRow: 2,
        endRow: 4,
        startCol: 1,
        endCol: 3,
        isAnomaly: false,
      },
      "zh",
    );
    expect(rangeChip.rangeRef).toBe("A2:C4");
    expect(rangeChip.label).toContain("wb_01");
    expect(rangeChip.label).toContain("Q1Sales!A2:C4");
    expect(rangeChip.actionLabel).toBe("询问选区");

    const anomalyChip = formatGridSelectionChip(
      {
        workbookId: "wb_01",
        sheet: "Q1Sales",
        startRow: 4,
        endRow: 4,
        startCol: 3,
        endCol: 3,
        isAnomaly: true,
        anomalyReason: "G2_SUMMARY_RECONCILIATION mismatch",
      },
      "zh",
    );
    expect(anomalyChip.rangeRef).toBe("C4");
    expect(anomalyChip.actionLabel).toBe("核对此异常");

    const prompt = buildPromptWithSelections("请解释这几个数据差异", [rangeChip, anomalyChip]);
    expect(prompt).toContain("wb_01/Q1Sales!A2:C4");
    expect(prompt).toContain("wb_01/Q1Sales!C4");
    expect(prompt).toContain("G2_SUMMARY_RECONCILIATION");
    expect(prompt).toContain("请解释这几个数据差异");
  });

  it("inspects Derived Workbook formula cells, recalc badges, promote guard, and reconciliation source jumps", () => {
    const inspected = inspectDerivedCell(
      {
        col: 2,
        coord: "B4",
        formula: "=SUMIFS(Detail!C:C, Detail!A:A, A4)",
        cached_value: 350,
        display_value: "350",
        is_formula: true,
        number_format: "#,##0",
        recalc_status: "recalculated_verified",
      },
      "Summary",
      {
        changed_cell_samples: [
          { sheet: "Summary", cell: "B4", change_type: "added", before: null, after: 350, formula: "=SUMIFS(Detail!C:C, Detail!A:A, A4)" },
        ],
      },
    );
    expect(inspected.isFormula).toBe(true);
    expect(inspected.formula).toBe("=SUMIFS(Detail!C:C, Detail!A:A, A4)");
    expect(inspected.cachedValue).toBe(350);
    expect(inspected.recalcStatus).toBe("recalculated_verified");
    expect(inspected.changeType).toBe("added");

    expect(requiresUncachedPromoteConfirmation("static_only_uncached")).toBe(true);
    expect(requiresUncachedPromoteConfirmation("recalculated_verified")).toBe(false);
    expect(requiresUncachedPromoteConfirmation("no_formulas")).toBe(false);

    const jump = resolveReconJump({
      workbook_id: "wb_02",
      sheet: "BankLedger",
      row: 4,
      cell: "A4",
    });
    expect(jump.targetWorkbookId).toBe("wb_02");
    expect(jump.targetSheet).toBe("BankLedger");
    expect(jump.participatingRows.has(4)).toBe(true);
    expect(jump.highlightCells.has("A4")).toBe(true);
    expect(jump.scrollToRow).toBe(4);
  });

  it("switches BYOK storage cleanly between sessionStorage and localStorage and wipes both on Clear All Keys", () => {
    const session = createMemoryStorage();
    const local = createMemoryStorage();

    expect(PROVIDER_PRESETS.map((p) => p.id)).toEqual([
      "openai",
      "anthropic",
      "deepseek",
      "google",
      "openrouter",
      "custom",
    ]);

    // Save in sessionStorage (default)
    saveStoredSettings(
      {
        provider: "deepseek",
        modelId: "deepseek-reasoner",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-session-secret",
        storageMode: "session",
        reportProvider: "anthropic",
        reportModelId: "claude-sonnet-4-5-20250929",
        reportBaseUrl: "",
        reportApiKey: "sk-report-secret",
        accessToken: "tok-123",
        locale: "zh",
      },
      { session, local },
    );
    expect(Object.keys(session.dump()).length).toBe(1);
    expect(Object.keys(local.dump()).length).toBe(0);

    // Switch to localStorage -> migrates and clears sessionStorage
    const loaded1 = loadStoredSettings({ session, local });
    expect(loaded1.apiKey).toBe("sk-session-secret");
    saveStoredSettings({ ...loaded1, storageMode: "local" }, { session, local });
    expect(Object.keys(session.dump()).length).toBe(0);
    expect(Object.keys(local.dump()).length).toBe(1);

    // Clear All Keys wipes BOTH sessionStorage and localStorage (even if both had stale keys)
    session.setItem("sheetlens_v2_byok_settings", JSON.stringify({ apiKey: "stale" }));
    const cleared = clearAllByokKeys({ session, local });
    expect(cleared.apiKey).toBe("");
    expect(cleared.reportApiKey).toBe("");
    expect(cleared.accessToken).toBe("");
    expect(Object.keys(session.dump()).length).toBe(0);
    expect(Object.keys(local.dump()).length).toBe(0);
  });

  it("supports 中文 / EN UI locale switching for all workbench tabs and reconciliation buckets", () => {
    expect(toggleLocale("zh")).toBe("en");
    expect(toggleLocale("en")).toBe("zh");
    expect(t("zh", "tab.sourceGrid")).toBe("源表网格");
    expect(t("en", "tab.sourceGrid")).toBe("Source Grid");
    expect(t("zh", "tab.derivedGrid")).toBe("成品表与差异");
    expect(t("en", "tab.derivedGrid")).toBe("Derived & Diff");
    expect(t("zh", "tab.reportPreview")).toBe("报告预览");
    expect(t("en", "tab.reportPreview")).toBe("Report Preview");
    expect(t("zh", "tab.auditRisk")).toBe("审计与风险");
    expect(t("en", "tab.auditRisk")).toBe("Audit & Risk");
    expect(t("zh", "recon.leftOnly")).toBe("左表独有");
    expect(t("zh", "recon.keyCollision")).toBe("疑似键格式碰撞");
  });

  it("enforces zero allow-same-origin in ReportPreviewPane and accepts verifyPolicy='strict' in App-Server", async () => {
    const reportPaneSrc = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/components/ReportPreviewPane.tsx"),
      "utf8",
    );
    expect(reportPaneSrc).toContain("sandbox={REPORT_IFRAME_SANDBOX}");
    expect(reportPaneSrc).not.toContain("allow-same-origin");
    expect(reportPaneSrc).toContain("parseVerifiedReportMessage(event, iframeRef.current?.contentWindow)");
    expect(reportPaneSrc).toContain("printReportHtmlSafely(reportHtml)");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-t08-strict-"));
    try {
      const analyst = createScriptedStream([]);
      const srv = await createWebServer({
        port: 0,
        host: "127.0.0.1",
        sessionsDir: path.join(tmpDir, "sessions"),
        model: analyst.model,
        streamFn: analyst.streamFn,
        staticDir: null,
      });
      try {
        const createRes = await fetch(`${srv.baseUrl}/api/sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Strict Policy Check" }),
        });
        expect(createRes.status).toBe(201);
        const { sessionId } = (await createRes.json()) as { sessionId: string };
        const chatRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            prompt: "Summarize",
            stream: false,
            verifyPolicy: "strict",
            reasoningEffort: "high",
          }),
        });
        expect(chatRes.status).toBe(200);
        const chatBody = (await chatRes.json()) as { verify: boolean; verifyPolicy: string };
        expect(chatBody.verify).toBe(true);
        expect(chatBody.verifyPolicy).toBe("always");
        const sess = srv.manager.getSession(sessionId);
        await sess?.runPromise;
      } finally {
        await srv.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("snapshots live DOM FileList via Array.from before resetting input.value or awaiting session creation", () => {
    const sidebarSrc = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/components/ThreadSidebar.tsx"),
      "utf8",
    );
    const chatSrc = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/components/ChatStreamPane.tsx"),
      "utf8",
    );
    const appSrc = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/App.tsx"),
      "utf8",
    );
    expect(sidebarSrc).not.toContain("onUploadFiles(e.target.files)");
    expect(sidebarSrc).not.toContain("onUploadFiles(e.dataTransfer.files)");
    expect(chatSrc).not.toContain("onUploadFiles(e.target.files)");
    expect(appSrc).toContain("const fileArray = Array.from(files);");
    // Ensure Independent Critic message_update events never overwrite the analyst answer bubble
    expect(appSrc).toContain('if (actor !== "analyst") return;');
    expect(appSrc).toContain('typeof frame.data.answerText === "string"');
    // Ensure consumer-friendly UX upgrades: RichMarkdown, IME composition guard, collapsible tool steps
    expect(chatSrc).toContain("RichMarkdown");
    expect(chatSrc).toContain("e.nativeEvent.isComposing");
    expect(chatSrc).toContain("groupTimelineItems");

    // Regression guard: RichMarkdown must never infinite-loop on partial streaming prefixes like "##" or "#####"
    const mdSrc = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/lib/markdown.tsx"),
      "utf8",
    );
    expect(mdSrc).not.toContain('!lines[i].trim().startsWith("#")');
    expect(mdSrc).toContain("if (paraLines.length === 0)");
  });
});
