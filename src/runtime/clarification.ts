import { ERROR_CODES, type RequestClarificationParams } from "../contracts.js";

export interface ClarificationRequest {
  toolCallId: string;
  params: RequestClarificationParams;
  exploreCallCount: number;
}

export interface ClarificationResponse {
  selected_option_id: string;
  free_text?: string | null;
  mode: "interactive" | "eval_auto";
  assumed: boolean;
}

export interface ClarificationHandler {
  readonly mode: "interactive" | "eval_auto";
  requestClarification(
    request: ClarificationRequest,
    signal?: AbortSignal,
  ): Promise<ClarificationResponse>;
}

export class ClarificationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ClarificationError";
    this.code = code;
  }
}

function validateClarificationChoice(params: RequestClarificationParams, selectedOptionId: string): void {
  const validIds = new Set(params.options.map((o) => o.id));
  if (!validIds.has(selectedOptionId)) {
    throw new ClarificationError(
      ERROR_CODES.INVALID_PARAMS,
      `Clarification response '${selectedOptionId}' does not match any option id (${[...validIds].join(", ")})`,
    );
  }
}

/**
 * `--mode eval` clarification handler:
 * enforces explore-first, immediately picks `default_option_id` with `assumed: true`.
 */
export class EvalAutoClarificationHandler implements ClarificationHandler {
  readonly mode = "eval_auto" as const;

  async requestClarification(request: ClarificationRequest): Promise<ClarificationResponse> {
    if (request.exploreCallCount <= 0) {
      throw new ClarificationError(
        ERROR_CODES.EXPLORE_FIRST_REQUIRED,
        "request_clarification requires at least one exploration tool call first",
      );
    }
    validateClarificationChoice(request.params, request.params.default_option_id);
    return {
      mode: "eval_auto",
      selected_option_id: request.params.default_option_id,
      assumed: true,
      free_text: null,
    };
  }
}

/**
 * Deferred clarification token for interactive UI/Web/CLI pause-and-resume.
 */
export class ClarificationDeferred {
  readonly toolCallId: string;
  readonly request: ClarificationRequest;
  readonly promise: Promise<ClarificationResponse>;

  private resolveFn!: (res: ClarificationResponse) => void;
  private rejectFn!: (err: Error) => void;
  private settled = false;
  private timer?: NodeJS.Timeout;
  private abortListener?: () => void;
  private signal?: AbortSignal;

  constructor(
    request: ClarificationRequest,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ) {
    this.toolCallId = request.toolCallId;
    this.request = request;
    this.signal = options?.signal;

    this.promise = new Promise<ClarificationResponse>((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });

    if (options?.signal) {
      if (options.signal.aborted) {
        this.reject(new ClarificationError(ERROR_CODES.CLARIFICATION_ABORTED, "Clarification aborted"));
        return;
      }
      this.abortListener = () => {
        this.reject(new ClarificationError(ERROR_CODES.CLARIFICATION_ABORTED, "Clarification aborted"));
      };
      options.signal.addEventListener("abort", this.abortListener, { once: true });
    }

    if (options?.timeoutMs && options.timeoutMs > 0) {
      this.timer = setTimeout(() => {
        this.reject(
          new ClarificationError(
            ERROR_CODES.CLARIFICATION_TIMEOUT,
            `Clarification timed out after ${options.timeoutMs}ms`,
          ),
        );
      }, options.timeoutMs);
    }
  }

  get isSettled(): boolean {
    return this.settled;
  }

  resolve(selectedOptionId: string, freeText?: string | null): void {
    if (this.settled) return;
    try {
      validateClarificationChoice(this.request.params, selectedOptionId);
    } catch (err) {
      this.reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    this.cleanup();
    this.settled = true;
    this.resolveFn({
      mode: "interactive",
      selected_option_id: selectedOptionId,
      assumed: false,
      free_text: freeText ?? null,
    });
  }

  reject(err: Error): void {
    if (this.settled) return;
    this.cleanup();
    this.settled = true;
    this.rejectFn(err);
  }

  private cleanup(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.signal && this.abortListener) {
      this.signal.removeEventListener("abort", this.abortListener);
      this.abortListener = undefined;
    }
  }
}

export interface InteractiveDeferredClarificationHandlerOptions {
  timeoutMs?: number;
  onPending: (deferred: ClarificationDeferred) => void;
}

/**
 * Interactive pause/resume clarification handler backed by `ClarificationDeferred`.
 * Used by the Web Evidence Viewport (`POST /api/sessions/:id/clarify`) and async tests.
 */
export class InteractiveDeferredClarificationHandler implements ClarificationHandler {
  readonly mode = "interactive" as const;
  private readonly options: InteractiveDeferredClarificationHandlerOptions;
  private pending: ClarificationDeferred | undefined;

  constructor(options: InteractiveDeferredClarificationHandlerOptions) {
    this.options = options;
  }

  get currentPending(): ClarificationDeferred | undefined {
    return this.pending && !this.pending.isSettled ? this.pending : undefined;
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
    const deferred = new ClarificationDeferred(request, {
      signal,
      timeoutMs: this.options.timeoutMs,
    });
    this.pending = deferred;
    this.options.onPending(deferred);
    try {
      return await deferred.promise;
    } finally {
      if (this.pending === deferred) {
        this.pending = undefined;
      }
    }
  }
}

/**
 * Callback-based interactive clarification handler (e.g. CLI readline).
 */
export class CallbackClarificationHandler implements ClarificationHandler {
  readonly mode = "interactive" as const;
  private readonly callback: (
    request: ClarificationRequest,
    signal?: AbortSignal,
  ) => Promise<{ selectedOptionId: string; freeText?: string | null }>;

  constructor(
    callback: (
      request: ClarificationRequest,
      signal?: AbortSignal,
    ) => Promise<{ selectedOptionId: string; freeText?: string | null }>,
  ) {
    this.callback = callback;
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
    const answer = await this.callback(request, signal);
    validateClarificationChoice(request.params, answer.selectedOptionId);
    return {
      mode: "interactive",
      selected_option_id: answer.selectedOptionId,
      assumed: false,
      free_text: answer.freeText ?? null,
    };
  }
}
