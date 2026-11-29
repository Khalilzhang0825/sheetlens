export type CliMode = "interactive" | "eval";

export interface CliOptions {
  workbookPath: string;
  question: string;
  outDir?: string;
  verify: boolean;
  mode: CliMode;
  provider?: string;
  model?: string;
  maxTurns: number;
  traceReplay?: boolean;
  exportHtmlTrace?: string;
}

export type ParseCliResult =
  | { kind: "help"; helpText: string }
  | { kind: "run"; options: CliOptions };

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export function formatCliHelp(): string {
  return [
    "SheetLens — Autonomous Messy-Spreadsheet Investigation Agent",
    "",
    "Usage:",
    "  npm run cli -- --workbook <file.xlsx|file.csv> --question <text> [options]",
    "  npm run cli -- <file.xlsx|file.csv> <question> [options]",
    "",
    "Options:",
    "  -w, --workbook <path>       Input .xlsx/.xlsm/.csv workbook path",
    "  -q, --question <text>       Investigation or analytical question",
    "  -o, --out, --output-dir <d> Session & deliverables output directory",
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

export function parseCliArgs(argv: string[]): ParseCliResult {
  let workbookPath: string | undefined;
  let question: string | undefined;
  let outDir: string | undefined;
  let verify = false;
  let mode: CliMode = "interactive";
  let provider: string | undefined;
  let model: string | undefined;
  let maxTurns = 15;
  let traceReplay = false;
  let exportHtmlTrace: string | undefined;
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
      workbookPath = readNextValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("--workbook=")) {
      workbookPath = arg.slice("--workbook=".length);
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

  if (!workbookPath && positionals.length > 0) {
    workbookPath = positionals.shift();
  }
  if (!question && positionals.length > 0) {
    question = positionals.join(" ");
  }

  if (!workbookPath || workbookPath.trim().length === 0) {
    throw new CliUsageError("Missing required --workbook <path>");
  }
  if (!question || question.trim().length === 0) {
    throw new CliUsageError("Missing required --question <text>");
  }

  return {
    kind: "run",
    options: {
      workbookPath,
      question,
      outDir,
      verify,
      mode,
      provider,
      model,
      maxTurns,
      ...(traceReplay ? { traceReplay: true } : {}),
      ...(exportHtmlTrace ? { exportHtmlTrace } : {}),
    },
  };
}
