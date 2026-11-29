import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { parseCliArgs, CliUsageError } from "../../src/cli/args.js";
import { ReadlineClarificationHandler } from "../../src/cli/readline-clarifier.js";
import { runCli } from "../../src/cli/runner.js";
import { ERROR_CODES } from "../../src/contracts.js";
import { ClarificationError } from "../../src/runtime/clarification.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";

function collectStream(stream: PassThrough): () => string {
  const chunks: Buffer[] = [];
  stream.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))));
  return () => Buffer.concat(chunks).toString("utf8");
}

describe("Interactive Local CLI", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  it("parses CLI flags, positionals, --help, and rejects invalid arguments", () => {
    const help = parseCliArgs(["--help"]);
    expect(help.kind).toBe("help");

    const parsed = parseCliArgs([
      "-w",
      "data.xlsx",
      "-q",
      "Analyze Q3",
      "--out",
      "./out",
      "--verify",
      "--mode",
      "eval",
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet-4-5",
      "--max-turns",
      "10",
    ]);
    expect(parsed.kind).toBe("run");
    if (parsed.kind === "run") {
      expect(parsed.options).toEqual({
        workbookPath: "data.xlsx",
        question: "Analyze Q3",
        outDir: "./out",
        verify: true,
        mode: "eval",
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        maxTurns: 10,
      });
    }

    const pos = parseCliArgs(["book.csv", "Total revenue?"]);
    expect(pos.kind === "run" && pos.options.workbookPath).toBe("book.csv");
    expect(pos.kind === "run" && pos.options.question).toBe("Total revenue?");

    expect(() => parseCliArgs(["--mode", "invalid", "-w", "a.xlsx", "-q", "q"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["-w", "a.xlsx"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["--unknown-flag"])).toThrow(CliUsageError);
  });

  it("handles ReadlineClarificationHandler numeric selection, default Enter, and AbortSignal", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const readOut = collectStream(output);
    const handler = new ReadlineClarificationHandler({ input, output });

    const promise1 = handler.requestClarification({
      toolCallId: "tc_1",
      exploreCallCount: 1,
      params: {
        ambiguity_type: "reconciliation_mismatch",
        summary_with_findings: "华南小计 recorded=6820 vs recomputed=6700",
        options: [
          { id: "use_detail", label: "Use detail rows", impact: "Sum=6700" },
          { id: "keep_subtotal", label: "Keep subtotal", impact: "Sum=6820" },
        ],
        default_option_id: "use_detail",
      },
    });
    setTimeout(() => input.write("2: confirmed by finance\n"), 10);
    const res1 = await promise1;
    expect(res1).toEqual({
      mode: "interactive",
      selected_option_id: "keep_subtotal",
      assumed: false,
      free_text: "confirmed by finance",
    });
    expect(readOut()).toContain("Clarification Required: reconciliation_mismatch");

    // Empty Enter -> default_option_id
    const promise2 = handler.requestClarification({
      toolCallId: "tc_2",
      exploreCallCount: 1,
      params: {
        ambiguity_type: "scope",
        summary_with_findings: "Choose scope",
        options: [
          { id: "all", label: "All", impact: "All rows" },
          { id: "active", label: "Active", impact: "Only active" },
        ],
        default_option_id: "all",
      },
    });
    setTimeout(() => input.write("\n"), 10);
    const res2 = await promise2;
    expect(res2.selected_option_id).toBe("all");
    expect(res2.assumed).toBe(false);

    // AbortSignal cancels cleanly without hanging
    const ac = new AbortController();
    const promise3 = handler.requestClarification(
      {
        toolCallId: "tc_3",
        exploreCallCount: 1,
        params: {
          ambiguity_type: "scope",
          summary_with_findings: "Aborted prompt",
          options: [
            { id: "a", label: "A", impact: "A" },
            { id: "b", label: "B", impact: "B" },
          ],
          default_option_id: "a",
        },
      },
      ac.signal,
    );
    setTimeout(() => ac.abort(), 10);
    await expect(promise3).rejects.toMatchObject({
      code: ERROR_CODES.CLARIFICATION_ABORTED,
    } satisfies Partial<ClarificationError>);
  });

  it("runs end-to-end interactive CLI with readline clarification, --verify, real Python worker, and deliverable output", async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-cli-e2e-"));
    cleanups.push(() => fs.rmSync(outDir, { recursive: true, force: true }));

    const workbookPath = path.resolve("eval/synthetic/workbooks/01_finance_pnl_q3.xlsx");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const readStdout = collectStream(stdout);
    const readStderr = collectStream(stderr);

    const analyst = createScriptedStream([
      fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: "cli_insp" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "request_clarification",
            {
              ambiguity_type: "reconciliation_mismatch",
              summary_with_findings: "华南小计 has 120 delta; row 8 is hidden.",
              options: [
                { id: "detail_exclude_hidden", label: "Detail rows excluding hidden", impact: "Standard audit" },
                { id: "include_hidden", label: "Include hidden row 8", impact: "Adds hidden row" },
              ],
              default_option_id: "detail_exclude_hidden",
            },
            { id: "cli_clarify" },
          ),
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
                  reason: "User confirmed detail rows excluding hidden row 8",
                },
              ],
            },
            { id: "cli_norm" },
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
            { id: "cli_q1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "export_deliverable",
            { format: "clean_csv", output_name: "pnl_clean.csv", table_ids: ["pnl_q3"] },
            { id: "cli_exp" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Q3 P&L revenue analyzed by division [q_01]."),
    ]);

    const critic = createScriptedStream([
      fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
    ]);

    const runPromise = runCli(
      [
        "--workbook",
        workbookPath,
        "--question",
        "Analyze Q3 P&L revenue by division",
        "--out",
        outDir,
        "--mode",
        "interactive",
        "--verify",
      ],
      {
        stdin,
        stdout,
        stderr,
        model: analyst.model,
        streamFn: analyst.streamFn,
        criticModel: critic.model,
        criticStreamFn: critic.streamFn,
      },
    );

    // Wait for readline clarification prompt and feed user answer "1"
    await new Promise<void>((resolve) => {
      const check = () => {
        if (readStdout().includes("Select option")) {
          stdin.write("1\n");
          resolve();
        } else {
          setTimeout(check, 10);
        }
      };
      check();
    });

    const outcome = await runPromise;
    expect(outcome.exitCode).toBe(0);
    if (outcome.exitCode === 0 && !outcome.help) {
      expect(outcome.result.auditTrailer.critic_verdicts[0]?.status).toBe("PASS");
      expect(outcome.result.auditTrailer.ambiguity_points[0]?.mode).toBe("interactive");
      expect(outcome.result.auditTrailer.ambiguity_points[0]?.selected_option_id).toBe("detail_exclude_hidden");
    }

    const outText = readStdout();
    const errText = readStderr();
    expect(outText).toContain("=== Verified Answer ===");
    expect(outText).toContain("Q3 P&L revenue analyzed by division [q_01].");
    expect(outText).toContain("=== Generated Deliverables ===");
    expect(outText).toContain("pnl_clean.csv");
    expect(outText).toContain("SheetLens Mechanical Audit Trailer");
    expect(errText).toContain("[analyst] -> inspect_workbook");
    expect(errText).toContain("[analyst] -> query_canonical");
    expect(errText).toContain("[critic] finished");
  });

  it("handles --help and missing workbook gracefully", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const readOut = collectStream(stdout);
    const readErr = collectStream(stderr);

    const helpRes = await runCli(["--help"], { stdout, stderr });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.help).toBe(true);
    expect(readOut()).toContain("SheetLens");

    const missingRes = await runCli(
      ["--workbook", "/tmp/does-not-exist-sheetlens-123.xlsx", "--question", "hi", "--mode", "eval"],
      { stdout, stderr, streamFn: createScriptedStream([]).streamFn },
    );
    expect(missingRes.exitCode).toBe(1);
    expect(readErr()).toContain("Workbook file not found");
  });
});
