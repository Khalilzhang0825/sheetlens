import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { parseCliArgs } from "../../src/cli/args.js";
import { runCli } from "../../src/cli/runner.js";
import { EvalAutoClarificationHandler } from "../../src/runtime/clarification.js";
import {
  detectRecipeSchemaDrift,
  loadTableRecipeFromFile,
  saveTableRecipeToFile,
  type TableRecipe,
} from "../../src/runtime/recipe.js";
import type { ReportDesignPlan } from "../../src/runtime/report-bundle.js";
import { SheetLensRuntime } from "../../src/runtime/sheetlens-runtime.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function buildXlsx(targetPath: string, sheets: Record<string, unknown[][]>): void {
  const repoRoot = process.cwd();
  const pyBin = path.join(repoRoot, ".venv", "bin", "python");
  const script = `
import json, openpyxl, sys
target = sys.argv[1]
spec = json.loads(sys.argv[2])
wb = openpyxl.Workbook()
first = True
for name, rows in spec.items():
    ws = wb.active if first else wb.create_sheet(name)
    ws.title = name
    first = False
    for row in rows:
        ws.append(row)
wb.save(target)
`;
  execFileSync(pyBin, ["-c", script, targetPath, JSON.stringify(sheets)], { cwd: repoRoot });
}

describe("Ticket 04: Table Recipe export/replay, schema-drift detection, Workbook Diff & Multi-Workbook CLI", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("exports portable TableRecipe and detects added, removed, renamed columns and missing sheets deterministically", () => {
    const recipePlan: ReportDesignPlan = {
      palette: "Warm Paper #FAF9F6 + Deep Slate #1E293B + Teal #0D9488",
      typography: "Noto Sans SC + Inter tabular-nums",
      layout_rhythm: "Executive Brief 3-col KPI band + split detail",
      chart_grammar: "Horizontal ranked bar + variance waterfall",
      tone_and_style: "Board-level concise financial audit",
    };

    const sampleRecipe: TableRecipe = {
      version: "1",
      name: "monthly_sales_close",
      created_at: "2026-12-01T00:00:00.000Z",
      source_schemas: [
        {
          workbook_id: "wb_01",
          filename: "jan_sales.xlsx",
          format: "xlsx",
          sheet_names: ["Sales", "Rates"],
          sheets: [
            { sheet: "Sales", columns: ["region", "sku", "sales_amt", "legacy_code"] },
            { sheet: "Rates", columns: ["sku", "margin_pct"] },
          ],
        },
      ],
      confirmed_calibers: [
        {
          ambiguity_type: "metric_caliber",
          summary_with_findings: "Net vs Gross revenue",
          selected_option_id: "net",
          selected_label: "Use Net Revenue",
          assumed: false,
        },
      ],
      structural_overrides: [
        {
          workbook_id: "wb_01",
          table_name: "jan_sales",
          sheet: "Sales",
          header_rows: [2],
          unit_map: { sales_amt: "RMB" },
          exclude_rows: [1],
          include_hidden_rows: false,
          summary_row_strategy: "auto",
        },
      ],
      column_mappings: [
        {
          workbook_id: "wb_01",
          table_name: "jan_sales",
          sheet: "Sales",
          columns: [
            { canonical_name: "region", source_column: "A", inferred_type: "string" },
            { canonical_name: "sku", source_column: "B", inferred_type: "id_code" },
            { canonical_name: "sales_amt", source_column: "C", inferred_type: "float", declared_unit: "RMB" },
          ],
        },
      ],
      gate_policies: [
        {
          table_id: "jan_sales",
          gate_id: "G2_SUMMARY_RECONCILIATION",
          action: "override",
          reason: "Confirmed summary rounding variance of 0.01",
        },
      ],
      playbooks: ["multi-table-consolidate", "reconciliation-check"],
      reportDesignPlan: recipePlan,
    };

    // 1. Exact schema match -> no drift
    const noDrift = detectRecipeSchemaDrift(sampleRecipe, [
      {
        workbook_id: "wb_01",
        filename: "feb_sales.xlsx",
        sheet_names: ["Sales", "Rates"],
        sheets: [
          { sheet: "Sales", columns: ["region", "sku", "sales_amt", "legacy_code"] },
          { sheet: "Rates", columns: ["sku", "margin_pct"] },
        ],
      },
    ]);
    expect(noDrift.has_drift).toBe(false);
    expect(noDrift.severity).toBe("none");
    expect(noDrift.items).toEqual([]);

    // 2. Added column + suspected rename -> warn
    const warnDrift = detectRecipeSchemaDrift(sampleRecipe, [
      {
        workbook_id: "wb_01",
        filename: "feb_sales.xlsx",
        sheet_names: ["Sales", "Rates"],
        sheets: [
          { sheet: "Sales", columns: ["region", "sku", "sales_amount", "legacy_code", "channel"] },
          { sheet: "Rates", columns: ["sku", "margin_pct"] },
        ],
      },
    ]);
    expect(warnDrift.has_drift).toBe(true);
    expect(warnDrift.severity).toBe("warn");
    expect(warnDrift.suspected_renamed_columns).toEqual([
      expect.objectContaining({
        workbook_id: "wb_01",
        sheet: "Sales",
        from: "sales_amt",
        to: "sales_amount",
      }),
    ]);
    expect(warnDrift.added_columns).toEqual([
      { workbook_id: "wb_01", sheet: "Sales", column: "channel" },
    ]);
    expect(warnDrift.removed_columns).toEqual([]);

    // 3. Missing sheet + truly removed column -> breaking
    const breakingDrift = detectRecipeSchemaDrift(sampleRecipe, [
      {
        workbook_id: "wb_01",
        filename: "mar_sales.xlsx",
        sheet_names: ["Sales"],
        sheets: [{ sheet: "Sales", columns: ["region", "sku", "sales_amt"] }],
      },
    ]);
    expect(breakingDrift.has_drift).toBe(true);
    expect(breakingDrift.severity).toBe("breaking");
    expect(breakingDrift.missing_sheets).toEqual([{ workbook_id: "wb_01", sheet: "Rates" }]);
    expect(breakingDrift.removed_columns).toEqual([
      { workbook_id: "wb_01", sheet: "Sales", column: "legacy_code" },
    ]);

    // 4. File round-trip
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-recipe-io-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const recipePath = path.join(tmpDir, "monthly.recipe.json");
    saveTableRecipeToFile(sampleRecipe, recipePath);
    const reloaded = loadTableRecipeFromFile(recipePath);
    expect(reloaded).toEqual(sampleRecipe);
  });

  it("exports TableRecipe from a live SheetLensRuntime session and replays it against a drifted periodic workbook", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-recipe-rt-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const janPath = path.join(tmpDir, "jan_sales.xlsx");
    buildXlsx(janPath, {
      Sales: [
        ["Jan 2026 Regional Report"],
        ["region", "sku", "sales_amt", "legacy_code"],
        ["North", "SKU-1", 1000, "L1"],
        ["South", "SKU-2", 2000, "L2"],
      ],
    });
    const janShaBefore = sha256File(janPath);

    const febPath = path.join(tmpDir, "feb_sales.xlsx");
    buildXlsx(febPath, {
      Sales: [
        ["Feb 2026 Regional Report"],
        ["region", "sku", "sales_amount", "channel"],
        ["North", "SKU-1", 1200, "Online"],
        ["South", "SKU-2", 2300, "Retail"],
      ],
    });
    const febShaBefore = sha256File(febPath);

    const recipePlan: ReportDesignPlan = {
      palette: "Slate #0F172A + Emerald #059669",
      typography: "Inter + Noto Sans SC",
      layout_rhythm: "2-col summary",
      chart_grammar: "Grouped bar",
      tone_and_style: "Direct executive brief",
    };

    // Session 1: inspect, normalize with structural overrides, clarify caliber, preload playbook, then exportRecipe()
    const stream1 = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "s1_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            {
              sheet: "Sales",
              data_range: "A2:D4",
              table_name: "monthly_sales",
              header_rows: [2],
              unit_map: { sales_amt: "RMB" },
              exclude_rows: [1],
              include_hidden_rows: false,
              summary_row_strategy: "auto",
            },
            { id: "s1_norm" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "request_clarification",
            {
              ambiguity_type: "metric_caliber",
              summary_with_findings: "Choose revenue caliber",
              options: [
                { id: "gross", label: "Gross sales", impact: "Full amount" },
                { id: "net", label: "Net sales", impact: "Excludes tax" },
              ],
              default_option_id: "net",
            },
            { id: "s1_clar" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Jan normalized and confirmed.")]),
    ]);

    const rt1 = new SheetLensRuntime({
      sessionDir: path.join(tmpDir, "sess1"),
      workbookPath: janPath,
      mode: "eval",
      model: stream1.model,
      streamFn: stream1.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
      preloadPlaybooks: ["reconciliation-check"],
    });
    cleanups.push(() => rt1.close());

    await rt1.run("Normalize January sales and confirm revenue caliber.");

    const exported = rt1.exportRecipe({
      name: "monthly_sales_recipe",
      reportDesignPlan: recipePlan,
    });
    expect(exported.version).toBe("1");
    expect(exported.name).toBe("monthly_sales_recipe");
    expect(exported.playbooks).toContain("reconciliation-check");
    expect(exported.reportDesignPlan).toEqual(recipePlan);
    expect(exported.confirmed_calibers).toHaveLength(1);
    expect(exported.confirmed_calibers[0].selected_option_id).toBe("net");
    expect(exported.structural_overrides).toHaveLength(1);
    expect(exported.structural_overrides[0]).toMatchObject({
      workbook_id: "wb_01",
      table_name: "monthly_sales",
      sheet: "Sales",
      header_rows: [2],
      unit_map: { sales_amt: "RMB" },
      exclude_rows: [1],
      include_hidden_rows: false,
      summary_row_strategy: "auto",
    });
    expect(exported.source_schemas[0].sheets[0].columns).toEqual([
      "region",
      "sku",
      "sales_amt",
      "legacy_code",
    ]);

    // Session 2: replay exported recipe against Feb workbook (which renamed sales_amt -> sales_amount,
    // removed legacy_code, and added channel!)
    let capturedPromptMessages: string[] = [];
    const stream2 = createScriptedStream([
      fauxAssistantMessage([fauxText("Reviewed recipe & schema drift.")]),
    ]);
    const wrappedStream2: typeof stream2.streamFn = (model, context, options) => {
      capturedPromptMessages = context.messages.map((m) =>
        typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((c) => ("text" in c ? c.text : "")).join("\n")
            : "",
      );
      return stream2.streamFn(model, context, options);
    };

    const rt2 = new SheetLensRuntime({
      sessionDir: path.join(tmpDir, "sess2"),
      workbookPath: febPath,
      mode: "eval",
      model: stream2.model,
      streamFn: wrappedStream2,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => rt2.close());

    const applied = await rt2.applyRecipe(exported);
    // ActiveRecipe hook set cleanly for Ticket 05 Outline-First skip
    expect(rt2.getActiveRecipe()?.name).toBe("monthly_sales_recipe");
    expect(rt2.getActiveRecipe()?.reportDesignPlan).toEqual(recipePlan);
    // Schema drift detected upfront from live Feb workbook!
    expect(applied.driftReport.has_drift).toBe(true);
    expect(applied.driftReport.severity).toBe("breaking");
    expect(applied.driftReport.suspected_renamed_columns).toEqual([
      expect.objectContaining({ sheet: "Sales", from: "sales_amt", to: "sales_amount" }),
    ]);
    expect(applied.driftReport.removed_columns).toEqual([
      { workbook_id: "wb_01", sheet: "Sales", column: "legacy_code" },
    ]);
    expect(applied.driftReport.added_columns).toEqual([
      { workbook_id: "wb_01", sheet: "Sales", column: "channel" },
    ]);

    await rt2.run("Run February monthly sales close using recipe.");

    // Playbook from recipe preloaded and recipe + drift injected into agent context
    expect(rt2.getLoadedPlaybooks()).toContain("reconciliation-check");
    const joinedContext = capturedPromptMessages.join("\n");
    expect(joinedContext).toContain("monthly_sales_recipe");
    expect(joinedContext).toContain("sales_amt");
    expect(joinedContext).toContain("sales_amount");
    expect(joinedContext).toContain("legacy_code");
    expect(joinedContext).toContain("channel");

    // Zero source mutation
    expect(sha256File(janPath)).toBe(janShaBefore);
    expect(sha256File(febPath)).toBe(febShaBefore);
  });

  it("parses repeatable and comma-separated --workbook, --playbook, and --recipe CLI flags while staying 100% v1 compatible", () => {
    // Repeatable --workbook + repeatable --playbook + --recipe
    const r1 = parseCliArgs([
      "--workbook",
      "north.xlsx",
      "--workbook",
      "south.xlsx",
      "--playbook",
      "multi-table-consolidate",
      "--playbook",
      "excel-craft-builder",
      "--recipe",
      "./recipes/monthly.recipe.json",
      "-q",
      "Consolidate Q1 sales",
    ]);
    expect(r1.kind).toBe("run");
    if (r1.kind === "run") {
      expect(r1.options.workbookPath).toBe("north.xlsx");
      expect(r1.options.workbookPaths).toEqual(["north.xlsx", "south.xlsx"]);
      expect(r1.options.playbooks).toEqual(["multi-table-consolidate", "excel-craft-builder"]);
      expect(r1.options.recipePath).toBe("./recipes/monthly.recipe.json");
    }

    // Comma-separated --workbook=a.xlsx,b.xlsx and --playbook=a,b
    const r2 = parseCliArgs([
      "--workbook=erp.xlsx,bank.xlsx",
      "--playbook=reconciliation-check",
      "--recipe=./recon.recipe.json",
      "--question=Reconcile ERP and Bank",
    ]);
    expect(r2.kind).toBe("run");
    if (r2.kind === "run") {
      expect(r2.options.workbookPath).toBe("erp.xlsx");
      expect(r2.options.workbookPaths).toEqual(["erp.xlsx", "bank.xlsx"]);
      expect(r2.options.playbooks).toEqual(["reconciliation-check"]);
      expect(r2.options.recipePath).toBe("./recon.recipe.json");
    }

    // v1 single workbook without v2 flags must not pollute object keys
    const v1 = parseCliArgs(["-w", "single.xlsx", "-q", "Total?"]);
    expect(v1.kind).toBe("run");
    if (v1.kind === "run") {
      expect("workbookPaths" in v1.options).toBe(false);
      expect("playbooks" in v1.options).toBe(false);
      expect("recipePath" in v1.options).toBe(false);
    }
  });

  it("runs full E2E seam: multi-workbook CLI consolidation -> formula Derived Workbook -> Workbook Diff & 4-bucket Reconciliation -> Recipe replay with drift & zero source mutation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-e2e-ticket04-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const erpPath = path.join(tmpDir, "erp_q1.xlsx");
    buildXlsx(erpPath, {
      ERP: [
        ["order_id", "region", "amount"],
        ["ORD-01", "North", 1000],
        [" 00102 ", "South", 500],
        ["ORD-ONLY-L", "East", 250],
      ],
    });
    const bankPath = path.join(tmpDir, "bank_q1.xlsx");
    buildXlsx(bankPath, {
      Bank: [
        ["order_id", "region", "settled"],
        ["ORD-01", "North", 950],
        ["102", "South", 500],
        ["ORD-ONLY-R", "West", 180],
      ],
    });
    const erpShaBefore = sha256File(erpPath);
    const bankShaBefore = sha256File(bankPath);

    // Step 1: Headless CLI with multi-workbook (--workbook a --workbook b) & --playbook
    const outDir1 = path.join(tmpDir, "cli_out_1");
    const stdout1 = new PassThrough();
    const stderr1 = new PassThrough();
    let stdoutText1 = "";
    let stderrText1 = "";
    stdout1.on("data", (c) => (stdoutText1 += String(c)));
    stderr1.on("data", (c) => (stderrText1 += String(c)));

    const txScript = `
import duckdb, openpyxl
con = duckdb.connect()
erp = con.execute("SELECT order_id, region, amount FROM read_parquet(?)", [TABLES["erp"]]).fetchall()
bank = con.execute("SELECT order_id, region, settled FROM read_parquet(?)", [TABLES["bank"]]).fetchall()

wb = openpyxl.Workbook()
ws_e = wb.active
ws_e.title = "ERP_Clean"
ws_e.append(["order_id", "region", "amount"])
for row in erp:
    ws_e.append([row[0], row[1], float(row[2])])
ws_e.freeze_panes = "A2"
for col in ("A", "B", "C"):
    ws_e.column_dimensions[col].width = 18

ws_s = wb.create_sheet("Summary")
ws_s.append(["metric", "value"])
ws_s["A2"] = "ERP Total"
ws_s["B2"] = "=SUM(ERP_Clean!C2:C4)"
ws_s["B2"].number_format = "#,##0.00"
ws_s["A3"] = "North ERP Total"
ws_s["B3"] = '=SUMIFS(ERP_Clean!C2:C4, ERP_Clean!B2:B4, "North")'
ws_s["B3"].number_format = "#,##0.00"
ws_s["A4"] = "ERP Checksum"
ws_s["B4"] = sum(float(r[2]) for r in erp)
ws_s["B4"].number_format = "#,##0.00"
ws_s.freeze_panes = "A2"
ws_s.column_dimensions["A"].width = 22
ws_s.column_dimensions["B"].width = 18
wb.save(OUTPUT_PATH)
`;

    const cliStream1 = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", { workbook_id: "wb_01" }, { id: "c1_i1" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("inspect_workbook", { workbook_id: "wb_02" }, { id: "c1_i2" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { workbook_id: "wb_01", sheet: "ERP", data_range: "A1:C4", table_name: "erp", header_rows: [1] },
            { id: "c1_n1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { workbook_id: "wb_02", sheet: "Bank", data_range: "A1:C4", table_name: "bank", header_rows: [1] },
            { id: "c1_n2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "transform_workbook",
            {
              output_filename: "reconciled_q1.xlsx",
              write_mode: "clean_rebuild",
              base_workbook_id: "wb_01",
              source_workbook_ids: ["wb_01", "wb_02"],
              python_script: txScript,
              expected_checks: [
                { name: "erp_total", sheet: "Summary", cell: "B4", sql: "SELECT SUM(amount) FROM erp" },
              ],
              description: "Consolidated ERP/Bank summary with live SUM/SUMIFS formulas",
            },
            { id: "c1_tx" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Consolidated and generated reconciled_q1.xlsx.")]),
    ]);

    const outcome1 = await runCli(
      [
        "--workbook",
        erpPath,
        "--workbook",
        bankPath,
        "--playbook",
        "multi-table-consolidate",
        "--playbook",
        "reconciliation-check",
        "--out",
        outDir1,
        "--mode",
        "interactive",
        "-q",
        "Consolidate ERP and Bank and produce formula summary",
      ],
      {
        stdout: stdout1,
        stderr: stderr1,
        model: cliStream1.model,
        streamFn: cliStream1.streamFn,
        clarificationHandler: new EvalAutoClarificationHandler(),
      },
    );
    expect(outcome1.exitCode).toBe(0);
    expect(stdoutText1).toContain("Consolidated and generated reconciled_q1.xlsx.");

    // Verify Derived Workbook + sidecar .diff.json were created
    const derivedPath = path.join(outDir1, "deliverables", "reconciled_q1.xlsx");
    const sidecarPath = path.join(outDir1, "deliverables", "reconciled_q1.xlsx.diff.json");
    expect(fs.existsSync(derivedPath)).toBe(true);
    expect(fs.existsSync(sidecarPath)).toBe(true);
    const savedDiff = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
    expect(savedDiff.status).toBe("computed");
    expect(savedDiff.formula_template_groups.map((g: { pattern: string }) => g.pattern)).toEqual(
      expect.arrayContaining(["SUM", "SUMIFS"]),
    );
    expect(savedDiff.caliber_comparisons[0]).toMatchObject({
      label: "erp_total",
      source_value: 1750,
      derived_value: 1750,
      matched: true,
    });

    // Step 2: Reopen session in SheetLensRuntime to verify _reconcile_tables & _workbook_diff RPCs through TS Supervisor
    const checkStream = createScriptedStream([fauxAssistantMessage([fauxText("ok")])]);
    const checkRt = new SheetLensRuntime({
      sessionDir: outDir1,
      workbookPath: erpPath,
      additionalWorkbooks: [bankPath],
      mode: "eval",
      model: checkStream.model,
      streamFn: checkStream.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => checkRt.close());
    await checkRt.listWorkbooks();
    const reconEnv = await checkRt.supervisor.reconcileTables({
      left_table: "erp",
      right_table: "bank",
      left_key: "order_id",
      right_key: "order_id",
      left_value: "amount",
      right_value: "settled",
    });
    expect(reconEnv.status).toBe("ok");
    expect(reconEnv.data.left_only.count).toBe(1);
    expect(reconEnv.data.right_only.count).toBe(1);
    expect(reconEnv.data.value_delta.count).toBe(1);
    expect(reconEnv.data.suspected_key_collision.count).toBe(1);
    expect(reconEnv.data.suspected_key_collision.samples[0].left_keys).toEqual([" 00102 "]);
    expect(reconEnv.data.suspected_key_collision.samples[0].right_keys).toEqual(["102"]);
    expect(reconEnv.data.bridge.closed).toBe(true);

    const diffEnv = await checkRt.supervisor.workbookDiff({ filename: "reconciled_q1.xlsx" });
    expect(diffEnv.status).toBe("ok");
    expect(diffEnv.data.status).toBe("computed");

    // Step 3: Export recipe.json and replay via headless CLI `--recipe` against a drifted Q2 workbook
    const q2ErpPath = path.join(tmpDir, "erp_q2.xlsx");
    buildXlsx(q2ErpPath, {
      ERP: [
        ["order_id", "region", "order_amount", "currency"],
        ["ORD-21", "North", 1500, "CNY"],
      ],
    });
    const q2ShaBefore = sha256File(q2ErpPath);

    const recipePath = path.join(tmpDir, "q1_erp.recipe.json");
    const recipeObj: TableRecipe = {
      version: "1",
      name: "q1_erp_close",
      created_at: new Date().toISOString(),
      source_schemas: [
        {
          workbook_id: "wb_01",
          filename: "erp_q1.xlsx",
          format: "xlsx",
          sheet_names: ["ERP"],
          sheets: [{ sheet: "ERP", columns: ["order_id", "region", "amount"] }],
        },
      ],
      confirmed_calibers: [],
      structural_overrides: [
        {
          workbook_id: "wb_01",
          table_name: "erp",
          sheet: "ERP",
          header_rows: [1],
        },
      ],
      column_mappings: [],
      gate_policies: [],
      playbooks: ["reconciliation-check"],
    };
    saveTableRecipeToFile(recipeObj, recipePath);

    const stdout2 = new PassThrough();
    const stderr2 = new PassThrough();
    let stderrText2 = "";
    stderr2.on("data", (c) => (stderrText2 += String(c)));

    const cliStream2 = createScriptedStream([
      fauxAssistantMessage([fauxText("Completed Q2 replay after reviewing drift.")]),
    ]);
    const outcome2 = await runCli(
      [
        "--workbook",
        q2ErpPath,
        "--recipe",
        recipePath,
        "--mode",
        "eval",
        "-q",
        "Replay Q1 close on Q2 ERP workbook",
      ],
      {
        stdout: stdout2,
        stderr: stderr2,
        model: cliStream2.model,
        streamFn: cliStream2.streamFn,
        clarificationHandler: new EvalAutoClarificationHandler(),
      },
    );
    expect(outcome2.exitCode).toBe(0);
    // Schema drift (amount -> order_amount + added currency) surfaced upfront on stderr
    expect(stderrText2).toContain("q1_erp_close");
    expect(stderrText2).toContain("order_amount");
    expect(stderrText2).toContain("currency");

    // Step 4: Unknown --playbook or missing --recipe fail cleanly with exitCode 1
    const badPb = await runCli(
      ["--workbook", erpPath, "--playbook", "no-such-playbook", "--mode", "eval", "-q", "Hi"],
      {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        model: cliStream2.model,
        streamFn: cliStream2.streamFn,
        clarificationHandler: new EvalAutoClarificationHandler(),
      },
    );
    expect(badPb.exitCode).toBe(1);

    const badRecipe = await runCli(
      ["--workbook", erpPath, "--recipe", path.join(tmpDir, "missing.json"), "--mode", "eval", "-q", "Hi"],
      {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        model: cliStream2.model,
        streamFn: cliStream2.streamFn,
        clarificationHandler: new EvalAutoClarificationHandler(),
      },
    );
    expect(badRecipe.exitCode).toBe(1);

    // Zero source mutation across ALL source workbooks
    expect(sha256File(erpPath)).toBe(erpShaBefore);
    expect(sha256File(bankPath)).toBe(bankShaBefore);
    expect(sha256File(q2ErpPath)).toBe(q2ShaBefore);
    expect(stderrText1.length).toBeGreaterThan(0);
  });
});
