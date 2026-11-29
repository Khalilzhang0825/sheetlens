import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ERROR_CODES } from "../../src/contracts.js";
import { EvalAutoClarificationHandler } from "../../src/runtime/clarification.js";
import { SheetLensRuntime } from "../../src/runtime/sheetlens-runtime.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";

function sha256(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function makeTempSessionDir(prefix = "sheetlens-e2e-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyReadOnlySource(srcPath: string, destDir: string): string {
  const dest = path.join(destDir, path.basename(srcPath));
  fs.copyFileSync(srcPath, dest);
  return dest;
}

describe("Full 7-Primitive E2E Seam 1 (100% real Ticket 01-08 Python Engine + DuckDB + Pi 1.7.0)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("executes all 7 primitives over 01_finance_pnl_q3.xlsx with real DuckDB, --verify Critic, unknown-query_id guard, clean_csv, and handle-bound html_report", async () => {
    const sessionDir = makeTempSessionDir();
    cleanups.push(() => fs.rmSync(sessionDir, { recursive: true, force: true }));

    const workbookPath = copyReadOnlySource(
      path.resolve("eval/synthetic/workbooks/01_finance_pnl_q3.xlsx"),
      sessionDir,
    );
    const sourceHashBefore = sha256(workbookPath);

    const analyst = createScriptedStream([
      // 1. inspect_workbook
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "e2e_1_insp" })], {
        stopReason: "toolUse",
      }),
      // 2. search_workbook
      fauxAssistantMessage(
        [fauxToolCall("search_workbook", { query: "华南" }, { id: "e2e_2_search" })],
        { stopReason: "toolUse" },
      ),
      // 3. peek_region
      fauxAssistantMessage(
        [fauxToolCall("peek_region", { sheet: "利润表", range: "A4:H16" }, { id: "e2e_3_peek" })],
        { stopReason: "toolUse" },
      ),
      // 4. normalize_region (hits G2_SUMMARY_RECONCILIATION SOFT_BLOCK on 华南小计 120 delta)
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { sheet: "利润表", region_id: "利润表!R1", table_name: "pnl_q3" },
            { id: "e2e_4_norm_soft" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // 5. request_clarification (logged in eval_auto mode after exploring)
      fauxAssistantMessage(
        [
          fauxToolCall(
            "request_clarification",
            {
              ambiguity_type: "reconciliation_mismatch",
              summary_with_findings: "华南小计 recorded=6820 vs detail sum=6700 (delta=120); row 8 is hidden.",
              options: [
                { id: "use_detail", label: "Use detail rows (6700)", impact: "Excludes 120 subtotal discrepancy & hidden row 8" },
                { id: "keep_subtotal", label: "Use source subtotal", impact: "Includes unallocated 120" },
              ],
              default_option_id: "use_detail",
            },
            { id: "e2e_5_clarify" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // 6. normalize_region with explicit Gate Override -> status="overridden"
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
                  reason: "Confirmed 120 delta is unallocated subtotal adjustment; analyzing detail rows",
                },
              ],
            },
            { id: "e2e_6_norm_override" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // 7. query_canonical (q_01 aggregation + q_02 CTE query)
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT 事业部 AS division, SUM(经营指标_万元_营业收入) AS revenue FROM pnl_q3 GROUP BY 事业部 ORDER BY revenue DESC",
            },
            { id: "e2e_7_q1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "WITH totals AS (SELECT SUM(经营指标_万元_营业收入) AS total_rev, SUM(经营指标_万元_营业利润) AS total_profit FROM pnl_q3) SELECT * FROM totals",
            },
            { id: "e2e_8_q2_cte" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // 8. Attempt html_report with unknown q_99 -> MUST BE BLOCKED by beforeToolCall!
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            {
              format: "html_report",
              report_spec: {
                title: "Bad Spec",
                executive_summary_template: "Bad={{q_99[0].revenue}}",
                kpi_cards: [{ label: "Bad", query_id: "q_99", column: "revenue" }],
                sections: [],
              },
            },
            { id: "e2e_9_bad_html" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // 9. Valid clean_csv + handle-bound html_report
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            { format: "clean_csv", output_name: "pnl_q3_clean.csv", table_ids: ["pnl_q3"] },
            { id: "e2e_10_csv" },
          ),
          fauxToolCall(
            "export_deliverable",
            {
              format: "html_report",
              output_name: "pnl_q3_evidence.html",
              table_ids: ["pnl_q3"],
              report_spec: {
                title: "Q3 P&L Evidence Report",
                subtitle: "Verified Canonical Analysis",
                executive_summary_template:
                  "Total Q3 revenue is {{q_02[0].total_rev}}万元; top division is {{q_01[0].division}} ({{q_01[0].revenue}}万元).",
                kpi_cards: [
                  { label: "Total Revenue (万元)", query_id: "q_02", row: 0, column: "total_rev" },
                  { label: "Total Profit (万元)", query_id: "q_02", row: 0, column: "total_profit" },
                ],
                sections: [
                  {
                    heading: "Division Breakdown",
                    body_template: "Top division {{q_01[0].division}} leads Q3 revenue.",
                    tables: [{ title: "Revenue by Division", query_id: "q_01" }],
                    charts: [
                      {
                        type: "bar",
                        title: "Revenue by Division",
                        query_id: "q_01",
                        x_col: "division",
                        y_col: "revenue",
                      },
                    ],
                  },
                ],
              },
            },
            { id: "e2e_11_html" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Q3 P&L analysis complete [q_01] [q_02]."),
    ]);

    const critic = createScriptedStream([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            { sql: "SELECT SUM(经营指标_万元_营业收入) AS rev FROM pnl_q3" },
            { id: "critic_q" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
    ]);

    const rt = new SheetLensRuntime({
      sessionDir,
      workbookPath,
      model: analyst.model,
      streamFn: analyst.streamFn,
      criticModel: critic.model,
      criticStreamFn: critic.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
      verify: true,
    });
    cleanups.push(() => rt.close());

    const result = await rt.run("Investigate Q3 P&L and export deliverables");

    // Source file untouched
    expect(sha256(workbookPath)).toBe(sourceHashBefore);

    // Unknown query_id rejected by beforeToolCall
    const badHtmlMsg = result.messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "e2e_9_bad_html",
    );
    expect(badHtmlMsg?.role).toBe("toolResult");
    if (badHtmlMsg?.role === "toolResult") {
      expect(badHtmlMsg.isError).toBe(true);
      expect(JSON.stringify(badHtmlMsg.content)).toContain(ERROR_CODES.UNKNOWN_QUERY_ID);
    }

    // Mechanical Audit Trailer & Critic
    expect(result.auditTrailer.unverified_by_sql).toBe(false);
    expect(result.auditTrailer.referenced_table_ids).toEqual(["pnl_q3"]);
    expect(result.auditTrailer.gate_overrides).toHaveLength(1);
    expect(result.auditTrailer.reconciliation_mismatches.length).toBeGreaterThan(0);
    expect(result.auditTrailer.ambiguity_points).toHaveLength(1);
    expect(result.auditTrailer.critic_verdicts.map((v) => v.status)).toEqual(["PASS"]);
    expect(result.auditTrailer.deliverables).toHaveLength(2);

    // Real clean_csv on disk (no __src_* columns)
    const csvDeliv = result.auditTrailer.deliverables.find((d) => d.format === "clean_csv")!;
    const csvContent = fs.readFileSync(csvDeliv.artifact_path, "utf8");
    expect(csvContent).not.toContain("__src_sheet");
    expect(csvContent).not.toContain("__src_row");

    // Real offline handle-bound HTML Evidence Report on disk
    const htmlDeliv = result.auditTrailer.deliverables.find((d) => d.format === "html_report")!;
    const htmlContent = fs.readFileSync(htmlDeliv.artifact_path, "utf8");
    expect(htmlContent).toContain("Q3 P&amp;L Evidence Report");
    expect(htmlContent).toContain("sl-prov-badge");
    expect(htmlContent).toContain("data-query-id=\"q_01\"");
    expect(htmlContent).toContain("data-query-id=\"q_02\"");
    expect(htmlContent).toContain("data-y-min=\"0\"");
    expect(htmlContent).toContain("Confirmed 120 delta is unallocated subtotal adjustment");
    expect(htmlContent).not.toMatch(/https?:\/\//i);
  });

  it("produces unverified_by_sql=true and touched_region_hazards for localized formula-error answer without SQL", async () => {
    const sessionDir = makeTempSessionDir();
    cleanups.push(() => fs.rmSync(sessionDir, { recursive: true, force: true }));

    const workbookPath = path.resolve("eval/synthetic/workbooks/05_monthly_rollup_with_filters.xlsx");

    const analyst = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "loc_insp" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [fauxToolCall("peek_region", { sheet: "区域增长率", range: "A3:E10" }, { id: "loc_peek" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        "Sheet 区域增长率 contains 4 formula errors (#DIV/0!, #VALUE!, #REF!, #N/A) and 1 uncached formula.",
      ),
    ]);

    const rt = new SheetLensRuntime({
      sessionDir,
      workbookPath,
      model: analyst.model,
      streamFn: analyst.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => rt.close());

    const result = await rt.run("Check why 区域增长率 has errors");
    expect(result.auditTrailer.unverified_by_sql).toBe(true);
    expect(result.auditTrailer.queries).toEqual([]);
    expect(result.auditTrailer.touched_region_hazards.length).toBeGreaterThanOrEqual(2);
    expect(
      result.auditTrailer.touched_region_hazards.some(
        (h) => h.sheet === "区域增长率" && h.formula_errors === 4 && h.uncached_formulas === 1,
      ),
    ).toBe(true);
    expect(result.outputText).toContain('"unverified_by_sql": true');
  });

  it("survives mid-session worker SIGKILL, re-attaches session.duckdb, and reuses prior tables + query_ids for html_report", async () => {
    const sessionDir = makeTempSessionDir();
    cleanups.push(() => fs.rmSync(sessionDir, { recursive: true, force: true }));

    const workbookPath = path.resolve("eval/synthetic/workbooks/05_monthly_rollup_with_filters.xlsx");
    let rt!: SheetLensRuntime;
    let pidBeforeCrash: number | undefined;
    let callIdx = 0;

    const base = createScriptedStream([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { sheet: "月度趋势", region_id: "月度趋势!R1", table_name: "monthly_trend" },
            { id: "crash_norm" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            { sql: "SELECT COUNT(*) AS months, SUM(销售额_万元) AS total_sales FROM monthly_trend" },
            { id: "crash_q1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // SIGKILL fires right before this Turn 3 executes!
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            { sql: "SELECT 月份 AS month, 销售额_万元 AS sales FROM monthly_trend ORDER BY 月份" },
            { id: "crash_q2" },
          ),
          fauxToolCall(
            "export_deliverable",
            {
              format: "html_report",
              output_name: "post_crash_report.html",
              table_ids: ["monthly_trend"],
              report_spec: {
                title: "Post-Crash Reattached Report",
                executive_summary_template:
                  "Total across {{q_01[0].months}} months is {{q_01[0].total_sales}}万元; first month is {{q_02[0].month}}.",
                kpi_cards: [{ label: "Total Sales", query_id: "q_01", row: 0, column: "total_sales" }],
                sections: [
                  {
                    heading: "Monthly Series",
                    body_template: "Series verified after worker respawn.",
                    tables: [{ title: "Monthly Trend", query_id: "q_02" }],
                    charts: [
                      {
                        type: "line",
                        title: "Monthly Sales",
                        query_id: "q_02",
                        x_col: "month",
                        y_col: "sales",
                        incomplete_last_period: true,
                      },
                    ],
                  },
                ],
              },
            },
            { id: "crash_html" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Recovered across crash and exported report [q_01] [q_02]."),
    ]);

    const crashStreamFn: StreamFn = (model, context, options) => {
      callIdx += 1;
      if (callIdx === 3) {
        pidBeforeCrash = rt.supervisor.pid;
        expect(pidBeforeCrash).toBeDefined();
        process.kill(pidBeforeCrash!, "SIGKILL");
      }
      return base.streamFn(model, context, options);
    };

    rt = new SheetLensRuntime({
      sessionDir,
      workbookPath,
      model: base.model,
      streamFn: crashStreamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => rt.close());

    const result = await rt.run("Analyze monthly trend and export report");
    const pingAfter = await rt.supervisor.ping();
    expect(pingAfter.status).toBe("ok");
    expect(pingAfter.data.worker_pid).not.toBe(pidBeforeCrash);
    expect(pingAfter.data.duckdb.reattached).toBe(true);
    expect(pingAfter.data.duckdb.canonical_table_count).toBe(1);
    expect(pingAfter.data.duckdb.cached_query_count).toBe(2);

    expect(result.auditTrailer.deliverables).toHaveLength(1);
    const htmlPath = result.auditTrailer.deliverables[0].artifact_path;
    const htmlText = fs.readFileSync(htmlPath, "utf8");
    expect(htmlText).toContain("Post-Crash Reattached Report");
    expect(htmlText).toContain("data-query-id=\"q_01\"");
    expect(htmlText).toContain("data-query-id=\"q_02\"");
    expect(htmlText).toContain("data-incomplete-segment=\"true\"");
  });

  it("exports safe annotated_copy (normal + chart-bearing fallback) and supports .csv workbooks without mutating sources", async () => {
    // 1. Chart-bearing 09_chart_embedded_product_report.xlsx -> safe degraded fallback
    const dirChart = makeTempSessionDir("sheetlens-chart-");
    cleanups.push(() => fs.rmSync(dirChart, { recursive: true, force: true }));
    const chartWb = copyReadOnlySource(
      path.resolve("eval/synthetic/workbooks/09_chart_embedded_product_report.xlsx"),
      dirChart,
    );
    const chartHashBefore = sha256(chartWb);

    const chartAnalyst = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "ch_insp" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            {
              sheet: "产品销售",
              region_id: "产品销售!R1",
              table_name: "prod_sales",
              override_gates: [
                {
                  gate_id: "G2_SUMMARY_RECONCILIATION",
                  reason: "Confirmed 5 delta in total row",
                },
              ],
            },
            { id: "ch_norm" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            { sql: "SELECT 产品线, 合计 FROM prod_sales ORDER BY 合计 DESC" },
            { id: "ch_q1" },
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
              output_name: "prod_annotated.xlsx",
              table_ids: ["prod_sales"],
              annotations: [
                { sheet: "产品销售", cell: "C10", message: "Total mismatch delta=5", severity: "warn" },
              ],
            },
            { id: "ch_ann" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Exported safe fallback annotated copy [q_01]."),
    ]);

    const rtChart = new SheetLensRuntime({
      sessionDir: dirChart,
      workbookPath: chartWb,
      model: chartAnalyst.model,
      streamFn: chartAnalyst.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => rtChart.close());

    const chartRes = await rtChart.run("Export annotated copy");
    expect(sha256(chartWb)).toBe(chartHashBefore);
    const annDeliv = chartRes.auditTrailer.deliverables[0];
    expect(annDeliv.format).toBe("annotated_copy");
    expect(annDeliv.source_unmodified).toBe(true);
    expect(annDeliv.degraded_reason).toBeTruthy();
    expect(annDeliv.degraded_reason!.toLowerCase()).toContain("chart");
    expect(fs.existsSync(annDeliv.artifact_path)).toBe(true);

    // 2. Normal clean .xlsx (with formula) + .csv workbook E2E
    const dirCsv = makeTempSessionDir("sheetlens-csv-");
    cleanups.push(() => fs.rmSync(dirCsv, { recursive: true, force: true }));
    const csvPath = path.join(dirCsv, "stores_utf8.csv");
    const repoRoot = process.cwd();
    const pyBin = path.join(repoRoot, ".venv", "bin", "python");
    const pyPath = [path.join(repoRoot, "python"), path.join(repoRoot, "tests", "python")].join(path.delimiter);
    execFileSync(
      pyBin,
      ["-c", `from pathlib import Path; import fixture_builder as fb; fb.write_csv(Path(${JSON.stringify(csvPath)}), "utf-8-sig")`],
      { cwd: repoRoot, env: { ...process.env, PYTHONPATH: pyPath } },
    );
    const csvHashBefore = sha256(csvPath);

    const csvAnalyst = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "csv_insp" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            {
              sheet: "stores_utf8",
              region_id: "stores_utf8!R1",
              table_name: "stores",
              unit_map: { 收入: "元" },
              override_gates: [
                {
                  gate_id: "G2_SUMMARY_RECONCILIATION",
                  reason: "Source total row omitted 长编号店 15.2万; proceed with normalized detail rows",
                },
              ],
            },
            { id: "csv_norm" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            { sql: "SELECT 门店编码, 门店, 收入 FROM stores ORDER BY 收入 DESC" },
            { id: "csv_q1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            { format: "clean_csv", output_name: "stores_clean.csv", table_ids: ["stores"] },
            { id: "csv_exp" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("CSV stores analyzed [q_01]."),
    ]);

    const rtCsv = new SheetLensRuntime({
      sessionDir: dirCsv,
      workbookPath: csvPath,
      model: csvAnalyst.model,
      streamFn: csvAnalyst.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => rtCsv.close());

    const csvRes = await rtCsv.run("Analyze stores CSV");
    expect(sha256(csvPath)).toBe(csvHashBefore);
    expect(csvRes.auditTrailer.unverified_by_sql).toBe(false);
    expect(csvRes.auditTrailer.referenced_table_ids).toEqual(["stores"]);
    expect(fs.existsSync(csvRes.auditTrailer.deliverables[0].artifact_path)).toBe(true);

    // 3. Normal non-chart .xlsx annotated_copy (05_monthly_rollup_with_filters.xlsx -> degraded_reason=null)
    const dirNormalAnn = makeTempSessionDir("sheetlens-ann-normal-");
    cleanups.push(() => fs.rmSync(dirNormalAnn, { recursive: true, force: true }));
    const normalWb = copyReadOnlySource(
      path.resolve("eval/synthetic/workbooks/05_monthly_rollup_with_filters.xlsx"),
      dirNormalAnn,
    );
    const normalHashBefore = sha256(normalWb);

    const normalAnalyst = createScriptedStream([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { sheet: "月度趋势", region_id: "月度趋势!R1", table_name: "monthly_trend" },
            { id: "n_norm" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            { sql: "SELECT 月份, 销售额_万元 FROM monthly_trend" },
            { id: "n_q1" },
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
              output_name: "monthly_annotated.xlsx",
              table_ids: ["monthly_trend"],
              annotations: [
                { sheet: "区域增长率", cell: "D5", message: "Division by zero hazard", severity: "warn" },
              ],
            },
            { id: "n_ann" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Exported normal annotated copy [q_01]."),
    ]);

    const rtNormal = new SheetLensRuntime({
      sessionDir: dirNormalAnn,
      workbookPath: normalWb,
      model: normalAnalyst.model,
      streamFn: normalAnalyst.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => rtNormal.close());

    const normalRes = await rtNormal.run("Export normal annotated copy");
    expect(sha256(normalWb)).toBe(normalHashBefore);
    const normalAnnDeliv = normalRes.auditTrailer.deliverables[0];
    expect(normalAnnDeliv.format).toBe("annotated_copy");
    expect(normalAnnDeliv.source_unmodified).toBe(true);
    expect(normalAnnDeliv.degraded_reason).toBeNull();
    expect(normalAnnDeliv.annotations_applied).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(normalAnnDeliv.artifact_path)).toBe(true);
  });
});
