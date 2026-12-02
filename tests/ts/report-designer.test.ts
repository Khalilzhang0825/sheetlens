import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall, getDeclaredTools } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { ERROR_CODES } from "../../src/contracts.js";
import {
  CallbackClarificationHandler,
  EvalAutoClarificationHandler,
  type ClarificationRequest,
} from "../../src/runtime/clarification.js";
import type { ReportStageEvent, SheetLensRuntimeEvent } from "../../src/runtime/events.js";
import { SessionLedger } from "../../src/runtime/ledger.js";
import {
  buildVerifiedDataBundle,
  distillReferenceStyle,
  type ReferenceStyleInput,
  type ReportDesignPlan,
} from "../../src/runtime/report-bundle.js";
import {
  DEFAULT_REPORT_DESIGNER_MAX_STEPS,
  GENERATE_REPORT_TOOL_NAME,
  REPORT_DESIGNER_TOOLS,
  runReportDesigner,
  verifyReportHtmlBaseline,
} from "../../src/runtime/report-designer.js";
import { SheetLensRuntime } from "../../src/runtime/sheetlens-runtime.js";
import { CRITIC_READONLY_TOOLS } from "../../src/runtime/tools.js";
import { createScriptedStream, createTempWorkspace, seamPythonPath } from "./fixtures/test-helpers.js";

function seedSampleLedger(): SessionLedger {
  const ledger = new SessionLedger("sess-report-01");
  ledger.recordToolResult(
    "inspect_workbook",
    {},
    {
      status: "ok",
      error_code: null,
      data: {
        workbook_id: "wb_01",
        workbook_name: "q4_financials.xlsx",
        format: "xlsx",
        has_complex_objects: {},
        sheets: [
          {
            name: "Revenue",
            state: "visible",
            dimensions: "A1:F40",
            hidden_rows: 2,
            filtered_rows: 0,
            formula_errors: 0,
            uncached_formulas: 0,
            comments: 1,
            regions: [],
          },
        ],
      },
      gates_and_traps: [],
      ledger_ref: { table_id: null, query_id: null, artifact_path: null },
      next_actions: [],
    },
    "tc_insp_1",
  );

  ledger.recordToolResult(
    "normalize_region",
    { sheet: "Revenue", table_name: "rev_clean", region_id: "Revenue!R1" },
    {
      status: "ok",
      error_code: null,
      data: {
        workbook_id: "wb_01",
        table_id: "rev_clean",
        table_name: "rev_clean",
        version: 1,
        sheet: "Revenue",
        source_range: "A3:F38",
        query_ready: true,
        row_count: 30,
        verification_basis: "mismatch",
        columns: [
          { name: "region", inferred_type: "string" },
          { name: "revenue", inferred_type: "float", declared_unit: "元" },
          { name: "growth_rate", inferred_type: "float" },
        ],
        excluded_summary_rows: [{ row: 39, label: "合计", level: "total" }],
        excluded_hidden_rows: [12, 13],
        excluded_rows: [12, 13, 39],
        reconciliation_checks: [
          {
            summary_row: 39,
            level: "total",
            column: "revenue",
            recorded: 68_000_000,
            recomputed: 67_000_000,
            delta: 1_000_000,
            ok: false,
            cells: ["Revenue!B39"],
          },
        ],
        gate_verdicts: [
          { gate_id: "G2_SUMMARY_RECONCILIATION", verdict: "SOFT_BLOCK", message: "Subtotal differs by 1,000,000" },
        ],
        table_traps: [
          {
            kind: "trap",
            id: "TRAP_EXTREME_SKEW",
            severity: "warn",
            message: "East region accounts for 62% of total revenue",
            table_id: "rev_clean",
          },
        ],
        gate_overrides: [
          {
            gate_id: "G2_SUMMARY_RECONCILIATION",
            reason: "Verified row 39 includes off-sheet adjustment; use recomputed detail sum",
          },
        ],
      },
      gates_and_traps: [],
      ledger_ref: { table_id: "rev_clean", query_id: null, artifact_path: null },
      next_actions: [],
    },
    "tc_norm_1",
  );

  ledger.recordToolResult(
    "query_canonical",
    { sql: "SELECT region, SUM(revenue) AS total_rev, AVG(growth_rate) AS avg_growth FROM rev_clean GROUP BY region" },
    {
      status: "ok",
      error_code: null,
      data: {
        query_id: "q_01",
        columns: [
          { name: "region", type: "VARCHAR" },
          { name: "total_rev", type: "DOUBLE" },
          { name: "avg_growth", type: "DOUBLE" },
        ],
        total_rows: 3,
        preview_rows: [
          { region: "华东", total_rev: 41_500_000, avg_growth: 0.235 },
          { region: "华南", total_rev: 15_500_000, avg_growth: 0.142 },
          { region: "华北", total_rev: 10_000_000, avg_growth: -0.048 },
        ],
        truncated: false,
        provenance: {
          granularity: "group_compressed",
          tables: ["rev_clean"],
          group_ranges: [{ table_id: "rev_clean", sheet: "Revenue", row_range: "4-38", row_count: 30 }],
          excluded_summary_rows: [{ row: 39, label: "合计", level: "total" }],
        },
        query_traps: [
          {
            kind: "trap",
            id: "TRAP_SMALL_BASE",
            severity: "warn",
            message: "华北 sample size N=4 < 30",
            table_id: "rev_clean",
          },
        ],
      },
      gates_and_traps: [],
      ledger_ref: { table_id: "rev_clean", query_id: "q_01", artifact_path: null },
      next_actions: [],
    },
    "tc_q_1",
  );

  return ledger;
}

describe("VerifiedDataBundle & Reference Style Distillation (Ticket 05)", () => {
  it("distills a 200KB+ reference HTML into a compact 5-token summary with zero raw HTML or external URLs", () => {
    const repeatedRows = Array.from(
      { length: 3000 },
      (_, idx) => `<tr><td>Row-${idx}</td><td>${idx * 1000}</td><td>RAW_BULK_PAYLOAD_MARKER_${idx}</td></tr>`,
    ).join("\n");
    const hugeReferenceHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <link rel="stylesheet" href="https://cdn.example.com/fonts.css">
  <script src="https://cdn.example.com/chart.min.js"></script>
  <style>
    :root {
      --bg: #FAF8F5;
      --surface: #FFFFFF;
      --ink: #1C2536;
      --accent: #0F4C81;
      --alert: #C0392B;
      --muted: #64748B;
    }
    body {
      font-family: "Noto Sans SC", "PingFang SC", sans-serif;
      background: #FAF8F5;
      color: #1C2536;
      max-width: 1080px;
      margin: 0 auto;
    }
    .kpi-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 20px; }
    .card { border-radius: 10px; box-shadow: 0 2px 8px rgba(0,0,0,0.06); border: 1px solid #E2E8F0; }
    table { border-collapse: collapse; font-variant-numeric: tabular-nums; }
  </style>
</head>
<body>
  <header><h1>2026 Q4 经营复盘董事会简报</h1></header>
  <section class="kpi-grid"><div class="card">KPI</div></section>
  <table><tbody>${repeatedRows}</tbody></table>
</body>
</html>`;

    expect(Buffer.byteLength(hugeReferenceHtml, "utf8")).toBeGreaterThan(200_000);

    const distilled = distillReferenceStyle({
      kind: "html",
      content: hugeReferenceHtml,
      label: "board-template.html",
    });

    const serialized = JSON.stringify(distilled);
    expect(distilled.source_kind).toBe("html");
    expect(distilled.original_bytes).toBeGreaterThan(200_000);
    expect(distilled.external_assets_stripped).toBeGreaterThanOrEqual(2);
    expect(serialized.length).toBeLessThan(2_500);
    expect(serialized).not.toContain("RAW_BULK_PAYLOAD_MARKER");
    expect(serialized).not.toContain("https://cdn.example.com");
    expect(serialized).not.toContain("<table");
    expect(serialized).not.toContain("<script");

    // 5 tokens present & grounded in input CSS
    expect(distilled.palette.accent.toLowerCase()).toBe("#0f4c81");
    expect(distilled.palette.background.toLowerCase()).toBe("#faf8f5");
    expect(distilled.typography.numeric_style).toContain("tabular-nums");
    expect(distilled.layout_rhythm.structure).toMatch(/grid/i);
    expect(distilled.card_table_style.border_radius_hint).toContain("10px");
    expect(distilled.tone.voice).toBeTruthy();
  });

  it("distills plain text / screenshot descriptions into a compact 5-token summary", () => {
    const input: ReferenceStyleInput = {
      kind: "screenshot_description",
      content:
        "McKinsey-style clean white background (#FFFFFF) with deep navy accent (#102A43), serif titles, crisp hairline horizontal table borders, generous whitespace, executive boardroom tone.",
    };
    const distilled = distillReferenceStyle(input);
    expect(distilled.source_kind).toBe("screenshot_description");
    expect(distilled.palette.accent.toLowerCase()).toBe("#102a43");
    expect(distilled.typography.heading_style).toMatch(/serif/i);
    expect(distilled.card_table_style.table_borders).toMatch(/hairline/i);
    expect(distilled.tone.formality).toMatch(/executive|board/i);
  });

  it("packs referenced queries, provenance, overrides, traps, mismatches, brief, and distilled style into VerifiedDataBundle", () => {
    const ledger = seedSampleLedger();
    const rawHtml = `<html><style>:root{--accent:#1D4ED8;}</style><body>${"x".repeat(50_000)}</body></html>`;

    const bundle = buildVerifiedDataBundle({
      ledger,
      queryIds: ["q_01"],
      title: "Q4 区域营收表现复盘",
      userBrief: "聚焦华东拉动与华北下滑原因",
      audience: "CEO & CFO",
      language: "zh-CN",
      stylePreferences: "克制商务风，白底深蓝主色",
      referenceStyle: { kind: "html", content: rawHtml },
    });

    expect(bundle.session_id).toBe("sess-report-01");
    expect(bundle.queries).toHaveLength(1);
    expect(bundle.queries[0].query_id).toBe("q_01");
    expect(bundle.queries[0].rows).toHaveLength(3);
    expect(bundle.queries[0].provenance.granularity).toBe("group_compressed");
    expect(bundle.gate_overrides).toHaveLength(1);
    expect(bundle.reconciliation_mismatches).toHaveLength(1);
    expect(bundle.reconciliation_mismatches[0].recorded).toBe(68_000_000);
    expect(bundle.reconciliation_mismatches[0].recomputed).toBe(67_000_000);
    expect(bundle.analytical_traps.map((t) => t.id)).toEqual(
      expect.arrayContaining(["TRAP_EXTREME_SKEW", "TRAP_SMALL_BASE"]),
    );
    expect(bundle.brief.audience).toBe("CEO & CFO");
    expect(bundle.reference_style_summary).toBeDefined();
    expect(JSON.stringify(bundle.reference_style_summary).length).toBeLessThan(2_500);
    expect(JSON.stringify(bundle)).not.toContain("x".repeat(1000));

    // Rejects unknown query_id
    expect(() =>
      buildVerifiedDataBundle({
        ledger,
        queryIds: ["q_99"],
      }),
    ).toThrow(/UNKNOWN_QUERY_ID|q_99/);
  });
});

function buildValidSampleReportHtml(title = "华东拉动 Q4 营收增长，华北需聚焦止跌"): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    /* Design Plan
     * 1. Palette: Warm ivory #FAF8F5 canvas, #FFFFFF cards, #1C2536 ink, #0F4C81 accent, #C0392B alert
     * 2. Typography: Offline system CJK + Latin sans with tabular-nums
     * 3. Layout & Rhythm: 1080px editorial grid, conclusion-first hero + 3-col KPI band
     * 4. Chart Grammar: Inline SVG zero-baseline horizontal bars with direct labels
     * 5. Reference Style: Clean boardroom hairline cards
     */
    :root {
      --bg: #FAF8F5;
      --surface: #FFFFFF;
      --ink: #1C2536;
      --accent: #0F4C81;
      --alert: #C0392B;
    }
    body { background: var(--bg); color: var(--ink); font-family: "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif; }
    .kpi-value { font-variant-numeric: tabular-nums; font-size: 28px; font-weight: 700; }
    @media print {
      body { background: #FFFFFF; }
      section, .card { break-inside: avoid; }
    }
  </style>
</head>
<body>
  <header class="hero">
    <h1>${title}</h1>
    <p class="baseline-context">基线语境：本次分析基于重算明细口径，与源表合计行存在 100 万差异，未引入外部行业基准。</p>
  </header>
  <section class="kpi-grid">
    <div class="card">
      <div class="kpi-label">华东营收</div>
      <div class="kpi-value" data-kpi="east_rev" data-query-ref="q_01" data-raw-value="41500000">4,150 万</div>
    </div>
    <div class="card">
      <div class="kpi-label">华东平均增速</div>
      <div class="kpi-value" data-kpi="east_growth" data-query-ref="q_01" data-raw-value="0.235">23.5%</div>
    </div>
  </section>
  <section class="charts">
    <svg viewBox="0 0 600 220" role="img" aria-label="各区域营收对比" data-query-ref="q_01">
      <rect x="100" y="20" width="415" height="36" fill="#0F4C81" />
      <rect x="100" y="76" width="155" height="36" fill="#3B82F6" />
      <rect x="100" y="132" width="100" height="36" fill="#C0392B" />
    </svg>
  </section>
  <details class="audit-appendix">
    <summary>审计附录与口径声明</summary>
    <p>引用查询：q_01；排除隐藏行：12, 13；覆盖门禁：G2_SUMMARY_RECONCILIATION。</p>
  </details>
</body>
</html>`;
}

describe("Isolated Report Designer Subagent & Truncation Continuation (Ticket 05)", () => {
  it("validates Evidence Report requirements cleanly via verifyReportHtmlBaseline", () => {
    const ledger = seedSampleLedger();
    const bundle = buildVerifiedDataBundle({ ledger, queryIds: ["q_01"] });

    const good = verifyReportHtmlBaseline({
      html: buildValidSampleReportHtml(),
      bundle,
      ledger,
    });
    expect(good.passed).toBe(true);
    expect(good.status).toBe("PASS");
    expect(good.metrics.has_design_plan).toBe(true);
    expect(good.metrics.has_print_css).toBe(true);
    expect(good.metrics.has_audit_appendix).toBe(true);
    expect(good.metrics.svg_count).toBe(1);
    expect(good.metrics.bound_metric_count).toBeGreaterThanOrEqual(2);
    expect(good.metrics.external_url_count).toBe(0);

    // Fails when external CDN, missing Design Plan, unbound KPI, unknown query_id, NaN, or missing </html>
    const badHtml = `<!DOCTYPE html><html><head>
      <link rel="stylesheet" href="https://cdn.example.com/app.css">
    </head><body>
      <h1>Draft</h1>
      <div class="kpi-value">999 万</div>
      <div class="kpi-value" data-query-ref="q_99" data-raw-value="10">10</div>
      <svg><rect x="0" y="0" width="10" height="10"/></svg>
      <p>Value is NaN and undefined</p>
    </body>`;
    const bad = verifyReportHtmlBaseline({ html: badHtml, bundle, ledger });
    expect(bad.passed).toBe(false);
    expect(bad.status).toBe("FAIL");
    const codes = bad.issues.map((i) => i.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        "INCOMPLETE_HTML",
        "EXTERNAL_URL_FORBIDDEN",
        "MISSING_DESIGN_PLAN",
        "MISSING_PRINT_CSS",
        "UNBOUND_KPI",
        "UNKNOWN_QUERY_REF",
        "SVG_MISSING_VIEWBOX",
        "MISSING_AUDIT_APPENDIX",
        "FORBIDDEN_LITERAL_TOKEN",
      ]),
    );
  });

  it("enforces fresh-context isolation, report-only tools, playbook instructions, staged progress events, and dedicated model override", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-rd-iso-"));
    try {
      const ledger = seedSampleLedger();
      const bundle = buildVerifiedDataBundle({
        ledger,
        queryIds: ["q_01"],
        title: "Q4 区域经营分析",
        audience: "CFO",
      });

      const validHtml = buildValidSampleReportHtml();
      const observedModels: string[] = [];
      const observedSystemPrompts: string[] = [];
      const observedToolNames: string[][] = [];
      const observedInitialUserMsgs: string[] = [];
      const observedApiKeys: Array<string | undefined> = [];

      const scripted = createScriptedStream([
        // Attempt an unauthorized non-report tool first -> must be blocked!
        fauxAssistantMessage(
          [fauxToolCall("query_canonical", { sql: "SELECT 1" }, { id: "tc_rd_illegal" })],
          { stopReason: "toolUse" },
        ),
        // Write complete HTML
        fauxAssistantMessage(
          [fauxToolCall("write_report_html", { html: validHtml }, { id: "tc_rd_write" })],
          { stopReason: "toolUse" },
        ),
        // Verify HTML
        fauxAssistantMessage(
          [fauxToolCall("verify_report_html", {}, { id: "tc_rd_verify" })],
          { stopReason: "toolUse" },
        ),
        // Final summary
        fauxAssistantMessage("Report generated and verified cleanly.", { stopReason: "stop" }),
      ]);

      const customModel = {
        ...scripted.model,
        id: "dedicated-report-designer-pro",
        name: "Dedicated Report Designer Pro",
      };

      const wrappedStreamFn: typeof scripted.streamFn = (model, context, options) => {
        observedModels.push(model.id);
        const sysMsg = context.messages.find((m) => m.role === "system");
        const sysText = typeof sysMsg?.content === "string" ? sysMsg.content : "";
        observedSystemPrompts.push(sysText);
        observedToolNames.push(getDeclaredTools(context.messages).map((t) => t.name));
        if (observedInitialUserMsgs.length === 0) {
          const userMsg = context.messages.find((m) => m.role === "user");
          const userText =
            typeof userMsg?.content === "string"
              ? userMsg.content
              : Array.isArray(userMsg?.content)
                ? userMsg.content
                    .filter((b): b is { type: "text"; text: string } => b.type === "text")
                    .map((b) => b.text)
                    .join("\n")
                : "";
          observedInitialUserMsgs.push(userText);
        }
        observedApiKeys.push(options?.apiKey);
        return scripted.streamFn(model, context, options);
      };

      const stageEvents: ReportStageEvent[] = [];
      const result = await runReportDesigner({
        bundle,
        ledger,
        sessionDir: tmpDir,
        model: customModel,
        streamFn: wrappedStreamFn,
        getApiKey: async () => "dedicated-report-key-xyz",
        maxSteps: DEFAULT_REPORT_DESIGNER_MAX_STEPS,
        onStageEvent: (ev) => {
          stageEvents.push(ev);
        },
      });

      expect(result.verification.passed).toBe(true);
      expect(result.html).toContain("/* Design Plan");
      expect(result.modelId).toBe("dedicated-report-designer-pro");
      expect(observedModels.every((m) => m === "dedicated-report-designer-pro")).toBe(true);
      expect(observedApiKeys.every((k) => k === "dedicated-report-key-xyz")).toBe(true);

      // System prompt carries executive-report-design playbook guidance
      expect(observedSystemPrompts[0]).toMatch(/5-Token Design Plan|executive-report-design/i);
      expect(observedSystemPrompts[0]).toContain("data-query-ref");

      // Only the 4 report-only tools are exposed
      expect(observedToolNames[0].sort()).toEqual([...REPORT_DESIGNER_TOOLS].sort());
      expect(observedToolNames[0]).not.toContain("query_canonical");
      expect(observedToolNames[0]).not.toContain("transform_workbook");

      // Initial context contains ONLY VerifiedDataBundle (no analyst conversation transcript)
      expect(observedInitialUserMsgs[0]).toContain('"bundle_version":"1"');
      expect(observedInitialUserMsgs[0]).toContain('"query_id":"q_01"');

      // Unauthorized tool call was rejected with isError=true
      const illegalToolRes = result.messages.find(
        (m) => m.role === "toolResult" && m.toolCallId === "tc_rd_illegal",
      );
      expect(illegalToolRes?.role === "toolResult" && illegalToolRes.isError).toBe(true);
      expect(JSON.stringify(illegalToolRes)).toMatch(/Tool query_canonical not found|REPORT_TOOL_ONLY/i);

      // Staged progress events emitted in order: design_plan -> drafting -> verifying
      const stages = stageEvents.map((e) => `${e.stage}:${e.status}`);
      expect(stages).toContain("design_plan:start");
      expect(stages).toContain("drafting:start");
      expect(stages).toContain("verifying:completed");
      expect(stages.indexOf("design_plan:start")).toBeLessThan(stages.indexOf("drafting:start"));
      expect(stages.indexOf("drafting:start")).toBeLessThan(stages.indexOf("verifying:completed"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("detects truncated HTML output (missing </html> or stopReason='length') and continues cleanly via patch_report_html", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-rd-trunc-"));
    try {
      const ledger = seedSampleLedger();
      const bundle = buildVerifiedDataBundle({ ledger, queryIds: ["q_01"] });
      const fullHtml = buildValidSampleReportHtml("截断续写验证报告");
      const splitIndex = fullHtml.indexOf("<section class=\"charts\">");
      const part1 = fullHtml.slice(0, splitIndex);
      const part2 = fullHtml.slice(splitIndex);

      const scripted = createScriptedStream([
        // Step 1: writes truncated part1 missing </html>
        fauxAssistantMessage(
          [fauxToolCall("write_report_html", { html: part1 }, { id: "tc_trunc_1" })],
          { stopReason: "toolUse" },
        ),
        // Step 2: assistant gets cut off with stopReason='length'
        fauxAssistantMessage("Continuing chart section...", { stopReason: "length" }),
        // Continuation prompt fires -> Step 3: appends part2 via patch_report_html
        fauxAssistantMessage(
          [fauxToolCall("patch_report_html", { append: part2 }, { id: "tc_trunc_append" })],
          { stopReason: "toolUse" },
        ),
        // Step 4: verifies complete HTML
        fauxAssistantMessage(
          [fauxToolCall("verify_report_html", {}, { id: "tc_trunc_verify" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Completed after continuation.", { stopReason: "stop" }),
      ]);

      const result = await runReportDesigner({
        bundle,
        ledger,
        sessionDir: tmpDir,
        model: scripted.model,
        streamFn: scripted.streamFn,
      });

      expect(result.truncationDetected).toBe(true);
      expect(result.continuationsUsed).toBeGreaterThanOrEqual(1);
      expect(result.verification.passed).toBe(true);
      expect(result.html).toContain("</html>");
      expect(result.html).toContain("<details class=\"audit-appendix\">");
      expect(fs.readFileSync(result.artifactPath!, "utf8")).toContain("</html>");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("recovers when Report Designer emits raw truncated HTML with stopReason='length' and enforces max_steps=8", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-rd-raw-"));
    try {
      const ledger = seedSampleLedger();
      const bundle = buildVerifiedDataBundle({ ledger, queryIds: ["q_01"] });
      const fullHtml = buildValidSampleReportHtml("原始输出截断恢复测试");
      const splitIndex = fullHtml.indexOf("<details class=\"audit-appendix\">");
      const part1 = fullHtml.slice(0, splitIndex);
      const part2 = fullHtml.slice(splitIndex);

      const rawTruncStream = createScriptedStream([
        fauxAssistantMessage(part1, { stopReason: "length" }),
        fauxAssistantMessage(
          [fauxToolCall("patch_report_html", { append: part2 }, { id: "tc_raw_append" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall("verify_report_html", {}, { id: "tc_raw_verify" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Recovered cleanly.", { stopReason: "stop" }),
      ]);

      const recovered = await runReportDesigner({
        bundle,
        ledger,
        sessionDir: tmpDir,
        model: rawTruncStream.model,
        streamFn: rawTruncStream.streamFn,
      });
      expect(recovered.truncationDetected).toBe(true);
      expect(recovered.continuationsUsed).toBe(1);
      expect(recovered.verification.passed).toBe(true);
      expect(recovered.html).toContain("</html>");

      // Step cap enforcement (maxSteps = 8)
      const loopingSteps = Array.from({ length: 10 }, (_, idx) =>
        fauxAssistantMessage(
          [fauxToolCall("read_report_html", { start_line: 1 }, { id: `tc_loop_${idx}` })],
          { stopReason: "toolUse" },
        ),
      );
      const capStream = createScriptedStream(loopingSteps);
      const capped = await runReportDesigner({
        bundle,
        ledger,
        sessionDir: tmpDir,
        model: capStream.model,
        streamFn: capStream.streamFn,
        maxSteps: DEFAULT_REPORT_DESIGNER_MAX_STEPS,
      });
      expect(capped.steps).toBe(DEFAULT_REPORT_DESIGNER_MAX_STEPS);
      expect(capped.hitStepCap).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("End-to-End generate_report, Outline-First Gating & SheetLensRuntime Integration (Ticket 05)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  function buildCleanWorkbookReportHtml(): string {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>华东领跑销售业绩，三区合计 60.5</title>
  <style>
    /* Design Plan
     * 1. Palette: #FAF8F5 canvas, #FFFFFF surface, #1C2536 ink, #0F4C81 accent, #C0392B alert
     * 2. Typography: Offline CJK + Latin sans with tabular-nums
     * 3. Layout & Rhythm: Conclusion-first hero + KPI band + SVG bar chart
     * 4. Chart Grammar: Zero-baseline horizontal SVG bars
     * 5. Style: Executive boardroom memo
     */
    :root { --bg: #FAF8F5; --surface: #FFFFFF; --ink: #1C2536; --accent: #0F4C81; }
    body { background: var(--bg); color: var(--ink); font-family: "PingFang SC", system-ui, sans-serif; }
    .kpi-value { font-variant-numeric: tabular-nums; font-weight: 700; }
    @media print { .card { break-inside: avoid; } }
  </style>
</head>
<body>
  <header class="hero">
    <h1>华东领跑销售业绩，三区合计 60.5</h1>
    <p class="baseline">基线说明：本报告基于清洗后明细表重算汇总，未引入外部行业基准。</p>
  </header>
  <section class="kpis">
    <div class="card"><span class="kpi-value" data-kpi="total" data-query-ref="q_01" data-raw-value="60.5">60.5</span></div>
  </section>
  <section class="charts">
    <svg viewBox="0 0 400 180" data-query-ref="q_01">
      <rect x="60" y="20" width="240" height="30" fill="#0F4C81" />
      <rect x="60" y="70" width="160" height="30" fill="#3B82F6" />
    </svg>
  </section>
  <details class="audit-appendix">
    <summary>审计附录</summary>
    <p>引用查询句柄：q_01。</p>
  </details>
</body>
</html>`;
  }

  it("triggers Outline-First Confirmation on open-ended request, isolates Report Designer context, uses dedicated reportModel, and records deliverable in ledger", async () => {
    const ws = createTempWorkspace("sheetlens-rd-e2e-");
    cleanups.push(() => ws.cleanup());

    const clarificationRequests: ClarificationRequest[] = [];
    const clarifier = new CallbackClarificationHandler(async (req) => {
      clarificationRequests.push(req);
      return {
        selectedOptionId: "confirm_outline",
        freeText: "请突出华东占比优势",
      };
    });

    const analystStream = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "e2e_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "e2e_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT Region, Amount FROM sales ORDER BY Amount DESC" }, { id: "e2e_q" })],
        { stopReason: "toolUse" },
      ),
      // Analyst emits an internal marker that MUST NEVER leak into Report Designer's fresh context!
      fauxAssistantMessage(
        [
          { type: "text", text: "ANALYST_INTERNAL_SCRATCH_SECRET_987 — preparing custom HTML report now." },
          fauxToolCall(
            GENERATE_REPORT_TOOL_NAME,
            {
              title: "区域销售复盘简报",
              query_ids: ["q_01"],
              audience: "管理层 CFO",
              output_name: "q4_exec_brief.html",
              outline: {
                audience: "管理层 CFO",
                headline_conclusions: [
                  "East 区域营收最高，贡献近半业绩",
                  "South 区域稳健居中，具备提升空间",
                  "North 区域基数最小，建议专项调研",
                ],
                planned_charts: [
                  { title: "各区域销售额对比", chart_type: "horizontal_bar", query_id: "q_01" },
                ],
              },
            },
            { id: "e2e_gen_rep" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("已生成定制离线 HTML 报告 [q_01]。", { stopReason: "stop" }),
    ]);

    const designerHtml = buildCleanWorkbookReportHtml();
    const designerCapturedMessages: string[] = [];
    const designerObservedModels: string[] = [];
    const designerObservedKeys: Array<string | undefined> = [];

    const designerBase = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("write_report_html", { html: designerHtml }, { id: "e2e_rd_w" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("verify_report_html", {}, { id: "e2e_rd_v" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Custom offline Evidence Report complete.", { stopReason: "stop" }),
    ]);

    const reportModel = {
      ...designerBase.model,
      id: "claude-opus-report-override",
      name: "Report Designer Override Model",
    };

    const runtimeEvents: SheetLensRuntimeEvent[] = [];
    const rt = new SheetLensRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      mode: "interactive",
      model: analystStream.model,
      streamFn: analystStream.streamFn,
      reportModel,
      reportStreamFn: (model, context, options) => {
        designerObservedModels.push(model.id);
        designerObservedKeys.push(options?.apiKey);
        designerCapturedMessages.push(JSON.stringify(context.messages));
        return designerBase.streamFn(model, context, options);
      },
      reportGetApiKey: async () => "report-secret-key-999",
      clarificationHandler: clarifier,
      supervisorOptions: { pythonPath: seamPythonPath() },
      onRuntimeEvent: (ev) => {
        runtimeEvents.push(ev);
      },
    });
    cleanups.push(() => rt.close());

    // Both generate_report and v1 export_deliverable exist in interactive mode
    expect(rt.agent.state.tools.some((t) => t.name === GENERATE_REPORT_TOOL_NAME)).toBe(true);
    expect(rt.agent.state.tools.some((t) => t.name === "export_deliverable")).toBe(true);
    expect((CRITIC_READONLY_TOOLS as readonly string[]).includes(GENERATE_REPORT_TOOL_NAME)).toBe(false);

    const runRes = await rt.run("帮我生成一份给领导看的销售复盘报告");

    // 1. Outline-First Confirmation was triggered via clarificationHandler
    expect(clarificationRequests).toHaveLength(1);
    const outlineText = clarificationRequests[0].params.summary_with_findings;
    expect(outlineText).toContain("管理层 CFO");
    expect(outlineText).toContain("East 区域营收最高");
    expect(outlineText).toContain("各区域销售额对比");
    expect(outlineText).toContain("Palette:");

    // 2. Context isolation: Report Designer never saw Analyst's scratch text or inspect tool calls
    expect(designerCapturedMessages.length).toBeGreaterThan(0);
    expect(designerCapturedMessages[0]).not.toContain("ANALYST_INTERNAL_SCRATCH_SECRET_987");
    expect(designerCapturedMessages[0]).not.toContain("e2e_insp");
    expect(designerCapturedMessages[0]).toContain("q_01");
    expect(designerCapturedMessages[0]).toContain("请突出华东占比优势");

    // 3. Dedicated reportModel & reportGetApiKey override used
    expect(designerObservedModels.every((id) => id === "claude-opus-report-override")).toBe(true);
    expect(designerObservedKeys.every((k) => k === "report-secret-key-999")).toBe(true);

    // 4. Staged progress events emitted in full order: outline -> design_plan -> drafting -> verifying
    const reportEvents = runtimeEvents.filter(
      (e): e is ReportStageEvent => e.type === "report_stage",
    );
    const stageKeys = reportEvents.map((e) => `${e.stage}:${e.status}`);
    expect(stageKeys).toContain("outline:start");
    expect(stageKeys).toContain("outline:completed");
    expect(stageKeys).toContain("design_plan:start");
    expect(stageKeys).toContain("drafting:start");
    expect(stageKeys).toContain("verifying:completed");

    // 5. Verified deliverable saved under <sessionDir>/deliverables/ and recorded in SessionLedger
    expect(rt.ledger.deliverables).toHaveLength(1);
    expect(runRes.auditTrailer.deliverables).toHaveLength(1);
    const savedPath = rt.ledger.deliverables[0].artifact_path;
    expect(savedPath).toContain(path.join(ws.sessionDir, "deliverables"));
    expect(path.basename(savedPath)).toBe("q4_exec_brief.html");
    expect(fs.existsSync(savedPath)).toBe(true);
    expect(fs.readFileSync(savedPath, "utf8")).toContain("/* Design Plan");
  });

  it("skips Outline-First Confirmation when explicit_brief=true OR activeRecipe.reportDesignPlan is attached, and blocks unknown query_ids", async () => {
    const ws1 = createTempWorkspace("sheetlens-rd-skip-brief-");
    const ws2 = createTempWorkspace("sheetlens-rd-skip-recipe-");
    cleanups.push(() => ws1.cleanup(), () => ws2.cleanup());

    // Case A: explicit_brief=true skips Outline-First Confirmation + unknown query_id blocked first
    let clarifierCallsA = 0;
    const clarifierA = new CallbackClarificationHandler(async () => {
      clarifierCallsA += 1;
      return { selectedOptionId: "confirm_outline" };
    });

    const analystA = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "a_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "a_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT Region, Amount FROM sales" }, { id: "a_q" })],
        { stopReason: "toolUse" },
      ),
      // First attempt unknown query_id -> blocked by beforeToolCall with UNKNOWN_QUERY_ID
      fauxAssistantMessage(
        [
          fauxToolCall(
            GENERATE_REPORT_TOOL_NAME,
            { title: "Bad Ref", query_ids: ["q_99"], explicit_brief: true },
            { id: "a_gen_bad" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // Valid explicit_brief=true -> skips Outline-First
      fauxAssistantMessage(
        [
          fauxToolCall(
            GENERATE_REPORT_TOOL_NAME,
            { title: "明确大纲销售报告", query_ids: ["q_01"], explicit_brief: true, user_brief: "直接按区域展示" },
            { id: "a_gen_ok" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done A.", { stopReason: "stop" }),
    ]);

    const designerA = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("write_report_html", { html: buildCleanWorkbookReportHtml() }, { id: "da_w" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("verify_report_html", {}, { id: "da_v" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("OK A.", { stopReason: "stop" }),
    ]);

    const eventsA: SheetLensRuntimeEvent[] = [];
    const rtA = new SheetLensRuntime({
      sessionDir: ws1.sessionDir,
      workbookPath: ws1.cleanWorkbookPath,
      mode: "interactive",
      model: analystA.model,
      streamFn: analystA.streamFn,
      reportModel: designerA.model,
      reportStreamFn: designerA.streamFn,
      clarificationHandler: clarifierA,
      supervisorOptions: { pythonPath: seamPythonPath() },
      onRuntimeEvent: (ev) => {
        eventsA.push(ev);
      },
    });
    cleanups.push(() => rtA.close());

    const resA = await rtA.run("按我指定的结构生成报告");
    expect(clarifierCallsA).toBe(0);
    const badToolRes = resA.messages.find((m) => m.role === "toolResult" && m.toolCallId === "a_gen_bad");
    expect(JSON.stringify(badToolRes)).toContain(ERROR_CODES.UNKNOWN_QUERY_ID);
    expect(
      eventsA.some((e) => e.type === "report_stage" && e.stage === "outline" && e.status === "skipped"),
    ).toBe(true);
    expect(rtA.ledger.deliverables).toHaveLength(1);

    // Case B: activeRecipe.reportDesignPlan skips Outline-First and injects recipe design tokens into VerifiedDataBundle
    let clarifierCallsB = 0;
    const clarifierB = new CallbackClarificationHandler(async () => {
      clarifierCallsB += 1;
      return { selectedOptionId: "confirm_outline" };
    });

    const recipePlan: ReportDesignPlan = {
      palette: "RECIPE_CUSTOM_PALETTE_EMERALD_#0F766E",
      typography: "Editorial Serif + tabular-nums",
      layout_rhythm: "2-column board grid",
      chart_grammar: "Zero-baseline emerald bars",
      tone_and_style: "Monthly Finance Recipe Standard",
    };

    const analystB = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "b_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "b_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT Region, Amount FROM sales" }, { id: "b_q" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            GENERATE_REPORT_TOOL_NAME,
            { title: "月度复跑报告", query_ids: ["q_01"] },
            { id: "b_gen_ok" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done B.", { stopReason: "stop" }),
    ]);

    const designerB = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("write_report_html", { html: buildCleanWorkbookReportHtml() }, { id: "db_w" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("verify_report_html", {}, { id: "db_v" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("OK B.", { stopReason: "stop" }),
    ]);

    const capturedBundleTexts: string[] = [];
    const eventsB: SheetLensRuntimeEvent[] = [];
    const rtB = new SheetLensRuntime({
      sessionDir: ws2.sessionDir,
      workbookPath: ws2.cleanWorkbookPath,
      mode: "interactive",
      model: analystB.model,
      streamFn: analystB.streamFn,
      reportModel: designerB.model,
      reportStreamFn: (model, context, options) => {
        capturedBundleTexts.push(JSON.stringify(context.messages));
        return designerB.streamFn(model, context, options);
      },
      activeRecipe: {
        name: "monthly-finance-recipe",
        reportDesignPlan: recipePlan,
      },
      clarificationHandler: clarifierB,
      supervisorOptions: { pythonPath: seamPythonPath() },
      onRuntimeEvent: (ev) => {
        eventsB.push(ev);
      },
    });
    cleanups.push(() => rtB.close());

    await rtB.run("用本月数据复跑报告");
    expect(clarifierCallsB).toBe(0);
    expect(
      eventsB.some(
        (e) =>
          e.type === "report_stage" &&
          e.stage === "outline" &&
          e.status === "skipped" &&
          (e.detail ?? "").includes("monthly-finance-recipe"),
      ),
    ).toBe(true);
    expect(capturedBundleTexts[0]).toContain("RECIPE_CUSTOM_PALETTE_EMERALD_#0F766E");

    // Case C: eval mode keeps generate_report disabled by default
    const evalStream = createScriptedStream([fauxAssistantMessage("Eval done.")]);
    const evalRt = new SheetLensRuntime({
      sessionDir: ws1.sessionDir,
      workbookPath: ws1.cleanWorkbookPath,
      mode: "eval",
      model: evalStream.model,
      streamFn: evalStream.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
      supervisorOptions: { pythonPath: seamPythonPath() },
    });
    cleanups.push(() => evalRt.close());
    expect(evalRt.agent.state.tools.some((t) => t.name === GENERATE_REPORT_TOOL_NAME)).toBe(false);
    expect(evalRt.agent.state.tools.some((t) => t.name === "export_deliverable")).toBe(true);
  });

  it("supports pluggable reportHtmlVerifier repair loop (write -> verify FAIL -> read -> patch -> verify PASS) and Outline-First cancellation", async () => {
    const ws = createTempWorkspace("sheetlens-rd-repair-");
    cleanups.push(() => ws.cleanup());

    // Part 1: Repair loop with custom pluggable verifier (seam for Ticket 06)
    let verifierCalls = 0;
    const customVerifier = async (input: { html: string; bundle: any; ledger: any }) => {
      verifierCalls += 1;
      const baseline = verifyReportHtmlBaseline(input);
      if (!input.html.includes("CUSTOM_GATE_STAMP_OK")) {
        return {
          ...baseline,
          passed: false,
          status: "FAIL" as const,
          issues: [
            ...baseline.issues,
            {
              code: "CUSTOM_SCALE_CHECK",
              severity: "error" as const,
              message: "Missing CUSTOM_GATE_STAMP_OK token",
            },
          ],
        };
      }
      return baseline;
    };

    const initialHtml = buildCleanWorkbookReportHtml();
    const analyst1 = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "r_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "r_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT Region, Amount FROM sales" }, { id: "r_q" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            GENERATE_REPORT_TOOL_NAME,
            {
              title: "自定义校验修复测试",
              query_ids: ["q_01"],
              outline_confirmed: true,
              output_name: "../../safe_report.html",
            },
            { id: "r_gen" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Repaired and verified.", { stopReason: "stop" }),
    ]);

    const designer1 = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("write_report_html", { html: initialHtml }, { id: "dr_w" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("verify_report_html", {}, { id: "dr_v1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("read_report_html", { start_line: 1, end_line: 40 }, { id: "dr_r" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "patch_report_html",
            {
              target: "<p>引用查询句柄：q_01。</p>",
              replacement: "<p>引用查询句柄：q_01。CUSTOM_GATE_STAMP_OK</p>",
            },
            { id: "dr_p" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("verify_report_html", {}, { id: "dr_v2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("All checks passed.", { stopReason: "stop" }),
    ]);

    const rt1 = new SheetLensRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      mode: "interactive",
      model: analyst1.model,
      streamFn: analyst1.streamFn,
      reportModel: designer1.model,
      reportStreamFn: designer1.streamFn,
      reportHtmlVerifier: customVerifier,
      clarificationHandler: new CallbackClarificationHandler(async () => ({ selectedOptionId: "confirm_outline" })),
      supervisorOptions: { pythonPath: seamPythonPath() },
    });
    cleanups.push(() => rt1.close());

    await rt1.run("生成并校验报告");
    expect(verifierCalls).toBe(2);
    expect(rt1.ledger.deliverables).toHaveLength(1);
    const confinedPath = rt1.ledger.deliverables[0].artifact_path;
    expect(confinedPath).toBe(path.resolve(ws.sessionDir, "deliverables", "safe_report.html"));
    expect(fs.readFileSync(confinedPath, "utf8")).toContain("CUSTOM_GATE_STAMP_OK");

    // Part 2: User cancels during Outline-First -> Report Designer never invoked and no deliverable added
    const wsCancel = createTempWorkspace("sheetlens-rd-cancel-");
    cleanups.push(() => wsCancel.cleanup());
    let designerInvoked = false;

    const analyst2 = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "c_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "c_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT Region, Amount FROM sales" }, { id: "c_q" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall(GENERATE_REPORT_TOOL_NAME, { title: "Cancelled Report", query_ids: ["q_01"] }, { id: "c_gen" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("好的，已取消生成报告。", { stopReason: "stop" }),
    ]);

    const designerUnused = createScriptedStream([fauxAssistantMessage("Should not run.")]);
    const rt2 = new SheetLensRuntime({
      sessionDir: wsCancel.sessionDir,
      workbookPath: wsCancel.cleanWorkbookPath,
      mode: "interactive",
      model: analyst2.model,
      streamFn: analyst2.streamFn,
      reportModel: designerUnused.model,
      reportStreamFn: (m, c, o) => {
        designerInvoked = true;
        return designerUnused.streamFn(m, c, o);
      },
      clarificationHandler: new CallbackClarificationHandler(async () => ({ selectedOptionId: "cancel_report" })),
      supervisorOptions: { pythonPath: seamPythonPath() },
    });
    cleanups.push(() => rt2.close());

    await rt2.run("生成一份报告");
    expect(designerInvoked).toBe(false);
    expect(rt2.ledger.deliverables).toHaveLength(0);
  });
});
