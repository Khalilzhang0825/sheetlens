import readline from "node:readline/promises";
import { ERROR_CODES } from "../contracts.js";
import {
  ClarificationError,
  type ClarificationHandler,
  type ClarificationRequest,
  type ClarificationResponse,
} from "../runtime/clarification.js";

export interface ReadlineClarificationOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/**
 * Interactive CLI clarification handler using `node:readline/promises`.
 * Accepts either 1-based option index, option id, or empty Enter for `default_option_id`.
 */
export class ReadlineClarificationHandler implements ClarificationHandler {
  readonly mode = "interactive" as const;
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;

  constructor(options: ReadlineClarificationOptions = {}) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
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

    const { params } = request;
    this.output.write(`\n[Clarification Required: ${params.ambiguity_type}]\n`);
    this.output.write(`${params.summary_with_findings}\n`);
    params.options.forEach((opt, idx) => {
      const defTag = opt.id === params.default_option_id ? " (default)" : "";
      this.output.write(`  ${idx + 1}. [${opt.id}]${defTag} ${opt.label} — ${opt.impact}\n`);
    });

    const rl = readline.createInterface({
      input: this.input,
      output: this.output,
      terminal: false,
    });

    const onAbort = () => {
      rl.close();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const validIds = new Set(params.options.map((o) => o.id));
      for (let attempt = 0; attempt < 3; attempt++) {
        if (signal?.aborted) {
          throw new ClarificationError(ERROR_CODES.CLARIFICATION_ABORTED, "Clarification aborted");
        }
        let rawAnswer: string;
        try {
          rawAnswer = await rl.question(
            `Select option [1-${params.options.length}] or id (Enter for '${params.default_option_id}'): `,
            { signal },
          );
        } catch (err) {
          if (signal?.aborted) {
            throw new ClarificationError(ERROR_CODES.CLARIFICATION_ABORTED, "Clarification aborted");
          }
          throw err;
        }

        const trimmed = rawAnswer.trim();
        if (trimmed === "") {
          return {
            mode: "interactive",
            selected_option_id: params.default_option_id,
            assumed: false,
            free_text: null,
          };
        }

        // Support optional `<choice>: <note>` format
        const colonIdx = trimmed.indexOf(":");
        const choicePart = (colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx)).trim();
        const freeText = colonIdx === -1 ? null : trimmed.slice(colonIdx + 1).trim() || null;

        const asNum = Number(choicePart);
        if (Number.isInteger(asNum) && asNum >= 1 && asNum <= params.options.length) {
          return {
            mode: "interactive",
            selected_option_id: params.options[asNum - 1].id,
            assumed: false,
            free_text: freeText,
          };
        }

        if (validIds.has(choicePart)) {
          return {
            mode: "interactive",
            selected_option_id: choicePart,
            assumed: false,
            free_text: freeText,
          };
        }

        this.output.write(`Invalid choice '${choicePart}'. Please enter 1-${params.options.length} or a valid option id.\n`);
      }

      throw new ClarificationError(
        ERROR_CODES.INVALID_PARAMS,
        "Exceeded maximum invalid clarification input attempts",
      );
    } finally {
      signal?.removeEventListener("abort", onAbort);
      rl.close();
    }
  }
}
