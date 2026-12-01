import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getDeclaredTools,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ERROR_CODES } from "../../src/contracts.js";
import { EvalAutoClarificationHandler } from "../../src/runtime/clarification.js";
import { parseCriticVerdict, runIndependentCritic } from "../../src/runtime/critic.js";
import { SheetLensRuntime } from "../../src/runtime/sheetlens-runtime.js";
import { CRITIC_READONLY_TOOLS } from "../../src/runtime/tools.js";
import { createScriptedStream, createTempWorkspace, seamPythonPath } from "./fixtures/test-helpers.js";

describe("Independent Critic (--verify) & Bounded Retry Loop (real Pi 1.7.0 + real Python 3.12 Worker + DuckDB)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function makeVerifiedRuntime(opts: {
    sessionDir: string;
    workbookPath: string;
    analystStream: ReturnType<typeof createScriptedStream>;
    criticStream: ReturnType<typeof createScriptedStream>;
    maxCriticRetries?: number;
    criticMaxSteps?: number;
  }) {
    const rt = new SheetLensRuntime({
      sessionDir: opts.sessionDir,
      workbookPath: opts.workbookPath,
      model: opts.analystStream.model,
      streamFn: opts.analystStream.streamFn,
      criticModel: opts.criticStream.model,
      criticStreamFn: opts.criticStream.streamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
      verify: true,
      maxCriticRetries: opts.maxCriticRetries ?? 1,
      criticMaxSteps: opts.criticMaxSteps ?? 5,
      supervisorOptions: {
        pythonPath: seamPythonPath(),
      },
    });
    cleanups.push(() => rt.close());
    return rt;
  }

  it("attaches direct PASS and WARN verdicts to SessionLedger and Mechanical Audit Trailer", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    // 1. Direct PASS (Critic runs real read-only query_canonical against DuckDB)
    const analystPass = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "a_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "a_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT region, amount FROM sales ORDER BY amount DESC" }, { id: "a_q" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("East leads with 30 [q_01]."),
    ]);

    const criticPass = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT MAX(amount) AS max_amt FROM sales" }, { id: "c_q1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
    ]);

    const rtPass = makeVerifiedRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      analystStream: analystPass,
      criticStream: criticPass,
    });

    const passRes = await rtPass.run("Which region has the highest amount?");
    expect(passRes.criticVerdicts).toHaveLength(1);
    expect(passRes.criticVerdicts[0].status).toBe("PASS");
    expect(passRes.auditTrailer.critic_unresolved_conflict).toBe(false);
    expect(passRes.outputText).toContain("critic attempt 1: `PASS`");
    // Critic's exploratory query does not pollute Analyst's audit queries
    expect(passRes.auditTrailer.queries.map((q) => q.query_id)).toEqual(["q_01"]);

    // 2. Direct WARN (does not retry Analyst)
    const ws2 = createTempWorkspace();
    cleanups.push(() => ws2.cleanup());

    const analystWarn = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "w_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT region, amount FROM sales" }, { id: "w_q" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Summary computed [q_01]."),
    ]);

    const criticWarn = createScriptedStream([
      fauxAssistantMessage(
        JSON.stringify({
          status: "WARN",
          findings: [
            {
              kind: "derived_or_window_bias",
              severity: "LOW",
              detail: "Small sample of 3 regions.",
              evidence_query_id: "q_01",
            },
          ],
        }),
      ),
    ]);

    const rtWarn = makeVerifiedRuntime({
      sessionDir: ws2.sessionDir,
      workbookPath: ws2.cleanWorkbookPath,
      analystStream: analystWarn,
      criticStream: criticWarn,
    });

    const warnRes = await rtWarn.run("Summarize sales");
    expect(warnRes.criticVerdicts).toHaveLength(1);
    expect(warnRes.criticVerdicts[0].status).toBe("WARN");
    expect(warnRes.criticVerdicts[0].findings[0].severity).toBe("low");
    expect(warnRes.auditTrailer.critic_unresolved_conflict).toBe(false);
    expect(warnRes.outputText).toContain("critic attempt 1: `WARN`");
  });

  it("retries main Analyst once on FAIL and resolves cleanly when Critic re-check returns PASS", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const analystSteps = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "r_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT region, amount FROM sales ORDER BY amount DESC" }, { id: "r_q1" })],
        { stopReason: "toolUse" },
      ),
      // Wrong initial claim!
      fauxAssistantMessage("North is highest with 999 [q_01]."),
      // Retry turn after Critic FAIL feedback: re-queries & fixes claim
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT region, amount FROM sales ORDER BY amount DESC LIMIT 1" }, { id: "r_q2" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Corrected: East is highest with 30 [q_02]."),
    ]);

    const criticSteps = createScriptedStream([
      // Round 1: FAIL on mismatch
      fauxAssistantMessage(
        JSON.stringify({
          status: "FAIL",
          findings: [
            {
              kind: "claim_sql_mismatch",
              severity: "HIGH",
              detail: "Answer claims North=999, but q_01 shows East=30 and North=10.",
              evidence_query_id: "q_01",
            },
          ],
        }),
      ),
      // Round 2: PASS on corrected answer
      fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
    ]);

    const rt = makeVerifiedRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      analystStream: analystSteps,
      criticStream: criticSteps,
    });

    const result = await rt.run("Which region has the highest amount?");
    expect(result.finalText).toBe("Corrected: East is highest with 30 [q_02].");
    expect(result.criticVerdicts.map((v) => v.status)).toEqual(["FAIL", "PASS"]);
    expect(result.auditTrailer.critic_unresolved_conflict).toBe(false);
    expect(result.outputText).not.toContain("CRITIC_UNRESOLVED_CONFLICT");
  });

  it("halts after 1 retry and mechanically appends CRITIC_UNRESOLVED_CONFLICT when re-check still returns FAIL", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const analystSteps = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "f_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT region, amount FROM sales" }, { id: "f_q1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Total is 9999 [q_01]."),
      // Retry still gives wrong claim
      fauxAssistantMessage("Still claiming total is 9999 [q_01]."),
      // Should NEVER reach a second retry!
      fauxAssistantMessage("Unreachable second retry"),
    ]);

    const criticSteps = createScriptedStream([
      fauxAssistantMessage(
        JSON.stringify({
          status: "FAIL",
          findings: [
            {
              kind: "claim_sql_mismatch",
              severity: "high",
              detail: "Sum is 60.5, not 9999.",
              evidence_query_id: "q_01",
            },
          ],
        }),
      ),
      fauxAssistantMessage(
        JSON.stringify({
          status: "FAIL",
          findings: [
            {
              kind: "claim_sql_mismatch",
              severity: "high",
              detail: "Retry still claims 9999 instead of 60.5.",
              evidence_query_id: "q_01",
            },
          ],
        }),
      ),
      // Should NEVER reach a 3rd Critic check
      fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
    ]);

    const rt = makeVerifiedRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      analystStream: analystSteps,
      criticStream: criticSteps,
      maxCriticRetries: 1,
    });

    const result = await rt.run("What is total amount?");
    expect(result.criticVerdicts).toHaveLength(2);
    expect(result.criticVerdicts.map((v) => v.status)).toEqual(["FAIL", "FAIL"]);
    expect(result.auditTrailer.critic_unresolved_conflict).toBe(true);
    expect(result.outputText).toContain("CRITIC_UNRESOLVED_CONFLICT");
    expect(result.outputText).toContain("Retry still claims 9999 instead of 60.5.");
    expect(analystSteps.faux.getPendingResponseCount()).toBe(1);
    expect(criticSteps.faux.getPendingResponseCount()).toBe(1);
  });

  it("enforces zero-prior isolation, strictly read-only tools, table guard, and max_steps=5 on Independent Critic", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const capturedCriticContexts: TranscriptContext[] = [];
    const analystSteps = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "iso_insp" })], { stopReason: "toolUse" }),
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "iso_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT * FROM sales" }, { id: "iso_q" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("UNIQUE_ANALYST_MARKER: North=10, South=20.5, East=30 [q_01]."),
    ]);

    // Critic tries: (1) forbidden normalize_region -> blocked, (2) unnormalized table query -> blocked,
    // (3..6) valid peek_region calls exceeding max_steps=5 -> capped at 5 steps cleanly!
    const criticBase = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "evil" }, { id: "c_evil_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT * FROM unnormalized_tbl" }, { id: "c_evil_sql" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxToolCall("peek_region", { sheet: "Clean", range: "A1:B4" }, { id: "c_p3" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("peek_region", { sheet: "Clean", range: "A1:B4" }, { id: "c_p4" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("peek_region", { sheet: "Clean", range: "A1:B4" }, { id: "c_p5" })], {
        stopReason: "toolUse",
      }),
      // Step 6 must NEVER run because max_steps=5
      fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
    ]);

    const criticStreamFn: StreamFn = (model, context, options) => {
      capturedCriticContexts.push(context);
      return criticBase.streamFn(model, context, options);
    };

    const rt = new SheetLensRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      model: analystSteps.model,
      streamFn: analystSteps.streamFn,
      criticModel: criticBase.model,
      criticStreamFn,
      clarificationHandler: new EvalAutoClarificationHandler(),
      verify: true,
      criticMaxSteps: 5,
      supervisorOptions: { pythonPath: seamPythonPath() },
    });
    cleanups.push(() => rt.close());

    const result = await rt.run("Check sales");

    // 1. Verify Critic only declared the 4 read-only tools
    const declaredToolNames = getDeclaredTools(capturedCriticContexts[0].messages).map((t) => t.name);
    expect(declaredToolNames).toEqual([...CRITIC_READONLY_TOOLS]);

    // 2. Verify zero prior Analyst tool/assistant history leaked into Critic's first prompt
    const firstCtxText = JSON.stringify(capturedCriticContexts[0].messages);
    expect(firstCtxText).not.toContain("iso_insp");
    expect(firstCtxText).not.toContain("iso_norm");
    // Only the VerificationPacket user message carries the final answer text
    const userMessages = capturedCriticContexts[0].messages.filter((m) => m.role === "user");
    expect(userMessages).toHaveLength(1);
    expect(JSON.stringify(userMessages[0])).toContain("VerificationPacket");

    // 3. Verify Critic stopped at max_steps = 5 and blocked forbidden tools
    const criticRes = result.criticResults[0];
    expect(criticRes.steps).toBe(5);
    expect(criticRes.hitStepCap).toBe(true);

    const blockedNorm = criticRes.messages.find((m) => m.role === "toolResult" && m.toolCallId === "c_evil_norm");
    expect(blockedNorm?.role === "toolResult" && blockedNorm.isError).toBe(true);
    expect(blockedNorm?.role === "toolResult" && JSON.stringify(blockedNorm.content)).toContain(
      "Tool normalize_region not found",
    );

    const blockedSql = criticRes.messages.find((m) => m.role === "toolResult" && m.toolCallId === "c_evil_sql");
    expect(blockedSql?.role === "toolResult" && blockedSql.isError).toBe(true);
    expect(blockedSql?.role === "toolResult" && JSON.stringify(blockedSql.content)).toContain(
      ERROR_CODES.TABLE_NOT_ALLOWED,
    );

    // Step 5 hit cap with no final JSON text -> safely degraded to WARN without crashing!
    expect(criticRes.verdict.status).toBe("WARN");
    expect(criticRes.parseError).toBeDefined();
  });

  it("handles fenced JSON verdicts and malformed Critic output safely without crashing", async () => {
    const fenced = parseCriticVerdict(
      'Here is my verdict:\n```json\n{"status":"FAIL","findings":[{"kind":"sample_overlap","severity":"HIGH","detail":"Overlap detected","evidence_query_id":"q_02"}]}\n```',
      1,
    );
    expect(fenced.parseError).toBeUndefined();
    expect(fenced.verdict).toEqual({
      status: "FAIL",
      attempt: 1,
      findings: [
        {
          kind: "sample_overlap",
          severity: "high",
          detail: "Overlap detected",
          evidence_query_id: "q_02",
        },
      ],
    });

    const malformed = parseCriticVerdict("Sorry, I could not format JSON {broken", 2);
    expect(malformed.parseError).toBeDefined();
    expect(malformed.verdict.status).toBe("WARN");
    expect(malformed.verdict.attempt).toBe(2);
    expect(malformed.verdict.findings).toHaveLength(1);

    // Also test direct runIndependentCritic call with malformed output on real worker
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const analystSteps = createScriptedStream([fauxAssistantMessage("Quick answer.")]);
    const criticSteps = createScriptedStream([fauxAssistantMessage("Not valid JSON at all!")]);

    const rt = makeVerifiedRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      analystStream: analystSteps,
      criticStream: criticSteps,
    });
    const res = await rt.run("Quick question");
    expect(res.criticVerdicts[0].status).toBe("WARN");
    expect(res.criticResults[0].parseError).toBeDefined();
  });

  it("propagates Critic verdict history into export_deliverable AuditLedgerSnapshot on retry", async () => {
    const ws = createTempWorkspace();
    cleanups.push(() => ws.cleanup());

    const analystSteps = createScriptedStream([
      fauxAssistantMessage(
        [fauxToolCall("normalize_region", { sheet: "Clean", data_range: "A1:B4", table_name: "sales" }, { id: "d_norm" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall("query_canonical", { sql: "SELECT region, amount FROM sales" }, { id: "d_q1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Wrong claim 999 [q_01]."),
      // Retry fixes claim AND exports clean_csv + html_report deliverable with AuditLedgerSnapshot
      // containing CriticFinding.summary and CriticFinding.action (verifies TS <-> Python Pydantic parity!)
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            { format: "clean_csv", output_name: "verified_sales.csv", table_ids: ["sales"] },
            { id: "d_exp" },
          ),
          fauxToolCall(
            "export_deliverable",
            {
              format: "html_report",
              output_name: "verified_sales_report",
              report_spec: {
                title: "Verified Sales Report",
                subtitle: "Post-Critic HTML export parity check",
                executive_summary_template: "Top region East={{q_01[0].amount}}.",
                sections: [
                  {
                    heading: "Summary Table",
                    body_template: "Verified figures [q_01].",
                    tables: [{ title: "Sales by Region", query_id: "q_01" }],
                  },
                ],
              },
            },
            { id: "d_exp_html" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Fixed claim: East=30 [q_01]."),
    ]);

    const criticSteps = createScriptedStream([
      fauxAssistantMessage(
        JSON.stringify({
          status: "FAIL",
          findings: [
            {
              kind: "claim_sql_mismatch",
              severity: "HIGH",
              summary: "华东金额写成了 999，实际为 30。",
              detail: "999 is incorrect; q_01 shows 30.",
              action: "请将华东金额更正为 30 后重新导出。",
              evidence_query_id: "q_01",
            },
          ],
        }),
      ),
      fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
    ]);

    const rt = makeVerifiedRuntime({
      sessionDir: ws.sessionDir,
      workbookPath: ws.cleanWorkbookPath,
      analystStream: analystSteps,
      criticStream: criticSteps,
    });

    const result = await rt.run("Export verified sales");
    expect(result.criticVerdicts.map((v) => v.status)).toEqual(["FAIL", "PASS"]);
    expect(result.auditTrailer.deliverables).toHaveLength(2);
    expect(result.auditTrailer.deliverables.map((d) => d.format)).toEqual(["clean_csv", "html_report"]);

    const artifacts = result.auditTrailer.deliverables[0].artifacts ?? [];
    const summaryJsonPath = artifacts.find((p) => p.endsWith("_audit_summary.json"));
    expect(summaryJsonPath).toBeDefined();
    const summaryJson = JSON.parse(fs.readFileSync(summaryJsonPath!, "utf8")) as {
      audit_ledger_snapshot: {
        critic_verdicts: Array<{ status: string; attempt: number }>;
      };
    };
    expect(summaryJson.audit_ledger_snapshot.critic_verdicts).toHaveLength(1);
    expect(summaryJson.audit_ledger_snapshot.critic_verdicts[0]).toMatchObject({
      status: "FAIL",
      attempt: 1,
    });
  });

  it("parses optional plain-language summary and action fields on Critic findings while staying backward-compatible", () => {
    const withPlainFields = parseCriticVerdict(
      JSON.stringify({
        status: "WARN",
        findings: [
          {
            kind: "claim_sql_mismatch",
            severity: "low",
            summary: "备注来源写成了「备注页」，实际位于《利润表》H8/H12 单元格。",
            detail: "工作簿只有《利润表》一个工作表，H8 与 H12 为备注说明，不影响最终金额。",
            action: "对外汇报时请改注为《利润表》H 列备注，并核实华南手工调整依据。",
            evidence_query_id: "q_03",
          },
        ],
      }),
      1,
    );
    expect(withPlainFields.parseError).toBeUndefined();
    expect(withPlainFields.verdict.status).toBe("WARN");
    expect(withPlainFields.verdict.findings[0]).toEqual({
      kind: "claim_sql_mismatch",
      severity: "low",
      summary: "备注来源写成了「备注页」，实际位于《利润表》H8/H12 单元格。",
      detail: "工作簿只有《利润表》一个工作表，H8 与 H12 为备注说明，不影响最终金额。",
      action: "对外汇报时请改注为《利润表》H 列备注，并核实华南手工调整依据。",
      evidence_query_id: "q_03",
    });

    const legacy = parseCriticVerdict(
      JSON.stringify({
        status: "WARN",
        findings: [
          {
            kind: "sample_overlap",
            severity: "medium",
            detail: "Hidden row included.",
            evidence_query_id: null,
          },
        ],
      }),
      1,
    );
    expect(legacy.parseError).toBeUndefined();
    expect(legacy.verdict.findings[0]).toEqual({
      kind: "sample_overlap",
      severity: "medium",
      detail: "Hidden row included.",
      evidence_query_id: null,
    });
  });
});
