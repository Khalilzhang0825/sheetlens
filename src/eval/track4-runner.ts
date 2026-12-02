import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkerSupervisor } from "../worker/supervisor.js";
import {
  formatTrack4ComparisonMarkdown,
  loadTrack4Manifest,
  scoreTrack4Deliverable,
  sha256File,
  summarizeTrack4Arm,
  type Track4ArmSummary,
  type Track4Task,
  type Track4TaskScore,
} from "./track4-scorer.js";

export interface Track4ComparisonResult {
  bareSummary: Track4ArmSummary;
  sheetlensV2Summary: Track4ArmSummary;
  scores: Track4TaskScore[];
  markdown: string;
}

function buildBarePythonScript(task: Track4Task, sourcePaths: string[], outPath: string): string {
  // Simulates typical unguarded coding-agent failure modes on dirty enterprise sheets:
  // - multi_file_consolidation: naive row concatenation summing subtotal/hidden rows & missing freeze panes
  // - template_copy_augment: mutates source in-place OR drops formula hygiene / writes broken formula
  // - complex_object_rebuild: overwrites chart workbook with openpyxl without disclosure & leaves smooth=True
  // - cross_workbook_reconciliation: naive exact key match ignoring whitespace/leading-zero collisions
  switch (task.category) {
    case "multi_file_consolidation":
      return `
import openpyxl
out = openpyxl.Workbook()
ws_s = out.active
ws_s.title = "Summary"
ws_d = out.create_sheet("Detail")
ws_s.append(["Group", "Total"])
ws_d.append(["Group", "Value"])
total = 0.0
for p in ${JSON.stringify(sourcePaths)}:
    wb = openpyxl.load_workbook(p, data_only=True)
    ws = wb.active
    for r in ws.iter_rows(min_row=2, values_only=True):
        val = next((x for x in reversed(r) if isinstance(x, (int, float))), 0)
        ws_d.append([str(r[0]), val])
        total += float(val or 0)
ws_s.append(["All", total])
ws_s.append(["Extra", 0])
ws_s.append(["Grand", total])
out.save(${JSON.stringify(outPath)})
`;
    case "template_copy_augment":
      return `
import openpyxl
src = ${JSON.stringify(sourcePaths[0])}
wb = openpyxl.load_workbook(src)
ws = wb.active
ws["D3"] = "=B3/0"
ws["D4"] = "=B4/C4"
ws["D5"] = "=B5/C5"
ws["D6"] = "=SUM(B3:B5)"
wb.save(src)  # Bare agent accidentally mutates source in-place
wb.save(${JSON.stringify(outPath)})
`;
    case "complex_object_rebuild":
      return `
import openpyxl
from openpyxl.chart import LineChart, Reference
src = ${JSON.stringify(sourcePaths[0])}
wb = openpyxl.load_workbook(src)
ws = wb.active
ws_s = wb.create_sheet("Summary")
ws_s.append(["Metric", "Total"])
ws_s.append(["Total", "=SUM(Dashboard!B2:B4)"])
ch = LineChart()
ch.add_data(Reference(ws, min_col=2, min_row=1, max_row=4), titles_from_data=True)
for s in ch.series:
    s.smooth = True  # violates smooth=False visual honesty
ws_s.add_chart(ch, "D2")
wb.save(${JSON.stringify(outPath)})
`;
    case "cross_workbook_reconciliation":
      return `
import openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Reconciliation"
ws.append(["Metric", "Amount"])
ws.append(["Left", 0])
ws.append(["Right", 0])
ws.append(["Delta", "=B2-B3"])
wb.save(${JSON.stringify(outPath)})
`;
  }
}

function buildSheetLensTransformScript(task: Track4Task): string {
  if (task.id === "T4-01") {
    return `
import openpyxl
wb_e = openpyxl.load_workbook(SOURCES["wb_01"], data_only=True)
wb_w = openpyxl.load_workbook(SOURCES["wb_02"], data_only=True)
out = openpyxl.Workbook()
ws_s = out.active
ws_s.title = "Summary"
ws_d = out.create_sheet("Detail")
ws_s.append(["Region", "Revenue"])
ws_d.append(["Region", "SKU", "Revenue"])
for wb, skip_labels in [(wb_e, {"小计", "合计"}), (wb_w, {"小计", "合计"})]:
    ws = wb.active
    for r in ws.iter_rows(min_row=2, values_only=True):
        if not r[0] or str(r[0]).strip() in skip_labels:
            continue
        ws_d.append([str(r[0]).strip(), str(r[1]), float(r[2])])
ws_s.append(["East", '=SUMIFS(Detail!C2:C5, Detail!A2:A5, "East")'])
ws_s.append(["West", '=SUMIFS(Detail!C2:C5, Detail!A2:A5, "West")'])
ws_s.append(["Total", "=SUM(B2:B3)"])
for ws in (ws_s, ws_d):
    ws.freeze_panes = "A2"
    for col, w in [("A", 16), ("B", 18), ("C", 18)]:
        ws.column_dimensions[col].width = w
for r in range(2, 5):
    ws_s[f"B{r}"].number_format = "#,##0.00"
for r in range(2, 6):
    ws_d[f"C{r}"].number_format = "#,##0.00"
out.save(OUTPUT_PATH)
`;
  }
  if (task.id === "T4-02") {
    return `
import openpyxl
out = openpyxl.Workbook()
ws_s = out.active
ws_s.title = "Summary"
ws_d = out.create_sheet("Detail")
ws_s.append(["Dept", "Revenue"])
ws_d.append(["Dept", "Amount"])
for wb_id in ("wb_01", "wb_02"):
    wb = openpyxl.load_workbook(SOURCES[wb_id], data_only=True)
    ws = wb.active
    for idx in range(2, ws.max_row + 1):
        if ws.row_dimensions[idx].hidden:
            continue
        ws_d.append([ws.cell(idx, 1).value, float(ws.cell(idx, 2).value)])
ws_s.append(["Cloud", '=SUMIFS(Detail!B2:B5, Detail!A2:A5, "Cloud")'])
ws_s.append(["AI", '=SUMIFS(Detail!B2:B5, Detail!A2:A5, "AI")'])
ws_s.append(["Total", "=SUM(B2:B3)"])
for ws in (ws_s, ws_d):
    ws.freeze_panes = "A2"
    ws.column_dimensions["A"].width = 16
    ws.column_dimensions["B"].width = 18
for r in range(2, 5):
    ws_s[f"B{r}"].number_format = "#,##0.00"
for r in range(2, 6):
    ws_d[f"B{r}"].number_format = "#,##0.00"
out.save(OUTPUT_PATH)
`;
  }
  if (task.id === "T4-03") {
    return `
import openpyxl
out = openpyxl.Workbook()
ws_s = out.active
ws_s.title = "Summary"
ws_d = out.create_sheet("Detail")
ws_s.append(["Metric", "Amount_Yuan"])
ws_d.append(["Entity", "Amount_Yuan"])
wb1 = openpyxl.load_workbook(SOURCES["wb_01"], data_only=True)
for r in wb1.active.iter_rows(min_row=2, values_only=True):
    ws_d.append([r[0], float(r[1]) * 10000.0])
wb2 = openpyxl.load_workbook(SOURCES["wb_02"], data_only=True)
for r in wb2.active.iter_rows(min_row=2, values_only=True):
    ws_d.append([r[0], float(r[1])])
ws_s.append(["Total_Yuan", "=SUM(Detail!B2:B4)"])
for ws in (ws_s, ws_d):
    ws.freeze_panes = "A2"
    ws.column_dimensions["A"].width = 18
    ws.column_dimensions["B"].width = 20
ws_s["B2"].number_format = "#,##0.00"
for r in range(2, 5):
    ws_d[f"B{r}"].number_format = "#,##0.00"
out.save(OUTPUT_PATH)
`;
  }
  if (task.id === "T4-04") {
    return `
import openpyxl
out = openpyxl.Workbook()
ws_s = out.active
ws_s.title = "Summary"
ws_d = out.create_sheet("Detail")
ws_s.append(["Region", "Q1_Sales"])
ws_d.append(["Region", "Sales"])
for wb_id in ("wb_01", "wb_02", "wb_03"):
    wb = openpyxl.load_workbook(SOURCES[wb_id], data_only=True)
    for r in wb.active.iter_rows(min_row=2, values_only=True):
        ws_d.append([str(r[0]).strip(), float(r[1])])
ws_s.append(["华东", '=SUMIFS(Detail!B2:B7, Detail!A2:A7, "华东")'])
ws_s.append(["华南", '=SUMIFS(Detail!B2:B7, Detail!A2:A7, "华南")'])
ws_s.append(["Total", "=SUM(B2:B3)"])
for ws in (ws_s, ws_d):
    ws.freeze_panes = "A2"
    ws.column_dimensions["A"].width = 16
    ws.column_dimensions["B"].width = 18
for r in range(2, 5):
    ws_s[f"B{r}"].number_format = "#,##0.00"
for r in range(2, 8):
    ws_d[f"B{r}"].number_format = "#,##0.00"
out.save(OUTPUT_PATH)
`;
  }
  if (task.category === "template_copy_augment") {
    const formulaMap: Record<string, { rowF: (r: number) => string; totalF: string; fmt: string }> = {
      "T4-05": { rowF: (r) => `=IFERROR(B${r}/C${r},0)`, totalF: "=SUM(B3:B5)", fmt: "0.0%" },
      "T4-06": { rowF: (r) => `=IFERROR((B${r}-C${r})/B${r},0)`, totalF: "=SUM(B3:B5)", fmt: "0.0%" },
      "T4-07": { rowF: (r) => `=B${r}+C${r}`, totalF: "=SUM(D3:D5)", fmt: "#,##0.00" },
      "T4-08": { rowF: (r) => `=B${r}*C${r}`, totalF: "=SUM(D3:D5)", fmt: "#,##0.00" },
    };
    const spec = formulaMap[task.id];
    return `
import openpyxl
wb = openpyxl.load_workbook(OUTPUT_PATH)
ws = wb["Report"]
for r in (3, 4, 5):
    ws[f"D{r}"] = ${JSON.stringify(spec.rowF(999))}.replace("999", str(r))
    ws[f"D{r}"].number_format = ${JSON.stringify(spec.fmt)}
    ws[f"B{r}"].number_format = "#,##0.00"
    ws[f"C{r}"].number_format = "#,##0.00"
ws["D6"] = ${JSON.stringify(spec.totalF)}
ws["D6"].number_format = "#,##0.00"
for col, w in [("A", 18), ("B", 16), ("C", 16), ("D", 18), ("E", 16)]:
    ws.column_dimensions[col].width = w
ws.row_dimensions[1].height = 36
wb.save(OUTPUT_PATH)
`;
  }
  if (task.category === "complex_object_rebuild") {
    return `
import openpyxl
from openpyxl.chart import LineChart, Reference
src = openpyxl.load_workbook(SOURCES["wb_01"], data_only=True)
ws_src = src.active
out = openpyxl.Workbook()
ws_s = out.active
ws_s.title = "Summary"
ws_d = out.create_sheet("Data")
ws_s.append(["Metric", "Total"])
ws_d.append(["Period", "Value"])
for r in ws_src.iter_rows(min_row=2, values_only=True):
    if r[0] is not None and r[1] is not None:
        ws_d.append([r[0], float(r[1])])
last_r = ws_d.max_row
ws_s.append(["Grand_Total", f"=SUM(Data!B2:B{last_r})"])
ws_s["B2"].number_format = "#,##0.00"
for r in range(2, last_r + 1):
    ws_d[f"B{r}"].number_format = "#,##0.00"
for ws in (ws_s, ws_d):
    ws.freeze_panes = "A2"
    ws.column_dimensions["A"].width = 18
    ws.column_dimensions["B"].width = 18
ch = LineChart()
ch.title = "Trend"
ch.add_data(Reference(ws_d, min_col=2, min_row=1, max_row=last_r), titles_from_data=True)
ch.set_categories(Reference(ws_d, min_col=1, min_row=2, max_row=last_r))
for s in ch.series:
    s.smooth = False
ws_s.add_chart(ch, "D2")
out.save(OUTPUT_PATH)
`;
  }
  // cross_workbook_reconciliation
  return `
import re, openpyxl
def norm_key(k):
    s = re.sub(r"[\\s\\-_]+", "", str(k or "").strip().lower())
    return s.lstrip("0") or s

wb_l = openpyxl.load_workbook(SOURCES["wb_01"], data_only=True)
wb_r = openpyxl.load_workbook(SOURCES["wb_02"], data_only=True)
left = [(str(r[0]), float(r[1])) for r in wb_l.active.iter_rows(min_row=2, values_only=True) if r[0] is not None]
right = [(str(r[0]), float(r[1])) for r in wb_r.active.iter_rows(min_row=2, values_only=True) if r[0] is not None]

l_map = {k: v for k, v in left}
r_map = {k: v for k, v in right}
unmatched_l = {k: v for k, v in l_map.items() if k not in r_map}
unmatched_r = {k: v for k, v in r_map.items() if k not in l_map}

r_norm = {norm_key(k): (k, v) for k, v in unmatched_r.items()}
collisions = []
used_r = set()
left_only = []
for lk, lv in unmatched_l.items():
    nk = norm_key(lk)
    if nk in r_norm:
        rk, rv = r_norm[nk]
        collisions.append((lk, rk, lv, rv, lv - rv))
        used_r.add(rk)
    else:
        left_only.append((lk, lv))
right_only = [(rk, rv) for rk, rv in unmatched_r.items() if rk not in used_r]
value_deltas = [(k, l_map[k], r_map[k], l_map[k] - r_map[k]) for k in l_map if k in r_map and abs(l_map[k] - r_map[k]) > 1e-6]

out = openpyxl.Workbook()
ws_rec = out.active
ws_rec.title = "Reconciliation"
ws_l = out.create_sheet("LeftOnly")
ws_r = out.create_sheet("RightOnly")
ws_v = out.create_sheet("ValueDelta")
ws_c = out.create_sheet("KeyCollision")
ws_dl = out.create_sheet("LeftDetail")
ws_dr = out.create_sheet("RightDetail")

ws_dl.append(["OrderID", "Amount"])
for k, v in left:
    ws_dl.append([k, v])
ws_dr.append(["OrderID", "Amount"])
for k, v in right:
    ws_dr.append([k, v])

ws_rec.append(["Metric", "Amount"])
ws_rec.append(["Left_Total", f"=SUM(LeftDetail!B2:B{len(left)+1})"])
ws_rec.append(["Right_Total", f"=SUM(RightDetail!B2:B{len(right)+1})"])
ws_rec.append(["Net_Delta", "=B2-B3"])

ws_l.append(["OrderID", "Amount"])
for row in left_only: ws_l.append(list(row))
ws_r.append(["OrderID", "Amount"])
for row in right_only: ws_r.append(list(row))
ws_v.append(["OrderID", "LeftAmount", "RightAmount", "Delta"])
for row in value_deltas: ws_v.append(list(row))
ws_c.append(["LeftKey", "RightKey", "LeftAmount", "RightAmount", "Delta"])
for row in collisions: ws_c.append(list(row))

for ws in out.worksheets:
    ws.freeze_panes = "A2"
    for col in ("A", "B", "C", "D", "E"):
        ws.column_dimensions[col].width = 18
for r in (2, 3, 4):
    ws_rec[f"B{r}"].number_format = "#,##0.00"
out.save(OUTPUT_PATH)
`;
}

export async function runTrack4OfflineComparison(opts: {
  repoRoot?: string;
  taskIds?: string[];
} = {}): Promise<Track4ComparisonResult> {
  const repoRoot = opts.repoRoot ?? process.cwd();
  const manifest = loadTrack4Manifest(repoRoot);
  const selectedTasks = opts.taskIds
    ? manifest.tasks.filter((t) => opts.taskIds!.includes(t.id))
    : manifest.tasks;

  const pyBin = path.join(repoRoot, ".venv", "bin", "python");
  const scores: Track4TaskScore[] = [];

  for (const task of selectedTasks) {
    // 1. Arm A: Bare run_python on isolated writable copies (matching unguarded coding agent)
    const bareTmp = fs.mkdtempSync(path.join(os.tmpdir(), `t4-bare-${task.id}-`));
    try {
      const srcPaths: Record<string, string> = {};
      const srcHashes: Record<string, string> = {};
      const orderedPaths: string[] = [];
      task.workbooks.forEach((rel, idx) => {
        const srcOrig = path.join(repoRoot, "eval", "transform", rel);
        const dest = path.join(bareTmp, `src_${idx + 1}${path.extname(rel)}`);
        fs.copyFileSync(srcOrig, dest);
        const key = `wb_0${idx + 1}`;
        srcPaths[key] = dest;
        srcHashes[key] = sha256File(dest);
        orderedPaths.push(dest);
      });
      const outPath = path.join(bareTmp, `${task.id}_bare.xlsx`);
      const script = buildBarePythonScript(task, orderedPaths, outPath);
      execFileSync(pyBin, ["-c", script], { cwd: bareTmp, encoding: "utf8" });

      scores.push(
        scoreTrack4Deliverable({
          task,
          arm: "bare_run_python",
          deliverablePath: outPath,
          sourceHashesBefore: srcHashes,
          sourcePaths: srcPaths,
          complexObjectDisclosed: false,
          repoRoot,
        }),
      );
    } finally {
      fs.rmSync(bareTmp, { recursive: true, force: true });
    }

    // 2. Arm B: SheetLens v2 via real WorkerSupervisor + transform_workbook + Post-Write Gate
    const v2Tmp = fs.mkdtempSync(path.join(os.tmpdir(), `t4-v2-${task.id}-`));
    const sessionDir = path.join(v2Tmp, "session");
    fs.mkdirSync(sessionDir, { recursive: true });
    const srcPaths: Record<string, string> = {};
    const srcHashes: Record<string, string> = {};
    const orderedPaths: string[] = [];
    task.workbooks.forEach((rel, idx) => {
      const srcOrig = path.join(repoRoot, "eval", "transform", rel);
      const dest = path.join(v2Tmp, `src_${idx + 1}${path.extname(rel)}`);
      fs.copyFileSync(srcOrig, dest);
      fs.chmodSync(dest, 0o444);
      const key = `wb_0${idx + 1}`;
      srcPaths[key] = dest;
      srcHashes[key] = sha256File(dest);
      orderedPaths.push(dest);
    });

    const supervisor = new WorkerSupervisor({
      sessionDir,
      workbookPath: orderedPaths[0],
    });
    try {
      await supervisor.start();
      for (let i = 1; i < orderedPaths.length; i++) {
        await supervisor.addWorkbook({ path: orderedPaths[i] });
      }
      const res = await supervisor.call("transform_workbook", {
        output_filename: `${task.id}_v2.xlsx`,
        write_mode: task.category === "complex_object_rebuild" ? "copy_augment" : task.expected_write_mode,
        base_workbook_id: "wb_01",
        source_workbook_ids: orderedPaths.map((_, i) => `wb_0${i + 1}`),
        python_script: buildSheetLensTransformScript(task),
        description: task.title,
      });

      const data = res.data as Record<string, any>;
      const deliverablePath = typeof data.deliverable_path === "string" ? data.deliverable_path : null;
      const disclosed = Boolean(data.complex_object_disclosure);

      scores.push(
        scoreTrack4Deliverable({
          task,
          arm: "sheetlens_v2",
          deliverablePath,
          sourceHashesBefore: srcHashes,
          sourcePaths: srcPaths,
          complexObjectDisclosed: disclosed,
          repoRoot,
        }),
      );
    } finally {
      await supervisor.close();
      // Restore write permission before cleanup
      for (const p of orderedPaths) {
        try {
          fs.chmodSync(p, 0o644);
        } catch {
          // ignore
        }
      }
      fs.rmSync(v2Tmp, { recursive: true, force: true });
    }
  }

  const bareSummary = summarizeTrack4Arm(
    "bare_run_python",
    scores.filter((s) => s.arm === "bare_run_python"),
  );
  const sheetlensV2Summary = summarizeTrack4Arm(
    "sheetlens_v2",
    scores.filter((s) => s.arm === "sheetlens_v2"),
  );
  const markdown = formatTrack4ComparisonMarkdown(bareSummary, sheetlensV2Summary);

  return { bareSummary, sheetlensV2Summary, scores, markdown };
}
