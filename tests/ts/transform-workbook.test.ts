import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { ERROR_CODES, type ToolEnvelope, type TransformWorkbookData } from "../../src/contracts.js";
import {
  EvalAutoClarificationHandler,
  InteractiveDeferredClarificationHandler,
} from "../../src/runtime/clarification.js";
import { CRITIC_READONLY_TOOLS } from "../../src/runtime/tools.js";
import { SheetLensRuntime } from "../../src/runtime/sheetlens-runtime.js";
import { createScriptedStream, createTempWorkspace } from "./fixtures/test-helpers.js";

function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function buildComplexFixture(targetPath: string): void {
  const repoRoot = process.cwd();
  const pyBin = path.join(repoRoot, ".venv", "bin", "python");
  const pythonPath = [path.join(repoRoot, "python"), path.join(repoRoot, "tests", "python")].join(path.delimiter);
  execFileSync(
    pyBin,
    ["-c", `from pathlib import Path; import fixture_builder as fb; fb.build_complex_xlsm(Path(${JSON.stringify(targetPath)}))`],
    { cwd: repoRoot, env: { ...process.env, PYTHONPATH: pythonPath } },
  );
}

function writeMockSoffice(dir: string, name: string, cellPatches: Record<string, string>): string {
  const pyBin = path.join(process.cwd(), ".venv", "bin", "python");
  const helperPath = path.join(dir, `${name}.helper.py`);
  const wrapperPath = path.join(dir, `${name}.sh`);
  const helperCode = `
import json, re, shutil, sys, zipfile
from pathlib import Path
args = sys.argv[1:]
outdir = Path(args[args.index("--outdir") + 1])
src = Path(args[-1])
dst = outdir / src.name
shutil.copy2(src, dst)
patches = json.loads(${JSON.stringify(JSON.stringify(cellPatches))})
with zipfile.ZipFile(dst, "r") as zf:
    parts = {n: zf.read(n) for n in zf.namelist()}
sheet_part = "xl/worksheets/sheet1.xml"
xml = parts[sheet_part].decode("utf-8")
for ref, new_xml in patches.items():
    pat = re.compile(rf'<c r="{ref}"(?:[^>]*/>|[^>]*>.*?</c>)', re.S)
    xml, n = pat.subn(new_xml, xml, count=1)
    if n == 0:
        raise SystemExit(f"mock soffice: cell {ref} not found")
parts[sheet_part] = xml.encode("utf-8")
tmp = dst.with_suffix(".xlsx.tmp")
with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zf:
    for n, data in parts.items():
        zf.writestr(n, data)
tmp.replace(dst)
`;
  fs.writeFileSync(helperPath, helperCode, "utf8");
  fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${pyBin}" "${helperPath}" "$@"\n`, "utf8");
  fs.chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

describe("transform_workbook TS Runtime integration, auto-repair & retry cap", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("exposes transform_workbook in interactive mode, hides it in eval mode by default, and keeps Critic strictly read-only", () => {
    const ws = createTempWorkspace("sl-tx-expose-");
    cleanups.push(() => ws.cleanup());

    expect((CRITIC_READONLY_TOOLS as readonly string[]).includes("transform_workbook")).toBe(false);

    const { model, streamFn } = createScriptedStream([fauxAssistantMessage([fauxText("ok")])]);
    const interactiveRt = new SheetLensRuntime({
      sessionDir: path.join(ws.dir, "s_interactive"),
      workbookPath: ws.cleanWorkbookPath,
      mode: "interactive",
      model,
      streamFn,
      clarificationHandler: new InteractiveDeferredClarificationHandler({ onPending: () => {} }),
    });
    cleanups.push(() => interactiveRt.close());
    expect(interactiveRt.enableTransformTool).toBe(true);
    expect(interactiveRt.agent.state.tools.some((t) => t.name === "transform_workbook")).toBe(true);

    const evalRt = new SheetLensRuntime({
      sessionDir: path.join(ws.dir, "s_eval"),
      workbookPath: ws.cleanWorkbookPath,
      mode: "eval",
      model,
      streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => evalRt.close());
    expect(evalRt.enableTransformTool).toBe(false);
    expect(evalRt.agent.state.tools.some((t) => t.name === "transform_workbook")).toBe(false);

    const evalWriteRt = new SheetLensRuntime({
      sessionDir: path.join(ws.dir, "s_eval_write"),
      workbookPath: ws.cleanWorkbookPath,
      mode: "eval",
      enableTransformTool: true,
      model,
      streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });
    cleanups.push(() => evalWriteRt.close());
    expect(evalWriteRt.enableTransformTool).toBe(true);
    expect(evalWriteRt.agent.state.tools.some((t) => t.name === "transform_workbook")).toBe(true);
  });

  it("guides agent auto-repair on Post-Write Gate FAIL and resolves cleanly on retry", async () => {
    const ws = createTempWorkspace("sl-tx-repair-");
    cleanups.push(() => ws.cleanup());
    const sourceShaBefore = sha256File(ws.cleanWorkbookPath);

    const badScript = `
import openpyxl
from openpyxl.styles import Alignment
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Summary"
ws.merge_cells("A1:B1")
ws["A1"] = "这是一段非常长且没有显式调大行高的中文合并说明单元格文本，将会触发行高截断门禁失败。"
ws["A1"].alignment = Alignment(wrap_text=True)
ws.column_dimensions["A"].width = 8
ws.column_dimensions["B"].width = 8
ws["A2"] = "Total"
ws["B2"] = 60.5
ws["B2"].number_format = "#,##0.00"
ws.freeze_panes = "A2"
wb.save(OUTPUT_PATH)
`;

    const fixedScript = `
import openpyxl
from openpyxl.styles import Alignment
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Summary"
ws.merge_cells("A1:B1")
ws["A1"] = "这是一段非常长且已经显式调大行高的中文合并说明单元格文本，通过行高门禁校验。"
ws["A1"].alignment = Alignment(wrap_text=True)
ws.row_dimensions[1].height = 75
ws.column_dimensions["A"].width = 16
ws.column_dimensions["B"].width = 16
ws["A2"] = "Total"
ws["B2"] = 60.5
ws["B2"].number_format = "#,##0.00"
ws.freeze_panes = "A2"
wb.save(OUTPUT_PATH)
`;

    const { model, streamFn } = createScriptedStream([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "transform_workbook",
            {
              output_filename: "summary_out.xlsx",
              write_mode: "clean_rebuild",
              python_script: badScript,
              description: "Build summary workbook",
            },
            { id: "tc_tx_fail_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "transform_workbook",
            {
              output_filename: "summary_out.xlsx",
              write_mode: "clean_rebuild",
              python_script: fixedScript,
              description: "Build summary workbook (repaired row height)",
            },
            { id: "tc_tx_pass_2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Derived workbook generated and verified after row-height repair.")]),
    ]);

    const rt = new SheetLensRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      mode: "interactive",
      model,
      streamFn,
      clarificationHandler: new InteractiveDeferredClarificationHandler({ onPending: () => {} }),
      supervisorOptions: {
        env: { ...process.env, SHEETLENS_SOFFICE_BIN: "none" },
      },
    });
    cleanups.push(() => rt.close());

    const res = await rt.run("Generate summary workbook");
    expect(res.stoppedReason).toBe("completed");
    expect(sha256File(ws.cleanWorkbookPath)).toBe(sourceShaBefore);

    // Check first tool result carried structured auto-repair feedback
    const toolResults = res.messages.filter((m) => m.role === "toolResult");
    const firstResultText = toolResults[0]?.content
      ?.filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    expect(firstResultText).toContain("CHECK_ROW_HEIGHT_CLIPPING");
    expect(firstResultText).toMatch(/Auto-Repair|retry/i);

    // Final ledger/audit trailer shows resolved deliverable and zero unresolved failures
    expect(res.auditTrailer.unresolved_write_gate_failures).toEqual([]);
    expect(res.auditTrailer.transform_deliverables.length).toBeGreaterThanOrEqual(1);
    const lastTx = res.auditTrailer.transform_deliverables[res.auditTrailer.transform_deliverables.length - 1];
    expect(lastTx.post_write_gate_status).toBe("PASS");
    expect(lastTx.deliverable_path).toBeTruthy();
    expect(fs.existsSync(lastTx.deliverable_path!)).toBe(true);
  });

  it("caps write retries at max_write_retries=2, blocks attempt 4, and discloses unresolved failures in Audit Trailer", async () => {
    const ws = createTempWorkspace("sl-tx-cap-");
    cleanups.push(() => ws.cleanup());

    const failingScript = `
import openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Broken"
ws["A1"] = "Metric"
ws["B1"] = "Value"
ws["A2"] = "Bad"
ws["B2"] = "=NonExistentSheet!A1"
ws.column_dimensions["A"].width = 14
ws.column_dimensions["B"].width = 14
ws.freeze_panes = "A2"
wb.save(OUTPUT_PATH)
`;

    const callSpec = {
      output_filename: "always_fails.xlsx",
      write_mode: "clean_rebuild",
      python_script: failingScript,
      description: "Broken formula workbook",
    };

    const { model, streamFn } = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("transform_workbook", callSpec, { id: "tc_1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("transform_workbook", callSpec, { id: "tc_2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("transform_workbook", callSpec, { id: "tc_3" })], { stopReason: "toolUse" }),
      // Attempt 4 MUST be blocked by beforeToolCall with WRITE_RETRY_CAP_EXCEEDED
      fauxAssistantMessage([fauxToolCall("transform_workbook", callSpec, { id: "tc_4" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("Unable to pass post-write gate after retries.")]),
    ]);

    const rt = new SheetLensRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      mode: "interactive",
      model,
      streamFn,
      clarificationHandler: new InteractiveDeferredClarificationHandler({ onPending: () => {} }),
      supervisorOptions: {
        env: { ...process.env, SHEETLENS_SOFFICE_BIN: "none" },
      },
    });
    cleanups.push(() => rt.close());

    const res = await rt.run("Build workbook");
    expect(res.stoppedReason).toBe("completed");

    const toolResults = res.messages.filter((m) => m.role === "toolResult");
    expect(toolResults).toHaveLength(4);
    const fourthText = toolResults[3]?.content
      ?.filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n");
    expect(fourthText).toContain(ERROR_CODES.WRITE_RETRY_CAP_EXCEEDED);

    // Unresolved failure must be mechanically disclosed in Audit Trailer
    expect(res.auditTrailer.unresolved_write_gate_failures).toHaveLength(1);
    expect(res.auditTrailer.unresolved_write_gate_failures[0].filename).toBe("always_fails.xlsx");
    expect(res.auditTrailer.unresolved_write_gate_failures[0].attempt).toBe(3);
    expect(res.auditTrailerText).toContain("WRITE_GATE_UNRESOLVED_FAILURE");
    expect(res.auditTrailerText).toContain("CHECK_STATIC_FORMULAS");
    expect(fs.existsSync(path.join(ws.sessionDir, "deliverables", "always_fails.xlsx"))).toBe(false);
  });

  it("reports recalculated_verified with mock soffice and discloses complex_object fallback on xlsm", async () => {
    const ws = createTempWorkspace("sl-tx-recalc-");
    cleanups.push(() => ws.cleanup());

    const complexPath = path.join(ws.dir, "complex.xlsm");
    buildComplexFixture(complexPath);
    const complexShaBefore = sha256File(complexPath);

    const mockSoffice = writeMockSoffice(ws.dir, "mock_soffice", {
      B4: '<c r="B4"><f>SUM(B2:B3)</f><v>300</v></c>',
    });

    const script = `
import openpyxl
assert WRITE_MODE == "clean_rebuild"
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Rebuilt"
ws.append(["Month", "Sales"])
ws.append(["Jan", 100])
ws.append(["Feb", 200])
ws.append(["Total", "=SUM(B2:B3)"])
ws.column_dimensions["A"].width = 14
ws.column_dimensions["B"].width = 14
for r in (2, 3, 4):
    ws[f"B{r}"].number_format = "#,##0"
ws.freeze_panes = "A2"
wb.save(OUTPUT_PATH)
`;

    const { model, streamFn } = createScriptedStream([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "transform_workbook",
            {
              output_filename: "rebuilt_verified.xlsx",
              write_mode: "copy_augment",
              base_workbook_id: "wb_01",
              python_script: script,
              expected_checks: [{ name: "total_300", sheet: "Rebuilt", cell: "B4", expected_value: 300 }],
              description: "Rebuild complex workbook with verified formulas",
            },
            { id: "tc_recalc" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Verified workbook ready.")]),
    ]);

    const rt = new SheetLensRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: complexPath,
      mode: "interactive",
      model,
      streamFn,
      clarificationHandler: new InteractiveDeferredClarificationHandler({ onPending: () => {} }),
      supervisorOptions: {
        env: { ...process.env, SHEETLENS_SOFFICE_BIN: mockSoffice },
      },
    });
    cleanups.push(() => rt.close());

    const res = await rt.run("Rebuild complex workbook");
    expect(res.stoppedReason).toBe("completed");
    expect(sha256File(complexPath)).toBe(complexShaBefore);

    const txRec = res.auditTrailer.transform_deliverables[0];
    expect(txRec).toBeDefined();
    expect(txRec.write_mode_requested).toBe("copy_augment");
    expect(txRec.write_mode_applied).toBe("clean_rebuild");
    expect(txRec.recalc_status).toBe("recalculated_verified");
    expect(txRec.complex_object_disclosure).toContain("charts");
    expect(txRec.post_write_gate_status).toBe("PASS");
    expect(res.auditTrailer.unresolved_write_gate_failures).toEqual([]);
  });
});
