import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createFauxCore, type FauxResponseStep } from "@earendil-works/pi-ai";

export function createTempWorkspace(prefix = "sheetlens-ts-"): {
  dir: string;
  sessionDir: string;
  workbookPath: string;
  cleanWorkbookPath: string;
  cleanup: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const sessionDir = path.join(dir, "session");
  fs.mkdirSync(sessionDir, { recursive: true });
  const workbookPath = path.join(dir, "dirty_sales.xlsx");
  const cleanWorkbookPath = path.join(dir, "clean.xlsx");

  const repoRoot = process.cwd();
  const pyBin = path.join(repoRoot, ".venv", "bin", "python");
  const pythonPath = [path.join(repoRoot, "python"), path.join(repoRoot, "tests", "python")].join(path.delimiter);

  execFileSync(
    pyBin,
    [
      "-c",
      `from pathlib import Path; import fixture_builder as fb; fb.build_dirty_xlsx(Path(${JSON.stringify(workbookPath)})); fb.build_clean_xlsx(Path(${JSON.stringify(cleanWorkbookPath)}))`,
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, PYTHONPATH: pythonPath },
    },
  );

  return {
    dir,
    sessionDir,
    workbookPath,
    cleanWorkbookPath,
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function createScriptedStream(steps: FauxResponseStep[]) {
  const faux = createFauxCore({});
  faux.setResponses(steps);
  const streamFn: StreamFn = (model, context, options) => faux.streamSimple(model, context, options);
  return {
    faux,
    model: faux.getModel(),
    streamFn,
  };
}

export function seamPythonPath(): string {
  const repoRoot = process.cwd();
  return [
    path.join(repoRoot, "python"),
    path.join(repoRoot, "tests", "python"),
    path.join(repoRoot, "tests", "ts", "fixtures"),
  ].join(path.delimiter);
}
