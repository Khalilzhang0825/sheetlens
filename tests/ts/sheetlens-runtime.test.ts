import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ERROR_CODES } from "../../src/contracts.js";
import {
  ClarificationDeferred,
  ClarificationError,
  EvalAutoClarificationHandler,
  InteractiveDeferredClarificationHandler,
} from "../../src/runtime/clarification.js";
import { SheetLensRuntime } from "../../src/runtime/sheetlens-runtime.js";
import { createScriptedStream, createTempWorkspace, seamPythonPath } from "./fixtures/test-helpers.js";

describe("SheetLensRuntime Seam 1 (Pi 1.7.0 + real Python 3.12 Worker + DuckDB)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function makeRuntime(opts: {
    sessionDir: string;
    workbookPath: string;
    streamFn: StreamFn;
    model: ReturnType<typeof createScriptedStream>["model"];
    clarificationHandler: EvalAutoClarificationHandler | InteractiveDeferredClarificationHandler;
    maxTurns?: number;
  }) {
    const rt = new SheetLensRuntime({
      sessionDir: opts.sessionDir,
      workbookPath: opts.workbookPath,
      model: opts.model,
      streamFn: opts.streamFn,
      clarificationHandler: opts.clarificationHandler,
      maxTurns: opts.maxTurns,
      supervisorOptions: {
        plugins: ["sl_test_plugin", "ts_seam_plugin"],
        pythonPath: seamPythonPath(),
      },
    });
    cleanups.push(() => rt.close());
    return rt;
  }

  it("blocks request_clarification before exploration and auto-assumes in eval mode once explored", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const clarificationArgs = {
      ambiguity_type: "metric_caliber",
      summary_with_findings: "Sheet has both gross revenue and net revenue.",
      options: [
        { id: "gross", label: "Gross Revenue", impact: "Includes tax" },
        { id: "net", label: "Net Revenue", impact: "Excludes tax" },
      ],
      default_option_id: "gross",
    };

    const { model, streamFn } = createScriptedStream([
      // Turn 1: premature clarification before exploring -> blocked by beforeToolCall
      fauxAssistantMessage([fauxToolCall("request_clarification", clarificationArgs, { id: "tc_premature" })], {
        stopReason: "toolUse",
      }),
      // Turn 2: explore first
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "tc_inspect" })], {
        stopReason: "toolUse",
      }),
      // Turn 3: now request_clarification succeeds in eval_auto mode
      fauxAssistantMessage([fauxToolCall("request_clarification", clarificationArgs, { id: "tc_clarify" })], {
        stopReason: "toolUse",
      }),
      // Turn 4: final text
      fauxAssistantMessage("Proceeded with Gross Revenue assumption."),
    ]);

    const rt = makeRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.workbookPath,
      streamFn,
      model,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });

    const result = await rt.run("Analyze revenue.");

    const blockedMsg = result.messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc_premature",
    );
    expect(blockedMsg?.role).toBe("toolResult");
    if (blockedMsg?.role === "toolResult") {
      expect(blockedMsg.isError).toBe(true);
      expect(JSON.stringify(blockedMsg.content)).toContain(ERROR_CODES.EXPLORE_FIRST_REQUIRED);
    }

    expect(rt.ledger.exploreCallCount).toBe(1);
    expect(rt.ledger.clarifications).toHaveLength(1);
    expect(rt.ledger.clarifications[0]).toMatchObject({
      ambiguity_type: "metric_caliber",
      default_option_id: "gross",
      selected_option_id: "gross",
      mode: "eval_auto",
      assumed: true,
    });
    expect(result.auditTrailer.ambiguity_points).toHaveLength(1);
  });

  it("supports interactive ClarificationDeferred pause/resume, AbortSignal, and timeout", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    let pendingDeferred: ClarificationDeferred | undefined;
    const handler = new InteractiveDeferredClarificationHandler({
      onPending: (d) => {
        pendingDeferred = d;
        // Resolve asynchronously after a short delay simulating user input
        setTimeout(() => d.resolve("net", "Use net revenue after returns"), 20);
      },
    });

    const { model, streamFn } = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "tc_1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "request_clarification",
            {
              ambiguity_type: "metric_caliber",
              summary_with_findings: "Found gross vs net columns",
              options: [
                { id: "gross", label: "Gross", impact: "Higher total" },
                { id: "net", label: "Net", impact: "Excludes returns" },
              ],
              default_option_id: "gross",
            },
            { id: "tc_2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Confirmed Net revenue."),
    ]);

    const rt = makeRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.workbookPath,
      streamFn,
      model,
      clarificationHandler: handler,
    });

    const result = await rt.run("Clarify revenue");
    expect(pendingDeferred?.isSettled).toBe(true);
    expect(result.auditTrailer.ambiguity_points[0]).toMatchObject({
      mode: "interactive",
      selected_option_id: "net",
      assumed: false,
    });

    // Direct unit checks on AbortSignal and timeout on InteractiveDeferredClarificationHandler
    const abortController = new AbortController();
    const abortHandler = new InteractiveDeferredClarificationHandler({
      onPending: () => {
        setTimeout(() => abortController.abort(), 10);
      },
    });
    await expect(
      abortHandler.requestClarification(
        {
          toolCallId: "tc_abort",
          exploreCallCount: 1,
          params: {
            ambiguity_type: "scope",
            summary_with_findings: "Found 2 tables",
            options: [
              { id: "a", label: "A", impact: "A" },
              { id: "b", label: "B", impact: "B" },
            ],
            default_option_id: "a",
          },
        },
        abortController.signal,
      ),
    ).rejects.toMatchObject({ code: ERROR_CODES.CLARIFICATION_ABORTED } satisfies Partial<ClarificationError>);

    const timeoutHandler = new InteractiveDeferredClarificationHandler({
      timeoutMs: 25,
      onPending: () => {},
    });
    await expect(
      timeoutHandler.requestClarification({
        toolCallId: "tc_to",
        exploreCallCount: 1,
        params: {
          ambiguity_type: "scope",
          summary_with_findings: "Found 2 tables",
          options: [
            { id: "a", label: "A", impact: "A" },
            { id: "b", label: "B", impact: "B" },
          ],
          default_option_id: "a",
        },
      }),
    ).rejects.toMatchObject({ code: ERROR_CODES.CLARIFICATION_TIMEOUT } satisfies Partial<ClarificationError>);
  });

  it("blocks sibling tool calls in the same turn when request_clarification is pending", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const { model, streamFn } = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "tc_insp" })], { stopReason: "toolUse" }),
      // Normalize a clean table first so query_canonical would otherwise be allowed
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { sheet: "Clean", data_range: "A1:B4", table_name: "sales" },
            { id: "tc_norm" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // Same assistant turn emits request_clarification AND a sibling query_canonical!
      fauxAssistantMessage(
        [
          fauxToolCall(
            "request_clarification",
            {
              ambiguity_type: "hidden_rows",
              summary_with_findings: "Found hidden rows in sheet",
              options: [
                { id: "exclude", label: "Exclude hidden", impact: "Standard" },
                { id: "include", label: "Include hidden", impact: "Adds legacy store" },
              ],
              default_option_id: "exclude",
            },
            { id: "tc_clarify_sib" },
          ),
          fauxToolCall("query_canonical", { sql: "SELECT * FROM sales" }, { id: "tc_sibling_sql" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done after clarification."),
    ]);

    const rt = makeRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      streamFn,
      model,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });

    const result = await rt.run("Check hidden rows");
    const siblingResult = result.messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc_sibling_sql",
    );
    expect(siblingResult?.role).toBe("toolResult");
    if (siblingResult?.role === "toolResult") {
      expect(siblingResult.isError).toBe(true);
      expect(JSON.stringify(siblingResult.content)).toContain(
        ERROR_CODES.CLARIFICATION_PENDING_SIBLING_BLOCKED,
      );
    }
    // No query executed because sibling was blocked
    expect(rt.ledger.executedQueries.size).toBe(0);
  });

  it("blocks unverified/soft_blocked tables in query_canonical without falsely blocking CTEs, and guards html_report query_ids", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const { model, streamFn } = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "tc_1" })], { stopReason: "toolUse" }),
      // Query unknown table -> blocked
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT * FROM unknown_tbl" }, { id: "tc_bad_unknown" })],
        { stopReason: "toolUse" },
      ),
      // Non-recursive CTE self-shadowing base table `secret` -> MUST BE BLOCKED!
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            { sql: "WITH secret AS (SELECT * FROM secret) SELECT * FROM secret" },
            { id: "tc_bad_shadow_cte" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // Normalize table triggering real Gate 1 SOFT_BLOCK (A1:E5 with header_rows=[1] over merged title banner) -> status="soft_blocked"
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            {
              sheet: "华南销售",
              data_range: "A1:E5",
              header_rows: [1],
              table_name: "sales_gated",
            },
            { id: "tc_soft" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // Query soft_blocked table -> blocked
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT * FROM sales_gated" }, { id: "tc_bad_soft" })],
        { stopReason: "toolUse" },
      ),
      // Re-normalize the same G1_STRUCTURE soft-blocked region with explicit override_gates -> status="overridden"
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            {
              sheet: "华南销售",
              data_range: "A1:E5",
              header_rows: [1],
              table_name: "sales_gated",
              override_gates: [
                { gate_id: "G1_STRUCTURE", reason: "Verified detail rows manually via peek_region" },
              ],
            },
            { id: "tc_override" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // CTE query over overridden table -> MUST SUCCEED (CTE name `cte_summary` not blocked!)
      fauxAssistantMessage(
        [
          fauxToolCall(
            "query_canonical",
            {
              sql: "WITH cte_summary AS (SELECT COUNT(*) AS total FROM sales_gated) SELECT * FROM cte_summary",
            },
            { id: "tc_cte_ok" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // html_report referencing unknown q_99 -> blocked
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            {
              format: "html_report",
              report_spec: {
                title: "Test Report",
                executive_summary_template: "Total={{q_01[0].total}}, Missing={{q_99[0].x}}",
                kpi_cards: [{ label: "Total", query_id: "q_01", column: "total" }],
                sections: [],
              },
            },
            { id: "tc_bad_report" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // html_report referencing valid q_01 -> succeeds
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            {
              format: "html_report",
              output_name: "report.html",
              report_spec: {
                title: "Test Report",
                executive_summary_template: "Row count={{q_01[0].total}}",
                kpi_cards: [{ label: "Total", query_id: "q_01", column: "total" }],
                sections: [],
              },
            },
            { id: "tc_good_report" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Analysis complete [q_01]."),
    ]);

    const rt = makeRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.workbookPath,
      streamFn,
      model,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });

    const result = await rt.run("Run gated CTE analysis and export HTML report");

    const checkBlocked = (tcId: string, code: string) => {
      const msg = result.messages.find((m) => m.role === "toolResult" && m.toolCallId === tcId);
      expect(msg?.role).toBe("toolResult");
      if (msg?.role === "toolResult") {
        expect(msg.isError).toBe(true);
        expect(JSON.stringify(msg.content)).toContain(code);
      }
    };

    checkBlocked("tc_bad_unknown", ERROR_CODES.TABLE_NOT_ALLOWED);
    checkBlocked("tc_bad_shadow_cte", ERROR_CODES.TABLE_NOT_ALLOWED);
    checkBlocked("tc_bad_soft", ERROR_CODES.TABLE_NOT_ALLOWED);
    checkBlocked("tc_bad_report", ERROR_CODES.UNKNOWN_QUERY_ID);

    const cteOk = result.messages.find((m) => m.role === "toolResult" && m.toolCallId === "tc_cte_ok");
    expect(cteOk?.role === "toolResult" && !cteOk.isError).toBe(true);

    expect(rt.ledger.hasQueryId("q_01")).toBe(true);
    const goodReportMsg = result.messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc_good_report",
    );
    expect(goodReportMsg?.role).toBe("toolResult");
    if (goodReportMsg?.role === "toolResult") {
      expect(JSON.stringify(goodReportMsg.content)).not.toContain(ERROR_CODES.UNKNOWN_QUERY_ID);
      if (!goodReportMsg.isError) {
        expect(rt.ledger.deliverables).toHaveLength(1);
      } else {
        expect(JSON.stringify(goodReportMsg.content)).toContain(ERROR_CODES.NOT_IMPLEMENTED);
      }
    }
    expect(result.auditTrailer.gate_overrides).toHaveLength(1);
    expect(result.auditTrailer.gate_overrides[0].reason).toBe(
      "Verified detail rows manually via peek_region",
    );
  });

  it("folds >4-turn peek_region and superseded normalize_region in LLM context without mutating audit messages", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const capturedContexts: TranscriptContext[] = [];
    const base = createScriptedStream([
      // Turn 1: peek_region (will become > 4 turns old by Turn 7)
      fauxAssistantMessage([fauxToolCall("peek_region", { sheet: "华南销售", range: "A1:E10" }, { id: "tc_peek_old" })], {
        stopReason: "toolUse",
      }),
      // Turn 2: normalize v1 (clean range A2:E5, will be superseded by Turn 4)
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { sheet: "华南销售", data_range: "A2:E5", header_rows: [2, 3], table_name: "sales" },
            { id: "tc_norm_v1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // Turn 3: search
      fauxAssistantMessage([fauxToolCall("search_workbook", { query: "天河" }, { id: "tc_search_3" })], {
        stopReason: "toolUse",
      }),
      // Turn 4: re-normalize sales (supersedes tc_norm_v1!)
      fauxAssistantMessage(
        [
          fauxToolCall(
            "normalize_region",
            { sheet: "华南销售", data_range: "A2:E5", header_rows: [2, 3], table_name: "sales" },
            { id: "tc_norm_v2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // Turn 5: query
      fauxAssistantMessage([fauxToolCall("query_canonical", { sql: "SELECT * FROM sales" }, { id: "tc_q5" })], {
        stopReason: "toolUse",
      }),
      // Turn 6: another inspect (now Turn 1 is 5 turns ago -> > 4 turns!)
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "tc_insp_6" })], {
        stopReason: "toolUse",
      }),
      // Turn 7: final answer (LLM receives folded context on this call!)
      fauxAssistantMessage("Final folded context answer."),
    ]);

    const spyStreamFn: StreamFn = (model, context, options) => {
      capturedContexts.push(context);
      return base.streamFn(model, context, options);
    };

    const rt = makeRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.workbookPath,
      streamFn: spyStreamFn,
      model: base.model,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });

    const result = await rt.run("Investigate with folding");

    // On the last LLM call (Turn 7), inspect the transformed messages sent to the model
    const lastLlmMessages = capturedContexts[capturedContexts.length - 1].messages;
    const llmPeek = lastLlmMessages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc_peek_old",
    );
    const llmNormV1 = lastLlmMessages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc_norm_v1",
    );
    const llmNormV2 = lastLlmMessages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc_norm_v2",
    );

    expect(llmPeek?.role === "toolResult" && JSON.stringify(llmPeek.content)).toContain("[folded peek_region");
    expect(llmNormV1?.role === "toolResult" && JSON.stringify(llmNormV1.content)).toContain(
      "[folded superseded normalize_region",
    );
    // Active v2 normalize_region MUST remain intact (unfolded, with columns)
    expect(llmNormV2?.role === "toolResult" && JSON.stringify(llmNormV2.content)).not.toContain("[folded");
    expect(llmNormV2?.role === "toolResult" && JSON.stringify(llmNormV2.content)).toContain("columns=");

    // Stored audit transcript messages MUST NOT be mutated!
    const storedPeek = result.messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc_peek_old",
    );
    const storedNormV1 = result.messages.find(
      (m) => m.role === "toolResult" && m.toolCallId === "tc_norm_v1",
    );
    expect(storedPeek?.role === "toolResult" && JSON.stringify(storedPeek.content)).not.toContain("[folded");
    expect(storedPeek?.role === "toolResult" && JSON.stringify(storedPeek.content)).toContain("rows_returned=");
    expect(storedNormV1?.role === "toolResult" && JSON.stringify(storedNormV1.content)).not.toContain("[folded");
  });

  it("survives mid-session worker SIGKILL, re-attaches DuckDB, and scopes Mechanical Audit Trailer strictly to referenced tables", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    let rt!: SheetLensRuntime;
    let firstPid: number | undefined;
    let turn = 0;

    const base = createScriptedStream([
      // Turn 1: normalize `sales` and `scratch_unused` (on clean.xlsx + distinct sheet Dates)
      fauxAssistantMessage(
        [
          fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "tc_sales" }),
          fauxToolCall(
            "normalize_region",
            { sheet: "Clean", data_range: "A1:B3", table_name: "scratch_unused" },
            { id: "tc_scratch" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // Turn 2: query ONLY `sales` (after worker SIGKILL!)
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT region, amount FROM sales ORDER BY amount DESC" }, { id: "tc_q" })],
        { stopReason: "toolUse" },
      ),
      // Turn 3: final answer
      fauxAssistantMessage("Top region is East with 30 [q_01]."),
    ]);

    const crashStreamFn: StreamFn = (model, context, options) => {
      turn += 1;
      if (turn === 2) {
        firstPid = rt.supervisor.pid;
        expect(firstPid).toBeDefined();
        // Kill Python worker mid-session before Turn 2 runs query_canonical!
        process.kill(firstPid!, "SIGKILL");
      }
      return base.streamFn(model, context, options);
    };

    rt = makeRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      streamFn: crashStreamFn,
      model: base.model,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });

    const result = await rt.run("Compute top region");

    const pingAfter = await rt.supervisor.ping();
    expect(pingAfter.status).toBe("ok");
    expect(pingAfter.data.worker_pid).not.toBe(firstPid);
    expect(pingAfter.data.duckdb.reattached).toBe(true);

    // SQL query succeeded on persisted DuckDB table after respawn
    expect(result.auditTrailer.unverified_by_sql).toBe(false);
    expect(result.auditTrailer.queries).toHaveLength(1);

    // Mechanical Audit Trailer is scoped strictly to `sales`, NEVER `scratch_unused`
    expect(result.auditTrailer.referenced_table_ids).toEqual(["sales"]);
    expect(result.auditTrailer.tables.map((t) => t.table_id)).toEqual(["sales"]);
    expect(result.auditTrailer.touched_region_hazards).toEqual([]);
    expect(result.outputText).toContain("SheetLens Mechanical Audit Trailer");
    expect(result.outputText).not.toContain("scratch_unused");
    expect(result.outputText).not.toContain("OtherSheetScratch");
  });

  it("mechanically sets unverified_by_sql=true and attaches touched region hazard metadata when no SQL runs", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const { model, streamFn } = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "tc_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("peek_region", { sheet: "华南销售", range: "A1:E12" }, { id: "tc_peek" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Cell E8 has #DIV/0! and cell E7 is an uncached formula."),
    ]);

    const rt = makeRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.workbookPath,
      streamFn,
      model,
      clarificationHandler: new EvalAutoClarificationHandler(),
    });

    const result = await rt.run("Why is E8 broken?");
    expect(result.auditTrailer.unverified_by_sql).toBe(true);
    expect(result.auditTrailer.queries).toHaveLength(0);
    expect(result.auditTrailer.touched_region_hazards.length).toBeGreaterThanOrEqual(1);
    const hasFormulaHazard = result.auditTrailer.touched_region_hazards.some(
      (h) => h.formula_errors > 0 || h.uncached_formulas > 0,
    );
    expect(hasFormulaHazard).toBe(true);
    expect(result.outputText).toContain('"unverified_by_sql": true');
  });

  it("enforces configurable maxTurns via finishTurn", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const { model, streamFn } = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "tc_1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("search_workbook", { query: "广州" }, { id: "tc_2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("peek_region", { sheet: "华南销售", range: "A1:E5" }, { id: "tc_3" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Should not reach turn 4"),
    ]);

    const rt = makeRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.workbookPath,
      streamFn,
      model,
      clarificationHandler: new EvalAutoClarificationHandler(),
      maxTurns: 2,
    });

    const result = await rt.run("Cap at 2 turns");
    expect(result.turnCount).toBe(2);
    expect(result.hitTurnCap).toBe(true);
  });
});
