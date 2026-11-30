import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent, StreamFn } from "@earendil-works/pi-agent-core";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { CliUsageError, parseCliArgs } from "../../src/cli/args.js";
import { runCliRepl } from "../../src/cli/repl.js";
import { runCli } from "../../src/cli/runner.js";
import { createWebServer, type WebServerInstance } from "../../src/web/server.js";
import {
  appendAgentEventToTrace,
  extractMessageUpdateFromEvent,
  extractTextDeltaFromEvent,
  renderTraceReplaySectionHtml,
  type TraceReplayEvent,
} from "../../src/web/trace-replay.js";
import { createScriptedStream, seamPythonPath } from "./fixtures/test-helpers.js";

interface ParsedSseFrame {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

function parseSseText(rawText: string): ParsedSseFrame[] {
  const blocks = rawText
    .split("\n\n")
    .map((b) => b.trim())
    .filter(Boolean);
  const frames: ParsedSseFrame[] = [];
  for (const block of blocks) {
    let id: string | undefined;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("id:")) {
        id = line.slice(3).trim();
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length > 0) {
      frames.push({
        id,
        event,
        data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
      });
    }
  }
  return frames;
}

function collectStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
  return () => Buffer.concat(chunks).toString("utf8");
}

describe("SheetLens v1.5 Phase 1B: Thinking/Text SSE Separation, Multi-Turn Persistent Web APIs, and Interactive CLI REPL", () => {
  const activeServers: WebServerInstance[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop()!;
      await srv.close();
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("1. Strictly separates thinking_update vs message_update SSE events, enriches tool events with Semantic Action Presenter & focusTarget, and renders collapsible <details> thinking blocks in offline HTML trace replay", async () => {
    const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-p1b-thinking-"));
    tempDirs.push(sessionsDir);

    // Direct unit check on extractTextDeltaFromEvent / extractMessageUpdateFromEvent
    const syntheticThinkingEvent = {
      type: "message_update",
      assistantMessageEvent: {
        type: "thinking_delta",
        delta: "SECRET_INTERNAL_COT_DELTA",
      },
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "SECRET_INTERNAL_COT_DELTA" }],
      },
    } as unknown as AgentEvent;

    expect(extractTextDeltaFromEvent(syntheticThinkingEvent)).toBeNull();
    const msgUpd = extractMessageUpdateFromEvent(syntheticThinkingEvent);
    expect(msgUpd?.kind).toBe("thinking");

    const trace: TraceReplayEvent[] = [];
    appendAgentEventToTrace(trace, "analyst", {
      type: "message_update",
      assistantMessageEvent: {
        type: "thinking_end",
        content: "Step-by-step CoT trace verification.",
      },
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Step-by-step CoT trace verification." }],
      },
    } as unknown as AgentEvent);
    expect(trace).toHaveLength(1);
    expect(trace[0].type).toBe("thinking");
    const traceHtml = renderTraceReplaySectionHtml(trace);
    expect(traceHtml).toContain('data-trace-type="thinking"');
    expect(traceHtml).toContain("Step-by-step CoT trace verification.");
    expect(traceHtml).toContain("<details");

    // Full end-to-end Web server + real Pi 1.7.0 + real Python Worker + real DuckDB
    const workbookPath = path.resolve("eval/synthetic/workbooks/01_finance_pnl_q3.xlsx");
    const workbookBytes = fs.readFileSync(workbookPath);

    const faux = createFauxCore({
      models: [{ id: "reasoner-v15", reasoning: true, contextWindow: 128_000, maxTokens: 4096 }],
    });
    const reasoningModel = faux.getModel("reasoner-v15")!;
    const streamFn: StreamFn = (m, ctx, opts) => faux.streamSimple(m, ctx, opts);

    const THINK_TOKEN_1 = "COT_ONLY_MARKER_ALPHA_991: inspect workbook and build investigation plan.";
    const THINK_TOKEN_2 = "COT_ONLY_MARKER_BETA_992: synthesize SQL results from [q_01].";

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(THINK_TOKEN_1),
          fauxToolCall(
            "update_plan",
            {
              explanation: "Audit Q3 P&L revenue",
              steps: [
                { id: "p1", title: "Inspect & normalize 利润表", status: "in_progress" },
                { id: "p2", title: "Execute SQL aggregation", status: "pending" },
              ],
            },
            { id: "tc_plan_1" },
          ),
          fauxToolCall("inspect_workbook", {}, { id: "tc_insp_1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            {
              sheet: "利润表",
              region_id: "利润表!R1",
              table_name: "pnl_q3",
              override_gates: [
                {
                  gate_id: "G2_SUMMARY_RECONCILIATION",
                  reason: "Verified detail rows excluding hidden row 8",
                },
              ],
            },
            { id: "tc_norm_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT 事业部, SUM(经营指标_万元_营业收入) AS rev FROM pnl_q3 GROUP BY 事业部 ORDER BY rev DESC",
            },
            { id: "tc_q_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            {
              format: "html_report",
              output_name: "thinking_trace_report.html",
              table_ids: ["pnl_q3"],
              report_spec: {
                title: "Thinking Trace Separation Report",
                executive_summary_template: "Top division {{q_01[0].事业部}} revenue is {{q_01[0].rev}} 万元.",
                kpi_cards: [{ label: "Top Revenue", query_id: "q_01", row: 0, column: "rev" }],
                sections: [],
              },
            },
            { id: "tc_exp_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([
        fauxThinking(THINK_TOKEN_2),
        fauxText("华东事业部营业收入 7300 万元，华南 6700 万元 [q_01]。"),
      ]),
    ]);

    const srv = await createWebServer({
      port: 0,
      sessionsDir,
      model: reasoningModel,
      streamFn,
      supervisorOptions: { pythonPath: seamPythonPath() },
    });
    activeServers.push(srv);

    const createRes = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "01_finance_pnl_q3.xlsx",
        contentBase64: workbookBytes.toString("base64"),
        question: "请核查三季度各事业部营业收入",
        thinkingLevel: "high",
        locale: "zh-CN",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { sessionId: string; locale: string };
    expect(created.locale).toBe("zh-CN");

    const sseRes = await fetch(`${srv.baseUrl}/api/sessions/${created.sessionId}/events`);
    expect(sseRes.status).toBe(200);
    const frames = parseSseText(await sseRes.text());

    const thinkingFrames = frames.filter((f) => f.event === "thinking_update");
    const messageFrames = frames.filter((f) => f.event === "message_update");
    const planFrames = frames.filter((f) => f.event === "plan_update");
    const toolStartFrames = frames.filter((f) => f.event === "tool_execution_start");
    const toolEndFrames = frames.filter((f) => f.event === "tool_execution_end");

    expect(thinkingFrames.length).toBeGreaterThan(0);
    const combinedThinking = thinkingFrames
      .map((f) => `${String(f.data.delta ?? "")} ${String(f.data.fullThinking ?? "")}`)
      .join("\n");
    expect(combinedThinking).toContain(THINK_TOKEN_1);
    expect(combinedThinking).toContain(THINK_TOKEN_2);

    // Proof that thinking text NEVER leaks into message_update deltas or fullText!
    expect(messageFrames.length).toBeGreaterThan(0);
    for (const mf of messageFrames) {
      expect(String(mf.data.delta ?? "")).not.toContain("COT_ONLY_MARKER");
      expect(String(mf.data.fullText ?? "")).not.toContain("COT_ONLY_MARKER");
    }
    const finalMsgFrame = messageFrames[messageFrames.length - 1];
    expect(String(finalMsgFrame.data.fullText ?? "")).toContain("7300");

    // Plan update SSE event
    expect(planFrames).toHaveLength(1);
    expect((planFrames[0].data.steps as any[]).length).toBe(2);

    // Enriched Semantic Action Presenter on tool_execution_start & tool_execution_end
    const normStart = toolStartFrames.find((f) => f.data.toolName === "normalize_region");
    expect((normStart?.data.semantic as any)?.title).toBe("规范化数据区域");

    const normEnd = toolEndFrames.find((f) => f.data.toolName === "normalize_region");
    expect((normEnd?.data.semantic as any)?.summaryBadge).toContain("pnl_q3");
    expect((normEnd?.data.focusTarget as any)?.sheet).toBe("利润表");

    // Snapshot includes currentPlan, turnCount, locale, and thinking status
    const snapRes = await fetch(`${srv.baseUrl}/api/sessions/${created.sessionId}`);
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as Record<string, any>;
    expect(snap.locale).toBe("zh-CN");
    expect(snap.turnCount).toBeGreaterThanOrEqual(1);
    expect(snap.currentPlan?.steps).toHaveLength(2);
    expect(snap.thinking?.level).toBe("high");
    expect(snap.thinking?.fullThinking).toContain(THINK_TOKEN_2);

    // Offline HTML deliverable includes collapsible <details> thinking trace blocks
    const htmlRes = await fetch(
      `${srv.baseUrl}/api/sessions/${created.sessionId}/deliverables/thinking_trace_report.html`,
    );
    expect(htmlRes.status).toBe(200);
    const htmlText = await htmlRes.text();
    expect(htmlText).toContain('data-trace-type="thinking"');
    expect(htmlText).toContain(THINK_TOKEN_1);
    expect(htmlText).toContain(THINK_TOKEN_2);
  });

  it("2. Supports Web multi-turn POST /api/sessions/:id/messages (reusing DuckDB table from turn 1), POST /api/sessions/:id/compact, 409 busy guard + POST /api/sessions/:id/abort, and GET /api/sessions disk persistence + lazy resume across a fresh WebServer instance", async () => {
    const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-p1b-multiturn-"));
    tempDirs.push(sessionsDir);

    const workbookPath = path.resolve("eval/synthetic/workbooks/01_finance_pnl_q3.xlsx");
    const workbookBytes = fs.readFileSync(workbookPath);

    const analyst1 = createScriptedStream([
      // Turn 1: inspect + normalize pnl_q3 + query q_01
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "mt_insp" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            {
              sheet: "利润表",
              region_id: "利润表!R1",
              table_name: "pnl_q3",
              override_gates: [
                {
                  gate_id: "G2_SUMMARY_RECONCILIATION",
                  reason: "Detail rows verified",
                },
              ],
            },
            { id: "mt_norm" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT 事业部, SUM(经营指标_万元_营业收入) AS rev FROM pnl_q3 GROUP BY 事业部 ORDER BY rev DESC",
            },
            { id: "mt_q1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Turn 1 complete: normalized pnl_q3 and queried division totals [q_01]."),

      // Turn 2 (via POST /api/sessions/:id/messages): queries pnl_q3 directly without re-normalizing!
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT SUM(经营指标_万元_营业收入) AS east_rev FROM pnl_q3 WHERE 事业部 = '华东'",
            },
            { id: "mt_q2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Turn 2 complete: East China revenue is 7300 万元 [q_02]."),

      // Manual compaction summary call (POST /api/sessions/:id/compact):
      fauxAssistantMessage("Compacted summary: pnl_q3 normalized, [q_01] and [q_02] verified."),

      // Turn 3 (will pause on request_clarification to test 409 busy guard and POST /api/sessions/:id/abort):
      fauxAssistantMessage(
        [
          fauxToolCall(
            "request_clarification",
            {
              ambiguity_type: "scope",
              summary_with_findings: "Should we include Q4 forecast rows?",
              options: [
                { id: "q3_only", label: "Q3 actuals only", impact: "Keep 7300" },
                { id: "with_q4", label: "Include Q4", impact: "Add forecast" },
              ],
              default_option_id: "q3_only",
            },
            { id: "mt_clar_abort" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
    ]);

    const srv1 = await createWebServer({
      port: 0,
      sessionsDir,
      model: analyst1.model,
      streamFn: analyst1.streamFn,
      supervisorOptions: { pythonPath: seamPythonPath() },
    });
    activeServers.push(srv1);

    // Turn 1: create session
    const createRes = await fetch(`${srv1.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "01_finance_pnl_q3.xlsx",
        contentBase64: workbookBytes.toString("base64"),
        question: "Normalize Q3 P&L and summarize revenue by division",
      }),
    });
    expect(createRes.status).toBe(201);
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    // Wait for Turn 1 completion via SSE
    const sse1 = await fetch(`${srv1.baseUrl}/api/sessions/${sessionId}/events`);
    const frames1 = parseSseText(await sse1.text());
    expect(frames1.some((f) => f.event === "user_message")).toBe(true);
    expect(frames1.some((f) => f.event === "turn_complete")).toBe(true);
    expect(frames1.some((f) => f.event === "session_complete")).toBe(true);

    // Turn 2: multi-turn follow-up via POST /api/sessions/:id/messages
    const msgRes = await fetch(`${srv1.baseUrl}/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Filter pnl_q3 for East China (华东) only",
      }),
    });
    expect(msgRes.status).toBe(200);

    const sse2 = await fetch(`${srv1.baseUrl}/api/sessions/${sessionId}/events`);
    const frames2 = parseSseText(await sse2.text());
    const userMsgFrames = frames2.filter((f) => f.event === "user_message");
    expect(userMsgFrames.length).toBeGreaterThanOrEqual(2);
    expect(userMsgFrames[userMsgFrames.length - 1].data.text).toBe(
      "Filter pnl_q3 for East China (华东) only",
    );

    const snapAfterTurn2Res = await fetch(`${srv1.baseUrl}/api/sessions/${sessionId}`);
    const snapAfterTurn2 = (await snapAfterTurn2Res.json()) as Record<string, any>;
    expect(snapAfterTurn2.answerText).toContain("7300");
    expect(Object.keys(snapAfterTurn2.ledger.queries)).toEqual(["q_01", "q_02"]);

    // Manual compaction via POST /api/sessions/:id/compact
    const compactRes = await fetch(`${srv1.baseUrl}/api/sessions/${sessionId}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ focus: "Preserve division totals and q_01/q_02" }),
    });
    expect(compactRes.status).toBe(200);
    const compactBody = (await compactRes.json()) as {
      ok: boolean;
      tokensBefore: number;
      tokensAfter: number;
      preservedTables: number;
      preservedQueries: number;
      thrashingGuarded: boolean;
    };
    expect(compactBody.ok).toBe(true);
    expect(compactBody.tokensBefore).toBeGreaterThan(0);
    expect(compactBody.tokensAfter).toBeGreaterThan(0);
    expect(compactBody.preservedTables).toBe(1);
    expect(compactBody.preservedQueries).toBe(2);
    expect(compactBody.thrashingGuarded).toBe(false);

    // Turn 3: start turn that pauses on clarification, test 409 busy guard, then abort via POST /api/sessions/:id/abort
    const turn3Res = await fetch(`${srv1.baseUrl}/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Check Q4 forecast scope" }),
    });
    expect(turn3Res.status).toBe(200);

    for (let i = 0; i < 100; i++) {
      const s = (await (await fetch(`${srv1.baseUrl}/api/sessions/${sessionId}`)).json()) as {
        status: string;
      };
      if (s.status === "clarification_pending") break;
      await new Promise((r) => setTimeout(r, 20));
    }

    // Concurrent POST /api/sessions/:id/messages while turn is running/pending must return 409
    const busyRes = await fetch(`${srv1.baseUrl}/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Concurrent message should be rejected with 409" }),
    });
    expect(busyRes.status).toBe(409);

    // Abort in-flight turn cleanly via POST /api/sessions/:id/abort
    const abortRes = await fetch(`${srv1.baseUrl}/api/sessions/${sessionId}/abort`, {
      method: "POST",
    });
    expect(abortRes.status).toBe(200);
    const abortBody = (await abortRes.json()) as {
      ok: boolean;
      aborted: boolean;
      preservedTables: number;
      preservedQueries: number;
    };
    expect(abortBody.ok).toBe(true);
    expect(abortBody.aborted).toBe(true);
    expect(abortBody.preservedTables).toBe(1);
    expect(abortBody.preservedQueries).toBe(2);

    // Wait for aborted turn promise to settle and verify no duplicate session_complete / turn_complete fired for turn 3
    await srv1.manager.getSession(sessionId)?.runPromise;
    const sseAfterAbort = await fetch(`${srv1.baseUrl}/api/sessions/${sessionId}/events`);
    const framesAfterAbort = parseSseText(await sseAfterAbort.text());
    const turn3Completions = framesAfterAbort.filter(
      (f) => f.event === "session_complete" && f.data.turnIndex === 3,
    );
    expect(turn3Completions).toHaveLength(1);
    expect(turn3Completions[0].data.aborted).toBe(true);
    const turn3TurnCompletes = framesAfterAbort.filter(
      (f) => f.event === "turn_complete" && f.data.turnIndex === 3,
    );
    expect(turn3TurnCompletes).toHaveLength(0);

    // Shut down srv1 completely and spin up a fresh srv2 pointing to the same sessionsDir
    await srv1.close();
    activeServers.pop();

    const analyst2 = createScriptedStream([
      // Turn 4 on fresh server instance: queries pnl_q3 directly from re-attached session.duckdb!
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT SUM(经营指标_万元_营业收入) AS south_rev FROM pnl_q3 WHERE 事业部 = '华南'",
            },
            { id: "mt_q3_resumed" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Resumed from disk: South China revenue is 6700 万元 [q_03]."),
    ]);

    const srv2 = await createWebServer({
      port: 0,
      sessionsDir,
      model: analyst2.model,
      streamFn: analyst2.streamFn,
      supervisorOptions: { pythonPath: seamPythonPath() },
    });
    activeServers.push(srv2);

    // GET /api/sessions on fresh srv2 lists the disk-persisted session
    const listRes = await fetch(`${srv2.baseUrl}/api/sessions`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      sessions: Array<{
        sessionId: string;
        workbookName: string;
        resumable: boolean;
        inMemory: boolean;
        turnCount: number;
      }>;
    };
    const found = listBody.sessions.find((s) => s.sessionId === sessionId);
    expect(found).toBeDefined();
    expect(found?.workbookName).toBe("01_finance_pnl_q3.xlsx");
    expect(found?.resumable).toBe(true);
    expect(found?.inMemory).toBe(false);

    // POST /api/sessions/:id/messages on fresh srv2 lazily resumes SheetLensRuntime & re-attaches session.duckdb
    const resumeMsgRes = await fetch(`${srv2.baseUrl}/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Query South China (华南) from restored DuckDB" }),
    });
    expect(resumeMsgRes.status).toBe(200);

    const sseResumed = await fetch(`${srv2.baseUrl}/api/sessions/${sessionId}/events`);
    const framesResumed = parseSseText(await sseResumed.text());
    expect(framesResumed.some((f) => f.event === "session_complete")).toBe(true);

    const finalSnapRes = await fetch(`${srv2.baseUrl}/api/sessions/${sessionId}`);
    const finalSnap = (await finalSnapRes.json()) as Record<string, any>;
    expect(finalSnap.answerText).toContain("6700");
    expect(finalSnap.answerText).toContain("[q_03]");
    expect(Object.keys(finalSnap.ledger.queries)).toEqual(["q_01", "q_02", "q_03"]);
  });

  it("3. Interactive CLI REPL multi-turn conversation + slash commands (/open, /plan, /verify on, /thinking, /status, /compact, /remember, /export, /resume, /web live zero-reupload attach, /exit)", async () => {
    // 3a. Verify extended parseCliArgs behavior
    const replEmpty = parseCliArgs([]);
    expect(replEmpty.kind).toBe("repl");

    const replPositional = parseCliArgs(["eval/synthetic/workbooks/01_finance_pnl_q3.xlsx"]);
    expect(replPositional.kind).toBe("repl");
    if (replPositional.kind === "repl") {
      expect(replPositional.options.workbookPath).toBe(
        "eval/synthetic/workbooks/01_finance_pnl_q3.xlsx",
      );
      expect(replPositional.options.locale).toBe("zh-CN");
    }

    const replFlags = parseCliArgs([
      "--repl",
      "-w",
      "book.xlsx",
      "--thinking",
      "high",
      "--locale",
      "en-US",
      "--resume",
      "sess-123",
      "--sessions-dir",
      "/tmp/sessions",
    ]);
    expect(replFlags.kind).toBe("repl");
    if (replFlags.kind === "repl") {
      expect(replFlags.options.thinkingLevel).toBe("high");
      expect(replFlags.options.locale).toBe("en-US");
      expect(replFlags.options.resume).toBe("sess-123");
      expect(replFlags.options.sessionsDir).toBe("/tmp/sessions");
    }

    const replContinue = parseCliArgs(["--continue"]);
    expect(replContinue.kind).toBe("repl");
    if (replContinue.kind === "repl") {
      expect(replContinue.options.continueSession).toBe(true);
    }

    // Missing workbook when -q is passed still throws CliUsageError
    expect(() => parseCliArgs(["-q", "What is total revenue?"])).toThrow(CliUsageError);
    // Missing question in --mode eval still throws CliUsageError
    expect(() => parseCliArgs(["-w", "book.xlsx", "--mode", "eval"])).toThrow(CliUsageError);

    // 3b. Run full interactive REPL session with real Pi 1.7.0 + Python 3.12 Worker + DuckDB + /web HTTP server
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sl-p1b-repl-"));
    tempDirs.push(tmpRoot);
    const sessionsDir = path.join(tmpRoot, "sessions");
    const memoryDir = path.join(tmpRoot, "memory");
    const workbookPath = path.resolve("eval/synthetic/workbooks/01_finance_pnl_q3.xlsx");

    const faux = createFauxCore({
      models: [{ id: "repl-reasoner", reasoning: true, contextWindow: 128_000, maxTokens: 4096 }],
    });
    const reasoningModel = faux.getModel("repl-reasoner")!;
    const streamFn: StreamFn = (m, ctx, opts) => faux.streamSimple(m, ctx, opts);

    faux.setResponses([
      // Turn 1: thinking + update_plan + inspect_workbook + normalize_region + query_canonical
      fauxAssistantMessage(
        [
          fauxThinking("Planning Q3 P&L investigation steps."),
          fauxToolCall(
            "update_plan",
            {
              explanation: "Investigate Q3 P&L",
              steps: [
                { id: "step_1", title: "Inspect and normalize 利润表", status: "completed" },
                { id: "step_2", title: "Query revenue by division", status: "in_progress" },
              ],
            },
            { id: "repl_plan_1" },
          ),
          fauxToolCall("inspect_workbook", {}, { id: "repl_insp_1" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            {
              sheet: "利润表",
              region_id: "利润表!R1",
              table_name: "pnl_q3",
              override_gates: [
                {
                  gate_id: "G2_SUMMARY_RECONCILIATION",
                  reason: "Detail rows verified in REPL",
                },
              ],
            },
            { id: "repl_norm_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT 事业部, SUM(经营指标_万元_营业收入) AS rev FROM pnl_q3 GROUP BY 事业部 ORDER BY rev DESC",
            },
            { id: "repl_q_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("REPL Turn 1: 华东 7300 万元，华南 6700 万元，华北 3700 万元 [q_01]。"),

      // Turn 2 (after /verify on): follow-up query reusing pnl_q3 without re-normalizing
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT COUNT(*) AS row_cnt FROM pnl_q3",
            },
            { id: "repl_q_2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("REPL Turn 2: pnl_q3 has 9 detail rows [q_02]."),

      // Manual /compact call in REPL:
      fauxAssistantMessage("REPL compacted checkpoint summary."),

      // Turn 3 (after /resume <id>): queries pnl_q3 over re-attached DuckDB!
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "SELECT MIN(经营指标_万元_营业收入) AS min_rev FROM pnl_q3",
            },
            { id: "repl_q_3" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("REPL Turn 3 after /resume: min revenue queried from re-attached DuckDB [q_03]."),
    ]);

    const critic = createScriptedStream([
      fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
      fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
    ]);

    const input = new PassThrough();
    const output = new PassThrough();
    const errorOutput = new PassThrough();
    const readOut = collectStream(output);
    const readErr = collectStream(errorOutput);

    let capturedWebUrl = "";
    let capturedWebSnapshot = null as Record<string, any> | null;

    // Queue commands up to /web; inside openBrowser we'll inspect the live Web server and then test /resume & /exit!
    input.write(
      [
        "/help",
        `/open ${workbookPath}`,
        "请核查三季度各事业部营业收入",
        "/plan",
        "/verify on",
        "/thinking high",
        "统计 pnl_q3 的明细行数",
        "/status",
        "/compact 重点保留各事业部收入与行数",
        "/remember 华南事业部小计含 120 万元手工调增，标准口径以明细重算为准",
        "/export csv repl_pnl_clean.csv",
        "/web",
      ].join("\n") + "\n",
    );

    const replPromise = runCliRepl(
      {
        sessionsDir,
        verify: false,
        mode: "interactive",
        maxTurns: 15,
        locale: "zh-CN",
      },
      {
        input,
        output,
        errorOutput,
        model: reasoningModel,
        streamFn,
        criticModel: critic.model,
        criticStreamFn: critic.streamFn,
        memoryDir,
        supervisorOptions: { pythonPath: seamPythonPath() },
        openBrowser: async (url: string) => {
          capturedWebUrl = url;
          const parsedUrl = new URL(url);
          const sessionId = parsedUrl.searchParams.get("session")!;
          const apiSnapUrl = `${parsedUrl.origin}/api/sessions/${encodeURIComponent(sessionId)}`;
          const snapRes = await fetch(apiSnapUrl);
          expect(snapRes.status).toBe(200);
          capturedWebSnapshot = (await snapRes.json()) as Record<string, any>;

          // Now feed /resume (list), /resume <sessionId> (re-attach DuckDB), a follow-up question, and /exit
          input.end(
            [
              "/resume",
              `/resume ${sessionId}`,
              "在恢复的会话上查询最小单行收入",
              "/exit",
            ].join("\n") + "\n",
          );
        },
      },
    );

    const outcome = await replPromise;
    expect(outcome.exitCode).toBe(0);
    expect(readErr()).toBe("");

    const outText = readOut();
    // 1. Welcome & /help & /open
    expect(outText).toContain("SheetLens 交互式 REPL 命令清单");
    expect(outText).toContain("📂 已打开工作簿: 01_finance_pnl_q3.xlsx");

    // 2. Real-time Thinking summary (💭), Plan checklist (📋), and bilingual Semantic Action Presenter (▸)
    expect(outText).toContain("💭 [analyst]");
    expect(outText).toContain("Planning Q3 P&L investigation steps.");
    expect(outText).toContain("📋 调查计划清单 (1/2)");
    expect(outText).toContain("step_1: Inspect and normalize 利润表 (completed)");
    expect(outText).toContain("▸ 透视工作簿结构");
    expect(outText).toContain("▸ 规范化数据区域");
    expect(outText).toContain("▸ 执行只读 SQL 取证");
    expect(outText).toContain("REPL Turn 1: 华东 7300 万元");

    // 3. /verify on + Turn 2 multi-turn follow-up + Critic verification
    expect(outText).toContain("独立 Critic 质控模式 (Verify): ON");
    expect(outText).toContain("Thinking level: high");
    expect(outText).toContain("🛡 独立 Critic 质控");
    expect(outText).toContain("REPL Turn 2: pnl_q3 has 9 detail rows [q_02].");

    // 4. /status
    expect(outText).toContain("=== SheetLens Session Status ===");
    expect(outText).toContain("pnl_q3[overridden, rows=6, basis=mismatch]");
    expect(outText).toContain("q_01, q_02");

    // 5. /compact
    expect(outText).toContain("Compacted context:");
    expect(outText).toContain("preservedTables=1, preservedQueries=2");

    // 6. /remember persisted to MEMORY.md
    expect(outText).toContain("Remembered caliber to");
    const memFile = path.join(memoryDir, "MEMORY.md");
    expect(fs.existsSync(memFile)).toBe(true);
    expect(fs.readFileSync(memFile, "utf8")).toContain("华南事业部小计含 120 万元手工调增");

    // 7. /export csv
    expect(outText).toContain("Exported [clean_csv]:");
    expect(outText).toContain("repl_pnl_clean.csv");

    // 8. /web live zero-reupload attachment verified via HTTP GET /api/sessions/:id
    expect(capturedWebUrl).toContain("http://127.0.0.1:");
    expect(capturedWebUrl).toContain("/?session=");
    expect(capturedWebSnapshot).not.toBeNull();
    expect(capturedWebSnapshot?.workbookName).toBe("01_finance_pnl_q3.xlsx");
    expect(Object.keys(capturedWebSnapshot?.ledger?.tables ?? {})).toEqual(["pnl_q3"]);
    expect(Object.keys(capturedWebSnapshot?.ledger?.queries ?? {})).toEqual(["q_01", "q_02"]);
    expect(capturedWebSnapshot?.currentPlan?.steps).toHaveLength(2);

    // 9. /resume listing and /resume <id> re-attaching DuckDB + Turn 3 follow-up
    expect(outText).toContain("已保存的历史会话 (1):");
    expect(outText).toContain("🔄 已恢复会话:");
    expect(outText).toContain("duckdb_reattached=true");
    expect(outText).toContain("REPL Turn 3 after /resume: min revenue queried from re-attached DuckDB [q_03].");

    // 3c. Also verify one-shot runCli with --thinking and Semantic Action Presenter
    const oneShotOut = new PassThrough();
    const oneShotErr = new PassThrough();
    const readOneShotErr = collectStream(oneShotErr);
    const oneShotStream = createScriptedStream([
      fauxAssistantMessage(
        [
          fauxThinking("One-shot thinking check."),
          fauxToolCall("inspect_workbook", {}, { id: "os_insp" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("One-shot done."),
    ]);
    const oneShotOutcome = await runCli(
      [
        "-w",
        workbookPath,
        "-q",
        "Quick inspect",
        "--thinking",
        "medium",
        "--locale",
        "en-US",
      ],
      {
        stdout: oneShotOut,
        stderr: oneShotErr,
        model: reasoningModel,
        streamFn: oneShotStream.streamFn,
        memoryDir,
        supervisorOptions: { pythonPath: seamPythonPath() },
      },
    );
    expect(oneShotOutcome.exitCode).toBe(0);
    const errLog = readOneShotErr();
    expect(errLog).toContain("[analyst] 💭 One-shot thinking check.");
    expect(errLog).toContain("▸ Inspect workbook structure");
  });
});
