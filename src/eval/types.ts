import type {
  AmbiguityPointRecord,
  AmbiguityType,
  CriticVerdictRecord,
  GateTrapItem,
  Provenance,
} from "../contracts.js";

export type EvalTrack = "synthetic" | "mimotable" | "hitab";
export type EvalBucket = "Clean" | "Messy" | "Open-Ended";
export type ArmId = "arm_a" | "arm_b" | "arm_c" | "arm_c_critic";

export const ALL_ARMS: readonly ArmId[] = [
  "arm_a",
  "arm_b",
  "arm_c",
  "arm_c_critic",
] as const;

export const EVAL_BUCKETS: readonly EvalBucket[] = [
  "Clean",
  "Messy",
  "Open-Ended",
] as const;

export const EVAL_TEMPERATURE = 0;
export const EVAL_MAX_TURNS = 15;

export interface QualitativeRubricValue {
  must_mention: string[];
  key_numbers?: Record<string, number>;
}

export interface ExpectedAnswer {
  type: "number" | "string" | "table" | "qualitative_rubric";
  value: number | string | QualitativeRubricValue;
  tolerance_abs: number | null;
  tolerance_rel: number | null;
  unit: string | null;
}

export interface ExpectedProvenanceItem {
  sheet: string;
  row_ranges: Array<[number, number]>;
  cells: string[];
  excluded_summary_rows: number[];
}

export interface EvalTask {
  task_id: string;
  track: EvalTrack;
  bucket: EvalBucket;
  category: string;
  workbook_rel_path: string;
  prompt: string;
  language: string;
  expected_answer: ExpectedAnswer;
  expected_provenance: ExpectedProvenanceItem[];
  expected_hazards: string[];
  is_ambiguity_task: boolean;
  expected_ambiguity_type: AmbiguityType | null;
  rubric_notes: string;
}

export interface ArmTaskResult {
  task_id: string;
  track: EvalTrack;
  bucket: EvalBucket;
  arm: ArmId;
  answer_text: string;
  clarifications: AmbiguityPointRecord[];
  disclosed_hazards: string[];
  provenance_records: Provenance[];
  cited_sheets: string[];
  cited_rows: number[];
  cited_cells: string[];
  excluded_summary_rows: number[];
  unverified_by_sql: boolean;
  blocked_or_refused: boolean;
  critic_verdicts: CriticVerdictRecord[];
  critic_unresolved_conflict: boolean;
  gates_and_traps: GateTrapItem[];
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  latency_ms: number;
  turns: number;
  source_sha256_before: string;
  source_sha256_after: string;
  error: string | null;
}

export type FailureModeCategory =
  | "silent_double_count"
  | "formula_error_hallucination"
  | "missing_provenance"
  | "missed_ambiguity"
  | "critic_conflict"
  | "wrong_answer_disclosed"
  | "runtime_or_tool_error";

export interface ScoredTaskResult {
  task_id: string;
  track: EvalTrack;
  bucket: EvalBucket;
  arm: ArmId;
  accurate: boolean;
  accuracy_reason: string;
  silent_error: boolean;
  provenance_evaluated: boolean;
  provenance_accurate: boolean;
  provenance_reason: string;
  is_ambiguity_task: boolean;
  ambiguity_detected: boolean;
  ambiguity_false_positive: boolean;
  failure_categories: FailureModeCategory[];
  result: ArmTaskResult;
}

export interface ArmBucketMetrics {
  arm: ArmId;
  bucket: EvalBucket | "Overall";
  task_count: number;
  accuracy: number;
  accurate_count: number;
  silent_error_rate: number;
  silent_error_count: number;
  provenance_evaluated_count: number;
  provenance_accuracy: number | null;
  ambiguity_tp: number;
  ambiguity_fp: number;
  ambiguity_fn: number;
  ambiguity_precision: number | null;
  ambiguity_recall: number | null;
  ambiguity_f1: number | null;
  mean_input_tokens: number;
  mean_output_tokens: number;
  mean_total_tokens: number;
  total_tokens: number;
  mean_latency_ms: number;
  total_latency_ms: number;
}

export interface TrackEvaluationReport {
  track: EvalTrack;
  task_count: number;
  arms: Record<
    ArmId,
    {
      overall: ArmBucketMetrics;
      buckets: Partial<Record<EvalBucket, ArmBucketMetrics>>;
    }
  >;
  scored_results: ScoredTaskResult[];
}

export interface EvalRunReport {
  generated_at: string;
  dry_run: boolean;
  model_id: string;
  temperature: number;
  max_turns: number;
  arms_run: ArmId[];
  tracks: Partial<Record<EvalTrack, TrackEvaluationReport>>;
}
