#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { resolveCliModelAndStream } from "../cli/model-resolver.js";
import type { TrackSelection } from "./loaders.js";
import { runEvaluation, type EvalStreamFnFactory } from "./runner.js";
import { ALL_ARMS, EVAL_MAX_TURNS, type ArmId } from "./types.js";

export interface EvalCliOptions {
  track: TrackSelection;
  arms: ArmId[];
  outDir: string;
  dryRun: boolean;
  mimotableSmoke: boolean;
  limit?: number;
  provider?: string;
  model?: string;
  maxTurns: number;
  concurrency: number;
}

export type ParseEvalCliResult =
  | { kind: "help"; helpText: string }
  | { kind: "run"; options: EvalCliOptions };

export class EvalCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalCliUsageError";
  }
}

export function formatEvalCliHelp(): string {
  return [
    "SheetLens — 3-Arm Ablation Evaluation Harness (Arm A / B / C / C+Critic)",
    "",
    "Usage:",
    "  npm run eval -- [options]",
    "",
    "Options:",
    "      --track <track>       synthetic (default) | mimotable | hitab | both | all",
    "      --arms <list>         Comma-separated: arm_a,arm_b,arm_c,arm_c_critic",
    "  -o, --out, --output-dir   Output directory for run_log.json, comparison.md, FAILURE_ANALYSIS.md",
    "      --dry-run             Validate manifests, read-only copies & parity without LLM calls",
    "      --mimotable-smoke     Use bundled offline MiMoTable smoke fixture (3 tasks)",
    "      --limit <n>           Limit tasks per track",
    "  -p, --provider <id>       LLM provider id",
    "  -m, --model <id>          Model id or provider/model",
    "      --max-turns <n>       Max turns per task (default: 15)",
    "      --concurrency <n>     Max concurrent task-arm runs (default: 1)",
    "  -h, --help                Show this help message",
  ].join("\n");
}

function readNext(argv: string[], idx: number, flag: string): string {
  const next = argv[idx + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new EvalCliUsageError(`Missing value for flag ${flag}`);
  }
  return next;
}

export function parseEvalCliArgs(argv: string[]): ParseEvalCliResult {
  let track: TrackSelection = "synthetic";
  let arms: ArmId[] = [...ALL_ARMS];
  let outDir = path.join(os.tmpdir(), `sheetlens-eval-${Date.now()}`);
  let dryRun = false;
  let mimotableSmoke = false;
  let limit: number | undefined;
  let provider: string | undefined;
  let model: string | undefined;
  let maxTurns = EVAL_MAX_TURNS;
  let concurrency = 1;

  const validArms = new Set<string>(ALL_ARMS);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { kind: "help", helpText: formatEvalCliHelp() };
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--mimotable-smoke") {
      mimotableSmoke = true;
      continue;
    }
    if (arg === "--track") {
      const val = readNext(argv, i, arg);
      i += 1;
      if (val !== "synthetic" && val !== "mimotable" && val !== "hitab" && val !== "both" && val !== "all") {
        throw new EvalCliUsageError(`Invalid --track '${val}'`);
      }
      track = val;
      continue;
    }
    if (arg === "--arms") {
      const raw = readNext(argv, i, arg);
      i += 1;
      const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length === 0 || parts.some((p) => !validArms.has(p))) {
        throw new EvalCliUsageError(`Invalid --arms '${raw}'`);
      }
      arms = parts as ArmId[];
      continue;
    }
    if (arg === "-o" || arg === "--out" || arg === "--output-dir") {
      outDir = path.resolve(readNext(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg === "--limit") {
      const n = Number(readNext(argv, i, arg));
      i += 1;
      if (!Number.isInteger(n) || n < 1) {
        throw new EvalCliUsageError("Invalid --limit (expected positive integer)");
      }
      limit = n;
      continue;
    }
    if (arg === "-p" || arg === "--provider") {
      provider = readNext(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg === "-m" || arg === "--model") {
      model = readNext(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg === "--max-turns") {
      const n = Number(readNext(argv, i, arg));
      i += 1;
      if (!Number.isInteger(n) || n < 1) {
        throw new EvalCliUsageError("Invalid --max-turns (expected positive integer)");
      }
      maxTurns = n;
      continue;
    }
    if (arg === "--concurrency") {
      const n = Number(readNext(argv, i, arg));
      i += 1;
      if (!Number.isInteger(n) || n < 1) {
        throw new EvalCliUsageError("Invalid --concurrency (expected positive integer)");
      }
      concurrency = n;
      continue;
    }
    throw new EvalCliUsageError(`Unknown argument: ${arg}`);
  }

  return {
    kind: "run",
    options: {
      track,
      arms,
      outDir,
      dryRun,
      mimotableSmoke,
      limit,
      provider,
      model,
      maxTurns,
      concurrency,
    },
  };
}

export interface EvalCliDeps {
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  model?: Model<Api>;
  streamFn?: StreamFn;
  streamFnFactory?: EvalStreamFnFactory;
  repoRoot?: string;
}

export async function runEvalCli(
  argv: string[],
  deps: EvalCliDeps = {},
): Promise<{ exitCode: number }> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;

  let parsed: ParseEvalCliResult;
  try {
    parsed = parseEvalCliArgs(argv);
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return { exitCode: 1 };
  }

  if (parsed.kind === "help") {
    stdout.write(`${parsed.helpText}\n`);
    return { exitCode: 0 };
  }

  const opts = parsed.options;
  let model = deps.model;
  let streamFn = deps.streamFn;

  if (!opts.dryRun && !streamFn && !deps.streamFnFactory) {
    try {
      const resolved = await resolveCliModelAndStream({
        provider: opts.provider,
        model: opts.model,
      });
      model = model ?? resolved.model;
      streamFn = resolved.streamFn;
    } catch (err) {
      stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return { exitCode: 1 };
    }
  }

  try {
    const out = await runEvaluation({
      track: opts.track,
      arms: opts.arms,
      outDir: opts.outDir,
      dryRun: opts.dryRun,
      mimotableSmoke: opts.mimotableSmoke,
      limit: opts.limit,
      maxTurns: opts.maxTurns,
      concurrency: opts.concurrency,
      model,
      streamFn,
      streamFnFactory: deps.streamFnFactory,
      repoRoot: deps.repoRoot,
      onProgress: (msg) => stderr.write(`${msg}\n`),
    });

    stdout.write(
      [
        `Evaluation complete (${out.report.dry_run ? "DRY_RUN" : "EVAL"}).`,
        `- run_log: ${out.artifacts.runLogPath}`,
        `- comparison: ${out.artifacts.comparisonPath}`,
        `- failure_analysis: ${out.artifacts.failureAnalysisPath}`,
        "",
      ].join("\n"),
    );
    return { exitCode: 0 };
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return { exitCode: 1 };
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  const { exitCode } = await runEvalCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
