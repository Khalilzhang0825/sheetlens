import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { EvalAutoClarificationHandler, type ClarificationHandler } from "../runtime/clarification.js";
import {
  SheetLensRuntime,
  type SheetLensRunResult,
  type SheetLensRuntimeOptions,
} from "../runtime/sheetlens-runtime.js";
import { CliUsageError, parseCliArgs, type CliOptions } from "./args.js";
import { resolveCliModelAndStream } from "./model-resolver.js";
import { ReadlineClarificationHandler } from "./readline-clarifier.js";
import {
  appendAgentEventToTrace,
  injectTraceReplayIntoHtml,
  renderStandaloneTraceReplayHtml,
  type TraceReplayEvent,
} from "../web/trace-replay.js";

export interface CliDependencies {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  streamFn?: StreamFn;
  criticStreamFn?: StreamFn;
  model?: Model<Api>;
  criticModel?: Model<Api>;
  clarificationHandler?: ClarificationHandler;
  supervisorOptions?: SheetLensRuntimeOptions["supervisorOptions"];
}

export type CliRunOutcome =
  | { exitCode: 0; help: true; options?: undefined; result?: undefined }
  | { exitCode: 0; help: false; options: CliOptions; result: SheetLensRunResult }
  | { exitCode: 1; help: false; error: string };

function formatProgressEvent(prefix: string, event: AgentEvent): string | null {
  switch (event.type) {
    case "turn_start":
      return `[${prefix}] turn started\n`;
    case "tool_execution_start":
      return `[${prefix}] -> ${event.toolName}(${JSON.stringify(event.args)})\n`;
    case "tool_execution_end":
      return `[${prefix}] <- ${event.toolName} ${event.isError ? "ERROR" : "ok"}${event.durationMs !== undefined ? ` (${event.durationMs}ms)` : ""}\n`;
    case "agent_end":
      return `[${prefix}] finished\n`;
    default:
      return null;
  }
}

export async function runCli(argv: string[], deps: CliDependencies = {}): Promise<CliRunOutcome> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const stdin = deps.stdin ?? process.stdin;

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    const msg = err instanceof CliUsageError ? err.message : String(err);
    stderr.write(`Error: ${msg}\nRun with --help for usage.\n`);
    return { exitCode: 1, help: false, error: msg };
  }

  if (parsed.kind === "help") {
    stdout.write(`${parsed.helpText}\n`);
    return { exitCode: 0, help: true };
  }

  const options = parsed.options;
  const resolvedWorkbook = path.resolve(options.workbookPath);
  if (!fs.existsSync(resolvedWorkbook)) {
    const msg = `Workbook file not found: ${resolvedWorkbook}`;
    stderr.write(`Error: ${msg}\n`);
    return { exitCode: 1, help: false, error: msg };
  }

  const sessionDir = options.outDir
    ? path.resolve(options.outDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-cli-"));
  fs.mkdirSync(sessionDir, { recursive: true });

  let model = deps.model;
  let streamFn = deps.streamFn;
  if (!streamFn) {
    try {
      const resolved = await resolveCliModelAndStream({
        provider: options.provider,
        model: options.model,
      });
      model = model ?? resolved.model;
      streamFn = resolved.streamFn;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stderr.write(`Error: ${msg}\n`);
      return { exitCode: 1, help: false, error: msg };
    }
  }

  const clarificationHandler =
    deps.clarificationHandler ??
    (options.mode === "eval"
      ? new EvalAutoClarificationHandler()
      : new ReadlineClarificationHandler({ input: stdin, output: stdout }));

  const traceEvents: TraceReplayEvent[] = [];

  const runtime = new SheetLensRuntime({
    sessionDir,
    workbookPath: resolvedWorkbook,
    model,
    streamFn,
    criticModel: deps.criticModel,
    criticStreamFn: deps.criticStreamFn,
    clarificationHandler,
    maxTurns: options.maxTurns,
    verify: options.verify,
    supervisorOptions: deps.supervisorOptions,
    onCriticEvent: (event) => {
      appendAgentEventToTrace(traceEvents, "critic", event);
      const line = formatProgressEvent("critic", event);
      if (line) stderr.write(line);
    },
  });

  const unsubscribe = runtime.subscribe((event) => {
    appendAgentEventToTrace(traceEvents, "analyst", event);
    const line = formatProgressEvent("analyst", event);
    if (line) stderr.write(line);
  });

  try {
    const result = await runtime.run(options.question, { verify: options.verify });

    if (options.traceReplay || options.exportHtmlTrace) {
      let enrichedHtmlContent: string | undefined;
      for (const d of result.auditTrailer.deliverables) {
        if (d.format === "html_report" && d.artifact_path && fs.existsSync(d.artifact_path)) {
          const rawHtml = fs.readFileSync(d.artifact_path, "utf8");
          const enriched = injectTraceReplayIntoHtml(rawHtml, traceEvents);
          fs.writeFileSync(d.artifact_path, enriched, "utf8");
          if (!enrichedHtmlContent) {
            enrichedHtmlContent = enriched;
          }
        }
      }
      if (options.exportHtmlTrace) {
        const targetPath = path.resolve(options.exportHtmlTrace);
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        const htmlToWrite =
          enrichedHtmlContent ??
          renderStandaloneTraceReplayHtml({
            title: "SheetLens Investigation Report",
            question: options.question,
            workbookName: path.basename(resolvedWorkbook),
            result,
            traceEvents,
          });
        fs.writeFileSync(targetPath, htmlToWrite, "utf8");
      }
    }

    stdout.write("\n=== Verified Answer ===\n");
    stdout.write(`${result.finalText || "(no text output)"}\n`);

    if (result.auditTrailer.deliverables.length > 0) {
      stdout.write("\n=== Generated Deliverables ===\n");
      for (const d of result.auditTrailer.deliverables) {
        stdout.write(`- [${d.format}] ${d.artifact_path}`);
        if (d.degraded_reason) {
          stdout.write(` (degraded: ${d.degraded_reason})`);
        }
        stdout.write("\n");
        for (const art of d.artifacts ?? []) {
          if (art !== d.artifact_path) {
            stdout.write(`    companion: ${art}\n`);
          }
        }
      }
    }

    stdout.write(`\n${result.auditTrailerText}\n`);
    return { exitCode: 0, help: false, options, result };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr.write(`Error: ${msg}\n`);
    return { exitCode: 1, help: false, error: msg };
  } finally {
    unsubscribe();
    await runtime.close();
  }
}
