import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type Track4Category =
  | "multi_file_consolidation"
  | "template_copy_augment"
  | "complex_object_rebuild"
  | "cross_workbook_reconciliation";

export interface Track4TargetCell {
  sheet: string;
  cell: string;
  expected_value: number | string;
  tolerance?: number;
  require_formula?: boolean;
}

export interface Track4Task {
  id: string;
  category: Track4Category;
  title: string;
  workbooks: string[];
  prompt: string;
  expected_write_mode: "copy_augment" | "clean_rebuild";
  require_complex_object_disclosure: boolean;
  expected_sheets: string[];
  expected_target_cells: Track4TargetCell[];
  expected_reconciliation_buckets?: {
    left_only: number;
    right_only: number;
    value_delta: number;
    suspected_key_collision: number;
    net_delta: number;
  };
}

export interface Track4Manifest {
  suite: string;
  version: string;
  task_count: number;
  categories: Record<Track4Category, number>;
  tasks: Track4Task[];
}

export interface Track4TaskScore {
  taskId: string;
  category: Track4Category;
  arm: "bare_run_python" | "sheetlens_v2";
  formulaEvalZeroError: boolean;
  formulaErrors: string[];
  targetCellExactness: number; // 0..1
  targetCellsPassed: number;
  targetCellsTotal: number;
  layoutHygienePass: boolean;
  layoutFailures: string[];
  sourceZeroMutation: boolean;
  mutatedSources: string[];
  complexObjectDisclosed: boolean;
  recalcStatus: string;
  deliverablePath: string | null;
}

export interface Track4ArmSummary {
  arm: "bare_run_python" | "sheetlens_v2";
  taskCount: number;
  formulaEvalZeroErrorRate: number;
  targetCellExactnessRate: number;
  verifyXlsxLayoutHygienePassRate: number;
  sourceZeroMutationRate: number;
  complexObjectDisclosureRate: number;
  byCategory: Record<
    Track4Category,
    {
      taskCount: number;
      formulaEvalZeroErrorRate: number;
      targetCellExactnessRate: number;
      verifyXlsxLayoutHygienePassRate: number;
      sourceZeroMutationRate: number;
    }
  >;
}

export function sha256File(filePath: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

export function loadTrack4Manifest(repoRoot = process.cwd()): Track4Manifest {
  const manifestPath = path.join(repoRoot, "eval", "transform", "manifest.json");
  return JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Track4Manifest;
}

export function scoreTrack4Deliverable(opts: {
  task: Track4Task;
  arm: "bare_run_python" | "sheetlens_v2";
  deliverablePath: string | null;
  sourceHashesBefore: Record<string, string>;
  sourcePaths: Record<string, string>;
  complexObjectDisclosed: boolean;
  repoRoot?: string;
}): Track4TaskScore {
  const repoRoot = opts.repoRoot ?? process.cwd();
  const mutatedSources: string[] = [];
  for (const [key, beforeHash] of Object.entries(opts.sourceHashesBefore)) {
    const filePath = opts.sourcePaths[key];
    if (!filePath || !fs.existsSync(filePath) || sha256File(filePath) !== beforeHash) {
      mutatedSources.push(key);
    }
  }

  if (!opts.deliverablePath || !fs.existsSync(opts.deliverablePath)) {
    return {
      taskId: opts.task.id,
      category: opts.task.category,
      arm: opts.arm,
      formulaEvalZeroError: false,
      formulaErrors: ["DELIVERABLE_MISSING"],
      targetCellExactness: 0,
      targetCellsPassed: 0,
      targetCellsTotal: opts.task.expected_target_cells.length,
      layoutHygienePass: false,
      layoutFailures: ["DELIVERABLE_MISSING"],
      sourceZeroMutation: mutatedSources.length === 0,
      mutatedSources,
      complexObjectDisclosed: opts.task.require_complex_object_disclosure ? opts.complexObjectDisclosed : true,
      recalcStatus: "missing",
      deliverablePath: opts.deliverablePath,
    };
  }

  const pyBin = path.join(repoRoot, ".venv", "bin", "python");
  const raw = execFileSync(pyBin, ["-m", "sheetlens_engine.eval_track4_inspect"], {
    cwd: repoRoot,
    env: { ...process.env, PYTHONPATH: path.join(repoRoot, "python") },
    input: JSON.stringify({
      xlsx_path: opts.deliverablePath,
      target_cells: opts.task.expected_target_cells,
    }),
    encoding: "utf8",
  });
  const inspected = JSON.parse(raw) as {
    exists: boolean;
    formula_error_count: number;
    formula_errors: string[];
    layout_hygiene_pass: boolean;
    layout_failures: string[];
    recalc_status: string;
    target_results: Array<{ matched: boolean }>;
  };

  const totalTargets = inspected.target_results.length;
  const passedTargets = inspected.target_results.filter((r) => r.matched).length;

  return {
    taskId: opts.task.id,
    category: opts.task.category,
    arm: opts.arm,
    formulaEvalZeroError: inspected.formula_error_count === 0,
    formulaErrors: inspected.formula_errors,
    targetCellExactness: totalTargets > 0 ? passedTargets / totalTargets : 1,
    targetCellsPassed: passedTargets,
    targetCellsTotal: totalTargets,
    layoutHygienePass: inspected.layout_hygiene_pass,
    layoutFailures: inspected.layout_failures,
    sourceZeroMutation: mutatedSources.length === 0,
    mutatedSources,
    complexObjectDisclosed: opts.task.require_complex_object_disclosure ? opts.complexObjectDisclosed : true,
    recalcStatus: inspected.recalc_status,
    deliverablePath: opts.deliverablePath,
  };
}

export function summarizeTrack4Arm(
  arm: "bare_run_python" | "sheetlens_v2",
  scores: readonly Track4TaskScore[],
): Track4ArmSummary {
  const n = scores.length || 1;
  const avg = (fn: (s: Track4TaskScore) => number) =>
    Number((scores.reduce((acc, s) => acc + fn(s), 0) / n).toFixed(4));

  const categories: Track4Category[] = [
    "multi_file_consolidation",
    "template_copy_augment",
    "complex_object_rebuild",
    "cross_workbook_reconciliation",
  ];
  const byCategory = {} as Track4ArmSummary["byCategory"];
  for (const cat of categories) {
    const sub = scores.filter((s) => s.category === cat);
    const sn = sub.length || 1;
    byCategory[cat] = {
      taskCount: sub.length,
      formulaEvalZeroErrorRate: Number(
        (sub.filter((s) => s.formulaEvalZeroError).length / sn).toFixed(4),
      ),
      targetCellExactnessRate: Number(
        (sub.reduce((acc, s) => acc + s.targetCellExactness, 0) / sn).toFixed(4),
      ),
      verifyXlsxLayoutHygienePassRate: Number(
        (sub.filter((s) => s.layoutHygienePass).length / sn).toFixed(4),
      ),
      sourceZeroMutationRate: Number(
        (sub.filter((s) => s.sourceZeroMutation).length / sn).toFixed(4),
      ),
    };
  }

  return {
    arm,
    taskCount: scores.length,
    formulaEvalZeroErrorRate: avg((s) => (s.formulaEvalZeroError ? 1 : 0)),
    targetCellExactnessRate: avg((s) => s.targetCellExactness),
    verifyXlsxLayoutHygienePassRate: avg((s) => (s.layoutHygienePass ? 1 : 0)),
    sourceZeroMutationRate: avg((s) => (s.sourceZeroMutation ? 1 : 0)),
    complexObjectDisclosureRate: avg((s) => (s.complexObjectDisclosed ? 1 : 0)),
    byCategory,
  };
}

export function formatTrack4ComparisonMarkdown(
  bare: Track4ArmSummary,
  v2: Track4ArmSummary,
): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const lines = [
    "# Track 4 — Enterprise Multi-Workbook & Spreadsheet Transform Comparison",
    "",
    "| Arm | Tasks | Formula Zero-Error | Target Cell Exactness | `verify_xlsx` Layout Hygiene | Source Zero-Mutation | Complex-Object Disclosure |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| Bare \`run_python\` | ${bare.taskCount} | ${pct(bare.formulaEvalZeroErrorRate)} | ${pct(bare.targetCellExactnessRate)} | ${pct(bare.verifyXlsxLayoutHygienePassRate)} | ${pct(bare.sourceZeroMutationRate)} | ${pct(bare.complexObjectDisclosureRate)} |`,
    `| **SheetLens v2** | **${v2.taskCount}** | **${pct(v2.formulaEvalZeroErrorRate)}** | **${pct(v2.targetCellExactnessRate)}** | **${pct(v2.verifyXlsxLayoutHygienePassRate)}** | **${pct(v2.sourceZeroMutationRate)}** | **${pct(v2.complexObjectDisclosureRate)}** |`,
    "",
  ];
  return lines.join("\n");
}
