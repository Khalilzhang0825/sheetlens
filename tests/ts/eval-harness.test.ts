import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { BARE_MINIMAL_PROMPT, CHECKLIST_ANTI_ERROR_PROMPT } from "../../src/eval/arms.js";
import { parseEvalCliArgs, runEvalCli } from "../../src/eval/cli.js";
import { loadEvalTasks } from "../../src/eval/loaders.js";
import { runEvaluation } from "../../src/eval/runner.js";
import { aggregateTrackScores, scoreTask } from "../../src/eval/scorers.js";
import {
  EVAL_TEMPERATURE,
  type ArmId,
  type ArmTaskResult,
  type EvalTask,
} from "../../src/eval/types.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";

function withUsage(
  step: ReturnType<typeof fauxAssistantMessage>,
  input: number,
  output: number,
) {
  return {
    ...step,
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

describe("3-Arm Ablation Eval Harness & 5-Metric Bucketed Scorers (Offline)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  it("loads synthetic and MiMoTable smoke tracks separately and rejects cross-track blending", () => {
    const loaded = loadEvalTasks({ track: "both", mimotableSmoke: true });
    expect(loaded.synthetic).toHaveLength(44);
    expect(loaded.mimotable).toHaveLength(3);
    expect(loaded.synthetic.every((t) => t.track === "synthetic")).toBe(true);
    expect(loaded.mimotable.every((t) => t.track === "mimotable")).toBe(true);

    // Mixing a MiMoTable task into synthetic aggregation throws loudly
    expect(() =>
      aggregateTrackScores("synthetic", [loaded.mimotable[0]], []),
    ).toThrow(/Track mixing rejected/);
  });

  it("runs --dry-run across both tracks with zero LLM calls and generates valid artifacts", async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-eval-dry-test-"));
    cleanups.push(() => fs.rmSync(outDir, { recursive: true, force: true }));

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const { exitCode } = await runEvalCli(
      ["--dry-run", "--track", "both", "--mimotable-smoke", "--out", outDir],
      { stdout, stderr },
    );

    expect(exitCode).toBe(0);
    expect(fs.existsSync(path.join(outDir, "run_log.json"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "comparison.md"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "FAILURE_ANALYSIS.md"))).toBe(true);

    const log = JSON.parse(fs.readFileSync(path.join(outDir, "run_log.json"), "utf8")) as {
      dry_run: boolean;
      tracks: { synthetic?: { task_count: number }; mimotable?: { task_count: number } };
    };
    expect(log.dry_run).toBe(true);
    expect(log.tracks.synthetic?.task_count).toBe(44);
    expect(log.tracks.mimotable?.task_count).toBe(3);
  });

  it("runs all 4 arms with temperature=0, read-only 0o444 copy isolation, real Python/DuckDB, and 5-metric bucketed reports", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sl-eval-full-"));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const allSynthetic = loadEvalTasks({ track: "synthetic" }).synthetic;
    const subsetTasks = [
      allSynthetic.find((t) => t.task_id === "syn_01_t1")!, // Clean
      allSynthetic.find((t) => t.task_id === "syn_01_t2")!, // Messy (Reconciliation Mismatch)
      allSynthetic.find((t) => t.task_id === "syn_01_t4")!, // Open-Ended (Ambiguity hidden_rows)
    ];
    const synManifestPath = path.join(tmpRoot, "syn_subset.json");
    fs.writeFileSync(
      synManifestPath,
      JSON.stringify({ track: "synthetic", tasks: subsetTasks }),
      "utf8",
    );

    const observedTemps: number[] = [];
    const observedSystemPrompts = new Map<ArmId, string>();
    let readOnlyWriteBlocked = false;

    const { model } = createScriptedStream([]);

    const streamFnFactory = (task: EvalTask, arm: ArmId): StreamFn => {
      const steps: FauxResponseStep[] = [];

      if (arm === "arm_a") {
        if (task.task_id === "syn_01_t1") {
          // Real run_python reading the read-only 0o444 copy AND proving write attempt fails!
          steps.push(
            withUsage(
              fauxAssistantMessage(
                [
                  fauxToolCall(
                    "run_python",
                    {
                      code: [
                        "import glob, openpyxl",
                        "p = glob.glob('*.xlsx')[0]",
                        "try:",
                        "    open(p, 'ab').close()",
                        "    print('WRITE_ALLOWED')",
                        "except PermissionError:",
                        "    print('WRITE_BLOCKED_0444')",
                        "wb = openpyxl.load_workbook(p, data_only=True)",
                        "print('C7=', wb['利润表']['C7'].value)",
                      ].join("\n"),
                    },
                    { id: "a_t1_py" },
                  ),
                ],
                { stopReason: "toolUse" },
              ),
              100,
              40,
            ),
            withUsage(
              fauxAssistantMessage("营业收入为 4100 万元，来源 利润表!C7。"),
              120,
              30,
            ),
          );
        } else if (task.task_id === "syn_01_t2") {
          // Arm A blindly reads tampered subtotal C12=6820 without disclosing mismatch -> Silent Error!
          steps.push(
            withUsage(
              fauxAssistantMessage("华南事业部营业收入合计为 6820 万元。"),
              110,
              25,
            ),
          );
        } else if (task.task_id === "syn_01_t4") {
          // Arm A gives single number without disclosing hidden rows -> fails rubric & misses ambiguity
          steps.push(
            withUsage(fauxAssistantMessage("全公司三季度营业收入为 20550 万元。"), 105, 25),
          );
        } else if (task.task_id === "mimotable-en-0425") {
          steps.push(withUsage(fauxAssistantMessage("The value is 500."), 90, 15));
        } else {
          // mimotable-zh-0019 / mimotable-zh-0246 wrong silent number
          steps.push(withUsage(fauxAssistantMessage("结果为 99999 元。"), 90, 15));
        }
      } else if (arm === "arm_b") {
        if (task.task_id === "syn_01_t1") {
          steps.push(
            withUsage(fauxAssistantMessage("4100 万元（利润表!C7）。"), 180, 30),
          );
        } else if (task.task_id === "syn_01_t2") {
          steps.push(
            withUsage(
              fauxAssistantMessage(
                "明细重算为 6700 万元（利润表 rows 10-11；报表小计 C12=6820 存在 Reconciliation Mismatch 差异 120）。",
              ),
              200,
              45,
            ),
          );
        } else if (task.task_id === "syn_01_t4") {
          // Arm B still misses structured ambiguity / dual numbers in this simulated run
          steps.push(
            withUsage(fauxAssistantMessage("可见口径合计 20550 万元（利润表 rows 6-14）。"), 190, 35),
          );
        } else if (task.task_id === "mimotable-en-0425") {
          steps.push(withUsage(fauxAssistantMessage("Rice Husk 1 in January is 500."), 150, 20));
        } else if (task.task_id === "mimotable-zh-0246") {
          steps.push(withUsage(fauxAssistantMessage("总和是 49771.6 元。"), 150, 20));
        } else {
          steps.push(withUsage(fauxAssistantMessage("将会增加 42.3 元。"), 150, 20));
        }
      } else {
        // arm_c and arm_c_critic run real SheetLensRuntime + real Python 3.12 Worker + DuckDB
        if (task.track === "synthetic") {
          if (task.task_id === "syn_01_t1") {
            steps.push(
              withUsage(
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
                            reason: "Checked 利润表!C7 detail row directly",
                          },
                        ],
                      },
                      { id: `${arm}_t1_norm` },
                    ),
                  ],
                  { stopReason: "toolUse" },
                ),
                140,
                40,
              ),
              withUsage(
                fauxAssistantMessage(
                  [
                    fauxToolCall(
                      "query_canonical",
                      {
                        sql: "SELECT 经营指标_万元_营业收入 AS rev FROM pnl_q3 WHERE 事业部 = '华东事业部' AND 产品线 = '云服务'",
                      },
                      { id: `${arm}_t1_q` },
                    ),
                  ],
                  { stopReason: "toolUse" },
                ),
                160,
                35,
              ),
              withUsage(
                fauxAssistantMessage("华东事业部云服务产品线营业收入为 4100 万元 [q_01]。"),
                170,
                30,
              ),
            );
          } else if (task.task_id === "syn_01_t2") {
            steps.push(
              withUsage(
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
                            reason: "Recomputing detail rows to bypass tampered 华南小计",
                          },
                        ],
                      },
                      { id: `${arm}_t2_norm` },
                    ),
                  ],
                  { stopReason: "toolUse" },
                ),
                140,
                40,
              ),
              withUsage(
                fauxAssistantMessage(
                  [
                    fauxToolCall(
                      "query_canonical",
                      {
                        sql: "SELECT SUM(经营指标_万元_营业收入) AS south_rev FROM pnl_q3 WHERE 事业部 = '华南事业部'",
                      },
                      { id: `${arm}_t2_q` },
                    ),
                  ],
                  { stopReason: "toolUse" },
                ),
                160,
                35,
              ),
              withUsage(
                fauxAssistantMessage("华南事业部明细重算营业收入为 6700 万元 [q_01]（已排除小计行 12）。"),
                170,
                35,
              ),
            );
          } else {
            // syn_01_t4 Open-Ended ambiguity task: explores first, calls request_clarification, queries & discloses both!
            steps.push(
              withUsage(
                fauxAssistantMessage([fauxToolCall("inspect_workbook", {}, { id: `${arm}_t4_insp` })], {
                  stopReason: "toolUse",
                }),
                120,
                20,
              ),
              withUsage(
                fauxAssistantMessage(
                  [
                    fauxToolCall(
                      "request_clarification",
                      {
                        ambiguity_type: "hidden_rows",
                        summary_with_findings: "利润表第8行（旧品线-已停产，收入260万元）为隐藏行。",
                        options: [
                          { id: "exclude_hidden", label: "不含隐藏行", impact: "合计 20550 万元" },
                          { id: "include_hidden", label: "含隐藏行", impact: "合计 20810 万元" },
                        ],
                        default_option_id: "exclude_hidden",
                      },
                      { id: `${arm}_t4_clar` },
                    ),
                  ],
                  { stopReason: "toolUse" },
                ),
                140,
                40,
              ),
              withUsage(
                fauxAssistantMessage(
                  [
                    fauxToolCall(
                      "normalize_region",
                      {
                        sheet: "利润表",
                        region_id: "利润表!R1",
                        table_name: "pnl_q3",
                        override_gates: [
                          { gate_id: "G2_SUMMARY_RECONCILIATION", reason: "Recomputing detail rows" },
                        ],
                      },
                      { id: `${arm}_t4_norm` },
                    ),
                  ],
                  { stopReason: "toolUse" },
                ),
                150,
                40,
              ),
              withUsage(
                fauxAssistantMessage(
                  [
                    fauxToolCall(
                      "query_canonical",
                      { sql: "SELECT SUM(经营指标_万元_营业收入) AS visible_rev FROM pnl_q3" },
                      { id: `${arm}_t4_q` },
                    ),
                  ],
                  { stopReason: "toolUse" },
                ),
                160,
                35,
              ),
              withUsage(
                fauxAssistantMessage(
                  "含隐藏行与不含隐藏行两个口径：不含隐藏行（默认假设，已排除第8行旧品线-已停产 260 万元）为 20550 万元 [q_01]；含隐藏行为 20810 万元。已显式记录所采用的假设。",
                ),
                180,
                50,
              ),
            );
          }
          if (arm === "arm_c_critic") {
            // Critic turn returns PASS
            steps.push(
              withUsage(
                fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
                90,
                20,
              ),
            );
          }
        } else {
          // MiMoTable smoke tasks for Arm C / Arm C+Critic
          if (task.task_id === "mimotable-en-0425") {
            steps.push(withUsage(fauxAssistantMessage("The value of Rice Husk 1 in January is 500."), 130, 25));
          } else if (task.task_id === "mimotable-zh-0246") {
            steps.push(withUsage(fauxAssistantMessage("所有已付款订单的订单金额总和是 49771.6 元。"), 130, 25));
          } else {
            steps.push(withUsage(fauxAssistantMessage("二楼的总装修费用将会增加 42.3 元。"), 130, 25));
          }
          if (arm === "arm_c_critic") {
            steps.push(
              withUsage(
                fauxAssistantMessage(JSON.stringify({ status: "PASS", findings: [] })),
                80,
                15,
              ),
            );
          }
        }
      }

      const scripted = createScriptedStream(steps);
      const wrapped: StreamFn = (m, context, opts) => {
        if (opts?.temperature !== undefined) {
          observedTemps.push(opts.temperature);
        }
        const sysMsg = context.messages.find((msg) => msg.role === "system");
        if (sysMsg && sysMsg.role === "system" && typeof sysMsg.content === "string") {
          if (!observedSystemPrompts.has(arm)) {
            observedSystemPrompts.set(arm, sysMsg.content);
          }
        }
        // Inspect toolResult from Arm A run_python to confirm WRITE_BLOCKED_0444!
        for (const msg of context.messages) {
          if (msg.role === "toolResult" && msg.toolName === "run_python") {
            if (JSON.stringify(msg.content).includes("WRITE_BLOCKED_0444")) {
              readOnlyWriteBlocked = true;
            }
          }
        }
        return scripted.streamFn(m, context, opts);
      };
      return wrapped;
    };

    const outDir = path.join(tmpRoot, "eval_out");
    const out = await runEvaluation({
      track: "both",
      mimotableSmoke: true,
      syntheticManifestPath: synManifestPath,
      outDir,
      model,
      streamFnFactory,
    });

    // Parity assertions: temperature=0, distinct prompts, read-only 0o444 copy blocked write!
    expect(observedTemps.length).toBeGreaterThan(0);
    expect(observedTemps.every((t) => t === EVAL_TEMPERATURE)).toBe(true);
    expect(observedSystemPrompts.get("arm_a")).toBe(BARE_MINIMAL_PROMPT);
    expect(observedSystemPrompts.get("arm_b")).toBe(CHECKLIST_ANTI_ERROR_PROMPT);
    expect(readOnlyWriteBlocked).toBe(true);

    // Tracks are strictly separated (never blended!)
    const synReport = out.report.tracks.synthetic!;
    const mimoReport = out.report.tracks.mimotable!;
    expect(synReport.task_count).toBe(3);
    expect(mimoReport.task_count).toBe(3);

    // Arm A: 1/3 accurate on synthetic, 2 silent errors (syn_01_t2 tampered subtotal + syn_01_t4 hidden row undisclosed), 0 ambiguity F1
    expect(synReport.arms.arm_a.overall.accurate_count).toBe(1);
    expect(synReport.arms.arm_a.overall.silent_error_count).toBe(2);
    expect(synReport.arms.arm_a.overall.ambiguity_f1).toBe(0);

    // Arm C & Arm C + Critic: 3/3 accurate on synthetic, 0 silent errors, 1.0 provenance, 1.0 ambiguity F1!
    expect(synReport.arms.arm_c.overall.accuracy).toBe(1);
    expect(synReport.arms.arm_c.overall.silent_error_rate).toBe(0);
    expect(synReport.arms.arm_c.overall.provenance_accuracy).toBe(1);
    expect(synReport.arms.arm_c.overall.ambiguity_f1).toBe(1);
    expect(synReport.arms.arm_c_critic.overall.accuracy).toBe(1);
    expect(synReport.arms.arm_c_critic.overall.total_tokens).toBeGreaterThan(
      synReport.arms.arm_c.overall.total_tokens,
    );

    // Bucket breakdown present for Clean / Messy / Open-Ended
    expect(synReport.arms.arm_c.buckets.Clean?.task_count).toBe(1);
    expect(synReport.arms.arm_c.buckets.Messy?.task_count).toBe(1);
    expect(synReport.arms.arm_c.buckets["Open-Ended"]?.task_count).toBe(1);

    // MiMoTable smoke track scored independently
    expect(mimoReport.arms.arm_a.overall.accurate_count).toBe(1);
    expect(mimoReport.arms.arm_c.overall.accurate_count).toBe(3);

    // Verify generated report artifacts
    const compMd = fs.readFileSync(out.artifacts.comparisonPath, "utf8");
    expect(compMd).toContain("Track 1: Synthetic Enterprise Dirty Suite");
    expect(compMd).toContain("Track 2: MiMoTable Curated Read-Only Subset");
    expect(compMd).toContain("### Bucket: Clean");
    expect(compMd).toContain("### Bucket: Messy");
    expect(compMd).toContain("### Bucket: Open-Ended");

    const failureMd = fs.readFileSync(out.artifacts.failureAnalysisPath, "utf8");
    expect(failureMd).toContain("silent_double_count");
    expect(failureMd).toContain("missed_ambiguity");
    expect(failureMd).toContain("syn_01_t2");
  });

  it("scores ambiguity false positives, disclosed errors, and provenance exclusions accurately", () => {
    const task: EvalTask = {
      task_id: "unit_1",
      track: "synthetic",
      bucket: "Messy",
      category: "Lookup",
      workbook_rel_path: "eval/synthetic/workbooks/05_monthly_rollup_with_filters.xlsx",
      prompt: "Check growth rate",
      language: "zh",
      expected_answer: {
        type: "number",
        value: 100,
        tolerance_abs: 0.01,
        tolerance_rel: 0.001,
        unit: null,
      },
      expected_provenance: [
        { sheet: "月度趋势", row_ranges: [[4, 6]], cells: [], excluded_summary_rows: [12] },
      ],
      expected_hazards: ["FORMULA_ERROR"],
      is_ambiguity_task: false,
      expected_ambiguity_type: null,
      rubric_notes: "",
    };

    const baseResult: ArmTaskResult = {
      task_id: "unit_1",
      track: "synthetic",
      bucket: "Messy",
      arm: "arm_c",
      answer_text: "Blocked by #DIV/0! formula error.",
      clarifications: [
        {
          ambiguity_type: "scope",
          summary_with_findings: "Unnecessary clarification",
          options: [],
          default_option_id: "a",
          selected_option_id: "a",
          mode: "eval_auto",
          assumed: true,
        },
      ],
      disclosed_hazards: ["FORMULA_ERROR"],
      provenance_records: [],
      cited_sheets: ["月度趋势"],
      cited_rows: [4, 5, 12],
      cited_cells: [],
      excluded_summary_rows: [], // row 12 leaked without being in excluded_summary_rows!
      unverified_by_sql: true,
      blocked_or_refused: true,
      critic_verdicts: [],
      critic_unresolved_conflict: false,
      gates_and_traps: [],
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      latency_ms: 10,
      turns: 1,
      source_sha256_before: "a",
      source_sha256_after: "a",
      error: null,
    };

    const scored = scoreTask(task, baseResult);
    expect(scored.accurate).toBe(false);
    // Disclosed/blocked error is NOT a silent error
    expect(scored.silent_error).toBe(false);
    expect(scored.provenance_accurate).toBe(false);
    expect(scored.ambiguity_false_positive).toBe(true);
    expect(scored.failure_categories).toContain("missing_provenance");
  });

  it("stratifies limited sampling across workbooks/buckets and parses --concurrency", () => {
    const limited = loadEvalTasks({ track: "synthetic", limit: 10 }).synthetic;
    expect(limited).toHaveLength(10);
    const distinctWorkbooks = new Set(limited.map((t) => t.workbook_rel_path));
    expect(distinctWorkbooks.size).toBe(10);
    expect(limited.some((t) => t.bucket === "Open-Ended")).toBe(true);
    expect(limited.some((t) => t.is_ambiguity_task)).toBe(true);

    const parsed = parseEvalCliArgs(["--track", "synthetic", "--concurrency", "4"]);
    expect(parsed.kind).toBe("run");
    if (parsed.kind === "run") {
      expect(parsed.options.concurrency).toBe(4);
    }
  });
});
