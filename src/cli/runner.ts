import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { EvalAutoClarificationHandler, type ClarificationHandler } from "../runtime/clarification.js";
import type { SheetLensRuntimeEvent } from "../runtime/events.js";
import {
  normalizeLocale,
  presentToolEnd,
  presentToolStart,
  type PresenterLocale,
} from "../runtime/presenter.js";
import type { SessionStore } from "../runtime/session-store.js";
import { SessionLedger } from "../runtime/ledger.js";
import { loadTableRecipeFromFile, type RecipeSchemaDriftReport, type TableRecipe } from "../runtime/recipe.js";
import {
  formatAuditTrailerMarkdown,
  SheetLensRuntime,
  type SheetLensRunResult,
  type SheetLensRuntimeOptions,
} from "../runtime/sheetlens-runtime.js";
import {
  appendAgentEventToTrace,
  extractEnvelopeFromToolResult,
  injectTraceReplayIntoHtml,
  renderStandaloneTraceReplayHtml,
  type TraceReplayEvent,
} from "../web/trace-replay.js";
import {
  CliUsageError,
  parseCliArgs,
  type CliOptions,
  type CliReplOptions,
} from "./args.js";
import { resolveCliModelAndStream } from "./model-resolver.js";
import { ReadlineClarificationHandler } from "./readline-clarifier.js";
import { runCliRepl } from "./repl.js";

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
  sessionStore?: SessionStore;
  memoryDir?: string;
  workspaceRoot?: string;
  openBrowser?: (url: string) => void | Promise<void>;
}

export type CliRunOutcome =
  | { exitCode: 0; help: true; options?: undefined; result?: undefined }
  | {
      exitCode: 0;
      help: false;
      options: CliOptions | CliReplOptions;
      result: SheetLensRunResult;
      recipeDriftReport?: RecipeSchemaDriftReport;
      repl?: boolean;
    }
  | { exitCode: 1; help: false; error: string };

function buildEmptyReplResult(sessionId = "repl-session"): SheetLensRunResult {
  const ledger = new SessionLedger(sessionId);
  const auditTrailer = ledger.buildMechanicalAuditTrailer();
  const auditTrailerText = formatAuditTrailerMarkdown(auditTrailer);
  return {
    sessionId,
    finalText: "",
    auditTrailer,
    auditTrailerText,
    outputText: auditTrailerText,
    messages: [],
    turnCount: 0,
    maxTurns: 15,
    hitTurnCap: false,
    stoppedReason: "completed",
    criticVerdicts: [],
    criticResults: [],
  };
}

function formatProgressEvent(
  prefix: string,
  event: AgentEvent,
  locale: PresenterLocale,
  pendingArgs: Map<string, unknown>,
): string | null {
  switch (event.type) {
    case "turn_start":
      return `[${prefix}] turn started\n`;
    case "tool_execution_start": {
      pendingArgs.set(event.toolCallId, event.args);
      const sem = presentToolStart(event.toolName, event.args, locale);
      const semText = sem.subtitle ? `${sem.title} (${sem.subtitle})` : sem.title;
      return `[${prefix}] -> ${event.toolName}(${JSON.stringify(event.args)}) ▸ ${semText}\n`;
    }
    case "tool_execution_end": {
      const args = pendingArgs.get(event.toolCallId);
      pendingArgs.delete(event.toolCallId);
      const env = extractEnvelopeFromToolResult(event.result);
      const sem = presentToolEnd(event.toolName, args, env, event.durationMs, locale);
      return `[${prefix}] <- ${event.toolName} ${event.isError ? "ERROR" : "ok"}${event.durationMs !== undefined ? ` (${event.durationMs}ms)` : ""} ▸ ${sem.summaryBadge}\n`;
    }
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

  if (parsed.kind === "repl") {
    const replOutcome = await runCliRepl(parsed.options, {
      input: stdin,
      output: stdout,
      errorOutput: stderr,
      streamFn: deps.streamFn,
      criticStreamFn: deps.criticStreamFn,
      model: deps.model,
      criticModel: deps.criticModel,
      clarificationHandler: deps.clarificationHandler,
      supervisorOptions: deps.supervisorOptions,
      sessionStore: deps.sessionStore,
      memoryDir: deps.memoryDir,
      workspaceRoot: deps.workspaceRoot,
      openBrowser: deps.openBrowser,
    });
    if (replOutcome.exitCode !== 0) {
      return { exitCode: 1, help: false, error: replOutcome.error ?? "REPL exited with error" };
    }
    return {
      exitCode: 0,
      help: false,
      repl: true,
      options: parsed.options,
      result: replOutcome.lastResult ?? buildEmptyReplResult(replOutcome.sessionId),
    };
  }

  const options = parsed.options;
  const locale = normalizeLocale(options.locale);
  const rawWorkbookPaths =
    options.workbookPaths && options.workbookPaths.length > 0
      ? options.workbookPaths
      : [options.workbookPath];
  const resolvedWorkbooks = rawWorkbookPaths.map((wb) => path.resolve(wb));
  for (const resolvedWb of resolvedWorkbooks) {
    if (!fs.existsSync(resolvedWb)) {
      const msg = `Workbook file not found: ${resolvedWb}`;
      stderr.write(`Error: ${msg}\n`);
      return { exitCode: 1, help: false, error: msg };
    }
  }
  const resolvedWorkbook = resolvedWorkbooks[0];
  const additionalWorkbooks = resolvedWorkbooks.slice(1);

  let loadedRecipe: TableRecipe | undefined;
  if (options.recipePath) {
    try {
      loadedRecipe = loadTableRecipeFromFile(path.resolve(options.recipePath));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stderr.write(`Error: ${msg}\n`);
      return { exitCode: 1, help: false, error: msg };
    }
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
  const pendingArgs = new Map<string, unknown>();

  const runtime = new SheetLensRuntime({
    sessionDir,
    ...(options.sessionsDir ? { sessionsRoot: path.resolve(options.sessionsDir), persistSession: true } : {}),
    ...(deps.sessionStore ? { sessionStore: deps.sessionStore, persistSession: true } : {}),
    workbookPath: resolvedWorkbook,
    ...(additionalWorkbooks.length > 0 ? { additionalWorkbooks } : {}),
    ...(options.playbooks?.length ? { preloadPlaybooks: options.playbooks } : {}),
    mode: options.mode,
    model,
    streamFn,
    thinkingLevel: options.thinkingLevel,
    criticModel: deps.criticModel,
    criticStreamFn: deps.criticStreamFn,
    clarificationHandler,
    maxTurns: options.maxTurns,
    verify: options.verify,
    memoryDir: deps.memoryDir,
    workspaceRoot: deps.workspaceRoot,
    supervisorOptions: deps.supervisorOptions,
    onCriticEvent: (event) => {
      appendAgentEventToTrace(traceEvents, "critic", event);
      const line = formatProgressEvent("critic", event, locale, pendingArgs);
      if (line) stderr.write(line);
    },
    onRuntimeEvent: (rtEvent: SheetLensRuntimeEvent) => {
      if (rtEvent.type === "thinking_update" && rtEvent.isDone && rtEvent.fullThinking.trim()) {
        const compact = rtEvent.fullThinking.replace(/\s+/g, " ").trim();
        stderr.write(`[${rtEvent.actor}] 💭 ${compact}\n`);
      }
    },
  });

  if (options.playbooks?.length) {
    const available = new Set(runtime.getPlaybookCatalog().map((p) => p.name));
    const unknown = options.playbooks.filter((name) => !available.has(name));
    if (unknown.length > 0) {
      await runtime.close();
      const msg = `Unknown --playbook name(s): ${unknown.join(", ")} (available: ${[...available].join(", ")})`;
      stderr.write(`Error: ${msg}\n`);
      return { exitCode: 1, help: false, error: msg };
    }
  }

  const unsubscribe = runtime.subscribe((event) => {
    appendAgentEventToTrace(traceEvents, "analyst", event);
    const line = formatProgressEvent("analyst", event, locale, pendingArgs);
    if (line) stderr.write(line);
  });

  try {
    let recipeDriftReport: RecipeSchemaDriftReport | undefined;
    if (loadedRecipe) {
      const applied = await runtime.applyRecipe(loadedRecipe);
      recipeDriftReport = applied.driftReport;
      stderr.write(`[recipe] Loaded '${applied.recipe.name}' (v${applied.recipe.version})\n`);
      if (applied.driftReport.has_drift) {
        stderr.write(
          `[recipe][drift:${applied.driftReport.severity}] ${applied.driftReport.summary}\n`,
        );
        for (const item of applied.driftReport.items) {
          stderr.write(`  - [${item.severity.toUpperCase()}][${item.kind}] ${item.message}\n`);
        }
      } else {
        stderr.write(`[recipe] ${applied.driftReport.summary}\n`);
      }
    }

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
    return {
      exitCode: 0,
      help: false,
      options,
      result,
      ...(recipeDriftReport ? { recipeDriftReport } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr.write(`Error: ${msg}\n`);
    return { exitCode: 1, help: false, error: msg };
  } finally {
    unsubscribe();
    await runtime.close();
  }
}
