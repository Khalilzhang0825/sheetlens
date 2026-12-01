import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ERROR_CODES,
  type AddWorkbookData,
  type AddWorkbookParams,
  type DeliverableGridData,
  type DeliverableGridParams,
  type ListWorkbooksData,
  type PingData,
  type PromoteWorkbookData,
  type PromoteWorkbookParams,
  type ReconcileTablesParams,
  type ReconciliationSummaryData,
  type RemoveWorkbookData,
  type RemoveWorkbookParams,
  type RuntimeContext,
  type ToolEnvelope,
  type ViewportSliceData,
  type ViewportSliceParams,
  type WorkbookDiffData,
  type WorkbookDiffParams,
  type WorkerRequest,
  type WorkerResponse,
} from "../contracts.js";

export interface WorkerRestartInfo {
  reason: "unexpected_exit" | "timeout" | "manual";
  attempt: number;
  previousPid?: number;
  newPid?: number;
  detail?: string;
}

export interface WorkerSupervisorOptions {
  sessionDir: string;
  workbookPath?: string;
  plugins?: string[];
  pythonExecutable?: string;
  pythonPath?: string;
  env?: Record<string, string | undefined>;
  requestTimeoutMs?: number;
  restartBackoffMs?: number;
  maxRestarts?: number;
  onWorkerStderr?: (chunk: string) => void;
  onWorkerRestart?: (info: WorkerRestartInfo) => void;
}

export interface WorkerCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface VerifyReportHtmlWorkerParams {
  html: string;
  query_snapshots?: Array<Record<string, unknown>>;
  artifact_path?: string;
  run_visual_check?: boolean;
}

export interface VerifyReportHtmlWorkerIssue {
  code: string;
  severity: "error" | "warn";
  message: string;
  detail?: string | null;
}

export interface VerifyReportHtmlWorkerMetrics {
  bound_metric_count: number;
  kpi_count: number;
  unbound_kpi_count: number;
  svg_count: number;
  has_design_plan: boolean;
  has_print_css: boolean;
  has_audit_appendix: boolean;
  has_closing_html: boolean;
  external_url_count: number;
  byte_length: number;
  visual_check: string;
}

export interface VerifyReportHtmlWorkerData {
  passed: boolean;
  status: "PASS" | "FAIL";
  issues: VerifyReportHtmlWorkerIssue[];
  visual_check: string;
  metrics: VerifyReportHtmlWorkerMetrics;
  artifact_path?: string | null;
}

export class WorkerError extends Error {
  readonly code: string;
  readonly stderrTail: string;

  constructor(code: string, message: string, stderrTail = "") {
    super(message);
    this.name = "WorkerError";
    this.code = code;
    this.stderrTail = stderrTail;
  }
}

interface PendingRequest {
  id: number;
  method: string;
  resolve: (env: ToolEnvelope<any>) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  abortListener?: () => void;
  signal?: AbortSignal;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RESTART_BACKOFF_MS = 30;
const DEFAULT_MAX_RESTARTS = 8;
const STDERR_TAIL_LIMIT = 8192;

function findRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cur = here;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, "pyproject.toml")) || fs.existsSync(path.join(cur, "package.json"))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return process.cwd();
}

function resolvePythonCommand(
  options: WorkerSupervisorOptions,
  repoRoot: string,
): { command: string; prefixArgs: string[]; pythonPath: string } {
  const defaultPythonDir = path.join(repoRoot, "python");
  const existingPyPath = options.env?.PYTHONPATH ?? process.env.PYTHONPATH;
  const pythonPathParts = [options.pythonPath ?? defaultPythonDir, existingPyPath].filter(
    (v): v is string => Boolean(v && v.trim().length > 0),
  );
  const pythonPath = pythonPathParts.join(path.delimiter);

  if (options.pythonExecutable) {
    return {
      command: options.pythonExecutable,
      prefixArgs: ["-m", "sheetlens_engine.worker"],
      pythonPath,
    };
  }

  const venvPython = path.join(repoRoot, ".venv", "bin", "python");
  if (fs.existsSync(venvPython)) {
    return {
      command: venvPython,
      prefixArgs: ["-m", "sheetlens_engine.worker"],
      pythonPath,
    };
  }

  return {
    command: "uv",
    prefixArgs: ["run", "--no-sync", "python", "-m", "sheetlens_engine.worker"],
    pythonPath,
  };
}

/**
 * Session-scoped supervisor for the persistent Python 3.12 NDJSON worker.
 *
 * Handles stdio NDJSON framing, request/response correlation, timeouts,
 * and automatic crash/timeout respawn with `.duckdb` re-attachment.
 */
export class WorkerSupervisor {
  private readonly options: WorkerSupervisorOptions;
  private readonly repoRoot: string;
  private readonly requestTimeoutMs: number;
  private readonly restartBackoffMs: number;
  private readonly maxRestarts: number;

  private proc: ChildProcessWithoutNullStreams | undefined;
  private startPromise: Promise<void> | undefined;
  private closing = false;
  private closed = false;
  private nextRequestId = 1;
  private lineBuffer = "";
  private stderrTail = "";
  private _restartCount = 0;
  private readonly pending = new Map<number, PendingRequest>();

  constructor(options: WorkerSupervisorOptions) {
    this.options = options;
    this.repoRoot = findRepoRoot();
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.restartBackoffMs = options.restartBackoffMs ?? DEFAULT_RESTART_BACKOFF_MS;
    this.maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  get isRunning(): boolean {
    return Boolean(this.proc && this.proc.exitCode === null && this.proc.signalCode === null && !this.proc.killed);
  }

  get restartCount(): number {
    return this._restartCount;
  }

  async start(): Promise<PingData> {
    await this.ensureStarted();
    const res = await this.ping();
    if (res.status !== "ok") {
      throw new WorkerError(
        res.error_code ?? ERROR_CODES.INTERNAL_ERROR,
        `Worker _ping failed: ${JSON.stringify(res.data)}`,
        this.stderrTail,
      );
    }
    return res.data;
  }

  async ensureStarted(): Promise<void> {
    if (this.closed) {
      throw new WorkerError(ERROR_CODES.WORKER_CLOSED, "WorkerSupervisor is closed");
    }
    if (this.isRunning) {
      return;
    }
    if (!this.startPromise) {
      this.startPromise = this.spawnProcess().finally(() => {
        this.startPromise = undefined;
      });
    }
    await this.startPromise;
  }

  private async spawnProcess(): Promise<void> {
    if (this.closed) {
      throw new WorkerError(ERROR_CODES.WORKER_CLOSED, "WorkerSupervisor is closed");
    }

    const { command, prefixArgs, pythonPath } = resolvePythonCommand(this.options, this.repoRoot);
    const args = [...prefixArgs, "--session-dir", this.options.sessionDir];
    if (this.options.workbookPath) {
      args.push("--workbook", this.options.workbookPath);
    }
    for (const plugin of this.options.plugins ?? []) {
      args.push("--plugin", plugin);
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.options.env,
      PYTHONPATH: pythonPath,
      PYTHONUNBUFFERED: "1",
    };

    const child = spawn(command, args, {
      cwd: this.repoRoot,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.lineBuffer = "";
    this.proc = child;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.proc !== child) return;
      this.handleStdoutChunk(chunk);
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.appendStderr(chunk);
      this.options.onWorkerStderr?.(chunk);
    });

    child.stdin.on("error", (err) => {
      if (this.proc !== child) return;
      this.rejectAllPending(
        new WorkerError(ERROR_CODES.WORKER_EXITED, `Worker stdin error: ${err.message}`, this.stderrTail),
      );
    });

    child.on("close", (code, signal) => {
      if (this.proc === child) {
        this.proc = undefined;
      }
      const reasonMsg = `Python worker exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;
      this.rejectAllPending(new WorkerError(ERROR_CODES.WORKER_EXITED, reasonMsg, this.stderrTail));

      if (!this.closing && !this.closed && this._restartCount < this.maxRestarts) {
        this.scheduleRespawn("unexpected_exit", child.pid, reasonMsg);
      }
    });

    // Wait for spawn event or immediate spawn error (e.g. ENOENT).
    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        child.off("error", onError);
        resolve();
      };
      const onError = (err: Error) => {
        child.off("spawn", onSpawn);
        if (this.proc === child) {
          this.proc = undefined;
        }
        reject(new WorkerError(ERROR_CODES.WORKER_EXITED, `Failed to spawn Python worker: ${err.message}`, this.stderrTail));
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });
  }

  private scheduleRespawn(reason: WorkerRestartInfo["reason"], previousPid?: number, detail?: string): void {
    if (this.closing || this.closed || this.startPromise || this.isRunning) {
      return;
    }
    this._restartCount += 1;
    const attempt = this._restartCount;
    this.startPromise = (async () => {
      if (this.restartBackoffMs > 0) {
        await new Promise((r) => setTimeout(r, this.restartBackoffMs));
      }
      if (this.closing || this.closed) return;
      await this.spawnProcess();
      this.options.onWorkerRestart?.({
        reason,
        attempt,
        previousPid,
        newPid: this.proc?.pid,
        detail,
      });
    })()
      .catch((err: unknown) => {
        // Record respawn error in stderr tail; surfaced on next call() via ensureStarted()
        this.appendStderr(
          `[supervisor] worker respawn failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      })
      .finally(() => {
        this.startPromise = undefined;
      });
  }

  private appendStderr(chunk: string): void {
    this.stderrTail += chunk;
    if (this.stderrTail.length > STDERR_TAIL_LIMIT) {
      this.stderrTail = this.stderrTail.slice(-STDERR_TAIL_LIMIT);
    }
  }

  private handleStdoutChunk(chunk: string): void {
    this.lineBuffer += chunk;
    let newlineIndex = this.lineBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = this.lineBuffer.slice(0, newlineIndex).trim();
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      if (rawLine.length > 0) {
        this.handleResponseLine(rawLine);
      }
      newlineIndex = this.lineBuffer.indexOf("\n");
    }
  }

  private handleResponseLine(line: string): void {
    let frame: WorkerResponse;
    try {
      frame = JSON.parse(line) as WorkerResponse;
    } catch {
      return;
    }
    if (typeof frame?.id !== "number") {
      return;
    }
    const entry = this.pending.get(frame.id);
    if (!entry) {
      return;
    }
    this.cleanupPending(entry);
    entry.resolve(frame.result);
  }

  private cleanupPending(entry: PendingRequest): void {
    this.pending.delete(entry.id);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.signal && entry.abortListener) {
      entry.signal.removeEventListener("abort", entry.abortListener);
      entry.abortListener = undefined;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const entry of [...this.pending.values()]) {
      this.cleanupPending(entry);
      entry.reject(err);
    }
  }

  async call<TData = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    runtime?: RuntimeContext,
    options?: WorkerCallOptions,
  ): Promise<ToolEnvelope<TData>> {
    if (this.closed) {
      throw new WorkerError(ERROR_CODES.WORKER_CLOSED, "WorkerSupervisor is closed");
    }

    let lastError: unknown;
    for (let attempt = 0; attempt <= 1; attempt++) {
      if (options?.signal?.aborted) {
        throw new WorkerError(ERROR_CODES.INTERNAL_ERROR, `Worker call '${method}' aborted`);
      }

      await this.ensureStarted();
      try {
        return await this.sendSingleCall<TData>(method, params, runtime, options);
      } catch (err) {
        lastError = err;
        const isRetryableExit =
          err instanceof WorkerError &&
          err.code === ERROR_CODES.WORKER_EXITED &&
          attempt === 0 &&
          !this.closing &&
          !this.closed &&
          !options?.signal?.aborted &&
          this._restartCount < this.maxRestarts;
        if (!isRetryableExit) {
          throw err;
        }
        // Wait for any scheduled respawn or spawn fresh on next iteration.
        if (this.startPromise) {
          await this.startPromise;
        }
      }
    }
    throw lastError;
  }

  private sendSingleCall<TData>(
    method: string,
    params: Record<string, unknown>,
    runtime: RuntimeContext | undefined,
    options: WorkerCallOptions | undefined,
  ): Promise<ToolEnvelope<TData>> {
    const child = this.proc;
    if (!child || !this.isRunning) {
      return Promise.reject(
        new WorkerError(ERROR_CODES.WORKER_EXITED, "Python worker is not running", this.stderrTail),
      );
    }

    const id = this.nextRequestId++;
    const req: WorkerRequest = {
      id,
      method,
      params,
      ...(runtime ? { runtime } : {}),
    };
    const payload = JSON.stringify(req) + "\n";
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;

    return new Promise<ToolEnvelope<TData>>((resolve, reject) => {
      const entry: PendingRequest = {
        id,
        method,
        resolve: resolve as (env: ToolEnvelope<any>) => void,
        reject,
        signal: options?.signal,
      };

      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.handleRequestTimeout(entry, child, timeoutMs);
        }, timeoutMs);
      }

      if (options?.signal) {
        entry.abortListener = () => {
          this.cleanupPending(entry);
          reject(new WorkerError(ERROR_CODES.INTERNAL_ERROR, `Worker call '${method}' aborted`));
        };
        options.signal.addEventListener("abort", entry.abortListener, { once: true });
      }

      this.pending.set(id, entry);

      try {
        child.stdin.write(payload, "utf8", (writeErr) => {
          if (writeErr && this.pending.has(id)) {
            this.cleanupPending(entry);
            reject(
              new WorkerError(
                ERROR_CODES.WORKER_EXITED,
                `Failed to write request '${method}': ${writeErr.message}`,
                this.stderrTail,
              ),
            );
          }
        });
      } catch (err) {
        if (this.pending.has(id)) {
          this.cleanupPending(entry);
          reject(
            new WorkerError(
              ERROR_CODES.WORKER_EXITED,
              `Failed to write request '${method}': ${err instanceof Error ? err.message : String(err)}`,
              this.stderrTail,
            ),
          );
        }
      }
    });
  }

  private handleRequestTimeout(
    entry: PendingRequest,
    timedOutChild: ChildProcessWithoutNullStreams,
    timeoutMs: number,
  ): void {
    this.cleanupPending(entry);
    const err = new WorkerError(
      ERROR_CODES.WORKER_TIMEOUT,
      `Worker request '${entry.method}' timed out after ${timeoutMs}ms`,
      this.stderrTail,
    );

    const prevPid = timedOutChild.pid;
    if (this.proc === timedOutChild) {
      this.proc = undefined;
    }
    try {
      timedOutChild.kill("SIGKILL");
    } catch {
      // ignore if already dead
    }

    this.rejectAllPending(
      new WorkerError(ERROR_CODES.WORKER_EXITED, `Worker killed after '${entry.method}' timeout`, this.stderrTail),
    );
    entry.reject(err);

    if (!this.closing && !this.closed && this._restartCount < this.maxRestarts) {
      this.scheduleRespawn("timeout", prevPid, err.message);
    }
  }

  async ping(options?: WorkerCallOptions): Promise<ToolEnvelope<PingData>> {
    return this.call<PingData>("_ping", {}, undefined, options);
  }

  async viewportSlice(
    params: ViewportSliceParams,
    options?: WorkerCallOptions,
  ): Promise<ToolEnvelope<ViewportSliceData>> {
    return this.call<ViewportSliceData>("_viewport_slice", params, undefined, options);
  }

  async deliverableGrid(
    params: DeliverableGridParams,
    options?: WorkerCallOptions,
  ): Promise<ToolEnvelope<DeliverableGridData>> {
    return this.call<DeliverableGridData>(
      "_deliverable_grid",
      params as unknown as Record<string, unknown>,
      undefined,
      options,
    );
  }

  async addWorkbook(
    params: AddWorkbookParams,
    options?: WorkerCallOptions,
  ): Promise<ToolEnvelope<AddWorkbookData>> {
    return this.call<AddWorkbookData>(
      "_add_workbook",
      params as unknown as Record<string, unknown>,
      undefined,
      options,
    );
  }

  async removeWorkbook(
    params: RemoveWorkbookParams,
    options?: WorkerCallOptions,
  ): Promise<ToolEnvelope<RemoveWorkbookData>> {
    return this.call<RemoveWorkbookData>(
      "_remove_workbook",
      params as unknown as Record<string, unknown>,
      undefined,
      options,
    );
  }

  async listWorkbooks(options?: WorkerCallOptions): Promise<ToolEnvelope<ListWorkbooksData>> {
    return this.call<ListWorkbooksData>("_list_workbooks", {}, undefined, options);
  }

  async promoteWorkbook(
    params: PromoteWorkbookParams,
    options?: WorkerCallOptions,
  ): Promise<ToolEnvelope<PromoteWorkbookData>> {
    return this.call<PromoteWorkbookData>(
      "_promote_workbook",
      params as unknown as Record<string, unknown>,
      undefined,
      options,
    );
  }

  async workbookDiff(
    params: WorkbookDiffParams,
    runtime?: RuntimeContext,
    options?: WorkerCallOptions,
  ): Promise<ToolEnvelope<WorkbookDiffData>> {
    return this.call<WorkbookDiffData>(
      "_workbook_diff",
      params as unknown as Record<string, unknown>,
      runtime,
      options,
    );
  }

  async reconcileTables(
    params: ReconcileTablesParams,
    runtime?: RuntimeContext,
    options?: WorkerCallOptions,
  ): Promise<ToolEnvelope<ReconciliationSummaryData>> {
    return this.call<ReconciliationSummaryData>(
      "_reconcile_tables",
      params as unknown as Record<string, unknown>,
      runtime,
      options,
    );
  }

  async verifyReportHtml(
    params: VerifyReportHtmlWorkerParams,
    options?: WorkerCallOptions,
  ): Promise<ToolEnvelope<VerifyReportHtmlWorkerData>> {
    return this.call<VerifyReportHtmlWorkerData>(
      "_verify_report_html",
      params as unknown as Record<string, unknown>,
      undefined,
      options,
    );
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closing = true;
    this.closed = true;

    if (this.startPromise) {
      try {
        await this.startPromise;
      } catch {
        // ignore startup failure during shutdown
      }
    }

    this.rejectAllPending(new WorkerError(ERROR_CODES.WORKER_CLOSED, "WorkerSupervisor closed"));

    const child = this.proc;
    this.proc = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        done();
      }, 3000);

      child.once("close", done);
      try {
        child.stdin.end();
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          done();
        }
      }
    });
  }
}
