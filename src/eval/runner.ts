import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createPlaceholderModel } from "../runtime/sheetlens-runtime.js";
import {
  computeFileSha256,
  createReadOnlyWorkbookCopy,
  runArmOnTask,
} from "./arms.js";
import { loadEvalTasks, type TrackSelection } from "./loaders.js";
import { writeEvalReports, type EvalReportArtifacts } from "./report.js";
import { aggregateTrackScores } from "./scorers.js";
import {
  ALL_ARMS,
  EVAL_MAX_TURNS,
  EVAL_TEMPERATURE,
  type ArmId,
  type ArmTaskResult,
  type EvalRunReport,
  type EvalTask,
  type EvalTrack,
} from "./types.js";

export type EvalStreamFnFactory = (task: EvalTask, arm: ArmId) => StreamFn;

export interface EvalRunnerOptions {
  track: TrackSelection;
  arms?: ArmId[];
  outDir: string;
  dryRun?: boolean;
  mimotableSmoke?: boolean;
  syntheticManifestPath?: string;
  mimotableManifestPath?: string;
  hitabManifestPath?: string;
  limit?: number;
  maxTurns?: number;
  concurrency?: number;
  model?: Model<Api>;
  streamFn?: StreamFn;
  streamFnFactory?: EvalStreamFnFactory;
  criticModel?: Model<Api>;
  criticStreamFn?: StreamFn;
  repoRoot?: string;
  pythonExecutable?: string;
  onProgress?: (message: string) => void;
}

export interface EvalRunnerOutput {
  report: EvalRunReport;
  artifacts: EvalReportArtifacts;
  validatedTasks: {
    synthetic: EvalTask[];
    mimotable: EvalTask[];
    hitab: EvalTask[];
  };
}

function verifyWorkbookAndReadOnlyCopy(repoRoot: string, task: EvalTask): void {
  const srcPath = path.resolve(repoRoot, task.workbook_rel_path);
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Task '${task.task_id}' workbook missing: ${srcPath}`);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-dry-copy-"));
  try {
    const before = computeFileSha256(srcPath);
    const { copyPath, sha256: copySha } = createReadOnlyWorkbookCopy(srcPath, tmpDir);
    if (copySha !== before) {
      throw new Error(`Read-only copy SHA mismatch for ${task.task_id}`);
    }
    const mode = fs.statSync(copyPath).mode & 0o777;
    if ((mode & 0o222) !== 0) {
      throw new Error(`Expected read-only permissions on copy ${copyPath}, got ${mode.toString(8)}`);
    }
    fs.chmodSync(copyPath, 0o644);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runEvaluation(options: EvalRunnerOptions): Promise<EvalRunnerOutput> {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : process.cwd();
  const armsRun: ArmId[] = options.arms && options.arms.length > 0 ? options.arms : [...ALL_ARMS];
  const maxTurns = options.maxTurns ?? EVAL_MAX_TURNS;
  const dryRun = Boolean(options.dryRun);
  const model = options.model ?? createPlaceholderModel("eval-model");

  const loaded = loadEvalTasks({
    track: options.track,
    mimotableSmoke: options.mimotableSmoke,
    syntheticManifestPath: options.syntheticManifestPath,
    mimotableManifestPath: options.mimotableManifestPath,
    hitabManifestPath: options.hitabManifestPath,
    limit: options.limit,
    repoRoot,
    pythonExecutable: options.pythonExecutable,
  });

  const tracksToRun: Array<{ key: EvalTrack; tasks: EvalTask[] }> = [];
  if (loaded.synthetic.length > 0) {
    tracksToRun.push({ key: "synthetic", tasks: loaded.synthetic });
  }
  if (loaded.mimotable.length > 0) {
    tracksToRun.push({ key: "mimotable", tasks: loaded.mimotable });
  }
  if (loaded.hitab.length > 0) {
    tracksToRun.push({ key: "hitab", tasks: loaded.hitab });
  }

  if (tracksToRun.length === 0) {
    throw new Error(`No evaluation tasks loaded for track='${options.track}'.`);
  }

  for (const { tasks } of tracksToRun) {
    for (const task of tasks) {
      verifyWorkbookAndReadOnlyCopy(repoRoot, task);
    }
  }

  const report: EvalRunReport = {
    generated_at: new Date().toISOString(),
    dry_run: dryRun,
    model_id: `${model.provider}/${model.id}`,
    temperature: EVAL_TEMPERATURE,
    max_turns: maxTurns,
    arms_run: armsRun,
    tracks: {},
  };

  if (dryRun) {
    for (const { key, tasks } of tracksToRun) {
      report.tracks[key] = aggregateTrackScores(key, tasks, [], armsRun);
      options.onProgress?.(
        `[dry-run] validated track=${key} tasks=${tasks.length} arms=[${armsRun.join(", ")}]`,
      );
    }
    const artifacts = writeEvalReports(options.outDir, report);
    return { report, artifacts, validatedTasks: loaded };
  }

  if (!options.streamFn && !options.streamFnFactory) {
    throw new Error("runEvaluation requires streamFn or streamFnFactory when dryRun is false");
  }

  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));

  for (const { key, tasks } of tracksToRun) {
    const jobs: Array<{ task: EvalTask; arm: ArmId; index: number }> = [];
    for (const task of tasks) {
      for (const arm of armsRun) {
        jobs.push({ task, arm, index: jobs.length });
      }
    }
    const trackResults: ArmTaskResult[] = new Array(jobs.length);
    let nextJob = 0;
    const workerCount = Math.min(concurrency, jobs.length);

    const runWorker = async () => {
      while (nextJob < jobs.length) {
        const current = jobs[nextJob];
        nextJob += 1;
        const { task, arm, index } = current;
        const streamFn = options.streamFnFactory
          ? options.streamFnFactory(task, arm)
          : options.streamFn!;
        options.onProgress?.(`[eval] track=${key} task=${task.task_id} arm=${arm}`);
        const res = await runArmOnTask({
          task,
          arm,
          model,
          streamFn,
          criticModel: options.criticModel,
          criticStreamFn: options.criticStreamFn,
          repoRoot,
          pythonExecutable: options.pythonExecutable,
          maxTurns,
          temperature: EVAL_TEMPERATURE,
        });
        if (res.source_sha256_before !== res.source_sha256_after) {
          throw new Error(
            `Read-only parity violation: workbook copy modified during ${task.task_id} (${arm})`,
          );
        }
        trackResults[index] = res;
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    report.tracks[key] = aggregateTrackScores(key, tasks, trackResults, armsRun);
  }

  const artifacts = writeEvalReports(options.outDir, report);
  return { report, artifacts, validatedTasks: loaded };
}
