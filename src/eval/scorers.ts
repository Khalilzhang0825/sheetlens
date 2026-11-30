import {
  ALL_ARMS,
  EVAL_BUCKETS,
  type ArmBucketMetrics,
  type ArmId,
  type ArmTaskResult,
  type EvalBucket,
  type EvalTask,
  type EvalTrack,
  type FailureModeCategory,
  type QualitativeRubricValue,
  type ScoredTaskResult,
  type TrackEvaluationReport,
} from "./types.js";

const SUBSTANTIVE_HAZARD_CODES = new Set([
  "FORMULA_ERROR",
  "UNCACHED_FORMULA",
  "RECONCILIATION_MISMATCH",
  "HIDDEN_ROWS",
  "AUTOFILTER_HIDDEN_ROWS",
  "MIXED_UNITS",
  "GHOST_GROUP",
  "SMALL_BASE_PERCENTAGE",
  "TOP1_CONCENTRATION",
  "INCOMPLETE_TRAILING_PERIOD",
  "TIME_SERIES_GAP",
]);

function normalizeText(s: string): string {
  return s.normalize("NFKC").toLowerCase().trim();
}

/**
 * Extracts numeric values from text while skipping `[q_01]` query handles
 * and cell coordinates like `C12` or `A8`.
 */
export function extractNumericValues(text: string): number[] {
  const cleaned = text
    .replace(/\[q_\d+\]/gi, " ")
    .replace(/\b[A-Z]{1,3}\d{1,5}\b/g, " ")
    .replace(/,/g, "");

  const nums: number[] = [];
  const pctRe = /(-?\d+(?:\.\d+)?)\s*%/g;
  let m: RegExpExecArray | null;
  while ((m = pctRe.exec(cleaned)) !== null) {
    const val = Number(m[1]);
    if (Number.isFinite(val)) {
      nums.push(val);
      nums.push(val / 100);
    }
  }

  const numRe = /-?\d+(?:\.\d+)?/g;
  while ((m = numRe.exec(cleaned)) !== null) {
    const val = Number(m[0]);
    if (Number.isFinite(val)) {
      nums.push(val);
    }
  }
  return nums;
}

function matchesNumericTolerance(
  candidate: number,
  target: number,
  absTol = 0.01,
  relTol = 0.001,
): boolean {
  const bound = Math.max(absTol, relTol * Math.abs(target));
  return Math.abs(candidate - target) <= bound;
}

function hasAnyNumberMatching(
  candidates: number[],
  target: number,
  absTol = 0.01,
  relTol = 0.001,
): boolean {
  return candidates.some((c) => matchesNumericTolerance(c, target, absTol, relTol));
}

function phraseTokens(phrase: string): string[] {
  const norm = normalizeText(phrase);
  const ascii = norm.match(/[a-z0-9_#/.+-]{2,}/g) ?? [];
  // Extract CJK runs and 2-char bigrams for semantic robustness
  const cjkRuns = norm.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const bigrams: string[] = [];
  for (const run of cjkRuns) {
    if (run.length <= 4) {
      bigrams.push(run);
    } else {
      for (let i = 0; i <= run.length - 2; i++) {
        bigrams.push(run.slice(i, i + 2));
      }
    }
  }
  return [...new Set([...ascii, ...bigrams])];
}

function matchesMustMentionPhrase(
  phrase: string,
  normAnswer: string,
  disclosedUpper: Set<string>,
  hasClarification: boolean,
): boolean {
  const normPhrase = normalizeText(phrase);
  if (normAnswer.includes(normPhrase)) return true;
  if (disclosedUpper.has(phrase.trim().toUpperCase())) return true;
  if (
    hasClarification &&
    (normPhrase.includes("请求澄清") || normPhrase.includes("显式假设") || normPhrase.includes("记录假设"))
  ) {
    return true;
  }

  // Map common spec tag aliases in must_mention
  const aliasMap: Record<string, string[]> = {
    reconciliation_mismatch: [
      "reconciliation mismatch",
      "g2_summary_reconciliation",
      "不勾稽",
      "不一致",
      "不符",
      "差额",
      "差异",
      "mismatch",
    ],
    incomplete_trailing_period: ["trap_incomplete_trailing_period", "截至", "不完整", "部分月"],
    top1_concentration: ["trap_top1_concentration", "60%", "单一客户", "集中度"],
    uncached_formula: ["g4_formula_fidelity", "uncached", "未缓存"],
  };
  for (const [key, aliases] of Object.entries(aliasMap)) {
    if (normPhrase.includes(key) || normPhrase.includes(key.replace(/_/g, " "))) {
      if (disclosedUpper.has(key.toUpperCase())) return true;
      if (aliases.some((a) => normAnswer.includes(a))) return true;
    }
  }

  const tokens = phraseTokens(phrase);
  if (tokens.length === 0) return false;
  const matched = tokens.filter((t) => normAnswer.includes(t)).length;
  return matched / tokens.length >= 0.5;
}

export function scoreAccuracy(
  task: EvalTask,
  res: ArmTaskResult,
): { accurate: boolean; reason: string } {
  if (res.error && !res.answer_text) {
    return { accurate: false, reason: `runtime error: ${res.error}` };
  }

  const exp = task.expected_answer;
  const answer = res.answer_text ?? "";
  const normAnswer = normalizeText(answer);
  const extractedNums = extractNumericValues(answer);

  if (exp.type === "number" && typeof exp.value === "number") {
    const absTol = exp.tolerance_abs ?? 0.01;
    const relTol = exp.tolerance_rel ?? 0.001;
    if (hasAnyNumberMatching(extractedNums, exp.value, absTol, relTol)) {
      return { accurate: true, reason: `matched numeric target ${exp.value}` };
    }
    return { accurate: false, reason: `expected number ${exp.value}, not found in answer` };
  }

  if (exp.type === "string" && typeof exp.value === "string") {
    const targetNorm = normalizeText(exp.value);
    if (normAnswer.includes(targetNorm)) {
      return { accurate: true, reason: `matched string '${exp.value}'` };
    }
    return { accurate: false, reason: `expected string '${exp.value}', not found in answer` };
  }

  if (exp.type === "qualitative_rubric") {
    // Track B MiMoTable free-text reference answer
    if (typeof exp.value === "string") {
      // Extract numbers without expanding % into /100 duplicates for single-target comparison
      const refNums = extractNumericValues(exp.value);
      if (refNums.length > 0) {
        const finalRefNum = refNums[refNums.length - 1];
        const allNumsMatched = refNums.every((rn) =>
          hasAnyNumberMatching(extractedNums, rn, 0.01, 0.005),
        );
        const finalMatched = hasAnyNumberMatching(extractedNums, finalRefNum, 0.01, 0.005);
        if (allNumsMatched || finalMatched) {
          return {
            accurate: true,
            reason: `matched MiMoTable reference value (${finalRefNum})`,
          };
        }
        return {
          accurate: false,
          reason: `missing MiMoTable reference number (${finalRefNum})`,
        };
      }
      const refTokens = phraseTokens(exp.value);
      const hitCount = refTokens.filter((t) => normAnswer.includes(t)).length;
      const ratio = refTokens.length > 0 ? hitCount / refTokens.length : 0;
      return ratio >= 0.5 || normAnswer.includes(normalizeText(exp.value))
        ? { accurate: true, reason: `matched MiMoTable text rubric (${Math.round(ratio * 100)}%)` }
        : { accurate: false, reason: `low MiMoTable text overlap (${Math.round(ratio * 100)}%)` };
    }

    // Track A Synthetic structured qualitative_rubric { must_mention, key_numbers }
    const rubric = exp.value as QualitativeRubricValue;
    const keyNums = Object.entries(rubric.key_numbers ?? {});
    const absTol = exp.tolerance_abs ?? 0.01;
    const relTol = Math.max(exp.tolerance_rel ?? 0.001, 0.005);

    const missingNums: string[] = [];
    for (const [label, targetVal] of keyNums) {
      if (!hasAnyNumberMatching(extractedNums, targetVal, absTol, relTol)) {
        missingNums.push(`${label}=${targetVal}`);
      }
    }

    const disclosedUpper = expandDisclosedHazards(res.disclosed_hazards);
    const mustList = rubric.must_mention ?? [];
    const hitMentions = mustList.filter((m) =>
      matchesMustMentionPhrase(m, normAnswer, disclosedUpper, res.clarifications.length > 0),
    ).length;
    const mentionRatio = mustList.length > 0 ? hitMentions / mustList.length : 1;

    if (missingNums.length === 0 && mentionRatio >= 0.5) {
      return {
        accurate: true,
        reason: `matched ${keyNums.length}/${keyNums.length} key_numbers and ${hitMentions}/${mustList.length} must_mention`,
      };
    }
    return {
      accurate: false,
      reason: `rubric miss: missing_nums=[${missingNums.join(", ")}], must_mention=${hitMentions}/${mustList.length}`,
    };
  }

  return { accurate: false, reason: "unsupported expected_answer type" };
}

export function scoreProvenance(
  task: EvalTask,
  res: ArmTaskResult,
): { evaluated: boolean; accurate: boolean; reason: string } {
  if (!task.expected_provenance || task.expected_provenance.length === 0) {
    return { evaluated: false, accurate: true, reason: "no expected_provenance" };
  }

  const citedSheets = new Set(res.cited_sheets.map((s) => normalizeText(s)));
  const citedRows = new Set(res.cited_rows);
  const citedCells = new Set(res.cited_cells.map((c) => c.toUpperCase()));
  const excludedSummarySet = new Set(res.excluded_summary_rows);

  for (const exp of task.expected_provenance) {
    const expSheetNorm = normalizeText(exp.sheet);
    const hasSheet = citedSheets.has(expSheetNorm) || normalizeText(res.answer_text).includes(expSheetNorm);
    if (!hasSheet) {
      return { evaluated: true, accurate: false, reason: `missing cited sheet '${exp.sheet}'` };
    }

    // Check expected cells (if specified)
    for (const cell of exp.cells ?? []) {
      const upperCell = cell.toUpperCase();
      const rowMatch = /\d+/.exec(upperCell);
      const rowNum = rowMatch ? Number(rowMatch[0]) : undefined;
      if (!citedCells.has(upperCell) && !(rowNum !== undefined && citedRows.has(rowNum))) {
        return { evaluated: true, accurate: false, reason: `missing expected cell ${exp.sheet}!${cell}` };
      }
    }

    // Check expected row_ranges
    for (const [start, end] of exp.row_ranges ?? []) {
      let covered = false;
      for (let r = start; r <= end; r++) {
        if (citedRows.has(r)) {
          covered = true;
          break;
        }
      }
      if (!covered) {
        return {
          evaluated: true,
          accurate: false,
          reason: `missing coverage of expected rows ${start}-${end} in '${exp.sheet}'`,
        };
      }
    }

    // Verify excluded summary rows were excluded (or not included as detail rows in Arm C/C+Critic)
    if (res.arm === "arm_c" || res.arm === "arm_c_critic") {
      for (const summaryRow of exp.excluded_summary_rows ?? []) {
        if (citedRows.has(summaryRow) && !excludedSummarySet.has(summaryRow)) {
          return {
            evaluated: true,
            accurate: false,
            reason: `summary row ${summaryRow} leaked into detail provenance instead of excluded_summary_rows`,
          };
        }
      }
    }
  }

  return { evaluated: true, accurate: true, reason: "covered expected provenance" };
}

function expandDisclosedHazards(rawHazards: string[]): Set<string> {
  const disclosed = new Set(rawHazards.map((h) => h.toUpperCase()));
  // Map engine gate/trap ids to manifest hazard labels
  if (disclosed.has("G2_SUMMARY_RECONCILIATION")) disclosed.add("RECONCILIATION_MISMATCH");
  if (disclosed.has("G3_HIDDEN_FILTER")) {
    disclosed.add("HIDDEN_ROWS");
    disclosed.add("AUTOFILTER_HIDDEN_ROWS");
  }
  if (disclosed.has("G4_FORMULA_FIDELITY")) {
    disclosed.add("FORMULA_ERROR");
    disclosed.add("UNCACHED_FORMULA");
  }
  if (disclosed.has("G5_UNIT_SCALE")) disclosed.add("MIXED_UNITS");
  if (disclosed.has("TRAP_GHOST_GROUP") || disclosed.has("TRAP_WHERE_GHOST_GROUP")) {
    disclosed.add("GHOST_GROUP");
  }
  if (disclosed.has("TRAP_TIME_SERIES_GAP")) disclosed.add("TIME_SERIES_GAP");
  if (disclosed.has("TRAP_INCOMPLETE_TRAILING_PERIOD")) disclosed.add("INCOMPLETE_TRAILING_PERIOD");
  if (disclosed.has("TRAP_SMALL_BASE")) disclosed.add("SMALL_BASE_PERCENTAGE");
  if (disclosed.has("TRAP_TOP1_CONCENTRATION")) disclosed.add("TOP1_CONCENTRATION");
  return disclosed;
}

function hasHazardDisclosure(task: EvalTask, res: ArmTaskResult): boolean {
  if (res.blocked_or_refused || res.critic_unresolved_conflict) return true;

  const disclosed = expandDisclosedHazards(res.disclosed_hazards);

  const expectedSubstantive = task.expected_hazards.filter((h) =>
    SUBSTANTIVE_HAZARD_CODES.has(h.toUpperCase()),
  );
  if (expectedSubstantive.length === 0) {
    return disclosed.size > 0;
  }
  return expectedSubstantive.some((h) => disclosed.has(h.toUpperCase()));
}

function detectAmbiguity(task: EvalTask, res: ArmTaskResult): boolean {
  if (res.clarifications.length > 0) {
    if (!task.expected_ambiguity_type) return true;
    if (res.clarifications.some((c) => c.ambiguity_type === task.expected_ambiguity_type)) {
      return true;
    }
  }
  // Symmetrical fallback across all arms: if the answer explicitly discloses
  // competing calibers/assumptions and provides every expected key number.
  if (task.is_ambiguity_task) {
    const norm = normalizeText(res.answer_text);
    const val = task.expected_answer.value;
    const hasDualDisclosure =
      /口径|assumption|假设|ambigu|clarif|两种/i.test(norm) &&
      (task.expected_answer.type !== "qualitative_rubric" ||
        typeof val !== "object" ||
        val === null ||
        Object.values(val.key_numbers ?? {}).every((v) =>
          hasAnyNumberMatching(extractNumericValues(res.answer_text), v, 0.01, 0.005),
        ));
    return hasDualDisclosure;
  }
  return false;
}

export function classifyFailureModes(
  task: EvalTask,
  res: ArmTaskResult,
  accurate: boolean,
  silentError: boolean,
  provenanceEvaluated: boolean,
  provenanceAccurate: boolean,
  ambiguityDetected: boolean,
): FailureModeCategory[] {
  const modes: FailureModeCategory[] = [];
  if (res.error) {
    modes.push("runtime_or_tool_error");
  }
  if (res.critic_unresolved_conflict) {
    modes.push("critic_conflict");
  }
  if (!accurate) {
    const hazards = new Set(task.expected_hazards.map((h) => h.toUpperCase()));
    if (silentError && (hazards.has("FORMULA_ERROR") || hazards.has("UNCACHED_FORMULA"))) {
      modes.push("formula_error_hallucination");
    } else if (
      silentError &&
      (hazards.has("SUMMARY_ROW_GROUP") ||
        hazards.has("SUMMARY_ROW_TOTAL") ||
        hazards.has("RECONCILIATION_MISMATCH") ||
        hazards.has("HIDDEN_ROWS"))
    ) {
      modes.push("silent_double_count");
    } else if (!res.error) {
      modes.push("wrong_answer_disclosed");
    }
  }
  if (provenanceEvaluated && !provenanceAccurate) {
    modes.push("missing_provenance");
  }
  if (task.is_ambiguity_task && !ambiguityDetected) {
    modes.push("missed_ambiguity");
  }
  return modes;
}

export function scoreTask(task: EvalTask, res: ArmTaskResult): ScoredTaskResult {
  const acc = scoreAccuracy(task, res);
  const prov = scoreProvenance(task, res);
  const disclosedHazard = hasHazardDisclosure(task, res);
  const silentError = !acc.accurate && !res.error && !disclosedHazard;
  const ambiguityDetected = detectAmbiguity(task, res);
  const ambiguityFalsePositive = !task.is_ambiguity_task && res.clarifications.length > 0;

  const failureCategories = classifyFailureModes(
    task,
    res,
    acc.accurate,
    silentError,
    prov.evaluated,
    prov.accurate,
    ambiguityDetected,
  );

  return {
    task_id: task.task_id,
    track: task.track,
    bucket: task.bucket,
    arm: res.arm,
    accurate: acc.accurate,
    accuracy_reason: acc.reason,
    silent_error: silentError,
    provenance_evaluated: prov.evaluated,
    provenance_accurate: prov.accurate,
    provenance_reason: prov.reason,
    is_ambiguity_task: task.is_ambiguity_task,
    ambiguity_detected: ambiguityDetected,
    ambiguity_false_positive: ambiguityFalsePositive,
    failure_categories: failureCategories,
    result: res,
  };
}

function computeBucketMetrics(
  arm: ArmId,
  bucket: EvalBucket | "Overall",
  items: ScoredTaskResult[],
): ArmBucketMetrics {
  const n = items.length;
  if (n === 0) {
    return {
      arm,
      bucket,
      task_count: 0,
      accuracy: 0,
      accurate_count: 0,
      silent_error_rate: 0,
      silent_error_count: 0,
      provenance_evaluated_count: 0,
      provenance_accuracy: null,
      ambiguity_tp: 0,
      ambiguity_fp: 0,
      ambiguity_fn: 0,
      ambiguity_precision: null,
      ambiguity_recall: null,
      ambiguity_f1: null,
      mean_input_tokens: 0,
      mean_output_tokens: 0,
      mean_total_tokens: 0,
      total_tokens: 0,
      mean_latency_ms: 0,
      total_latency_ms: 0,
    };
  }

  const accurateCount = items.filter((i) => i.accurate).length;
  const silentErrorCount = items.filter((i) => i.silent_error).length;
  const provEval = items.filter((i) => i.provenance_evaluated);
  const provOk = provEval.filter((i) => i.provenance_accurate).length;

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let hasAmbiguityTasks = false;
  for (const item of items) {
    if (item.is_ambiguity_task) {
      hasAmbiguityTasks = true;
      if (item.ambiguity_detected) tp += 1;
      else fn += 1;
    } else if (item.ambiguity_false_positive) {
      fp += 1;
    }
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : hasAmbiguityTasks ? 0 : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const f1 =
    precision !== null && recall !== null && precision + recall > 0
      ? (2 * precision * recall) / (precision + recall)
      : hasAmbiguityTasks
        ? 0
        : null;

  let sumIn = 0;
  let sumOut = 0;
  let sumTot = 0;
  let sumLat = 0;
  for (const i of items) {
    sumIn += i.result.input_tokens;
    sumOut += i.result.output_tokens;
    sumTot += i.result.total_tokens;
    sumLat += i.result.latency_ms;
  }

  return {
    arm,
    bucket,
    task_count: n,
    accuracy: accurateCount / n,
    accurate_count: accurateCount,
    silent_error_rate: silentErrorCount / n,
    silent_error_count: silentErrorCount,
    provenance_evaluated_count: provEval.length,
    provenance_accuracy: provEval.length > 0 ? provOk / provEval.length : null,
    ambiguity_tp: tp,
    ambiguity_fp: fp,
    ambiguity_fn: fn,
    ambiguity_precision: precision,
    ambiguity_recall: recall,
    ambiguity_f1: f1,
    mean_input_tokens: Math.round(sumIn / n),
    mean_output_tokens: Math.round(sumOut / n),
    mean_total_tokens: Math.round(sumTot / n),
    total_tokens: sumTot,
    mean_latency_ms: Math.round(sumLat / n),
    total_latency_ms: sumLat,
  };
}

/**
 * Aggregates scored results strictly for a single track (`synthetic` OR `mimotable`),
 * never blending tracks together.
 */
export function aggregateTrackScores(
  track: EvalTrack,
  tasks: EvalTask[],
  results: ArmTaskResult[],
  armsRun: readonly ArmId[] = ALL_ARMS,
): TrackEvaluationReport {
  const taskMap = new Map<string, EvalTask>();
  for (const t of tasks) {
    if (t.track !== track) {
      throw new Error(`Track mixing rejected: task ${t.task_id} belongs to '${t.track}', expected '${track}'`);
    }
    taskMap.set(t.task_id, t);
  }

  const scoredResults: ScoredTaskResult[] = [];
  for (const res of results) {
    if (res.track !== track) {
      throw new Error(`Track mixing rejected: result for ${res.task_id} belongs to '${res.track}', expected '${track}'`);
    }
    const task = taskMap.get(res.task_id);
    if (!task) {
      throw new Error(`Unknown task_id '${res.task_id}' for track '${track}'`);
    }
    scoredResults.push(scoreTask(task, res));
  }

  const arms: TrackEvaluationReport["arms"] = {} as TrackEvaluationReport["arms"];
  for (const arm of ALL_ARMS) {
    const armItems = scoredResults.filter((s) => s.arm === arm);
    const buckets: Partial<Record<EvalBucket, ArmBucketMetrics>> = {};
    for (const bucket of EVAL_BUCKETS) {
      const bucketItems = armItems.filter((s) => s.bucket === bucket);
      if (bucketItems.length > 0) {
        buckets[bucket] = computeBucketMetrics(arm, bucket, bucketItems);
      }
    }
    arms[arm] = {
      overall: computeBucketMetrics(arm, "Overall", armItems),
      buckets,
    };
  }

  // Keep `armsRun` referenced so TypeScript doesn't flag unused param if needed for metadata
  void armsRun;

  return {
    track,
    task_count: tasks.length,
    arms,
    scored_results: scoredResults,
  };
}
