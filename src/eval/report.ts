import fs from "node:fs";
import path from "node:path";
import {
  EVAL_BUCKETS,
  type ArmBucketMetrics,
  type ArmId,
  type EvalBucket,
  type EvalRunReport,
  type FailureModeCategory,
  type TrackEvaluationReport,
} from "./types.js";

const ARM_LABELS: Record<ArmId, string> = {
  arm_a: "Arm A (Bare Pi + run_python)",
  arm_b: "Arm B (Bare Pi + Checklist Prompt)",
  arm_c: "Arm C (SheetLens)",
  arm_c_critic: "Arm C + Critic (--verify)",
};

const FAILURE_CATEGORIES: readonly FailureModeCategory[] = [
  "silent_double_count",
  "formula_error_hallucination",
  "missing_provenance",
  "missed_ambiguity",
  "critic_conflict",
  "wrong_answer_disclosed",
  "runtime_or_tool_error",
];

function fmtPct(v: number | null): string {
  if (v === null) return "N/A";
  return `${(v * 100).toFixed(1)}%`;
}

function renderBucketTable(
  trackReport: TrackEvaluationReport,
  bucket: EvalBucket | "Overall",
  armsRun: readonly ArmId[],
): string[] {
  const lines: string[] = [
    `### Bucket: ${bucket}`,
    "",
    "| Arm | Tasks | Accuracy | Silent Error Rate | Provenance Acc | Ambiguity F1 | Mean Tokens (In/Out) | Mean Latency |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const arm of armsRun) {
    const armData = trackReport.arms[arm];
    const m: ArmBucketMetrics | undefined =
      bucket === "Overall" ? armData?.overall : armData?.buckets[bucket];
    if (!m || m.task_count === 0) {
      continue;
    }
    lines.push(
      `| ${ARM_LABELS[arm]} | ${m.task_count} | ${fmtPct(m.accuracy)} (${m.accurate_count}/${m.task_count}) | ${fmtPct(m.silent_error_rate)} (${m.silent_error_count}/${m.task_count}) | ${fmtPct(m.provenance_accuracy)} | ${fmtPct(m.ambiguity_f1)} | ${m.mean_total_tokens} (${m.mean_input_tokens}/${m.mean_output_tokens}) | ${m.mean_latency_ms}ms |`,
    );
  }
  lines.push("");
  return lines;
}

export function formatComparisonMarkdown(report: EvalRunReport): string {
  const lines: string[] = [
    "# SheetLens 3-Arm Ablation Comparison Report",
    "",
    `- Generated At: \`${report.generated_at}\``,
    `- Mode: \`${report.dry_run ? "DRY_RUN" : "EVAL"}\``,
    `- Model: \`${report.model_id}\``,
    `- Parity Controls: \`temperature=${report.temperature}\`, \`max_turns=${report.max_turns}\``,
    `- Arms: ${report.arms_run.map((a) => `\`${a}\``).join(", ")}`,
    "",
  ];

  for (const trackKey of ["synthetic", "mimotable", "hitab"] as const) {
    const trackReport = report.tracks[trackKey];
    if (!trackReport) continue;

    const title =
      trackKey === "synthetic"
        ? "Track 1: Synthetic Enterprise Dirty Suite"
        : trackKey === "mimotable"
          ? "Track 2: MiMoTable Curated Read-Only Subset"
          : "Track 3: Microsoft HiTab Hierarchical Tables (ACL 2022)";

    lines.push(`## ${title} (n=${trackReport.task_count})`);
    lines.push("");

    if (report.dry_run) {
      lines.push("_Dry-run validation completed (0 LLM calls executed)._");
      lines.push("");
      continue;
    }

    lines.push(...renderBucketTable(trackReport, "Overall", report.arms_run));
    for (const bucket of EVAL_BUCKETS) {
      const hasBucket = report.arms_run.some(
        (arm) => (trackReport.arms[arm]?.buckets[bucket]?.task_count ?? 0) > 0,
      );
      if (hasBucket) {
        lines.push(...renderBucketTable(trackReport, bucket, report.arms_run));
      }
    }
  }

  return lines.join("\n");
}

export function formatFailureAnalysisMarkdown(report: EvalRunReport): string {
  const lines: string[] = [
    "# SheetLens Ablation Failure Analysis",
    "",
    `- Generated At: \`${report.generated_at}\``,
    `- Mode: \`${report.dry_run ? "DRY_RUN" : "EVAL"}\``,
    `- Model: \`${report.model_id}\``,
    "",
  ];

  if (report.dry_run) {
    lines.push("_Dry-run completed; run live or scripted evaluation to populate per-arm failure breakdowns._");
    lines.push("");
    return lines.join("\n");
  }

  for (const trackKey of ["synthetic", "mimotable", "hitab"] as const) {
    const trackReport = report.tracks[trackKey];
    if (!trackReport) continue;

    lines.push(`## Track: ${trackKey}`);
    lines.push("");

    for (const arm of report.arms_run) {
      const armResults = trackReport.scored_results.filter(
        (r) => r.arm === arm && r.failure_categories.length > 0,
      );
      lines.push(`### ${ARM_LABELS[arm]} — ${armResults.length} task(s) with failures`);
      lines.push("");

      if (armResults.length === 0) {
        lines.push("- No failures recorded.");
        lines.push("");
        continue;
      }

      for (const cat of FAILURE_CATEGORIES) {
        const matching = armResults.filter((r) => r.failure_categories.includes(cat));
        if (matching.length === 0) continue;
        lines.push(`#### Category: \`${cat}\` (${matching.length})`);
        for (const item of matching) {
          lines.push(
            `- \`${item.task_id}\` [${item.bucket}]: accuracy=${item.accurate} (${item.accuracy_reason}); silent_error=${item.silent_error}; prov=${item.provenance_evaluated ? item.provenance_accurate : "n/a"} (${item.provenance_reason})`,
          );
        }
        lines.push("");
      }
    }
  }

  return lines.join("\n");
}

export interface EvalReportArtifacts {
  runLogPath: string;
  comparisonPath: string;
  failureAnalysisPath: string;
}

export function writeEvalReports(
  outDir: string,
  report: EvalRunReport,
): EvalReportArtifacts {
  fs.mkdirSync(outDir, { recursive: true });
  const runLogPath = path.join(outDir, "run_log.json");
  const comparisonPath = path.join(outDir, "comparison.md");
  const failureAnalysisPath = path.join(outDir, "FAILURE_ANALYSIS.md");

  fs.writeFileSync(runLogPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  fs.writeFileSync(comparisonPath, formatComparisonMarkdown(report), "utf8");
  fs.writeFileSync(failureAnalysisPath, formatFailureAnalysisMarkdown(report), "utf8");

  return {
    runLogPath,
    comparisonPath,
    failureAnalysisPath,
  };
}
