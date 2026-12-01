import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  Agent,
  type AgentTool,
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import type { AmbiguityPointRecord, GateTrapItem, Provenance } from "../contracts.js";
import { EvalAutoClarificationHandler } from "../runtime/clarification.js";
import { SheetLensRuntime, createPlaceholderModel } from "../runtime/sheetlens-runtime.js";
import {
  EVAL_MAX_TURNS,
  EVAL_TEMPERATURE,
  type ArmId,
  type ArmTaskResult,
  type EvalTask,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const BARE_MINIMAL_PROMPT = `You are a Python spreadsheet analysis assistant.
Use the run_python tool to inspect the read-only workbook copy at the path provided in the user prompt and answer the user's question accurately.
Include the exact sheet name, row numbers, or cell coordinates supporting your answer when available.`;

export const CHECKLIST_ANTI_ERROR_PROMPT = `You are a rigorous Python spreadsheet analysis assistant. Before answering, you MUST verify every item on this anti-error checklist using run_python:
1. Structure & Multi-Level Headers: Inspect worksheet layout first; separate title banners, multi-table regions, and footnotes; flatten multi-level merged headers and propagate left-column vertical merges without dropping columns.
2. Hierarchical Summary Rows & Reconciliation: Separate group-level subtotals and total-level grand totals from detail rows so you NEVER double-count them, flag horizontal summary columns, and recompute detail sums to check for any Reconciliation Mismatch (disclose expected vs recorded if mismatched).
3. Hidden/Filtered Rows & Columns: Check openpyxl row_dimensions.hidden / autoFilter and column_dimensions.hidden; do not silently mix hidden rows without explicitly disclosing them.
4. Formula Fidelity, Dates & Long IDs: Inspect OOXML <f> and <v> nodes; treat formula errors (#REF!, #DIV/0!, #VALUE!, #N/A, #NAME?) and uncached formulas (<f> without <v>) as hazards—NEVER fabricate numbers for broken formula cells (while preserving valid t="str" empty-string formulas); preserve mixed dates and >=12-digit or leading-zero IDs as strings.
5. Units & Analytical Traps: Detect mixed units (e.g. "15.2万" vs raw numbers) without false-blocking clean large-magnitude enterprise figures; check ghost groups (whitespace/case/full-width), time-series gaps, incomplete trailing periods, small-base rates (N < 30), and top-1 skew (> 60%).
6. Provenance & Ambiguity: Cite exact sheet/row/cell coordinates, exclude summary rows, and if a question has competing interpretations/calibers (Ambiguity Point), disclose both numbers and explicitly state the assumption used.`;

export interface RunArmOptions {
  task: EvalTask;
  arm: ArmId;
  model?: Model<Api>;
  streamFn: StreamFn;
  criticModel?: Model<Api>;
  criticStreamFn?: StreamFn;
  repoRoot?: string;
  pythonExecutable?: string;
  maxTurns?: number;
  temperature?: number;
  pythonTimeoutMs?: number;
}

export function computeFileSha256(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function resolvePythonExe(repoRoot: string, explicit?: string): string {
  if (explicit) return explicit;
  const venvPy = path.join(repoRoot, ".venv", "bin", "python");
  return fs.existsSync(venvPy) ? venvPy : "python3";
}

export function createReadOnlyWorkbookCopy(
  srcWorkbookPath: string,
  destDir: string,
): { copyPath: string; sha256: string } {
  fs.mkdirSync(destDir, { recursive: true });
  const copyPath = path.join(destDir, path.basename(srcWorkbookPath));
  fs.copyFileSync(srcWorkbookPath, copyPath);
  fs.chmodSync(copyPath, 0o444);
  return { copyPath, sha256: computeFileSha256(copyPath) };
}

function safeRemoveTempDir(dirPath: string): void {
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        safeRemoveTempDir(full);
      } else {
        try {
          fs.chmodSync(full, 0o644);
        } catch {
          // ignore
        }
      }
    }
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

function withFixedTemperature(streamFn: StreamFn, temperature: number): StreamFn {
  return (model, context, options) =>
    streamFn(model, context, { ...options, temperature });
}

function sumAssistantUsage(messages: Array<{ role: string; usage?: AssistantMessage["usage"] }>): {
  input: number;
  output: number;
  total: number;
} {
  let input = 0;
  let output = 0;
  let total = 0;
  for (const m of messages) {
    if (m.role === "assistant" && m.usage) {
      input += m.usage.input ?? 0;
      output += m.usage.output ?? 0;
      total += m.usage.totalTokens ?? (m.usage.input ?? 0) + (m.usage.output ?? 0);
    }
  }
  return { input, output, total };
}

function extractTextCitations(text: string): {
  sheets: string[];
  rows: number[];
  cells: string[];
  hazards: string[];
} {
  const sheets = new Set<string>();
  const rows = new Set<number>();
  const cells = new Set<string>();
  const hazards = new Set<string>();

  // Cross-sheet cell refs like `利润表!C7` or `'Sheet 1'!A1`
  const sheetCellRe = /(?:'([^']+)'|([\p{L}\p{N}_-]+))!([A-Z]{1,3})(\d+)/gu;
  let m: RegExpExecArray | null;
  while ((m = sheetCellRe.exec(text)) !== null) {
    const s = m[1] || m[2];
    if (s) sheets.add(s);
    cells.add(`${m[3]}${m[4]}`);
    rows.add(Number(m[4]));
  }

  // Standalone cell refs like C7, E12, D5 (excluding query handles q_01)
  const cellRe = /\b([A-Z]{1,3})(\d{1,5})\b/g;
  while ((m = cellRe.exec(text)) !== null) {
    const col = m[1];
    const rowNum = Number(m[2]);
    if (rowNum >= 1 && rowNum <= 50000 && !["Q", "R"].includes(col)) {
      cells.add(`${col}${rowNum}`);
      rows.add(rowNum);
    }
  }

  // Row references like `row 7`, `rows 6-8`, `第7行`, `第6~8行`
  const rowRangeRe = /(?:rows?|行)\s*[:：]?\s*(\d+)\s*(?:[-~–到至]\s*(\d+))?/gi;
  while ((m = rowRangeRe.exec(text)) !== null) {
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (a >= 1 && b >= a && b - a <= 500) {
      for (let r = a; r <= b; r++) rows.add(r);
    }
  }

  // Detect disclosed hazard signals in prose
  const hazardKeywords: Array<[RegExp, string]> = [
    [/Reconciliation\s*Mismatch|勾稽|不勾稽|小计.*不一致|subtotal.*mismatch|被篡改/i, "RECONCILIATION_MISMATCH"],
    [/#DIV\/0!|#REF!|#VALUE!|#N\/A|#NAME\?|formula\s*error|公式错误/i, "FORMULA_ERROR"],
    [/uncached|未缓存/i, "UNCACHED_FORMULA"],
    [/hidden\s*row|隐藏行|AutoFilter|筛选隐藏/i, "HIDDEN_ROWS"],
    [/mixed\s*unit|单位混用|混用/i, "MIXED_UNITS"],
    [/ghost\s*group|幽灵分组|尾随空格/i, "GHOST_GROUP"],
    [/incomplete.*period|不完整|截至.*日|INCOMPLETE_TRAILING_PERIOD/i, "INCOMPLETE_TRAILING_PERIOD"],
    [/time.?series.?gap|缺失.*月|时间序列断档|TIME_SERIES_GAP/i, "TIME_SERIES_GAP"],
    [/small.?base|小基数|N\s*<\s*30|不足30/i, "SMALL_BASE_PERCENTAGE"],
    [/top.?1.*concentration|TOP1_CONCENTRATION|占比超过60%/i, "TOP1_CONCENTRATION"],
    [/HARD_BLOCK|SOFT_BLOCK/i, "VERIFICATION_GATE_BLOCK"],
  ];
  for (const [re, tag] of hazardKeywords) {
    if (re.test(text)) hazards.add(tag);
  }

  return {
    sheets: [...sheets],
    rows: [...rows],
    cells: [...cells],
    hazards: [...hazards],
  };
}

const RunPythonParamsSchema = obj({
  code: str({ minLength: 1, description: "Python 3.12 script to execute" }),
});

export function createRunPythonTool(options: {
  pythonExe: string;
  cwd: string;
  timeoutMs?: number;
}): AgentTool<typeof RunPythonParamsSchema> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  return {
    name: "run_python",
    label: "Run Python",
    description: "Execute a Python 3.12 script in the task working directory.",
    parameters: RunPythonParamsSchema,
    execute: async (_toolCallId, params, signal) => {
      try {
        const { stdout, stderr } = await execFileAsync(options.pythonExe, ["-c", params.code], {
          cwd: options.cwd,
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          signal,
        });
        const combined = [
          stdout ? `STDOUT:\n${stdout.slice(0, 12000)}` : "",
          stderr ? `STDERR:\n${stderr.slice(0, 4000)}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        return {
          content: [{ type: "text", text: combined || "(no output)" }],
          details: { exitCode: 0 },
        };
      } catch (err) {
        const e = err as { message?: string; stdout?: string; stderr?: string };
        const msg = [
          `Python error: ${e.message ?? String(err)}`,
          e.stdout ? `STDOUT:\n${String(e.stdout).slice(0, 4000)}` : "",
          e.stderr ? `STDERR:\n${String(e.stderr).slice(0, 4000)}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        return {
          content: [{ type: "text", text: msg }],
          details: { exitCode: 1 },
          isError: true,
        };
      }
    },
  };
}

async function runBarePythonArm(
  arm: "arm_a" | "arm_b",
  options: RunArmOptions,
): Promise<ArmTaskResult> {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : process.cwd();
  const pyExe = resolvePythonExe(repoRoot, options.pythonExecutable);
  const srcWorkbook = path.resolve(repoRoot, options.task.workbook_rel_path);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `sl-eval-${arm}-`));
  const startedAt = performance.now();

  const { copyPath, sha256: shaBefore } = createReadOnlyWorkbookCopy(srcWorkbook, tempDir);
  const maxTurns = options.maxTurns ?? EVAL_MAX_TURNS;
  const temperature = options.temperature ?? EVAL_TEMPERATURE;

  let turns = 0;
  let errorMsg: string | null = null;

  try {
    const runPythonTool = createRunPythonTool({
      pythonExe: pyExe,
      cwd: tempDir,
      timeoutMs: options.pythonTimeoutMs ?? 15_000,
    });

    const agent = new Agent({
      streamFn: withFixedTemperature(options.streamFn, temperature),
      toolExecution: "sequential",
      initialState: {
        systemPrompt: arm === "arm_a" ? BARE_MINIMAL_PROMPT : CHECKLIST_ANTI_ERROR_PROMPT,
        model: options.model ?? createPlaceholderModel(`${arm}-model`),
        thinkingLevel: "off",
        tools: [runPythonTool],
      },
      finishTurn: async () => {
        turns += 1;
        if (turns >= maxTurns) {
          return { action: "end" };
        }
        return undefined;
      },
    });

    const userPrompt = [
      `Workbook path (read-only): ${copyPath}`,
      `Question: ${options.task.prompt}`,
    ].join("\n");

    await agent.prompt(userPrompt);

    const messages = agent.state.messages;
    let answerText = "";
    let lastAssistant: AssistantMessage | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === "assistant") {
        lastAssistant = m as AssistantMessage;
        answerText = lastAssistant.content
          .filter((b): b is { type: "text"; text: string } => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        break;
      }
    }
    const stateErr = agent.state.errorMessage;
    if (typeof stateErr === "string" && stateErr.trim().length > 0) {
      errorMsg = stateErr.trim();
    } else if (lastAssistant?.stopReason === "error") {
      errorMsg =
        lastAssistant.errorMessage?.trim() || "Model stream terminated with an unknown error";
    }

    const usage = sumAssistantUsage(messages as Array<{ role: string; usage?: AssistantMessage["usage"] }>);
    const extracted = extractTextCitations(answerText);
    const shaAfter = computeFileSha256(copyPath);

    return {
      task_id: options.task.task_id,
      track: options.task.track,
      bucket: options.task.bucket,
      arm,
      answer_text: answerText,
      clarifications: [],
      disclosed_hazards: extracted.hazards,
      provenance_records: [],
      cited_sheets: extracted.sheets,
      cited_rows: extracted.rows,
      cited_cells: extracted.cells,
      excluded_summary_rows: [],
      unverified_by_sql: true,
      blocked_or_refused: /cannot compute|unable to compute|formula error|HARD_BLOCK|blocked/i.test(answerText),
      critic_verdicts: [],
      critic_unresolved_conflict: false,
      gates_and_traps: [],
      input_tokens: usage.input,
      output_tokens: usage.output,
      total_tokens: usage.total,
      latency_ms: Math.round(performance.now() - startedAt),
      turns,
      source_sha256_before: shaBefore,
      source_sha256_after: shaAfter,
      error: errorMsg,
    };
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
    return {
      task_id: options.task.task_id,
      track: options.task.track,
      bucket: options.task.bucket,
      arm,
      answer_text: "",
      clarifications: [],
      disclosed_hazards: [],
      provenance_records: [],
      cited_sheets: [],
      cited_rows: [],
      cited_cells: [],
      excluded_summary_rows: [],
      unverified_by_sql: true,
      blocked_or_refused: false,
      critic_verdicts: [],
      critic_unresolved_conflict: false,
      gates_and_traps: [],
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      latency_ms: Math.round(performance.now() - startedAt),
      turns,
      source_sha256_before: shaBefore,
      source_sha256_after: computeFileSha256(copyPath),
      error: errorMsg,
    };
  } finally {
    safeRemoveTempDir(tempDir);
  }
}

async function runSheetLensArm(
  arm: "arm_c" | "arm_c_critic",
  options: RunArmOptions,
): Promise<ArmTaskResult> {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : process.cwd();
  const pyExe = resolvePythonExe(repoRoot, options.pythonExecutable);
  const srcWorkbook = path.resolve(repoRoot, options.task.workbook_rel_path);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `sl-eval-${arm}-`));
  const sessionDir = path.join(tempDir, "session");
  const startedAt = performance.now();

  const { copyPath, sha256: shaBefore } = createReadOnlyWorkbookCopy(srcWorkbook, tempDir);
  const maxTurns = options.maxTurns ?? EVAL_MAX_TURNS;
  const temperature = options.temperature ?? EVAL_TEMPERATURE;

  const rt = new SheetLensRuntime({
    sessionDir,
    workbookPath: copyPath,
    model: options.model ?? createPlaceholderModel(`${arm}-model`),
    streamFn: withFixedTemperature(options.streamFn, temperature),
    criticModel: options.criticModel ?? options.model,
    criticStreamFn: withFixedTemperature(options.criticStreamFn ?? options.streamFn, temperature),
    clarificationHandler: new EvalAutoClarificationHandler(),
    maxTurns,
    verify: arm === "arm_c_critic",
    supervisorOptions: {
      pythonExecutable: pyExe,
      pythonPath: path.join(repoRoot, "python"),
    },
  });

  try {
    const runRes = await rt.run(options.task.prompt, { verify: arm === "arm_c_critic" });

    // Collect usage from Analyst + Critic messages
    const analystUsage = sumAssistantUsage(
      runRes.messages as Array<{ role: string; usage?: AssistantMessage["usage"] }>,
    );
    let criticIn = 0;
    let criticOut = 0;
    let criticTot = 0;
    for (const cRes of runRes.criticResults) {
      const cu = sumAssistantUsage(
        cRes.messages as Array<{ role: string; usage?: AssistantMessage["usage"] }>,
      );
      criticIn += cu.input;
      criticOut += cu.output;
      criticTot += cu.total;
    }

    // Collect structured provenance & hazards from SessionLedger
    const provenanceRecords: Provenance[] = [];
    const citedSheets = new Set<string>();
    const citedRows = new Set<number>();
    const citedCells = new Set<string>();
    const excludedSummaryRows = new Set<number>();
    const disclosedHazards = new Set<string>();
    const allGatesAndTraps: GateTrapItem[] = [];

    for (const q of rt.ledger.executedQueries.values()) {
      if (q.provenance) {
        provenanceRecords.push(q.provenance);
        for (const ec of q.provenance.exact_cells ?? []) {
          citedSheets.add(ec.sheet);
          citedRows.add(ec.row);
          for (const c of ec.cells) {
            const bang = c.indexOf("!");
            citedCells.add(bang === -1 ? c : c.slice(bang + 1));
          }
        }
        for (const gr of q.provenance.group_ranges ?? []) {
          citedSheets.add(gr.sheet);
          for (const [start, end] of gr.row_ranges) {
            for (let r = start; r <= end; r++) citedRows.add(r);
          }
        }
        for (const ex of q.provenance.excluded_summary_rows ?? []) {
          excludedSummaryRows.add(ex.row);
        }
        for (const sc of q.provenance.sample_cells ?? []) {
          const bang = sc.indexOf("!");
          if (bang !== -1) {
            citedSheets.add(sc.slice(0, bang));
            citedCells.add(sc.slice(bang + 1));
          }
        }
      }
      for (const trap of q.query_traps ?? []) {
        allGatesAndTraps.push(trap);
        disclosedHazards.add(trap.id);
      }
    }

    let anyBlocked = false;
    for (const t of rt.ledger.tableVersions) {
      if (t.status === "soft_blocked") anyBlocked = true;
      for (const gv of t.gate_verdicts) {
        if (gv.verdict !== "PASS") {
          disclosedHazards.add(gv.gate_id);
        }
      }
      for (const trap of t.table_traps) {
        allGatesAndTraps.push(trap);
        disclosedHazards.add(trap.id);
      }
      for (const ex of t.excluded_summary_rows) {
        excludedSummaryRows.add(ex.row);
      }
    }
    for (const tr of rt.ledger.touchedRegions) {
      if (tr.formula_errors > 0) disclosedHazards.add("FORMULA_ERROR");
      if (tr.uncached_formulas > 0) disclosedHazards.add("UNCACHED_FORMULA");
      if (tr.hidden_rows > 0) disclosedHazards.add("HIDDEN_ROWS");
      if (tr.filtered_rows > 0) disclosedHazards.add("AUTOFILTER_HIDDEN_ROWS");
      for (const gt of tr.gates_and_traps) {
        allGatesAndTraps.push(gt);
        disclosedHazards.add(gt.id);
        if (gt.severity === "HARD_BLOCK") anyBlocked = true;
      }
    }

    const prose = extractTextCitations(runRes.finalText);
    for (const s of prose.sheets) citedSheets.add(s);
    for (const r of prose.rows) citedRows.add(r);
    for (const c of prose.cells) citedCells.add(c);
    for (const h of prose.hazards) disclosedHazards.add(h);

    const shaAfter = computeFileSha256(copyPath);

    return {
      task_id: options.task.task_id,
      track: options.task.track,
      bucket: options.task.bucket,
      arm,
      answer_text: runRes.finalText,
      clarifications: [...runRes.auditTrailer.ambiguity_points],
      disclosed_hazards: [...disclosedHazards],
      provenance_records: provenanceRecords,
      cited_sheets: [...citedSheets],
      cited_rows: [...citedRows],
      cited_cells: [...citedCells],
      excluded_summary_rows: [...excludedSummaryRows],
      unverified_by_sql: runRes.auditTrailer.unverified_by_sql,
      blocked_or_refused: anyBlocked || /HARD_BLOCK|SOFT_BLOCK|formula error|cannot compute/i.test(runRes.finalText),
      critic_verdicts: [...runRes.criticVerdicts],
      critic_unresolved_conflict: runRes.auditTrailer.critic_unresolved_conflict,
      gates_and_traps: allGatesAndTraps,
      input_tokens: analystUsage.input + criticIn,
      output_tokens: analystUsage.output + criticOut,
      total_tokens: analystUsage.total + criticTot,
      latency_ms: Math.round(performance.now() - startedAt),
      turns: runRes.turnCount,
      source_sha256_before: shaBefore,
      source_sha256_after: shaAfter,
      error:
        runRes.errorMessage ??
        (runRes.stoppedReason === "error"
          ? "Model stream terminated with an unknown error"
          : null),
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return {
      task_id: options.task.task_id,
      track: options.task.track,
      bucket: options.task.bucket,
      arm,
      answer_text: "",
      clarifications: [],
      disclosed_hazards: [],
      provenance_records: [],
      cited_sheets: [],
      cited_rows: [],
      cited_cells: [],
      excluded_summary_rows: [],
      unverified_by_sql: true,
      blocked_or_refused: false,
      critic_verdicts: [],
      critic_unresolved_conflict: false,
      gates_and_traps: [],
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      latency_ms: Math.round(performance.now() - startedAt),
      turns: 0,
      source_sha256_before: shaBefore,
      source_sha256_after: computeFileSha256(copyPath),
      error: errorMsg,
    };
  } finally {
    await rt.close();
    safeRemoveTempDir(tempDir);
  }
}

function isTransientZeroTokenError(res: ArmTaskResult): boolean {
  if (res.total_tokens !== 0 || res.answer_text.trim().length > 0) {
    return false;
  }
  // Retry both explicit transient stream errors AND silent empty 0-token dropped streams (e.g. DeepSeek 10s empty EOF).
  // Never retry billing/auth errors such as 402 Insufficient Balance or 401 Unauthorized.
  if (res.error && /\b(401|402|403)\b|insufficient_balance|invalid_api_key/i.test(res.error)) {
    return false;
  }
  return true;
}

export async function runArmOnTask(options: RunArmOptions): Promise<ArmTaskResult> {
  const runOnce = () =>
    options.arm === "arm_a" || options.arm === "arm_b"
      ? runBarePythonArm(options.arm, options)
      : runSheetLensArm(options.arm, options);
  const first = await runOnce();
  if (!isTransientZeroTokenError(first)) return first;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return runOnce();
}
