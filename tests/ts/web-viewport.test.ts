import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { runCli } from "../../src/cli/runner.js";
import { createWebServer, type WebServerInstance } from "../../src/web/server.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";

interface ParsedSseFrame {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

function parseSseText(rawText: string): ParsedSseFrame[] {
  const blocks = rawText.split("\n\n").map((b) => b.trim()).filter(Boolean);
  const frames: ParsedSseFrame[] = [];
  for (const block of blocks) {
    let id: string | undefined;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("id:")) {
        id = line.slice(3).trim();
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length > 0) {
      frames.push({
        id,
        event,
        data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
      });
    }
  }
  return frames;
}

function buildMultipartBody(
  boundary: string,
  file: { fieldName: string; filename: string; contentType: string; content: Buffer },
  fields: Record<string, string>,
): Buffer {
  const parts: Buffer[] = [];
  parts.push(
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${file.fieldName}"; filename="${file.filename}"\r\n` +
        `Content-Type: ${file.contentType}\r\n\r\n`,
      "utf8",
    ),
  );
  parts.push(file.content);
  parts.push(Buffer.from("\r\n", "utf8"));

  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${k}"\r\n\r\n` +
          `${v}\r\n`,
        "utf8",
      ),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return Buffer.concat(parts);
}

function rawHttpGetStatus(port: number, rawPath: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "GET",
        path: rawPath,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("Lightweight Read-Only Web Evidence Viewport & CLI Trace Replay Valve (Ticket 14)", () => {
  const activeServers: WebServerInstance[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop()!;
      await srv.close();
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("GET / serves a self-contained single-page Web Evidence Viewport UI with zero external CDN links", async () => {
    const analyst = createScriptedStream([]);
    const srv = await createWebServer({ port: 0, streamFn: analyst.streamFn, model: analyst.model });
    activeServers.push(srv);

    const res = await fetch(`${srv.baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");

    const html = await res.text();
    expect(html).toContain("SheetLens Evidence Viewport");
    expect(html).toContain('id="upload-form"');
    expect(html).toContain('id="verify-toggle"');
    expect(html).toContain('id="clarification-modal"');
    expect(html).toContain('id="sheet-table"');
    expect(html).toContain('id="jump-bottom-btn"');
    expect(html).toContain("window.highlightSheetLensQuery");
    // Strictly zero external CDN assets
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    // Inline script must be valid JavaScript (guards against template-literal escape regressions)
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).toBeTruthy();
    expect(() => new vm.Script(scriptMatch![1])).not.toThrow();
  });

  it("handles POST /api/sessions (JSON base64), live SSE streaming, interactive clarification pause/resume, /sheet-window pagination, and deliverable downloads + path traversal protection", async () => {
    const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-web-test-"));
    tempDirs.push(sessionsDir);

    const workbookPath = path.resolve("eval/synthetic/workbooks/01_finance_pnl_q3.xlsx");
    const workbookBytes = fs.readFileSync(workbookPath);

    const analyst = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "web_insp" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "request_clarification",
            {
              ambiguity_type: "reconciliation_mismatch",
              summary_with_findings: "华南事业部小计 C12=6820 与明细合计 6700 存在 +120 差异，且第 8 行隐藏。",
              options: [
                {
                  id: "detail_exclude_hidden",
                  label: "按明细重算并排除隐藏行",
                  impact: "华南=6700，华东=7300",
                },
                {
                  id: "include_hidden",
                  label: "包含第 8 行隐藏调整行",
                  impact: "华东调整为 7120",
                },
              ],
              default_option_id: "detail_exclude_hidden",
            },
            { id: "web_clarify" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            {
              sheet: "利润表",
              region_id: "利润表!R1",
              table_name: "pnl_q3",
              override_gates: [
                {
                  gate_id: "G2_SUMMARY_RECONCILIATION",
                  reason: "User confirmed detail recomputation excluding hidden row 8",
                },
              ],
            },
            { id: "web_norm" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT 事业部, SUM(经营指标_万元_营业收入) AS rev FROM pnl_q3 GROUP BY 事业部 ORDER BY rev DESC",
            },
            { id: "web_q1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            {
              format: "clean_csv",
              output_name: "pnl_clean.csv",
              table_ids: ["pnl_q3"],
            },
            { id: "web_exp_csv" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            {
              format: "annotated_copy",
              output_name: "pnl_annotated.xlsx",
              table_ids: ["pnl_q3"],
              annotations: [
                {
                  sheet: "利润表",
                  cell: "C12",
                  message: "华南小计 6820 与明细合计 6700 不一致",
                  severity: "warn",
                },
              ],
            },
            { id: "web_exp_ann" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            {
              format: "html_report",
              output_name: "pnl_evidence.html",
              table_ids: ["pnl_q3"],
              report_spec: {
                title: "2025 Q3 利润表核查取证报告",
                executive_summary_template: "第一名事业部 {{q_01[0].事业部}} 核实营业收入 {{q_01[0].rev}} 万元。",
                kpi_cards: [
                  { label: "榜首事业部收入(万元)", query_id: "q_01", row: 0, column: "rev" },
                ],
                sections: [
                  {
                    heading: "各事业部核实收入对比",
                    body_template: "第二名 {{q_01[1].事业部}} 营业收入 {{q_01[1].rev}} 万元。",
                    tables: [{ title: "事业部收入汇总表", query_id: "q_01" }],
                    charts: [
                      {
                        type: "bar",
                        title: "事业部营业收入对比",
                        query_id: "q_01",
                        x_col: "事业部",
                        y_col: "rev",
                      },
                    ],
                  },
                ],
              },
            },
            { id: "web_exp_html" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("核实完毕：华东 7300 万元、华南 6700 万元、华北 3700 万元 [q_01]。"),
    ]);

    const critic = createScriptedStream([
      fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
    ]);

    const srv = await createWebServer({
      port: 0,
      sessionsDir,
      model: analyst.model,
      streamFn: analyst.streamFn,
      criticModel: critic.model,
      criticStreamFn: critic.streamFn,
    });
    activeServers.push(srv);

    // 1. Start session via JSON base64 upload
    const createRes = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "01_finance_pnl_q3.xlsx",
        contentBase64: workbookBytes.toString("base64"),
        question: "请核实三季度各事业部营业收入合计并导出报告",
        verify: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      sessionId: string;
      status: string;
      workbookName: string;
      sheets: string[];
    };
    expect(created.sessionId).toBeTruthy();
    expect(created.workbookName).toBe("01_finance_pnl_q3.xlsx");
    expect(created.sheets).toEqual(["利润表", "备注"]);

    const sessionId = created.sessionId;

    // 2. Wait until session pauses on clarification_pending
    for (let i = 0; i < 150; i++) {
      const snapRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}`);
      const snap = (await snapRes.json()) as { status: string; pendingClarification: any };
      if (snap.status === "clarification_pending" && snap.pendingClarification) {
        expect(snap.pendingClarification.ambiguity_type).toBe("reconciliation_mismatch");
        expect(snap.pendingClarification.options).toHaveLength(2);
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    // 3. Invalid optionId returns 400 without killing the pending clarification
    const badClarify = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/clarify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ optionId: "non_existent_option" }),
    });
    expect(badClarify.status).toBe(400);

    // 4. Valid POST /api/sessions/:id/clarify unblocks the runtime cleanly
    const clarifyRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/clarify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        optionId: "detail_exclude_hidden",
        note: "Confirmed with finance team",
      }),
    });
    expect(clarifyRes.status).toBe(200);
    const clarifyBody = (await clarifyRes.json()) as { ok: boolean; selected_option_id: string };
    expect(clarifyBody.ok).toBe(true);
    expect(clarifyBody.selected_option_id).toBe("detail_exclude_hidden");

    // 5. Connect to GET /api/sessions/:id/events SSE stream and read until session_complete
    const sseRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/events`);
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await sseRes.text();
    const frames = parseSseText(sseText);

    const eventNames = frames.map((f) => f.event);
    expect(eventNames).toContain("turn_start");
    expect(eventNames).toContain("tool_execution_start");
    expect(eventNames).toContain("tool_execution_end");
    expect(eventNames).toContain("clarification_requested");
    expect(eventNames).toContain("clarification_resolved");
    expect(eventNames).toContain("critic_verdict");
    expect(eventNames).toContain("agent_end");
    expect(eventNames).toContain("session_complete");

    // Verify 409 when calling /clarify after clarification is already settled
    const afterClarify = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/clarify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ optionId: "detail_exclude_hidden" }),
    });
    expect(afterClarify.status).toBe(409);

    // 6. Verify /sheet-window pagination returning real source rows with summary_tag & is_hidden
    const windowRes = await fetch(
      `${srv.baseUrl}/api/sessions/${sessionId}/sheet-window?sheet=${encodeURIComponent("利润表")}&start_row=1&end_row=20`,
    );
    expect(windowRes.status).toBe(200);
    const windowData = (await windowRes.json()) as {
      status: string;
      sheet: string;
      rows: Array<{ row: number; is_hidden: boolean; summary_tag: string | null; cells: any[] }>;
    };
    expect(windowData.status).toBe("ok");
    expect(windowData.sheet).toBe("利润表");
    expect(windowData.rows.length).toBeGreaterThanOrEqual(16);

    const row8 = windowData.rows.find((r) => r.row === 8);
    const row9 = windowData.rows.find((r) => r.row === 9);
    const row12 = windowData.rows.find((r) => r.row === 12);
    const row16 = windowData.rows.find((r) => r.row === 16);
    expect(row8?.is_hidden).toBe(true);
    expect(row9?.summary_tag).toBe("group");
    expect(row12?.summary_tag).toBe("group");
    expect(row16?.summary_tag).toBe("total");

    // 7. Verify deliverable listing & download routes (Clean CSV, Annotated Copy, HTML Evidence Report)
    const delivListRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/deliverables`);
    expect(delivListRes.status).toBe(200);
    const delivList = (await delivListRes.json()) as {
      deliverables: Array<{ format: string; filename: string; downloadUrl: string; previewUrl: string }>;
    };
    const filenames = delivList.deliverables.map((d) => d.filename);
    expect(filenames).toContain("pnl_clean.csv");
    expect(filenames).toContain("pnl_annotated.xlsx");
    expect(filenames).toContain("pnl_evidence.html");

    // Fetch Clean CSV
    const csvRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/deliverables/pnl_clean.csv?download=1`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toContain("text/csv");
    expect(csvRes.headers.get("content-disposition")).toContain("attachment");
    const csvText = await csvRes.text();
    expect(csvText).toContain("华东");
    expect(csvText).toContain("华南");

    // Fetch Annotated Copy (.xlsx)
    const xlsxRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/deliverables/pnl_annotated.xlsx`);
    expect(xlsxRes.status).toBe(200);
    expect(xlsxRes.headers.get("content-type")).toContain("spreadsheetml");
    const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
    expect(xlsxBuf.subarray(0, 2).toString("utf8")).toBe("PK");

    // Fetch HTML Evidence Report (inline preview + embedded trace replay)
    const htmlRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/deliverables/pnl_evidence.html`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");
    expect(htmlRes.headers.get("content-disposition")).toContain("inline");
    const reportHtml = await htmlRes.text();
    expect(reportHtml).toContain("2025 Q3 利润表核查取证报告");
    expect(reportHtml).toContain("7300");
    expect(reportHtml).toContain('id="sl-trace-replay"');
    expect(reportHtml).not.toContain("http://");
    expect(reportHtml).not.toContain("https://");

    // 8. Verify path traversal protection rejects `../` and `..%2F`
    const encodedTraversal = await fetch(
      `${srv.baseUrl}/api/sessions/${sessionId}/deliverables/..%2F..%2Fpackage.json`,
    );
    expect([400, 403, 404]).toContain(encodedTraversal.status);

    const rawTraversal = await rawHttpGetStatus(
      srv.port,
      `/api/sessions/${sessionId}/deliverables/../source/01_finance_pnl_q3.xlsx`,
    );
    expect(rawTraversal.statusCode).toBe(403);
  });

  it("supports multipart/form-data binary .xlsx upload on POST /api/sessions", async () => {
    const workbookPath = path.resolve("eval/synthetic/workbooks/01_finance_pnl_q3.xlsx");
    const workbookBytes = fs.readFileSync(workbookPath);

    const analyst = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "mp_insp" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Workbook inspected cleanly via multipart upload."),
    ]);

    const srv = await createWebServer({
      port: 0,
      model: analyst.model,
      streamFn: analyst.streamFn,
    });
    activeServers.push(srv);

    const boundary = "----SheetLensMultipartBoundary987654";
    const multipartBody = buildMultipartBody(
      boundary,
      {
        fieldName: "file",
        filename: "01_finance_pnl_q3.xlsx",
        contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        content: workbookBytes,
      },
      {
        question: "Inspect sheets via multipart upload",
        verify: "false",
      },
    );

    const res = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: "POST",
      headers: {
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: new Uint8Array(multipartBody),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { sessionId: string; sheets: string[] };
    expect(created.sheets).toEqual(["利润表", "备注"]);

    const sseRes = await fetch(`${srv.baseUrl}/api/sessions/${created.sessionId}/events`);
    const frames = parseSseText(await sseRes.text());
    expect(frames.some((f) => f.event === "session_complete")).toBe(true);
  });

  it("embeds collapsible offline trace replay via CLI --trace-replay and --export-html-trace (M4 schedule valve)", async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-cli-trace-"));
    tempDirs.push(outDir);
    const exportedTraceHtmlPath = path.join(outDir, "portable_trace_demo.html");
    const workbookPath = path.resolve("eval/synthetic/workbooks/01_finance_pnl_q3.xlsx");

    const analyst = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "tr_insp" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            {
              sheet: "利润表",
              region_id: "利润表!R1",
              table_name: "pnl_q3",
              override_gates: [
                {
                  gate_id: "G2_SUMMARY_RECONCILIATION",
                  reason: "Detail recomputation verified",
                },
              ],
            },
            { id: "tr_norm" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT 事业部, SUM(经营指标_万元_营业收入) AS rev FROM pnl_q3 GROUP BY 事业部 ORDER BY rev DESC",
            },
            { id: "tr_q1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            {
              format: "html_report",
              output_name: "cli_report.html",
              report_spec: {
                title: "CLI Offline Trace Replay Report",
                executive_summary_template: "Top division {{q_01[0].事业部}} revenue is {{q_01[0].rev}} 万元.",
                kpi_cards: [{ label: "Top Revenue", query_id: "q_01", row: 0, column: "rev" }],
                sections: [],
              },
            },
            { id: "tr_html" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Completed with offline trace replay [q_01]."),
    ]);

    const stdout = new PassThrough();
    const stderr = new PassThrough();

    const outcome = await runCli(
      [
        "--workbook",
        workbookPath,
        "--question",
        "Verify Q3 revenue with offline trace replay",
        "--out",
        outDir,
        "--mode",
        "eval",
        "--trace-replay",
        "--export-html-trace",
        exportedTraceHtmlPath,
      ],
      {
        stdout,
        stderr,
        model: analyst.model,
        streamFn: analyst.streamFn,
      },
    );

    expect(outcome.exitCode).toBe(0);
    expect(fs.existsSync(exportedTraceHtmlPath)).toBe(true);

    const html = fs.readFileSync(exportedTraceHtmlPath, "utf8");
    expect(html).toContain("CLI Offline Trace Replay Report");
    expect(html).toContain('id="sl-trace-replay"');
    expect(html).toContain('data-trace-replay="true"');
    expect(html).toContain("window.stepSheetLensTrace");
    expect(html).toContain("inspect_workbook");
    expect(html).toContain("normalize_region");
    expect(html).toContain("query_canonical");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });

  it("surfaces stoppedReason='max_turns' + continuation and surfaces model stream errors instead of halting silently", async () => {
    const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-web-stopreason-"));
    tempDirs.push(sessionsDir);

    const workbookPath = path.resolve("eval/synthetic/workbooks/01_finance_pnl_q3.xlsx");
    const workbookBytes = fs.readFileSync(workbookPath);

    // 1. max_turns pause + clean continuation on follow-up
    const analyst = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "mt_1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "mt_2" })], {
        stopReason: "toolUse",
      }),
      // Follow-up continuation turn:
      fauxAssistantMessage("续接完成：已完成最终汇总结论。"),
    ]);

    const srv = await createWebServer({
      port: 0,
      sessionsDir,
      maxTurns: 2,
      model: analyst.model,
      streamFn: analyst.streamFn,
    });
    activeServers.push(srv);

    const createRes = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "01_finance_pnl_q3.xlsx",
        contentBase64: workbookBytes.toString("base64"),
        question: "Analyze workbook",
        verify: true,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { sessionId: string };

    const sseRes = await fetch(`${srv.baseUrl}/api/sessions/${created.sessionId}/events`);
    const frames = parseSseText(await sseRes.text());
    const completeFrame = frames.find((f) => f.event === "session_complete");
    expect(completeFrame).toBeDefined();
    expect(completeFrame!.data.stoppedReason).toBe("max_turns");
    expect(completeFrame!.data.hitTurnCap).toBe(true);
    expect(completeFrame!.data.turnsUsed).toBe(2);
    expect(completeFrame!.data.maxTurns).toBe(2);

    const snapRes = await fetch(`${srv.baseUrl}/api/sessions/${created.sessionId}`);
    const snap = (await snapRes.json()) as Record<string, unknown>;
    expect(snap.stoppedReason).toBe("max_turns");
    expect(snap.hitTurnCap).toBe(true);

    // Follow-up continuation completes cleanly
    const msgRes = await fetch(`${srv.baseUrl}/api/sessions/${created.sessionId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "继续完成分析" }),
    });
    expect(msgRes.status).toBe(200);
    const sse2 = await fetch(`${srv.baseUrl}/api/sessions/${created.sessionId}/events`);
    const frames2 = parseSseText(await sse2.text());
    const lastComplete = [...frames2].reverse().find((f) => f.event === "session_complete");
    expect(lastComplete?.data.stoppedReason).toBe("completed");
    expect(lastComplete?.data.hitTurnCap).toBe(false);
    expect(String(lastComplete?.data.answerText ?? "")).toContain("续接完成");

    // 2. Model stream error (stopReason === "error") surfaces session_error instead of silent completion
    const errAnalyst = createScriptedStream([
      fauxAssistantMessage([], {
        stopReason: "error",
        errorMessage: "DeepSeek API 429 rate limit exceeded",
      }),
    ]);
    const errSrv = await createWebServer({
      port: 0,
      sessionsDir,
      model: errAnalyst.model,
      streamFn: errAnalyst.streamFn,
    });
    activeServers.push(errSrv);

    const errCreate = await fetch(`${errSrv.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "01_finance_pnl_q3.xlsx",
        contentBase64: workbookBytes.toString("base64"),
        question: "Trigger stream error",
      }),
    });
    expect(errCreate.status).toBe(201);
    const errCreated = (await errCreate.json()) as { sessionId: string };
    const errSse = await fetch(`${errSrv.baseUrl}/api/sessions/${errCreated.sessionId}/events`);
    const errFrames = parseSseText(await errSse.text());
    const errEvt = errFrames.find((f) => f.event === "session_error");
    expect(errEvt).toBeDefined();
    expect(String(errEvt!.data.error)).toContain("429 rate limit");
  });
});
