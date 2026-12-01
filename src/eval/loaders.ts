import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { EvalTask, EvalTrack } from "./types.js";

export type TrackSelection = EvalTrack | "both" | "all";

export interface LoadEvalTasksOptions {
  track: TrackSelection;
  mimotableSmoke?: boolean;
  syntheticManifestPath?: string;
  mimotableManifestPath?: string;
  hitabManifestPath?: string;
  limit?: number;
  repoRoot?: string;
  pythonExecutable?: string;
}

function resolveRepoRoot(explicit?: string): string {
  return explicit ? path.resolve(explicit) : process.cwd();
}

function resolvePythonBin(repoRoot: string, explicit?: string): string {
  if (explicit) return explicit;
  const venvPy = path.join(repoRoot, ".venv", "bin", "python");
  return fs.existsSync(venvPy) ? venvPy : "python3";
}

export function loadSyntheticTasks(options: {
  manifestPath?: string;
  repoRoot?: string;
} = {}): EvalTask[] {
  const repoRoot = resolveRepoRoot(options.repoRoot);
  const manifestPath = options.manifestPath
    ? path.resolve(options.manifestPath)
    : path.join(repoRoot, "eval", "synthetic", "manifest.json");
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    track?: string;
    tasks: EvalTask[];
  };
  if (raw.track !== "synthetic" || !Array.isArray(raw.tasks)) {
    throw new Error(`Invalid synthetic manifest at ${manifestPath}`);
  }
  return raw.tasks;
}

export function loadHiTabTasks(options: {
  manifestPath?: string;
  repoRoot?: string;
} = {}): EvalTask[] {
  const repoRoot = resolveRepoRoot(options.repoRoot);
  const manifestPath = options.manifestPath
    ? path.resolve(options.manifestPath)
    : path.join(repoRoot, "eval", "hitab", "manifest.json");
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    track?: string;
    tasks: EvalTask[];
  };
  if (raw.track !== "hitab" || !Array.isArray(raw.tasks)) {
    throw new Error(`Invalid HiTab manifest at ${manifestPath}`);
  }
  return raw.tasks;
}

export function loadMiMoTableTasks(options: {
  smoke?: boolean;
  manifestPath?: string;
  repoRoot?: string;
  pythonExecutable?: string;
} = {}): EvalTask[] {
  const repoRoot = resolveRepoRoot(options.repoRoot);
  const pyBin = resolvePythonBin(repoRoot, options.pythonExecutable);
  const adapterDir = path.join(repoRoot, "eval", "mimotable");

  const pySnippet = options.smoke
    ? "import json, adapter; print(json.dumps(adapter.load_smoke_tasks(), ensure_ascii=False))"
    : options.manifestPath
      ? `import json, adapter; print(json.dumps(adapter.load_tasks(${JSON.stringify(path.resolve(options.manifestPath))}), ensure_ascii=False))`
      : "import json, adapter; print(json.dumps(adapter.load_tasks(), ensure_ascii=False))";

  const stdout = execFileSync(pyBin, ["-c", pySnippet], {
    cwd: repoRoot,
    env: { ...process.env, PYTHONPATH: adapterDir },
    encoding: "utf8",
  });
  const tasks = JSON.parse(stdout) as EvalTask[];
  if (!Array.isArray(tasks)) {
    throw new Error("MiMoTable adapter did not return a task array");
  }
  return tasks;
}

/**
 * Loads evaluation tasks strictly separated by track (`synthetic` vs `mimotable`).
 */
export function loadEvalTasks(options: LoadEvalTasksOptions): {
  synthetic: EvalTask[];
  mimotable: EvalTask[];
  hitab: EvalTask[];
} {
  const repoRoot = resolveRepoRoot(options.repoRoot);
  // When limiting a multi-workbook suite, sample round-robin across workbooks and
  // stratify difficulty buckets (Ambiguity -> Open-Ended -> Messy -> Clean) so small
  // runs cover dirty-table traps instead of only warmup `t1` lookups.
  const applyLimit = (tasks: EvalTask[]) => {
    if (!options.limit || options.limit <= 0 || options.limit >= tasks.length) {
      return tasks;
    }
    const bucketRank = (t: EvalTask): number => {
      if (t.is_ambiguity_task) return 0;
      if (t.bucket === "Open-Ended") return 1;
      if (t.bucket === "Messy") return 2;
      return 3;
    };
    const groups = new Map<string, EvalTask[]>();
    for (const task of tasks) {
      const key = task.workbook_rel_path || task.task_id;
      const list = groups.get(key) ?? [];
      list.push(task);
      groups.set(key, list);
    }
    for (const list of groups.values()) {
      list.sort((a, b) => {
        const diff = bucketRank(a) - bucketRank(b);
        return diff !== 0 ? diff : a.task_id.localeCompare(b.task_id);
      });
    }
    const picked: EvalTask[] = [];
    const buckets = [...groups.values()];
    let round = 0;
    while (picked.length < options.limit) {
      let added = false;
      for (const b of buckets) {
        if (round < b.length) {
          picked.push(b[round]);
          added = true;
          if (picked.length >= options.limit) break;
        }
      }
      if (!added) break;
      round += 1;
    }
    return picked;
  };

  const synthetic =
    options.track === "synthetic" || options.track === "both" || options.track === "all"
      ? applyLimit(
          loadSyntheticTasks({
            manifestPath: options.syntheticManifestPath,
            repoRoot,
          }),
        )
      : [];

  const mimotable =
    options.track === "mimotable" || options.track === "both" || options.track === "all"
      ? applyLimit(
          loadMiMoTableTasks({
            smoke: options.mimotableSmoke,
            manifestPath: options.mimotableManifestPath,
            repoRoot,
            pythonExecutable: options.pythonExecutable,
          }),
        )
      : [];

  const hitab =
    options.track === "hitab" || options.track === "all"
      ? applyLimit(
          loadHiTabTasks({
            manifestPath: options.hitabManifestPath,
            repoRoot,
          }),
        )
      : [];

  return { synthetic, mimotable, hitab };
}
