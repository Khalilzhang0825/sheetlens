import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { EvalAutoClarificationHandler } from "../../src/runtime/clarification.js";
import { GENERATE_REPORT_TOOL_NAME, REVISE_REPORT_TOOL_NAME } from "../../src/runtime/report-designer.js";
import { sanitizeHtmlForPrint } from "../../src/runtime/report-postprocess.js";
import { SheetLensRuntime } from "../../src/runtime/sheetlens-runtime.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";

function createExecWorkbook(dir: string): string {
  const wbPath = path.join(dir, "q3_exec_metrics.xlsx");
  const pyBin = path.join(process.cwd(), ".venv", "bin", "python");
  execFileSync(
    pyBin,
    [
      "-c",
      `
import sys, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Metrics"
ws.append(["Metric", "Amount_Yuan", "Ratio"])
ws.append(["Total_Revenue", 67000000, 0.235])
ws.append(["Net_Adjustment", -1250000, -0.042])
wb.save(sys.argv[1])
`,
      wbPath,
    ],
    { cwd: process.cwd(), encoding: "utf8" },
  );
  return wbPath;
}

const VALID_V1_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<title>Q3 经营核心结论简报</title>
<style>
/* Design Plan
 * Palette: #FAF8F5 bg, #1F2937 ink, #1E40AF primary, #B91C1C alert, #6B7280 muted
 * Typography: PingFang SC, Noto Sans CJK SC, system-ui; tabular-nums
 * Layout: Conclusion-first hero + KPI strip + Baseline context + SVG chart + Details appendix
 * Chart Grammar: Zero-baseline inline SVG bar chart with direct labels
 * Tone: Executive boardroom briefing
 */
:root { --bg: #FAF8F5; --ink: #1F2937; --accent: #1E40AF; --alert: #B91C1C; }
@media print { .card { break-inside: avoid; } }
</style>
</head>
<body>
<header class="hero">
  <h1>三季度核心营收达 6,700 万元（0.67 亿元），利润率稳居 23.5%</h1>
  <p class="baseline">基线对比：对比公司内部 Q2 基准与预算目标；本次分析未引入外部行业基准。</p>
</header>
<section class="kpis">
  <div class="kpi-card">
    <span class="kpi-label">总营收</span>
    <span class="kpi-value" data-kpi="revenue" data-query-ref="q_01" data-raw-value="67000000">6,700 万</span>
  </div>
  <div class="kpi-card">
    <span class="kpi-label">亿级口径</span>
    <span class="kpi-value" data-kpi="revenue_yi" data-query-ref="q_01" data-raw-value="67000000">0.67 亿</span>
  </div>
  <div class="kpi-card">
    <span class="kpi-label">综合利润率</span>
    <span class="kpi-value" data-kpi="margin" data-query-ref="q_01" data-raw-value="0.235">23.5%</span>
  </div>
  <div class="kpi-card">
    <span class="kpi-label">净调整项</span>
    <span class="kpi-value" data-kpi="adj" data-query-ref="q_01" data-raw-value="-1250000">-125 万</span>
  </div>
</section>
<section class="charts">
  <svg viewBox="0 0 420 180" data-chart-type="bar" data-baseline="0" role="img" aria-label="营收对比图">
    <text x="10" y="150">0</text>
    <rect x="60" y="30" width="80" height="120" fill="#1E40AF" data-query-ref="q_01" />
    <text x="70" y="22">6,700 万</text>
  </svg>
</section>
<details class="audit-appendix">
  <summary>审计与数据口径附录</summary>
  <p>引用查询 [q_01]；源表零修改。</p>
</details>
</body>
</html>`;

describe("Ticket 10: HTML Report Quality Smoke Suite (Scale-Aware Fidelity, Offline, Rollback & Revision)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("passes scale-aware 万/亿/%/negative bindings, rejects fabricated/external/missing-unit HTML, supports surgical revise_report, and rolls back v2 -> v1 with zero LLM calls", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-t10-html-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const sessionDir = path.join(tmpDir, "session");
    fs.mkdirSync(sessionDir, { recursive: true });
    const wbPath = createExecWorkbook(tmpDir);

    // Report Designer script:
    // Run 1 (generate_report):
    //   Step 1: writes bad HTML with external CDN + missing-unit 10,000x error -> verify_report_html FAILS
    //   Step 2: patches to VALID_V1_HTML -> verify_report_html PASSES!
    // Run 2 (revise_report):
    //   Step 1: reads HTML -> patches headline -> verify_report_html PASSES -> creates v2!
    const badHtml = VALID_V1_HTML
      .replace("</head>", '<link rel="stylesheet" href="https://cdn.example.com/bad.css" /></head>')
      .replace("6,700 万", "6,700");

    const designerScript = createScriptedStream([
      // generate_report turn 1: write flawed draft
      fauxAssistantMessage(
        [fauxToolCall("write_report_html", { html: badHtml }, { id: "rd_w1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("verify_report_html", {}, { id: "rd_v1" })],
        { stopReason: "toolUse" },
      ),
      // generate_report turn 3: fix draft after gate rejection
      fauxAssistantMessage(
        [fauxToolCall("write_report_html", { html: VALID_V1_HTML }, { id: "rd_w2" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("verify_report_html", {}, { id: "rd_v2" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Generated verified v1 executive report."),
      // revise_report turn 1: read + surgical patch + verify
      fauxAssistantMessage(
        [fauxToolCall("read_report_html", {}, { id: "rd_r1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "patch_report_html",
            {
              target: "三季度核心营收达 6,700 万元（0.67 亿元），利润率稳居 23.5%",
              replacement: "Q3 董事会复盘：核心营收 6,700 万（0.67 亿），利润率 23.5%",
            },
            { id: "rd_p1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("verify_report_html", {}, { id: "rd_v3" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Revised executive report to v2."),
    ]);

    const mainScript = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("inspect_workbook", {}, { id: "m_insp" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { sheet: "Metrics", region_id: "Metrics!R1", table_name: "exec_metrics" },
            { id: "m_norm" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            { sql: "SELECT Metric, Amount_Yuan, Ratio FROM exec_metrics" },
            { id: "m_q1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            GENERATE_REPORT_TOOL_NAME,
            {
              title: "Q3 经营核心结论简报",
              audience: "管理层",
              query_ids: ["q_01"],
              outline_confirmed: true,
              explicit_brief: true,
              user_brief: "生成离线中文经营简报",
            },
            { id: "m_gen" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            REVISE_REPORT_TOOL_NAME,
            {
              revision_instructions: "将主标题改为董事会复盘口吻",
            },
            { id: "m_rev" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("已完成离线分析报告生成与多轮局部修订 [q_01]。"),
    ]);

    const runtime = new SheetLensRuntime({
      sessionDir,
      workbookPath: wbPath,
      mode: "interactive",
      model: mainScript.model,
      streamFn: mainScript.streamFn,
      reportModel: designerScript.model,
      reportStreamFn: designerScript.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => runtime.close());

    const res = await runtime.run("生成 Q3 经营简报并按董事会口吻微调标题");
    expect(res.stoppedReason).toBe("completed");

    // Verify v1 and v2 immutable snapshots were persisted
    const versions = runtime.listReportVersions();
    expect(versions.length).toBe(2);
    expect(versions[0].version).toBe(1);
    expect(versions[1].version).toBe(2);
    expect(versions[1].revisionOf).toBe(1);
    expect(runtime.getActiveReportVersion()?.version).toBe(2);

    const v1Html = fs.readFileSync(versions[0].artifactPath, "utf8");
    const v2Html = fs.readFileSync(versions[1].artifactPath, "utf8");

    // 0 external URLs (only SVG xmlns allowed), conclusion-first + baseline + <details> appendix + injected bridge
    expect(v1Html).not.toMatch(/https?:\/\/cdn\.example\.com/i);
    expect(v1Html).toContain("6,700 万");
    expect(v1Html).toContain("0.67 亿");
    expect(v1Html).toContain("23.5%");
    expect(v1Html).toContain("-125 万");
    expect(v1Html).toContain("sheetlens:jump_query");
    expect(v1Html).toContain("sheetlens:export_chart_png");
    expect(v1Html).toContain("<details");
    expect(v2Html).toContain("Q3 董事会复盘");
    // v1 snapshot remains immutable
    expect(v1Html).not.toContain("Q3 董事会复盘");

    // Zero-LLM rollback to v1
    const rolled = runtime.rollbackReportVersion(1);
    expect(rolled.version).toBe(1);
    expect(runtime.getActiveReportVersion()?.version).toBe(1);

    // Script-free Print PDF sanitization removes all <script>, on* handlers, and javascript: links
    const dirtyPrint = `${v2Html}<img src="x" onerror="alert(1)" /><a href="javascript:alert(2)">x</a>`;
    const cleanPrint = sanitizeHtmlForPrint(dirtyPrint);
    expect(cleanPrint).not.toMatch(/<script\b/i);
    expect(cleanPrint).not.toMatch(/\sonerror\s*=/i);
    expect(cleanPrint).not.toMatch(/javascript:/i);
  });
});
