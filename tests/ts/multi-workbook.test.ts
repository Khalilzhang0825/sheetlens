import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { ERROR_CODES } from "../../src/contracts.js";
import { EvalAutoClarificationHandler } from "../../src/runtime/clarification.js";
import { SheetLensRuntime } from "../../src/runtime/sheetlens-runtime.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";

function runPy(script: string, args: string[]): void {
  const pyBin = path.join(process.cwd(), ".venv", "bin", "python");
  execFileSync(pyBin, ["-c", script, ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
}

function createFixtureWorkbooks(dir: string) {
  const wb1 = path.join(dir, "q1_sales.xlsx");
  const wb2 = path.join(dir, "targets.xlsx");
  const bigCsv = path.join(dir, "large_flat.csv");
  const uncachedDerived = path.join(dir, "uncached_derived.xlsx");

  runPy(
    `
import sys, openpyxl
wb1_path, wb2_path, uncached_path = sys.argv[1], sys.argv[2], sys.argv[3]

wb1 = openpyxl.Workbook()
ws1 = wb1.active
ws1.title = "Sales"
ws1.append(["region", "sku", "amount"])
ws1.append(["East", "SKU-A", 120])
ws1.append(["West", "SKU-B", 80])
ws1.append(["合计", None, 200])
wb1.save(wb1_path)

wb2 = openpyxl.Workbook()
ws2 = wb2.active
ws2.title = "Targets"
ws2.append(["region", "target", "owner"])
ws2.append(["East", 150, "Alice"])
ws2.append(["West", 100, "Bob"])
wb2.save(wb2_path)

wb3 = openpyxl.Workbook()
ws3 = wb3.active
ws3.title = "Derived"
ws3.append(["region", "amount", "double_amount"])
ws3.append(["East", 120, "=B2*2"])
ws3.append(["West", 80, "=B3*2"])
wb3.save(uncached_path)
`,
    [wb1, wb2, uncachedDerived],
  );

  const lines = ["region,amount"];
  for (let i = 1; i <= 600; i++) {
    lines.push(`${i % 2 === 0 ? "East" : "West"},${i}`);
  }
  fs.writeFileSync(bigCsv, lines.join("\n") + "\n", "utf8");

  return { wb1, wb2, bigCsv, uncachedDerived };
}

describe("Ticket 01: Multi-Workbook Workspace, Fast-Path, Promotion & DuckDB Provenance (TS + Real Python)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("supports multi-workbook inspection, cross-workbook search ('all'), JOIN/UNION ALL provenance with __src_workbook, and Derived Workbook promotion without losing DuckDB state", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-t01-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const sessionDir = path.join(tmpDir, "session");
    fs.mkdirSync(sessionDir, { recursive: true });
    const { wb1, wb2, uncachedDerived } = createFixtureWorkbooks(tmpDir);

    const scripted = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("inspect_workbook", {}, { id: "tc_insp_1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("search_workbook", { workbook_id: "all", query: "East" }, { id: "tc_search_all" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { workbook_id: "wb_01", sheet: "Sales", region_id: "Sales!R1", table_name: "sales_q1" },
            { id: "tc_norm_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { workbook_id: "wb_02", sheet: "Targets", region_id: "Targets!R1", table_name: "targets" },
            { id: "tc_norm_2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT s.region, s.amount, t.target, t.owner, s.__src_workbook AS sales_wb, t.__src_workbook AS target_wb FROM sales_q1 s JOIN targets t ON s.region = t.region ORDER BY s.region",
            },
            { id: "tc_join" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            { format: "clean_xlsx", table_ids: ["sales_q1"], output_name: "clean_sales.xlsx" },
            { id: "tc_export" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Joined East=120/150 (Alice) and West=80/100 (Bob) with full provenance [q_01]."),
    ]);

    const runtime = new SheetLensRuntime({
      sessionDir,
      workbookPath: wb1,
      additionalWorkbooks: [{ path: wb2, filename: "annual_targets.xlsx" }],
      mode: "eval",
      model: scripted.model,
      streamFn: scripted.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => runtime.close());

    const res = await runtime.run("对比各区销售与目标并导出干净表");
    expect(res.stoppedReason).toBe("completed");

    // 1. Multi-workbook registry synced into TS SessionLedger
    const listed = await runtime.listWorkbooks();
    expect(listed.map((w) => w.workbook_id)).toEqual(["wb_01", "wb_02"]);
    expect(runtime.ledger.resolveWorkbook("wb_02")?.filename).toBe("annual_targets.xlsx");

    // 2. Inspect overview included both workbooks in model-facing tool text
    const inspMsg = res.messages.find((m) => m.role === "toolResult" && m.toolCallId === "tc_insp_1");
    const inspText =
      inspMsg && Array.isArray(inspMsg.content)
        ? inspMsg.content.map((c) => ("text" in c ? c.text : "")).join("\n")
        : "";
    expect(inspText).toContain("workbooks=[");
    expect(inspText).toContain("wb_02(annual_targets.xlsx");

    // 3. Cross-workbook search ("all") hit both wb_01 and wb_02
    const searchMsg = res.messages.find((m) => m.role === "toolResult" && m.toolCallId === "tc_search_all");
    const searchText =
      searchMsg && Array.isArray(searchMsg.content)
        ? searchMsg.content.map((c) => ("text" in c ? c.text : "")).join("\n")
        : "";
    expect(searchText).toContain("wb_01:Sales!");
    expect(searchText).toContain("wb_02:Targets!");

    // 4. Cross-workbook JOIN query preserves __src_workbook & provenance.workbooks
    const q1 = runtime.ledger.executedQueries.get("q_01");
    expect(q1).toBeDefined();
    expect(q1!.preview_rows).toEqual([
      { region: "East", amount: 120, target: 150, owner: "Alice", sales_wb: "wb_01", target_wb: "wb_02" },
      { region: "West", amount: 80, target: 100, owner: "Bob", sales_wb: "wb_01", target_wb: "wb_02" },
    ]);
    expect(q1!.provenance.workbooks).toEqual({ sales_q1: "wb_01", targets: "wb_02" });
    expect(runtime.ledger.activeTables.get("sales_q1")?.workbook_id).toBe("wb_01");
    expect(runtime.ledger.activeTables.get("targets")?.workbook_id).toBe("wb_02");

    // 5. Promote verified Derived Workbook into workspace as wb_03 without losing DuckDB tables/queries
    const exportedPath = runtime.ledger.deliverables[0]?.artifact_path;
    expect(exportedPath).toBeTruthy();
    const promoted = await runtime.promoteWorkbook({ artifact_path: exportedPath! });
    expect(promoted.status).toBe("ok");
    expect(promoted.data.promoted).toBe(true);
    expect(promoted.data.workbook?.workbook_id).toBe("wb_03");
    expect(promoted.data.workbook?.source_kind).toBe("promoted_derived");

    // Prior Canonical Tables and cached query_id remain intact in DuckDB after promotion
    const ping = await runtime.supervisor.ping();
    expect(ping.status).toBe("ok");
    expect(ping.data.duckdb.canonical_table_count).toBeGreaterThanOrEqual(2);
    expect(ping.data.duckdb.cached_query_count).toBeGreaterThanOrEqual(1);
    expect(ping.data.workbooks).toEqual(["wb_01", "wb_02", "wb_03"]);

    // 6. Guard static_only_uncached Derived Workbook during promotion unless explicitly overridden
    const deliverablesDir = path.join(sessionDir, "deliverables");
    fs.mkdirSync(deliverablesDir, { recursive: true });
    const uncachedDest = path.join(deliverablesDir, "uncached_derived.xlsx");
    fs.copyFileSync(uncachedDerived, uncachedDest);

    const blockedPromote = await runtime.promoteWorkbook({ artifact_path: "uncached_derived.xlsx" });
    expect(blockedPromote.status).toBe("soft_blocked");
    expect(blockedPromote.error_code).toBe(ERROR_CODES.UNCACHED_FORMULA);
    expect(blockedPromote.data.promoted).toBe(false);
    expect(blockedPromote.data.recalc_status).toBe("static_only_uncached");

    const overridePromote = await runtime.promoteWorkbook({
      artifact_path: "uncached_derived.xlsx",
      allow_uncached_formulas: true,
    });
    expect(overridePromote.status).toBe("ok");
    expect(overridePromote.data.promoted).toBe(true);
    expect(overridePromote.data.workbook?.workbook_id).toBe("wb_04");
    expect(overridePromote.gates_and_traps.some((g) => g.severity === "WARN" && g.overridden)).toBe(true);
  });

  it("supports large flat CSV fast_path and mid-session workbook add/remove with size-limit enforcement", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-t01-fast-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const sessionDir = path.join(tmpDir, "session");
    fs.mkdirSync(sessionDir, { recursive: true });
    const { wb1, bigCsv } = createFixtureWorkbooks(tmpDir);

    const scripted = createScriptedStream([fauxAssistantMessage("Ready.")]);
    const runtime = new SheetLensRuntime({
      sessionDir,
      workbookPath: wb1,
      mode: "eval",
      model: scripted.model,
      streamFn: scripted.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => runtime.close());

    await runtime.startWorker();

    // Enforce configurable max_upload_mb ceiling
    const tooLarge = await runtime.addWorkbook({
      path: bigCsv,
      max_upload_mb: 0.0001,
    });
    expect(tooLarge.status).toBe("error");
    expect(tooLarge.error_code).toBe(ERROR_CODES.FILE_TOO_LARGE);

    // Load CSV on fast_path with low threshold
    const added = await runtime.addWorkbook({
      path: bigCsv,
      fast_path_row_threshold: 100,
    });
    expect(added.status).toBe("ok");
    expect(added.data.workbook.workbook_id).toBe("wb_02");
    expect(added.data.workbook.fast_path).toBe(true);

    // Paged viewport slice works cleanly over fast_path DuckDB backing table
    const slice = await runtime.supervisor.viewportSlice({
      workbook_id: "wb_02",
      sheet: added.data.workbook.sheet_names[0],
      start_row: 1,
      end_row: 10,
    });
    expect(slice.status).toBe("ok");
    expect(slice.data.workbook_id).toBe("wb_02");
    expect(slice.data.rows.length).toBe(10);

    // Remove wb_02 cleanly
    const removed = await runtime.removeWorkbook("wb_02");
    expect(removed.status).toBe("ok");
    expect(removed.data.removed_workbook_id).toBe("wb_02");
    expect(runtime.ledger.listWorkbooks().map((w) => w.workbook_id)).toEqual(["wb_01"]);
  });
});
