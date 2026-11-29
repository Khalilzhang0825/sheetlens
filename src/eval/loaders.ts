import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { EvalTask, EvalTrack } from "./types.js";

export type TrackSelection = EvalTrack | "both";

export interface LoadEvalTasksOptions {
  track: TrackSelection;
  mimotableSmoke?: boolean;
  syntheticManifestPath?: string;
  mimotableManifestPath?: string;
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
} {
  const repoRoot = resolveRepoRoot(options.repoRoot);
  const applyLimit = (tasks: EvalTask[]) =>
    options.limit && options.limit > 0 ? tasks.slice(0, options.limit) : tasks;

  const synthetic =
    options.track === "synthetic" || options.track === "both"
      ? applyLimit(
          loadSyntheticTasks({
            manifestPath: options.syntheticManifestPath,
            repoRoot,
          }),
        )
      : [];

  const mimotable =
    options.track === "mimotable" || options.track === "both"
      ? applyLimit(
          loadMiMoTableTasks({
            smoke: options.mimotableSmoke,
            manifestPath: options.mimotableManifestPath,
            repoRoot,
            pythonExecutable: options.pythonExecutable,
          }),
        )
      : [];

  return { synthetic, mimotable };
}
