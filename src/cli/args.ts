import type { PresenterLocale } from "../runtime/presenter.js";
import type { ThinkingLevelOption } from "../runtime/sheetlens-runtime.js";

export type CliMode = "interactive" | "eval";

export interface CliOptions {
  workbookPath: string;
  workbookPaths?: string[];
  question: string;
  outDir?: string;
  sessionsDir?: string;
  verify: boolean;
  mode: CliMode;
  provider?: string;
  model?: string;
  maxTurns: number;
  thinkingLevel?: ThinkingLevelOption;
  locale?: PresenterLocale;
  playbooks?: string[];
  recipePath?: string;
  traceReplay?: boolean;
  exportHtmlTrace?: string;
}

export interface CliReplOptions {
  workbookPath?: string;
  workbookPaths?: string[];
  outDir?: string;
  sessionsDir?: string;
  verify: boolean;
  mode: CliMode;
  provider?: string;
  model?: string;
  maxTurns: number;
  thinkingLevel?: ThinkingLevelOption;
  locale: PresenterLocale;
  playbooks?: string[];
  recipePath?: string;
  resume?: string | boolean;
  continueSession?: boolean;
  initialQuestion?: string;
}

export type ParseCliResult =
  | { kind: "help"; helpText: string }
  | { kind: "run"; options: CliOptions }
  | { kind: "repl"; options: CliReplOptions };

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

const VALID_THINKING_LEVELS = new Set<ThinkingLevelOption>([
  "auto",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

function parseThinkingLevel(raw: string): ThinkingLevelOption {
  const lower = raw.trim().toLowerCase() as ThinkingLevelOption;
  if (!VALID_THINKING_LEVELS.has(lower)) {
    throw new CliUsageError(
      `Invalid --thinking '${raw}' (expected one of: auto, off, minimal, low, medium, high, xhigh)`,
    );
  }
  return lower;
}

function parseLocale(raw: string): PresenterLocale {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "zh-cn" || lower === "zh") {
    return "zh-CN";
  }
  if (lower === "en-us" || lower === "en") {
    return "en-US";
  }
  throw new CliUsageError(`Invalid --locale '${raw}' (expected 'zh-CN' or 'en-US')`);
}

function looksLikeWorkbookPath(token: string): boolean {
  const lower = token.toLowerCase();
  return lower.endsWith(".xlsx") || lower.endsWith(".xlsm") || lower.endsWith(".csv");
}

export function formatCliHelp(): string {
  return [
    "SheetLens — Autonomous Messy-Spreadsheet Investigation Agent",
    "",
    "Usage:",
    "  npm run cli -- --workbook <file.xlsx|file.csv> --question <text> [options]",
    "  npm run cli -- <file.xlsx|file.csv> <question> [options]",
    "  npm run cli -- [file.xlsx|file.csv] [--repl] [--resume [id]] [--continue]",
    "",
    "Options:",
    "  -w, --workbook <path>       Input .xlsx/.xlsm/.csv workbook path (repeatable or comma-separated)",
    "  -q, --question <text>       Investigation or analytical question (omit for interactive REPL)",
    "      --playbook <name>       Preload a Domain Playbook by name (repeatable or comma-separated)",
    "      --recipe <path>         Load a portable Table Recipe (recipe.json) with schema-drift detection",
    "  -o, --out, --output-dir <d> Session & deliverables output directory",
    "      --sessions-dir <dir>    Persistent sessions root directory (default: .sheetlens/sessions)",
    "      --repl                  Start interactive multi-turn CLI REPL",
    "      --resume [id]           Resume a saved session by ID (or list/resume latest)",
    "      --continue              Continue the most recent saved session",
    "      --thinking <level>      Reasoning level: auto | off | minimal | low | medium | high | xhigh",
    "      --locale <zh-CN|en-US>  Semantic presenter locale (default: zh-CN)",
    "      --verify                Enable Independent Critic verification (--verify mode)",
    "      --mode <mode>           Clarification mode: interactive (default) | eval",
    "  -p, --provider <id>         LLM provider id (e.g. anthropic, openai, google)",
    "  -m, --model <id>            Model id or provider/model (e.g. openai/gpt-4o)",
    "      --max-turns <n>         Maximum Analyst turns (default: 15)",
    "      --trace-replay          Embed collapsible investigation trace replay into HTML Evidence Reports",
    "      --export-html-trace <f> Export standalone offline HTML Evidence & Trace Replay report to <f>",
    "  -h, --help                  Show this help message",
  ].join("\n");
}

function readNextValue(argv: string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new CliUsageError(`Missing value for flag ${flag}`);
  }
  return next;
}

function pushCommaSeparated(target: string[], raw: string, flag: string, deduplicate = false): void {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) {
    throw new CliUsageError(`Missing value for flag ${flag}`);
  }
  for (const part of parts) {
    if (!deduplicate || !target.includes(part)) {
      target.push(part);
    }
  }
}

export function parseCliArgs(argv: string[]): ParseCliResult {
  const workbookPaths: string[] = [];
  const playbooks: string[] = [];
  let recipePath: string | undefined;
  let usedWorkbookFlag = false;
  let question: string | undefined;
  let outDir: string | undefined;
  let sessionsDir: string | undefined;
  let verify = false;
  let mode: CliMode = "interactive";
  let provider: string | undefined;
  let model: string | undefined;
  let maxTurns = 15;
  let traceReplay = false;
  let exportHtmlTrace: string | undefined;
  let repl = false;
  let thinkingLevel: ThinkingLevelOption | undefined;
  let locale: PresenterLocale | undefined;
  let resume: string | boolean | undefined;
  let continueSession = false;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { kind: "help", helpText: formatCliHelp() };
    }
    if (arg === "--verify") {
      verify = true;
      continue;
    }
    if (arg === "--repl") {
      repl = true;
      continue;
    }
    if (arg === "--continue") {
      continueSession = true;
      continue;
    }
    if (arg === "--resume") {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-") && !looksLikeWorkbookPath(next)) {
        resume = next;
        i += 1;
      } else {
        resume = true;
      }
      continue;
    }
    if (arg.startsWith("--resume=")) {
      const val = arg.slice("--resume=".length).trim();
      resume = val.length > 0 ? val : true;
      continue;
    }
    if (arg === "--thinking") {
      thinkingLevel = parseThinkingLevel(readNextValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg.startsWith("--thinking=")) {
      thinkingLevel = parseThinkingLevel(arg.slice("--thinking=".length));
      continue;
    }
    if (arg === "--locale") {
      locale = parseLocale(readNextValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg.startsWith("--locale=")) {
      locale = parseLocale(arg.slice("--locale=".length));
      continue;
    }
    if (arg === "--sessions-dir") {
      sessionsDir = readNextValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--sessions-dir=")) {
      sessionsDir = arg.slice("--sessions-dir=".length);
      continue;
    }
    if (arg === "--trace-replay") {
      traceReplay = true;
      continue;
    }
    if (arg === "--export-html-trace") {
      exportHtmlTrace = readNextValue(argv, i, arg);
      traceReplay = true;
      i += 1;
      continue;
    }
    if (arg.startsWith("--export-html-trace=")) {
      exportHtmlTrace = arg.slice("--export-html-trace=".length);
      traceReplay = true;
      continue;
    }
    if (arg === "-w" || arg === "--workbook") {
      pushCommaSeparated(workbookPaths, readNextValue(argv, i, arg), arg);
      usedWorkbookFlag = true;
      i += 1;
      continue;
    }
    if (arg.startsWith("--workbook=")) {
      pushCommaSeparated(workbookPaths, arg.slice("--workbook=".length), "--workbook");
      usedWorkbookFlag = true;
      continue;
    }
    if (arg === "--playbook") {
      pushCommaSeparated(playbooks, readNextValue(argv, i, arg), arg, true);
      i += 1;
      continue;
    }
    if (arg.startsWith("--playbook=")) {
      pushCommaSeparated(playbooks, arg.slice("--playbook=".length), "--playbook", true);
      continue;
    }
    if (arg === "--recipe") {
      recipePath = readNextValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--recipe=")) {
      const val = arg.slice("--recipe=".length).trim();
      if (!val) {
        throw new CliUsageError("Missing value for flag --recipe");
      }
      recipePath = val;
      continue;
    }
    if (arg === "-q" || arg === "--question") {
      question = readNextValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--question=")) {
      question = arg.slice("--question=".length);
      continue;
    }
    if (arg === "-o" || arg === "--out" || arg === "--output-dir") {
      outDir = readNextValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--out=")) {
      outDir = arg.slice("--out=".length);
      continue;
    }
    if (arg.startsWith("--output-dir=")) {
      outDir = arg.slice("--output-dir=".length);
      continue;
    }
    if (arg === "--mode") {
      const rawMode = readNextValue(argv, i, arg);
      i += 1;
      if (rawMode !== "interactive" && rawMode !== "eval") {
        throw new CliUsageError(`Invalid --mode '${rawMode}' (expected 'interactive' or 'eval')`);
      }
      mode = rawMode;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      const rawMode = arg.slice("--mode=".length);
      if (rawMode !== "interactive" && rawMode !== "eval") {
        throw new CliUsageError(`Invalid --mode '${rawMode}' (expected 'interactive' or 'eval')`);
      }
      mode = rawMode;
      continue;
    }
    if (arg === "-p" || arg === "--provider") {
      provider = readNextValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--provider=")) {
      provider = arg.slice("--provider=".length);
      continue;
    }
    if (arg === "-m" || arg === "--model") {
      model = readNextValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--model=")) {
      model = arg.slice("--model=".length);
      continue;
    }
    if (arg === "--max-turns") {
      const raw = readNextValue(argv, i, arg);
      i += 1;
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new CliUsageError(`Invalid --max-turns '${raw}' (expected positive integer)`);
      }
      maxTurns = parsed;
      continue;
    }
    if (arg.startsWith("--max-turns=")) {
      const raw = arg.slice("--max-turns=".length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new CliUsageError(`Invalid --max-turns '${raw}' (expected positive integer)`);
      }
      maxTurns = parsed;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown flag: ${arg}`);
    }
    positionals.push(arg);
  }

  if (workbookPaths.length === 0 && positionals.length > 0) {
    const firstPos = positionals.shift();
    if (firstPos) {
      pushCommaSeparated(workbookPaths, firstPos, "workbook");
    }
  }
  if (!question && positionals.length > 0) {
    question = positionals.join(" ");
  }

  const workbookPath = workbookPaths[0];
  const hasQuestion = Boolean(question && question.trim().length > 0);
  const hasWorkbook = Boolean(workbookPath && workbookPath.trim().length > 0);

  if (repl || (!hasQuestion && (continueSession || resume !== undefined))) {
    return {
      kind: "repl",
      options: {
        ...(hasWorkbook ? { workbookPath } : {}),
        ...(workbookPaths.length > 1 ? { workbookPaths } : {}),
        ...(outDir ? { outDir } : {}),
        ...(sessionsDir ? { sessionsDir } : {}),
        verify,
        mode,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        maxTurns,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        locale: locale ?? "zh-CN",
        ...(playbooks.length > 0 ? { playbooks } : {}),
        ...(recipePath ? { recipePath } : {}),
        ...(resume !== undefined ? { resume } : {}),
        ...(continueSession ? { continueSession: true } : {}),
        ...(hasQuestion ? { initialQuestion: question } : {}),
      },
    };
  }

  if (!hasQuestion) {
    if (mode === "eval") {
      throw new CliUsageError("Missing required --question <text> in --mode eval");
    }
    if (
      usedWorkbookFlag &&
      !thinkingLevel &&
      !locale &&
      !sessionsDir
    ) {
      throw new CliUsageError(
        "Missing required --question <text> (or pass --repl / positional <workbook> for interactive REPL)",
      );
    }
    return {
      kind: "repl",
      options: {
        ...(hasWorkbook ? { workbookPath } : {}),
        ...(workbookPaths.length > 1 ? { workbookPaths } : {}),
        ...(outDir ? { outDir } : {}),
        ...(sessionsDir ? { sessionsDir } : {}),
        verify,
        mode,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        maxTurns,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        locale: locale ?? "zh-CN",
        ...(playbooks.length > 0 ? { playbooks } : {}),
        ...(recipePath ? { recipePath } : {}),
      },
    };
  }

  if (!hasWorkbook) {
    throw new CliUsageError("Missing required --workbook <path>");
  }

  return {
    kind: "run",
    options: {
      workbookPath: workbookPath!,
      ...(workbookPaths.length > 1 ? { workbookPaths } : {}),
      question: question!,
      outDir,
      ...(sessionsDir ? { sessionsDir } : {}),
      verify,
      mode,
      provider,
      model,
      maxTurns,
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(locale ? { locale } : {}),
      ...(playbooks.length > 0 ? { playbooks } : {}),
      ...(recipePath ? { recipePath } : {}),
      ...(traceReplay ? { traceReplay: true } : {}),
      ...(exportHtmlTrace ? { exportHtmlTrace } : {}),
    },
  };
}
