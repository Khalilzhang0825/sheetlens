import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { ERROR_CODES } from "../../src/contracts.js";
import { CallbackClarificationHandler, EvalAutoClarificationHandler } from "../../src/runtime/clarification.js";
import { SessionLedger } from "../../src/runtime/ledger.js";
import { buildVerifiedDataBundle } from "../../src/runtime/report-bundle.js";
import {
  GENERATE_REPORT_TOOL_NAME,
  REVISE_REPORT_TOOL_NAME,
} from "../../src/runtime/report-designer.js";
import {
  injectReportRuntimeEnhancements,
  sanitizeHtmlForPrint,
  stripReportRuntimeEnhancements,
} from "../../src/runtime/report-postprocess.js";
import { ReportVersionStore } from "../../src/runtime/report-versions.js";
import { SheetLensRuntime } from "../../src/runtime/sheetlens-runtime.js";
import { CRITIC_READONLY_TOOLS } from "../../src/runtime/tools.js";
import { createScriptedStream, createTempWorkspace, seamPythonPath } from "./fixtures/test-helpers.js";

function createTestLedger(): SessionLedger {
  const ledger = new SessionLedger("sess-t06-unit");
  ledger.recordToolResult(
    "query_canonical",
    { sql: "SELECT region, SUM(revenue) AS total_rev FROM sales GROUP BY region" },
    {
      status: "ok",
      error_code: null,
      data: {
        query_id: "q_01",
        columns: [
          { name: "region", type: "VARCHAR" },
          { name: "total_rev", type: "DOUBLE" },
        ],
        total_rows: 2,
        preview_rows: [
          { region: "华东", total_rev: 41_500_000 },
          { region: "华南", total_rev: 25_500_000 },
        ],
        truncated: false,
        provenance: {
          granularity: "group_compressed",
          tables: ["sales"],
          group_ranges: [{ table_id: "sales", sheet: "Revenue", row_range: "4-30", row_count: 27 }],
          excluded_summary_rows: [{ row: 31, label: "合计", level: "total" }],
        },
        query_traps: [],
      },
      gates_and_traps: [],
      ledger_ref: { table_id: "sales", query_id: "q_01", artifact_path: null },
      next_actions: [],
    },
    "tc_q1",
  );
  return ledger;
}

function sampleVerifiedHtml(title = "Q4 区域营收分析"): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    /* Design Plan */
    :root { --bg: #FAF8F5; --ink: #1C2536; --accent: #0F4C81; }
    body { background: var(--bg); color: var(--ink); }
    @media print { .card { break-inside: avoid; } }
  </style>
</head>
<body>
  <header><h1>${title}</h1></header>
  <section class="kpis">
    <div class="card">
      <div class="kpi-label">总营收</div>
      <div class="kpi-value" data-kpi="total_rev" data-query-ref="q_01" data-raw-value="67000000">6,700 万</div>
    </div>
  </section>
  <section class="charts">
    <svg viewBox="0 0 500 200" data-chart-type="horizontal_bar" data-baseline="0" data-query-ref="q_01">
      <rect x="80" y="20" width="320" height="36" fill="#0F4C81" />
      <rect x="80" y="80" width="196" height="36" fill="#3B82F6" />
    </svg>
  </section>
  <details class="audit-appendix">
    <summary>审计附录</summary>
    <p>引用查询：q_01。</p>
  </details>
</body>
</html>`;
}

describe("Safe Auto-Injection Helper & Script-Free Print Helper (Ticket 06 Slice 2)", () => {
  it("injects offline Provenance Drawer, strict postMessage bridge, and SVG-to-PNG idempotently with zero external URLs", () => {
    const ledger = createTestLedger();
    const bundle = buildVerifiedDataBundle({ ledger, queryIds: ["q_01"], title: "Q4 区域营收分析" });
    const rawHtml = sampleVerifiedHtml();

    const once = injectReportRuntimeEnhancements(rawHtml, bundle);
    const twice = injectReportRuntimeEnhancements(once, bundle);

    // Idempotent: re-injecting produces identical output without duplicating drawer/script
    expect(twice).toBe(once);
    expect(once.match(/id="sheetlens-provenance-drawer"/g)).toHaveLength(1);
    expect(once.match(/id="sheetlens-provenance-data"/g)).toHaveLength(1);

    // Embedded offline provenance metadata
    expect(once).toContain('"query_id":"q_01"');
    expect(once).toContain("SELECT region, SUM(revenue) AS total_rev FROM sales GROUP BY region");

    // Strict whitelisted postMessage bridge & sandbox="allow-scripts" compatibility
    expect(once).toContain("sheetlens:jump_query");
    expect(once).toContain("sheetlens:export_chart_png");
    expect(once).toContain("/^q_\\d+$/");
    expect(once).toContain("window.self !== window.top");
    expect(once).toContain("toDataURL");
    expect(once).not.toContain("localStorage");
    expect(once).not.toContain("sessionStorage");
    expect(once).not.toContain("document.cookie");

    // Zero external URLs (excluding XML namespace URI)
    const strippedNs = once.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, "");
    expect(strippedNs).not.toMatch(/https?:\/\//i);

    // Stripping recovers clean editable HTML
    const stripped = stripReportRuntimeEnhancements(once);
    expect(stripped).not.toContain("sheetlens-provenance-drawer");
    expect(stripped).not.toContain("sheetlens:jump_query");
    expect(stripped.trim()).toBe(rawHtml.trim());
  });

  it("sanitizeHtmlForPrint strips all <script> tags, inline on* attributes, and javascript: URLs", () => {
    const ledger = createTestLedger();
    const bundle = buildVerifiedDataBundle({ ledger, queryIds: ["q_01"] });
    const injected = injectReportRuntimeEnhancements(sampleVerifiedHtml(), bundle);
    const dirty = injected.replace(
      "<header>",
      `<header onload="steal()" onclick='bad()' onmouseover=evil()><a href="javascript:alert(1)">x</a><a href="&#106;avascript:alert(2)">y</a>`,
    );

    const safe = sanitizeHtmlForPrint(dirty);
    expect(safe.toLowerCase()).not.toContain("<script");
    expect(safe.toLowerCase()).not.toContain("onload=");
    expect(safe.toLowerCase()).not.toContain("onclick=");
    expect(safe.toLowerCase()).not.toContain("onmouseover=");
    expect(safe.toLowerCase()).not.toContain("javascript:");
    expect(safe).not.toContain("sheetlens-provenance-drawer");
    expect(safe).not.toContain("sheetlens:jump_query");

    // Visual structure, CSS, SVG, KPIs, and Audit Appendix preserved
    expect(safe).toContain("@media print");
    expect(safe).toContain("6,700 万");
    expect(safe).toContain("<svg viewBox=\"0 0 500 200\"");
    expect(safe).toContain("<details class=\"audit-appendix\">");
  });
});

describe("Immutable Versioned Report Snapshots & Zero-LLM Rollback (Ticket 06 Slice 3)", () => {
  it("persists immutable report_v1.html -> report_v2.html with manifest metadata and supports clean rollback", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-ver-"));
    try {
      const store = new ReportVersionStore(tmpDir);
      expect(store.listVersions()).toEqual([]);
      expect(store.getActiveVersion()).toBeNull();

      const htmlV1 = sampleVerifiedHtml("版本一标题");
      const v1 = store.saveNewVersion({
        html: htmlV1,
        title: "版本一标题",
        prompt: "生成首版 Q4 营收报告",
        revisionOf: null,
        gateVerdict: "PASS",
        queryIds: ["q_01"],
        modelId: "test-model",
      });

      expect(v1.version).toBe(1);
      expect(v1.filename).toBe("report_v1.html");
      expect(v1.artifactPath).toBe(path.resolve(tmpDir, "deliverables", "report_v1.html"));
      expect(v1.revisionOf).toBeNull();
      expect(v1.gateVerdict).toBe("PASS");
      expect(fs.readFileSync(v1.artifactPath, "utf8")).toBe(htmlV1);

      const htmlV2 = sampleVerifiedHtml("版本二修订标题");
      const v2 = store.saveNewVersion({
        html: htmlV2,
        title: "版本二修订标题",
        prompt: "将主色改为墨绿并精简标题",
        revisionOf: 1,
        gateVerdict: "PASS",
        queryIds: ["q_01"],
        modelId: "test-model",
      });

      expect(v2.version).toBe(2);
      expect(v2.filename).toBe("report_v2.html");
      expect(v2.revisionOf).toBe(1);
      expect(store.getActiveVersion()?.version).toBe(2);
      expect(store.listVersions().map((v) => v.version)).toEqual([1, 2]);

      // Immutability check: v1 file is completely untouched after v2 is saved
      expect(fs.readFileSync(v1.artifactPath, "utf8")).toBe(htmlV1);
      expect(fs.readFileSync(v2.artifactPath, "utf8")).toBe(htmlV2);

      // Manifest persisted on disk
      const manifestRaw = JSON.parse(
        fs.readFileSync(path.resolve(tmpDir, "deliverables", "report_versions.json"), "utf8"),
      );
      expect(manifestRaw.activeVersion).toBe(2);
      expect(manifestRaw.versions).toHaveLength(2);

      // Rollback to v1 without mutating v1 or v2 files
      const rolled = store.rollbackTo(1);
      expect(rolled.version).toBe(1);
      expect(rolled.html).toBe(htmlV1);
      expect(store.getActiveVersion()?.version).toBe(1);
      expect(fs.readFileSync(v1.artifactPath, "utf8")).toBe(htmlV1);
      expect(fs.readFileSync(v2.artifactPath, "utf8")).toBe(htmlV2);

      // Rolling back to nonexistent version throws clean error
      expect(() => store.rollbackTo(99)).toThrow(/version 99/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("End-to-End Python Scale-Aware HTML Gate, Surgical Revision (revise_report) & Rollback (Ticket 06 Slice 4)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("wires Python _verify_report_html automatically, rejects fabricated/unscaled KPIs, self-repairs, persists v1 -> v2 via revise_report, and rolls back to v1 with zero LLM calls", async () => {
    const ws = createTempWorkspace("sheetlens-t06-e2e-");
    cleanups.push(() => ws.cleanup());

    // Build a workbook with scaled revenue & negative growth figures via SQL expressions over Clean table:
    // Clean has rows: (North, 10), (South, 20.5), (East, 30) -> total = 60.5
    // SQL computes: total_rev = 67000000 (East*2e6 + ... or direct scaled expression), growth = 0.235, delta = -1250000
    const analystStream = createScriptedStream([
      // Turn 1: inspect -> normalize -> query -> generate_report
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "t6_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "t6_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT SUM(amount) * 1000000 AS scaled_rev, SUM(amount) AS raw_total, 0.235 AS growth_rate, -1250000 AS north_delta FROM sales",
            },
            { id: "t6_q1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            GENERATE_REPORT_TOOL_NAME,
            {
              title: "销售复盘首版报告",
              query_ids: ["q_01"],
              explicit_brief: true,
              user_brief: "突出 6,050 万营收与 23.5% 增速",
            },
            { id: "t6_gen_v1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("首版报告 report_v1.html 已生成并通过校验 [q_01]。", { stopReason: "stop" }),

      // Turn 2 (runFollowUp): Surgical revision via revise_report WITHOUT re-normalizing or running extra SQL!
      // First attempt unknown additional_query_ids -> blocked with UNKNOWN_QUERY_ID
      fauxAssistantMessage(
        [
          fauxToolCall(
            REVISE_REPORT_TOOL_NAME,
            {
              revision_instructions: "尝试引用不存在查询",
              additional_query_ids: ["q_99"],
            },
            { id: "t6_rev_bad_q" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // Valid surgical revision on v1 -> creates immutable report_v2.html
      fauxAssistantMessage(
        [
          fauxToolCall(
            REVISE_REPORT_TOOL_NAME,
            {
              revision_instructions: "将主强调色改为墨绿 #0F766E，并将副标题更新为管理层终版",
              title: "销售复盘管理层终版",
            },
            { id: "t6_rev_v2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("已完成局部修改并生成 report_v2.html。", { stopReason: "stop" }),
    ]);

    // First draft deliberately has a missing-unit 10,000x error (6,050 without 万) AND sign flip (+125 万 for -1250000)
    const buggyDraftV1 = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>销售复盘首版报告</title>
  <style>
    /* Design Plan: Ivory + Navy */
    :root { --bg: #FAF8F5; --ink: #1C2536; --accent: #0F4C81; }
    body { background: var(--bg); color: var(--ink); }
    @media print { .card { break-inside: avoid; } }
  </style>
</head>
<body>
  <header>
    <h1>销售复盘首版报告</h1>
    <p class="subtitle">管理层初稿</p>
  </header>
  <section class="kpis">
    <div class="card">
      <div class="kpi-label">总营收</div>
      <div class="kpi-value" data-kpi="rev" data-query-ref="q_01" data-raw-value="60500000">6,050</div>
    </div>
    <div class="card">
      <div class="kpi-label">华北变动</div>
      <div class="kpi-value" data-kpi="delta" data-query-ref="q_01" data-raw-value="-1250000">125 万</div>
    </div>
    <div class="card">
      <div class="kpi-label">同比增速</div>
      <div class="kpi-value" data-kpi="growth" data-query-ref="q_01" data-raw-value="0.235">23.5%</div>
    </div>
  </section>
  <section class="charts">
    <svg viewBox="0 0 400 180" data-chart-type="horizontal_bar" data-baseline="0" data-query-ref="q_01">
      <rect x="60" y="20" width="240" height="30" fill="#0F4C81" />
      <rect x="60" y="70" width="160" height="30" fill="#3B82F6" />
    </svg>
  </section>
  <details class="audit-appendix">
    <summary>审计附录</summary>
    <p>引用查询：q_01。</p>
  </details>
</body>
</html>`;

    let reportStreamCalls = 0;
    const designerStream = createScriptedStream([
      // === Invocation 1 (generate_report -> v1) ===
      // 1. Write buggy draft
      fauxAssistantMessage(
        [fauxToolCall("write_report_html", { html: buggyDraftV1 }, { id: "rd1_w" })],
        { stopReason: "toolUse" },
      ),
      // 2. Verify -> real Python _verify_report_html MUST FAIL (missing 万 + sign mismatch)
      fauxAssistantMessage([fauxToolCall("verify_report_html", {}, { id: "rd1_v1" })], { stopReason: "toolUse" }),
      // 3. Patch both issues
      fauxAssistantMessage(
        [
          fauxToolCall(
            "patch_report_html",
            {
              target: `<div class="kpi-value" data-kpi="rev" data-query-ref="q_01" data-raw-value="60500000">6,050</div>`,
              replacement: `<div class="kpi-value" data-kpi="rev" data-query-ref="q_01" data-raw-value="60500000">6,050 万</div>`,
            },
            { id: "rd1_p1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "patch_report_html",
            {
              target: `<div class="kpi-value" data-kpi="delta" data-query-ref="q_01" data-raw-value="-1250000">125 万</div>`,
              replacement: `<div class="kpi-value" data-kpi="delta" data-query-ref="q_01" data-raw-value="-1250000">-125 万</div>`,
            },
            { id: "rd1_p2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // 4. Re-verify -> real Python _verify_report_html PASSES!
      fauxAssistantMessage([fauxToolCall("verify_report_html", {}, { id: "rd1_v2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("v1 verified cleanly.", { stopReason: "stop" }),

      // === Invocation 2 (revise_report -> v2) ===
      // 1. Read existing v1 HTML
      fauxAssistantMessage(
        [fauxToolCall("read_report_html", { start_line: 1, end_line: 80 }, { id: "rd2_r" })],
        { stopReason: "toolUse" },
      ),
      // 2. Surgically patch accent color & subtitle
      fauxAssistantMessage(
        [
          fauxToolCall(
            "patch_report_html",
            {
              target: "--accent: #0F4C81;",
              replacement: "--accent: #0F766E;",
            },
            { id: "rd2_p1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "patch_report_html",
            {
              target: `<p class="subtitle">管理层初稿</p>`,
              replacement: `<p class="subtitle">管理层终版</p>`,
            },
            { id: "rd2_p2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // 3. Re-verify -> real Python _verify_report_html PASSES!
      fauxAssistantMessage([fauxToolCall("verify_report_html", {}, { id: "rd2_v" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("v2 surgical revision verified.", { stopReason: "stop" }),
    ]);

    const designerToolResults: Array<{ toolName: string; text: string; isError: boolean }> = [];
    const rt = new SheetLensRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      mode: "interactive",
      model: analystStream.model,
      streamFn: analystStream.streamFn,
      reportModel: designerStream.model,
      reportStreamFn: (model, context, options) => {
        reportStreamCalls += 1;
        return designerStream.streamFn(model, context, options);
      },
      // NOTE: deliberately omit reportHtmlVerifier so SheetLensRuntime uses Python _verify_report_html automatically!
      clarificationHandler: new CallbackClarificationHandler(async () => ({ selectedOptionId: "confirm_outline" })),
      supervisorOptions: { pythonPath: seamPythonPath() },
      onReportDesignerEvent: (ev) => {
        if (ev.type === "tool_execution_end") {
          const text = ((ev.result as any)?.content ?? [])
            .map((c: any) => c.text ?? "")
            .join("\n");
          designerToolResults.push({ toolName: ev.toolName, text, isError: Boolean(ev.isError) });
        }
      },
    });
    cleanups.push(() => rt.close());

    expect(rt.agent.state.tools.some((t) => t.name === REVISE_REPORT_TOOL_NAME)).toBe(true);

    // --- Turn 1: Generate v1 ---
    await rt.run("生成销售复盘首版报告");

    // Verify first verify_report_html call failed via Python scale-aware gate with DISPLAY_VALUE_MISMATCH & SIGN_MISMATCH
    const verifyCalls = designerToolResults.filter((r) => r.toolName === "verify_report_html");
    expect(verifyCalls.length).toBeGreaterThanOrEqual(2);
    expect(verifyCalls[0].isError).toBe(true);
    expect(verifyCalls[0].text).toContain("DISPLAY_VALUE_MISMATCH");
    expect(verifyCalls[0].text).toContain("SIGN_MISMATCH");
    expect(verifyCalls[1].isError).toBe(false);
    expect(verifyCalls[1].text).toContain("status=PASS");

    const versionsAfterV1 = rt.listReportVersions();
    expect(versionsAfterV1).toHaveLength(1);
    expect(versionsAfterV1[0].version).toBe(1);
    expect(versionsAfterV1[0].filename).toBe("report_v1.html");
    expect(versionsAfterV1[0].gateVerdict).toBe("PASS");

    const v1HtmlDisk = fs.readFileSync(versionsAfterV1[0].artifactPath, "utf8");
    expect(v1HtmlDisk).toContain("6,050 万");
    expect(v1HtmlDisk).toContain("-125 万");
    expect(v1HtmlDisk).toContain("sheetlens-provenance-drawer");
    expect(v1HtmlDisk).toContain("sheetlens:jump_query");
    expect(v1HtmlDisk).toContain("sheetlens:export_chart_png");

    // Verify the final injected HTML ALSO passes Python _verify_report_html cleanly!
    const recheckInjected = await rt.supervisor.verifyReportHtml({
      html: v1HtmlDisk,
      run_visual_check: false,
    });
    expect(recheckInjected.status).toBe("ok");
    expect(recheckInjected.data.passed).toBe(true);

    // --- Turn 2: Surgical revision via revise_report ---
    const queriesBeforeRevise = rt.ledger.executedQueries.size;
    const followUpRes = await rt.runFollowUp("把主色调改成墨绿色 #0F766E，副标题改为管理层终版");

    // Unknown additional_query_ids was blocked cleanly
    const badRevRes = followUpRes.messages.find((m) => m.role === "toolResult" && m.toolCallId === "t6_rev_bad_q");
    expect(JSON.stringify(badRevRes)).toContain(ERROR_CODES.UNKNOWN_QUERY_ID);

    // No extra SQL queries were needed for styling/copy revision!
    expect(rt.ledger.executedQueries.size).toBe(queriesBeforeRevise);

    // Report Designer read clean HTML (without duplicated runtime script noise) and patched surgically
    const versionsAfterV2 = rt.listReportVersions();
    expect(versionsAfterV2).toHaveLength(2);
    expect(versionsAfterV2[1].version).toBe(2);
    expect(versionsAfterV2[1].filename).toBe("report_v2.html");
    expect(versionsAfterV2[1].revisionOf).toBe(1);
    expect(versionsAfterV2[1].gateVerdict).toBe("PASS");
    expect(rt.getActiveReportVersion()?.version).toBe(2);

    // v1 remains 100% immutable on disk; v2 has surgical edits + fresh single runtime injection
    expect(fs.readFileSync(versionsAfterV2[0].artifactPath, "utf8")).toBe(v1HtmlDisk);
    const v2HtmlDisk = fs.readFileSync(versionsAfterV2[1].artifactPath, "utf8");
    expect(v2HtmlDisk).toContain("--accent: #0F766E;");
    expect(v2HtmlDisk).toContain("管理层终版");
    expect(v2HtmlDisk).toContain("6,050 万");
    expect(v2HtmlDisk.match(/id="sheetlens-provenance-drawer"/g)).toHaveLength(1);

    // --- Zero-LLM Rollback back to v1 ---
    const streamCallsBeforeRollback = reportStreamCalls;
    const rolledBack = rt.rollbackReportVersion(1);
    expect(reportStreamCalls).toBe(streamCallsBeforeRollback); // ZERO LLM calls!
    expect(rolledBack.version).toBe(1);
    expect(rolledBack.html).toBe(v1HtmlDisk);
    expect(rt.getActiveReportVersion()?.version).toBe(1);
    expect(rt.getReportVersion(2)?.html).toBe(v2HtmlDisk);
  });

  it("supports revise_report with additional_query_ids, rejects missing base snapshot cleanly, and disables revise_report in eval/critic modes", async () => {
    const ws = createTempWorkspace("sheetlens-t06-extra-");
    cleanups.push(() => ws.cleanup());

    expect((CRITIC_READONLY_TOOLS as readonly string[]).includes(REVISE_REPORT_TOOL_NAME)).toBe(false);

    // Eval mode keeps revise_report disabled
    const evalStream = createScriptedStream([fauxAssistantMessage("Eval done.")]);
    const evalRt = new SheetLensRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      mode: "eval",
      model: evalStream.model,
      streamFn: evalStream.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
      supervisorOptions: { pythonPath: seamPythonPath() },
    });
    cleanups.push(() => evalRt.close());
    expect(evalRt.agent.state.tools.some((t) => t.name === REVISE_REPORT_TOOL_NAME)).toBe(false);

    // Interactive mode: call revise_report before any report -> NO_REPORT_VERSION, then generate v1, query q_02, revise with additional_query_ids -> v2
    const analyst = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall(REVISE_REPORT_TOOL_NAME, { revision_instructions: "改配色" }, { id: "ex_rev_empty" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "ex_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "ex_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT SUM(amount) AS total_amt FROM sales" }, { id: "ex_q1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            GENERATE_REPORT_TOOL_NAME,
            { title: "基础销售报告", query_ids: ["q_01"], explicit_brief: true },
            { id: "ex_gen1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT MAX(amount) AS top_amt FROM sales" }, { id: "ex_q2" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            REVISE_REPORT_TOOL_NAME,
            {
              revision_instructions: "补充最高区域销售额 KPI [q_02]",
              additional_query_ids: ["q_02"],
            },
            { id: "ex_rev2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("已补充 q_02 指标并生成 v2。", { stopReason: "stop" }),
    ]);

    const v1Html = `<!DOCTYPE html><html lang="zh-CN"><head><style>
      /* Design Plan */ :root { --bg: #fff; --accent: #0F4C81; } @media print { .c { break-inside: avoid; } }
    </style></head><body>
      <div class="kpi-value" data-kpi="total" data-query-ref="q_01" data-raw-value="60.5">60.5</div>
      <!-- EXTRA_KPI_SLOT -->
      <svg viewBox="0 0 300 120" data-query-ref="q_01"><rect x="40" y="20" width="200" height="30" /></svg>
      <details><summary>审计附录</summary><p>q_01</p></details>
    </body></html>`;

    const designer = createScriptedStream([
      // v1
      fauxAssistantMessage([fauxToolCall("write_report_html", { html: v1Html }, { id: "ed_w1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("verify_report_html", {}, { id: "ed_v1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("v1 done.", { stopReason: "stop" }),
      // v2 adding q_02 KPI
      fauxAssistantMessage([fauxToolCall("read_report_html", { start_line: 1, end_line: 30 }, { id: "ed_r2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "patch_report_html",
            {
              target: "<!-- EXTRA_KPI_SLOT -->",
              replacement: `<div class="kpi-value" data-kpi="top" data-query-ref="q_02" data-raw-value="30">30</div>`,
            },
            { id: "ed_p2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("verify_report_html", {}, { id: "ed_v2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("v2 done.", { stopReason: "stop" }),
    ]);

    const rt = new SheetLensRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      mode: "interactive",
      model: analyst.model,
      streamFn: analyst.streamFn,
      reportModel: designer.model,
      reportStreamFn: designer.streamFn,
      clarificationHandler: new CallbackClarificationHandler(async () => ({ selectedOptionId: "confirm_outline" })),
      supervisorOptions: { pythonPath: seamPythonPath() },
    });
    cleanups.push(() => rt.close());

    const res = await rt.run("先改报告再生成并补充最高区指标");

    const emptyErr = res.messages.find((m) => m.role === "toolResult" && m.toolCallId === "ex_rev_empty");
    expect(JSON.stringify(emptyErr)).toContain("NO_REPORT_VERSION");

    const versions = rt.listReportVersions();
    expect(versions).toHaveLength(2);
    expect(versions[1].queryIds).toEqual(expect.arrayContaining(["q_01", "q_02"]));
    expect(versions[1].revisionOf).toBe(1);
    const v2Content = rt.getReportVersion(2)!.html;
    expect(v2Content).toContain('data-query-ref="q_02"');
    expect(v2Content).toContain('"query_id":"q_02"');
  });
});
