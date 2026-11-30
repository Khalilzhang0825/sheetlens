import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import type { AgentEvent, StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  ERROR_CODES,
  type ExportDeliverableData,
  type ExportDeliverableParams,
  type PlanSnapshot,
} from "../contracts.js";
import {
  ClarificationError,
  EvalAutoClarificationHandler,
  type ClarificationHandler,
  type ClarificationRequest,
  type ClarificationResponse,
} from "../runtime/clarification.js";
import type { SheetLensRuntimeEvent } from "../runtime/events.js";
import { rememberCaliber as appendCaliberMemory } from "../runtime/memory.js";
import {
  normalizeLocale,
  presentCriticVerdict,
  presentGateOrTrap,
  presentToolEnd,
  presentToolStart,
  type PresenterLocale,
} from "../runtime/presenter.js";
import { defaultSessionsRoot, SessionStore } from "../runtime/session-store.js";
import {
  resolveEffectiveThinkingLevel,
  SheetLensRuntime,
  type SheetLensRunResult,
  type SheetLensRuntimeOptions,
  type ThinkingLevelOption,
} from "../runtime/sheetlens-runtime.js";
import { createWebServer, type WebServerInstance } from "../web/server.js";
import { extractEnvelopeFromToolResult } from "../web/trace-replay.js";
import type { CliReplOptions } from "./args.js";
import { resolveCliModelAndStream } from "./model-resolver.js";

export interface CliReplDependencies {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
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

export interface CliReplOutcome {
  exitCode: 0 | 1;
  sessionId?: string;
  lastResult?: SheetLensRunResult;
  webUrl?: string;
  error?: string;
}

/**
 * Deterministic FIFO async line queue around a ReadableStream so piped multi-line
 * commands and interactive `request_clarification` prompts never race or drop lines.
 */
class AsyncLineQueue {
  private readonly queue: Array<string | null> = [];
  private readonly waiters: Array<(line: string | null) => void> = [];
  private closed = false;
  private readonly rl: readline.Interface;

  constructor(input: NodeJS.ReadableStream) {
    this.rl = readline.createInterface({
      input,
      terminal: false,
      crlfDelay: Infinity,
    });

    this.rl.on("line", (line) => {
      if (this.waiters.length > 0) {
        const resolve = this.waiters.shift()!;
        resolve(line);
      } else {
        this.queue.push(line);
      }
    });

    this.rl.on("close", () => {
      this.closed = true;
      while (this.waiters.length > 0) {
        const resolve = this.waiters.shift()!;
        resolve(null);
      }
    });
  }

  nextLine(signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) {
      return Promise.reject(
        new ClarificationError(ERROR_CODES.CLARIFICATION_ABORTED, "Clarification aborted"),
      );
    }
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift()!);
    }
    if (this.closed) {
      return Promise.resolve(null);
    }
    return new Promise<string | null>((resolve, reject) => {
      const onLine = (val: string | null) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(val);
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(onLine);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(
          new ClarificationError(ERROR_CODES.CLARIFICATION_ABORTED, "Clarification aborted"),
        );
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(onLine);
    });
  }

  close(): void {
    this.closed = true;
    this.rl.close();
  }
}

class QueuedReplClarificationHandler implements ClarificationHandler {
  readonly mode = "interactive" as const;
  private readonly lineQueue: AsyncLineQueue;
  private readonly output: NodeJS.WritableStream;

  constructor(lineQueue: AsyncLineQueue, output: NodeJS.WritableStream) {
    this.lineQueue = lineQueue;
    this.output = output;
  }

  async requestClarification(
    request: ClarificationRequest,
    signal?: AbortSignal,
  ): Promise<ClarificationResponse> {
    if (request.exploreCallCount <= 0) {
      throw new ClarificationError(
        ERROR_CODES.EXPLORE_FIRST_REQUIRED,
        "request_clarification requires at least one exploration tool call first",
      );
    }
    if (signal?.aborted) {
      throw new ClarificationError(ERROR_CODES.CLARIFICATION_ABORTED, "Clarification aborted");
    }

    const { params } = request;
    this.output.write(`\n[Clarification Required: ${params.ambiguity_type}]\n`);
    this.output.write(`${params.summary_with_findings}\n`);
    params.options.forEach((opt, idx) => {
      const defTag = opt.id === params.default_option_id ? " (default)" : "";
      this.output.write(`  ${idx + 1}. [${opt.id}]${defTag} ${opt.label} — ${opt.impact}\n`);
    });

    const validIds = new Set(params.options.map((o) => o.id));
    for (let attempt = 0; attempt < 3; attempt++) {
      this.output.write(
        `Select option [1-${params.options.length}] or id (Enter for '${params.default_option_id}'): `,
      );
      const rawAnswer = await this.lineQueue.nextLine(signal);
      if (rawAnswer === null) {
        return {
          mode: "interactive",
          selected_option_id: params.default_option_id,
          assumed: false,
          free_text: null,
        };
      }

      const trimmed = rawAnswer.trim();
      if (trimmed === "") {
        return {
          mode: "interactive",
          selected_option_id: params.default_option_id,
          assumed: false,
          free_text: null,
        };
      }

      const colonIdx = trimmed.indexOf(":");
      const choicePart = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).trim();
      const freeText = colonIdx === -1 ? null : trimmed.slice(colonIdx + 1).trim() || null;

      const asNum = Number(choicePart);
      if (Number.isInteger(asNum) && asNum >= 1 && asNum <= params.options.length) {
        return {
          mode: "interactive",
          selected_option_id: params.options[asNum - 1].id,
          assumed: false,
          free_text: freeText,
        };
      }

      if (validIds.has(choicePart)) {
        return {
          mode: "interactive",
          selected_option_id: choicePart,
          assumed: false,
          free_text: freeText,
        };
      }

      this.output.write(
        `Invalid choice '${choicePart}'. Please enter 1-${params.options.length} or a valid option id.\n`,
      );
    }

    throw new ClarificationError(
      ERROR_CODES.INVALID_PARAMS,
      "Exceeded maximum invalid clarification input attempts",
    );
  }
}

function formatPlanChecklist(plan: PlanSnapshot | null, locale: PresenterLocale): string {
  if (!plan || plan.steps.length === 0) {
    return locale === "zh-CN"
      ? "📋 当前暂无调查计划 (No active plan)\n"
      : "📋 No active investigation plan\n";
  }
  const completedCount = plan.steps.filter((s) => s.status === "completed").length;
  const header =
    locale === "zh-CN"
      ? `📋 调查计划清单 (${completedCount}/${plan.steps.length})${plan.explanation ? ` — ${plan.explanation}` : ""}`
      : `📋 Investigation Plan (${completedCount}/${plan.steps.length})${plan.explanation ? ` — ${plan.explanation}` : ""}`;
  const lines = [header];
  for (const step of plan.steps) {
    const icon =
      step.status === "completed"
        ? "✓"
        : step.status === "in_progress"
          ? "▸"
          : step.status === "blocked"
            ? "!"
            : " ";
    lines.push(`  [${icon}] ${step.id}: ${step.title} (${step.status})`);
  }
  return lines.join("\n") + "\n";
}

function formatReplHelp(locale: PresenterLocale): string {
  if (locale === "en-US") {
    return [
      "SheetLens Interactive REPL Commands:",
      "  /open <path>                      Open or switch workbook (starts fresh session)",
      "  /verify [on|off]                  Toggle Independent Critic verification mode",
      "  /thinking <auto|off|low|medium|high> Set reasoning/thinking level",
      "  /compact [focus]                  Manually compact context & print token stats",
      "  /plan                             Display current SessionLedger.currentPlan checklist",
      "  /status                           Display workbook, sessionId, model, tokens, tables, queries & gates",
      "  /export <html|xlsx|csv>           Quick-export current verified tables/queries",
      "  /remember <note>                  Save business caliber to persistent workbook memory",
      "  /resume [id]                      List saved sessions or resume session ID (re-attaching DuckDB)",
      "  /web [port]                       Launch local Web Evidence Workbench attached to live runtime",
      "  /locale <zh-CN|en-US>             Switch semantic output language",
      "  /help                             Show this command reference",
      "  /exit, /quit                      Close session and exit REPL",
      "",
    ].join("\n");
  }
  return [
    "SheetLens 交互式 REPL 命令清单:",
    "  /open <path>                      打开或切换工作簿（新建独立会话）",
    "  /verify [on|off]                  切换独立 Critic 深度质控模式",
    "  /thinking <auto|off|low|medium|high> 设置思维链推理强度",
    "  /compact [focus]                  手动压缩上下文并显示前后 Token 与保留账本统计",
    "  /plan                             查看当前 SessionLedger.currentPlan 动态计划清单",
    "  /status                           查看工作簿、会话 ID、模型、Token、规范表、查询与门禁状态",
    "  /export <html|xlsx|csv>           快速导出当前已规范表与取证查询交付物",
    "  /remember <note>                  沉淀业务口径至跨会话记忆库 (MEMORY.md)",
    "  /resume [id]                      列举历史会话或按 ID 恢复会话（直接重挂 DuckDB）",
    "  /web [port]                       原位拉起共享当前 Runtime 的本地 Web 取证工作台（零重传）",
    "  /locale <zh-CN|en-US>             切换中英双语语义输出",
    "  /help                             显示帮助信息",
    "  /exit, /quit                      安全关闭会话并退出",
    "",
  ].join("\n");
}

function defaultOpenBrowser(url: string): void {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return;
  }
  if (process.platform === "darwin") {
    try {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    } catch {
      // ignore if headless
    }
  }
}

export async function runCliRepl(
  options: CliReplOptions,
  deps: CliReplDependencies = {},
): Promise<CliReplOutcome> {
  const input = deps.input ?? deps.stdin ?? process.stdin;
  const output = deps.output ?? deps.stdout ?? process.stdout;
  const errorOutput = deps.errorOutput ?? deps.stderr ?? process.stderr;
  const openBrowser = deps.openBrowser ?? defaultOpenBrowser;

  const sessionsRoot = options.sessionsDir
    ? path.resolve(options.sessionsDir)
    : options.outDir
      ? path.resolve(options.outDir)
      : defaultSessionsRoot();
  const sessionStore = deps.sessionStore ?? new SessionStore(sessionsRoot);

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
      errorOutput.write(`Error: ${msg}\n`);
      return { exitCode: 1, error: msg };
    }
  }

  const lineQueue = new AsyncLineQueue(input);
  const clarificationHandler =
    deps.clarificationHandler ??
    (options.mode === "eval"
      ? new EvalAutoClarificationHandler()
      : new QueuedReplClarificationHandler(lineQueue, output));

  let currentLocale: PresenterLocale = normalizeLocale(options.locale);
  let currentVerify = Boolean(options.verify);
  let currentThinkingLevel: ThinkingLevelOption = options.thinkingLevel ?? "auto";
  const state: { runtime: SheetLensRuntime | null } = { runtime: null };
  const getRuntime = (): SheetLensRuntime | null => state.runtime;
  let runtimeUnsubscribe: (() => void) | null = null;
  let runtimeEventsUnsubscribe: (() => void) | null = null;
  let hasCompletedFirstTurn = false;
  let lastResult: SheetLensRunResult | undefined;
  let webServer: WebServerInstance | null = null;
  let lastWebUrl: string | undefined;

  const pendingToolArgs = new Map<string, unknown>();

  const detachRuntimeListeners = () => {
    runtimeUnsubscribe?.();
    runtimeUnsubscribe = null;
    runtimeEventsUnsubscribe?.();
    runtimeEventsUnsubscribe = null;
  };

  const closeCurrentRuntime = async () => {
    detachRuntimeListeners();
    if (state.runtime) {
      await state.runtime.close().catch(() => {});
      state.runtime = null;
    }
    hasCompletedFirstTurn = false;
    lastResult = undefined;
  };

  const attachSubscribers = (rt: SheetLensRuntime) => {
    detachRuntimeListeners();

    runtimeUnsubscribe = rt.subscribe((event: AgentEvent) => {
      if (event.type === "tool_execution_start") {
        pendingToolArgs.set(event.toolCallId, event.args);
        const sem = presentToolStart(event.toolName, event.args, currentLocale);
        output.write(`▸ ${sem.title}${sem.subtitle ? ` · ${sem.subtitle}` : ""}\n`);
      } else if (event.type === "tool_execution_end") {
        const args = pendingToolArgs.get(event.toolCallId);
        pendingToolArgs.delete(event.toolCallId);
        const env = extractEnvelopeFromToolResult(event.result);
        const sem = presentToolEnd(
          event.toolName,
          args,
          env,
          event.durationMs,
          currentLocale,
        );
        const icon = event.isError || env?.status === "error" || env?.status === "hard_blocked" ? "✗" : "✓";
        output.write(`  ${icon} ${sem.title}: ${sem.summaryBadge}\n`);
        for (const gt of env?.gates_and_traps ?? []) {
          const presented = presentGateOrTrap(gt, currentLocale);
          output.write(
            `    ⚠ [${presented.severityLabel}] ${presented.label}: ${presented.description}\n`,
          );
        }
      }
    });

    runtimeEventsUnsubscribe = rt.subscribeRuntimeEvents((rtEvent: SheetLensRuntimeEvent) => {
      if (rtEvent.type === "thinking_update") {
        if (rtEvent.isDone && rtEvent.fullThinking.trim().length > 0) {
          const compactThinking = rtEvent.fullThinking.replace(/\s+/g, " ").trim();
          const dur = rtEvent.durationMs !== undefined ? ` (${rtEvent.durationMs}ms)` : "";
          output.write(`💭 [${rtEvent.actor}]${dur} ${compactThinking}\n`);
        }
      } else if (rtEvent.type === "plan_update") {
        output.write(formatPlanChecklist(rtEvent.plan, currentLocale));
      } else if (rtEvent.type === "context_compaction" && rtEvent.phase === "end") {
        output.write(
          currentLocale === "zh-CN"
            ? `⚡ 上下文已压缩 (${rtEvent.trigger}): ${rtEvent.tokensBefore} -> ${rtEvent.tokensAfter ?? 0} tokens · 保留 ${rtEvent.preservedTables} 张规范表 / ${rtEvent.preservedQueries} 条查询\n`
            : `⚡ Context compacted (${rtEvent.trigger}): ${rtEvent.tokensBefore} -> ${rtEvent.tokensAfter ?? 0} tokens · preserved ${rtEvent.preservedTables} table(s) / ${rtEvent.preservedQueries} query(s)\n`,
        );
      }
    });

    const origRecordCritic = rt.ledger.recordCriticVerdict.bind(rt.ledger);
    rt.ledger.recordCriticVerdict = (verdict) => {
      origRecordCritic(verdict);
      const sem = presentCriticVerdict(verdict, currentLocale);
      output.write(`🛡 ${sem.label}: ${sem.summary}\n`);
      for (const f of sem.findings) {
        output.write(
          `    - [${f.severityLabel}] ${f.label}${f.evidenceQueryId ? ` (${f.evidenceQueryId})` : ""}: ${f.detail}\n`,
        );
      }
    };
  };

  const openWorkbookSession = async (rawPath: string): Promise<boolean> => {
    const resolved = path.resolve(rawPath.trim().replace(/^["']|["']$/g, ""));
    if (!fs.existsSync(resolved)) {
      errorOutput.write(`Error: Workbook file not found: ${resolved}\n`);
      return false;
    }
    await closeCurrentRuntime();
    const rt = new SheetLensRuntime({
      sessionStore,
      persistSession: true,
      workbookPath: resolved,
      mode: options.mode,
      model,
      streamFn: streamFn!,
      thinkingLevel: currentThinkingLevel,
      criticModel: deps.criticModel,
      criticStreamFn: deps.criticStreamFn,
      clarificationHandler,
      maxTurns: options.maxTurns,
      verify: currentVerify,
      memoryDir: deps.memoryDir,
      workspaceRoot: deps.workspaceRoot,
      supervisorOptions: deps.supervisorOptions,
    });
    state.runtime = rt;
    attachSubscribers(rt);
    hasCompletedFirstTurn = false;

    if (webServer) {
      await webServer.manager.attachRuntimeSession(rt, {
        workbookName: path.basename(resolved),
        verify: currentVerify,
        locale: currentLocale,
      });
    }

    output.write(
      currentLocale === "zh-CN"
        ? `📂 已打开工作簿: ${path.basename(resolved)} (session=${rt.sessionId})\n`
        : `📂 Opened workbook: ${path.basename(resolved)} (session=${rt.sessionId})\n`,
    );
    return true;
  };

  const resumeSavedSession = async (targetSessionId: string): Promise<boolean> => {
    const bundle = sessionStore.loadSession(targetSessionId);
    if (!bundle) {
      errorOutput.write(`Error: Session '${targetSessionId}' not found in ${sessionStore.sessionsRoot}\n`);
      return false;
    }
    await closeCurrentRuntime();
    const rt = new SheetLensRuntime({
      resumeFromSessionId: targetSessionId,
      sessionStore,
      persistSession: true,
      mode: options.mode,
      model,
      streamFn: streamFn!,
      thinkingLevel: currentThinkingLevel,
      criticModel: deps.criticModel,
      criticStreamFn: deps.criticStreamFn,
      clarificationHandler,
      maxTurns: options.maxTurns,
      verify: currentVerify,
      memoryDir: deps.memoryDir,
      workspaceRoot: deps.workspaceRoot,
      supervisorOptions: deps.supervisorOptions,
    });
    state.runtime = rt;
    attachSubscribers(rt);
    const ping = await rt.startWorker();
    hasCompletedFirstTurn = true;

    if (webServer) {
      await webServer.manager.attachRuntimeSession(rt, {
        verify: currentVerify,
        locale: currentLocale,
      });
    }

    const activeTables = [...rt.ledger.activeTables.keys()];
    const executedQueries = [...rt.ledger.executedQueries.keys()];
    output.write(
      currentLocale === "zh-CN"
        ? `🔄 已恢复会话: ${rt.sessionId} (workbook=${bundle.meta?.workbookName ?? rt.workbookPath ?? "unknown"}, duckdb_reattached=${String(ping.duckdb.reattached)}, tables=[${activeTables.join(", ")}], queries=[${executedQueries.join(", ")}])\n`
        : `🔄 Resumed session: ${rt.sessionId} (workbook=${bundle.meta?.workbookName ?? rt.workbookPath ?? "unknown"}, duckdb_reattached=${String(ping.duckdb.reattached)}, tables=[${activeTables.join(", ")}], queries=[${executedQueries.join(", ")}])\n`,
    );
    return true;
  };

  const printSavedSessionsList = () => {
    const list = sessionStore.listSessions();
    if (list.length === 0) {
      output.write(
        currentLocale === "zh-CN"
          ? "暂无已保存的历史会话 (No saved sessions found).\n"
          : "No saved sessions found.\n",
      );
      return;
    }
    output.write(
      currentLocale === "zh-CN"
        ? `已保存的历史会话 (${list.length}):\n`
        : `Saved sessions (${list.length}):\n`,
    );
    for (const s of list) {
      output.write(
        `  - ${s.sessionId} | workbook=${s.workbookName ?? "none"} | turns=${s.turnCount} | status=${s.status} | title="${s.title}" | updated=${s.updatedAt}\n`,
      );
    }
  };

  const runUserQuestion = async (prompt: string) => {
    const rt = getRuntime();
    if (!rt) {
      errorOutput.write(
        currentLocale === "zh-CN"
          ? "请先使用 `/open <工作簿路径>` 打开工作簿或 `/resume <sessionId>` 恢复会话。\n"
          : "Please open a workbook first with `/open <path>` or resume a session with `/resume <sessionId>`.\n",
      );
      return;
    }

    try {
      const result = !hasCompletedFirstTurn
        ? await rt.run(prompt, { verify: currentVerify })
        : await rt.runFollowUp(prompt, { verify: currentVerify });
      hasCompletedFirstTurn = true;
      lastResult = result;

      if (webServer) {
        await webServer.manager.attachRuntimeSession(rt, {
          question: prompt,
          verify: currentVerify,
          locale: currentLocale,
          lastResult: result,
        });
      }

      output.write(`\n${result.finalText || "(no text output)"}\n`);
      const t = result.auditTrailer;
      output.write(
        `[Audit] session=${t.session_id} tables=${t.referenced_table_ids.length > 0 ? t.referenced_table_ids.join(",") : "none"} queries=${t.queries.length} gate_overrides=${t.gate_overrides.length} critic_verdicts=${t.critic_verdicts.length} unverified_by_sql=${String(t.unverified_by_sql)}\n`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errorOutput.write(`Error: ${msg}\n`);
    }
  };

  try {
    // Handle initial startup state (--continue, --resume, or initial workbookPath)
    if (options.continueSession) {
      const latest = sessionStore.findLatestSession(
        options.workbookPath ? { workbookPath: path.resolve(options.workbookPath) } : undefined,
      );
      if (latest) {
        await resumeSavedSession(latest.sessionId);
      } else if (options.workbookPath) {
        await openWorkbookSession(options.workbookPath);
      } else {
        output.write("No previous session found to continue. Use `/open <path>` to start.\n");
      }
    } else if (options.resume !== undefined) {
      if (typeof options.resume === "string") {
        await resumeSavedSession(options.resume);
      } else {
        printSavedSessionsList();
        const latest = sessionStore.findLatestSession();
        if (latest) {
          await resumeSavedSession(latest.sessionId);
        }
      }
    } else if (options.workbookPath) {
      const ok = await openWorkbookSession(options.workbookPath);
      if (!ok) {
        return { exitCode: 1, error: `Workbook file not found: ${options.workbookPath}` };
      }
    } else {
      output.write(
        currentLocale === "zh-CN"
          ? "欢迎使用 SheetLens 交互式调查终端 (输入 /help 查看命令，/open <path> 打开工作簿)\n"
          : "Welcome to SheetLens Interactive REPL (type /help for commands, /open <path> to open a workbook)\n",
      );
    }

    if (options.initialQuestion) {
      await runUserQuestion(options.initialQuestion);
    }

    while (true) {
      const rawLine = await lineQueue.nextLine();
      if (rawLine === null) {
        break;
      }
      const line = rawLine.trim();
      if (!line) {
        continue;
      }

      if (line.startsWith("/")) {
        const spaceIdx = line.indexOf(" ");
        const cmd = (spaceIdx === -1 ? line : line.slice(0, spaceIdx)).toLowerCase();
        const arg = spaceIdx === -1 ? "" : line.slice(spaceIdx + 1).trim();
        const rt = getRuntime();

        if (cmd === "/exit" || cmd === "/quit") {
          output.write(currentLocale === "zh-CN" ? "正在退出 SheetLens REPL...\n" : "Exiting SheetLens REPL...\n");
          break;
        }

        if (cmd === "/help") {
          output.write(formatReplHelp(currentLocale));
          continue;
        }

        if (cmd === "/open") {
          if (!arg) {
            errorOutput.write("Usage: /open <workbook-path>\n");
            continue;
          }
          await openWorkbookSession(arg);
          continue;
        }

        if (cmd === "/verify") {
          const lower = arg.toLowerCase();
          if (!lower) {
            currentVerify = !currentVerify;
          } else if (lower === "on" || lower === "true" || lower === "1") {
            currentVerify = true;
          } else if (lower === "off" || lower === "false" || lower === "0") {
            currentVerify = false;
          } else {
            errorOutput.write("Usage: /verify [on|off]\n");
            continue;
          }
          output.write(
            currentLocale === "zh-CN"
              ? `独立 Critic 质控模式 (Verify): ${currentVerify ? "ON (已开启)" : "OFF (已关闭)"}\n`
              : `Independent Critic verify mode: ${currentVerify ? "ON" : "OFF"}\n`,
          );
          continue;
        }

        if (cmd === "/thinking") {
          const lower = arg.toLowerCase();
          const valid = new Set(["auto", "off", "minimal", "low", "medium", "high", "xhigh"]);
          if (!valid.has(lower)) {
            errorOutput.write("Usage: /thinking <auto|off|minimal|low|medium|high|xhigh>\n");
            continue;
          }
          currentThinkingLevel = lower as ThinkingLevelOption;
          if (rt) {
            const eff = resolveEffectiveThinkingLevel(
              currentThinkingLevel,
              rt.agent.state.model,
              rt.mode,
            );
            rt.agent.state.thinkingLevel = eff;
            output.write(`Thinking level: ${currentThinkingLevel} (effective=${eff})\n`);
          } else {
            output.write(`Thinking level: ${currentThinkingLevel}\n`);
          }
          continue;
        }

        if (cmd === "/locale") {
          if (!arg) {
            output.write(`Current locale: ${currentLocale}\n`);
            continue;
          }
          currentLocale = normalizeLocale(arg);
          output.write(`Locale set to: ${currentLocale}\n`);
          continue;
        }

        if (cmd === "/plan") {
          output.write(formatPlanChecklist(rt?.ledger.currentPlan ?? null, currentLocale));
          continue;
        }

        if (cmd === "/status") {
          if (!rt) {
            output.write("Status: no active session (run `/open <path>` or `/resume <id>`).\n");
            continue;
          }
          const tokens = rt.getEstimatedContextTokens();
          const activeTables = [...rt.ledger.activeTables.values()];
          const queries = [...rt.ledger.executedQueries.keys()];
          const trailer = rt.buildAuditTrailer();
          output.write(
            [
              `=== SheetLens Session Status ===`,
              `session_id: ${rt.sessionId}`,
              `workbook: ${rt.workbookPath ? path.basename(rt.workbookPath) : "none"} (${rt.workbookPath ?? "n/a"})`,
              `model: ${rt.agent.state.model.provider}/${rt.agent.state.model.id}`,
              `thinking: ${currentThinkingLevel} (effective=${rt.agent.state.thinkingLevel})`,
              `verify: ${currentVerify ? "on" : "off"}`,
              `locale: ${currentLocale}`,
              `estimated_tokens: ${tokens.tokens} (source=${tokens.source})`,
              `active_tables (${activeTables.length}): ${activeTables.length > 0 ? activeTables.map((t) => `${t.table_id}[${t.status}, rows=${t.row_count}, basis=${t.verification_basis}]`).join(", ") : "none"}`,
              `executed_queries (${queries.length}): ${queries.length > 0 ? queries.join(", ") : "none"}`,
              `gate_overrides: ${trailer.gate_overrides.length}`,
              `reconciliation_mismatches: ${trailer.reconciliation_mismatches.length}`,
              ...(lastWebUrl ? [`web_url: ${lastWebUrl}`] : []),
              "",
            ].join("\n"),
          );
          continue;
        }

        if (cmd === "/compact") {
          if (!rt) {
            errorOutput.write("No active session to compact.\n");
            continue;
          }
          const res = await rt.compact(arg || undefined);
          output.write(
            `Compacted context: ${res.tokensBefore} -> ${res.tokensAfter} tokens (preservedTables=${res.preservedTables}, preservedQueries=${res.preservedQueries}, thrashingGuarded=${String(res.thrashingGuarded)})\n`,
          );
          continue;
        }

        if (cmd === "/remember") {
          if (!arg) {
            errorOutput.write("Usage: /remember <business caliber note>\n");
            continue;
          }
          const saved = rt
            ? rt.rememberCaliber(arg)
            : appendCaliberMemory(arg, {
                workbookPath: options.workbookPath,
                memoryDir: deps.memoryDir,
                source: "manual",
              });
          output.write(`Remembered caliber to ${saved.path}:\n  ${saved.entry}\n`);
          continue;
        }

        if (cmd === "/export") {
          if (!rt) {
            errorOutput.write("No active session to export from.\n");
            continue;
          }
          const parts = arg.split(/\s+/).filter(Boolean);
          const rawFmt = (parts[0] ?? "csv").toLowerCase();
          const customName = parts[1];
          const tableIds = rt.ledger.getAllowedTables();
          const queryIds = [...rt.ledger.executedQueries.keys()];

          let format: ExportDeliverableParams["format"];
          let defaultFilename: string;
          if (rawFmt === "html" || rawFmt === "html_report") {
            format = "html_report";
            defaultFilename = "repl_evidence_report.html";
          } else if (rawFmt === "xlsx" || rawFmt === "clean_xlsx") {
            format = "clean_xlsx";
            defaultFilename = "repl_export.xlsx";
          } else if (rawFmt === "annotated" || rawFmt === "annotated_copy") {
            format = "annotated_copy";
            defaultFilename = "repl_annotated.xlsx";
          } else if (rawFmt === "csv" || rawFmt === "clean_csv") {
            format = "clean_csv";
            defaultFilename = "repl_export.csv";
          } else {
            errorOutput.write("Usage: /export <html|xlsx|csv|annotated> [filename]\n");
            continue;
          }

          const exportParams: ExportDeliverableParams = {
            format,
            output_name: customName || defaultFilename,
            ...(tableIds.length > 0 ? { table_ids: tableIds } : {}),
            ...(format === "html_report"
              ? {
                  report_spec: {
                    title: "SheetLens Investigation Evidence Report",
                    executive_summary_template:
                      lastResult?.finalText || "Interactive REPL evidence summary.",
                    kpi_cards: [],
                    sections:
                      queryIds.length > 0
                        ? [
                            {
                              heading: "Verified SQL Evidence",
                              body_template: `Queries executed: ${queryIds.join(", ")}`,
                              tables: queryIds.map((qid) => ({
                                title: `Query ${qid}`,
                                query_id: qid,
                              })),
                            },
                          ]
                        : [],
                  },
                }
              : {}),
          };

          await rt.supervisor.ensureStarted();
          const env = await rt.supervisor.call<ExportDeliverableData>(
            "export_deliverable",
            exportParams as unknown as Record<string, unknown>,
            {
              allowed_tables: tableIds,
              audit_ledger_snapshot: rt.ledger.buildAuditLedgerSnapshot(),
            },
          );
          rt.ledger.recordToolResult(
            "export_deliverable",
            exportParams,
            env,
            `repl_export_${Date.now()}`,
          );
          sessionStore.saveLedger(rt.sessionId, rt.ledger);

          if (env.status === "ok" && env.data?.artifact_path) {
            output.write(`Exported [${env.data.format}]: ${env.data.artifact_path}\n`);
          } else {
            errorOutput.write(`Export failed: ${env.error_code ?? env.status}\n`);
          }
          continue;
        }

        if (cmd === "/resume") {
          if (!arg) {
            printSavedSessionsList();
            continue;
          }
          await resumeSavedSession(arg);
          continue;
        }

        if (cmd === "/web") {
          if (!rt) {
            errorOutput.write("Open or resume a session first before launching `/web`.\n");
            continue;
          }
          const requestedPort = arg ? Number(arg) : 0;
          if (arg && (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535)) {
            errorOutput.write(`Invalid port '${arg}'\n`);
            continue;
          }

          if (!webServer || (requestedPort > 0 && webServer.port !== requestedPort)) {
            if (webServer) {
              await webServer.close();
            }
            webServer = await createWebServer({
              port: requestedPort,
              host: "127.0.0.1",
              sessionsDir: sessionStore.sessionsRoot,
              model,
              streamFn,
              criticModel: deps.criticModel,
              criticStreamFn: deps.criticStreamFn,
              thinkingLevel: currentThinkingLevel,
              locale: currentLocale,
              supervisorOptions: deps.supervisorOptions,
            });
          }

          await webServer.manager.attachRuntimeSession(rt, {
            verify: currentVerify,
            locale: currentLocale,
            lastResult,
          });

          lastWebUrl = `http://127.0.0.1:${webServer.port}/?session=${encodeURIComponent(rt.sessionId)}`;
          output.write(`🌐 SheetLens Web Workbench active at ${lastWebUrl}\n`);
          await openBrowser(lastWebUrl);
          continue;
        }

        errorOutput.write(`Unknown slash command '${cmd}'. Type /help for available commands.\n`);
        continue;
      }

      await runUserQuestion(line);
    }

    const finalRt = getRuntime();
    return {
      exitCode: 0,
      ...(finalRt ? { sessionId: finalRt.sessionId } : {}),
      ...(lastResult ? { lastResult } : {}),
      ...(lastWebUrl ? { webUrl: lastWebUrl } : {}),
    };
  } finally {
    lineQueue.close();
    if (webServer) {
      await webServer.close().catch(() => {});
      webServer = null;
    }
    await closeCurrentRuntime();
  }
}
