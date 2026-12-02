import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, SimpleStreamOptions, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as googleStreamSimple } from "@earendil-works/pi-ai/api/google-generative-ai";
import { streamSimple as openAiCompletionsStreamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as openAiResponsesStreamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  SsrfBlockedError,
  createSsrfSafeFetch,
  validateAndResolveSafeUrl,
  type SsrfErrorCode,
  type SsrfGuardOptions,
} from "./ssrf-guard.js";

export type SupportedByokProvider =
  | "openai"
  | "anthropic"
  | "deepseek"
  | "google"
  | "openrouter"
  | "custom";

export const SUPPORTED_BYOK_PROVIDERS: readonly SupportedByokProvider[] = [
  "openai",
  "anthropic",
  "deepseek",
  "google",
  "openrouter",
  "custom",
] as const;

export interface ByokModelConfig {
  provider: SupportedByokProvider | string;
  modelId: string;
  apiKey?: string;
  baseUrl?: string;
  api?: Api;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  headers?: Record<string, string>;
}

export interface ByokSessionConfig extends ByokModelConfig {
  reportModel?: ByokModelConfig;
}

export interface ResolveByokOptions {
  ssrfOptions?: SsrfGuardOptions;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof globalThis.fetch;
}

export interface ResolvedByokModelAndStream {
  provider: SupportedByokProvider;
  model: Model<Api>;
  streamFn: StreamFn;
  hasExplicitApiKey: boolean;
  hasAnyApiKey: boolean;
}

export interface ResolvedByokSessionModels {
  primary: ResolvedByokModelAndStream;
  report: ResolvedByokModelAndStream;
  hasDedicatedReportModel: boolean;
}

export interface ProviderConnectionTestResult {
  ok: boolean;
  provider: SupportedByokProvider;
  modelId: string;
  baseUrl: string;
  api: Api;
  latencyMs: number;
  statusCode?: number;
  availableModelsSample?: string[];
  message: string;
  errorCode?: SsrfErrorCode | "MISSING_API_KEY" | "MISSING_BASE_URL" | "UPSTREAM_ERROR" | "NETWORK_ERROR";
}

const DEFAULT_BASE_URLS: Record<Exclude<SupportedByokProvider, "custom">, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  deepseek: "https://api.deepseek.com",
  google: "https://generativelanguage.googleapis.com/v1beta",
  openrouter: "https://openrouter.ai/api/v1",
};

const PROVIDER_ENV_KEYS: Record<SupportedByokProvider, readonly string[]> = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  custom: ["SHEETLENS_CUSTOM_API_KEY", "OPENAI_API_KEY"],
};

const ANTHROPIC_THINKING_MAP: ThinkingLevelMap = {
  off: null,
  minimal: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const DEEPSEEK_THINKING_MAP: ThinkingLevelMap = {
  off: null,
  minimal: null,
  low: "low",
  medium: null,
  high: "high",
  xhigh: null,
  max: "max",
};

/**
 * Redacts sensitive secret tokens from arbitrary strings before returning errors or emitting logs.
 */
export function redactSecrets(input: string, secrets: ReadonlyArray<string | undefined | null>): string {
  let out = input;
  for (const secret of secrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (trimmed.length < 4) continue;
    out = out.split(trimmed).join("[REDACTED]");
  }
  return out;
}

export function normalizeByokProvider(raw: string | undefined): SupportedByokProvider {
  const cleaned = (raw ?? "").trim().toLowerCase();
  if (!cleaned) return "openai";
  if (cleaned === "openai" || cleaned === "gpt") return "openai";
  if (cleaned === "anthropic" || cleaned === "claude") return "anthropic";
  if (cleaned === "deepseek") return "deepseek";
  if (cleaned === "google" || cleaned === "gemini" || cleaned === "google-gemini") return "google";
  if (cleaned === "openrouter") return "openrouter";
  return "custom";
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function resolveEnvApiKey(
  provider: SupportedByokProvider,
  env: Record<string, string | undefined>,
): string | undefined {
  for (const key of PROVIDER_ENV_KEYS[provider]) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return undefined;
}

function inferReasoningSupport(provider: SupportedByokProvider, modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (provider === "anthropic") {
    return (
      lower.includes("claude-3-7") ||
      lower.includes("claude-3.7") ||
      lower.includes("claude-4") ||
      lower.includes("claude-sonnet-4") ||
      lower.includes("claude-opus-4") ||
      lower.includes("claude-haiku-4") ||
      lower.includes("claude-5") ||
      lower.includes("fable") ||
      lower.includes("thinking")
    );
  }
  if (provider === "deepseek") {
    return (
      lower.includes("reasoner") ||
      lower.includes("-r1") ||
      lower.includes("/r1") ||
      lower.includes("v4") ||
      lower.includes("flash") ||
      lower.includes("thinking")
    );
  }
  if (provider === "google") {
    return (
      lower.includes("gemini-2.5") ||
      lower.includes("gemini-3") ||
      lower.includes("thinking") ||
      lower.includes("deep-research")
    );
  }
  return (
    /(^|[/:_-])(o1|o3|o4|gpt-5|r1|qwq|deepseek-r1|reasoner|thinking)([/:._-]|$)/i.test(lower) ||
    lower.includes("reasoner") ||
    lower.includes("thinking")
  );
}

function findBuiltinMatch(provider: SupportedByokProvider, modelId: string): Model<Api> | undefined {
  if (provider === "custom") return undefined;
  const catalog = builtinModels();
  return catalog.getModel(provider, modelId);
}

function buildModelForProvider(
  provider: SupportedByokProvider,
  config: ByokModelConfig,
  env: Record<string, string | undefined>,
): Model<Api> {
  const modelId = config.modelId.trim();
  if (!modelId) {
    throw new Error("modelId must not be empty");
  }

  const builtin = findBuiltinMatch(provider, modelId);
  const explicitBaseUrl = config.baseUrl?.trim();
  let baseUrl: string;
  if (explicitBaseUrl) {
    baseUrl = normalizeBaseUrl(explicitBaseUrl);
  } else if (provider === "custom") {
    const envBase = env.SHEETLENS_BASE_URL?.trim() || env.OPENAI_BASE_URL?.trim();
    if (!envBase) {
      throw new Error("Custom OpenAI-compatible provider requires a non-empty baseUrl");
    }
    baseUrl = normalizeBaseUrl(envBase);
  } else {
    baseUrl = builtin?.baseUrl ? normalizeBaseUrl(builtin.baseUrl) : DEFAULT_BASE_URLS[provider];
  }

  const reasoning = config.reasoning ?? builtin?.reasoning ?? inferReasoningSupport(provider, modelId);
  const contextWindow = config.contextWindow ?? builtin?.contextWindow ?? 128_000;
  const maxTokens = config.maxTokens ?? builtin?.maxTokens ?? 16_384;
  const cost = builtin?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  if (provider === "anthropic") {
    const api: Api = config.api ?? "anthropic-messages";
    return {
      ...(builtin ?? {}),
      id: modelId,
      name: builtin?.name ?? modelId,
      api,
      provider: "anthropic",
      baseUrl,
      reasoning,
      thinkingLevelMap: builtin?.thinkingLevelMap ?? ANTHROPIC_THINKING_MAP,
      input: builtin?.input ?? ["text", "image"],
      cost,
      contextWindow,
      maxTokens,
      compat: {
        ...(builtin?.compat as Record<string, unknown> | undefined),
        supportsMidConvoSystemMessages: true,
        supportsStrictTools: true,
      },
      ...(config.headers ? { headers: { ...config.headers } } : {}),
    } as Model<Api>;
  }

  if (provider === "deepseek") {
    const api: Api = config.api ?? "openai-completions";
    const isReasoner = reasoning;
    return {
      ...(builtin ?? {}),
      id: modelId,
      name: builtin?.name ?? modelId,
      api,
      provider: "deepseek",
      baseUrl,
      reasoning: isReasoner,
      ...(isReasoner ? { thinkingLevelMap: builtin?.thinkingLevelMap ?? DEEPSEEK_THINKING_MAP } : {}),
      input: builtin?.input ?? ["text"],
      cost,
      contextWindow,
      maxTokens,
      compat: {
        ...(builtin?.compat as Record<string, unknown> | undefined),
        supportsStore: false,
        maxTokensField: "max_tokens",
        supportsStrictMode: true,
        ...(isReasoner
          ? {
              requiresReasoningContentOnAssistantMessages: true,
              thinkingFormat: "deepseek",
            }
          : {}),
      },
      ...(config.headers ? { headers: { ...config.headers } } : {}),
    } as Model<Api>;
  }

  if (provider === "google") {
    const api: Api = config.api ?? "google-generative-ai";
    return {
      ...(builtin ?? {}),
      id: modelId,
      name: builtin?.name ?? modelId,
      api,
      provider: "google",
      baseUrl,
      reasoning,
      input: builtin?.input ?? ["text", "image"],
      cost,
      contextWindow,
      maxTokens,
      ...(config.headers ? { headers: { ...config.headers } } : {}),
    } as Model<Api>;
  }

  if (provider === "openrouter") {
    const api: Api = config.api ?? "openai-completions";
    return {
      ...(builtin ?? {}),
      id: modelId,
      name: builtin?.name ?? modelId,
      api,
      provider: "openrouter",
      baseUrl,
      reasoning,
      input: builtin?.input ?? ["text", "image"],
      cost,
      contextWindow,
      maxTokens,
      compat: {
        ...(builtin?.compat as Record<string, unknown> | undefined),
        thinkingFormat: "openrouter",
        supportsStrictMode: true,
        sendSessionAffinityHeaders: true,
      },
      ...(config.headers ? { headers: { ...config.headers } } : {}),
    } as Model<Api>;
  }

  if (provider === "openai") {
    const useBuiltinResponses = Boolean(builtin && !explicitBaseUrl && builtin.api === "openai-responses");
    const api: Api = config.api ?? (useBuiltinResponses ? "openai-responses" : "openai-completions");
    return {
      ...(builtin ?? {}),
      id: modelId,
      name: builtin?.name ?? modelId,
      api,
      provider: "openai",
      baseUrl,
      reasoning,
      input: builtin?.input ?? ["text", "image"],
      cost,
      contextWindow,
      maxTokens,
      compat: {
        ...(builtin?.compat as Record<string, unknown> | undefined),
        supportsStrictMode: true,
      },
      ...(config.headers ? { headers: { ...config.headers } } : {}),
    } as Model<Api>;
  }

  // Custom OpenAI-compatible proxy (Bailian/Qwen, Volcengine Ark, SiliconFlow, enterprise proxies, etc.)
  const api: Api = config.api ?? "openai-completions";
  return {
    id: modelId,
    name: modelId,
    api,
    provider: "custom",
    baseUrl,
    reasoning,
    input: ["text"],
    cost,
    contextWindow,
    maxTokens,
    compat: {
      supportsStore: false,
      maxTokensField: "max_tokens",
      supportsStrictMode: false,
      ...(reasoning ? { requiresReasoningContentOnAssistantMessages: true } : {}),
    },
    ...(config.headers ? { headers: { ...config.headers } } : {}),
  } as Model<Api>;
}

function dispatchApiStreamSimple(
  model: Model<Api>,
  context: Parameters<StreamFn>[1],
  options: SimpleStreamOptions,
): ReturnType<StreamFn> {
  switch (model.api) {
    case "anthropic-messages":
      return anthropicStreamSimple(model as Model<"anthropic-messages">, context, options);
    case "google-generative-ai":
      return googleStreamSimple(model as Model<"google-generative-ai">, context, options);
    case "openai-responses":
      return openAiResponsesStreamSimple(model as Model<"openai-responses">, context, options);
    case "openai-completions":
    default:
      return openAiCompletionsStreamSimple(model as Model<"openai-completions">, context, options);
  }
}

/**
 * Resolves any user-supplied BYOK configuration (with arbitrary `modelId` and optional custom
 * `baseUrl`) into a valid `@earendil-works/pi-ai` `Model<Api>` and SSRF-hardened `StreamFn`.
 *
 * Security invariants:
 * - Never mutates `process.env`
 * - Never writes client `apiKey` to disk or logs it
 * - Injects `ssrfSafeFetch` into every live completion request
 */
export function resolveByokModelAndStream(
  config: ByokModelConfig,
  options: ResolveByokOptions = {},
): ResolvedByokModelAndStream {
  const env = options.env ?? process.env;
  const provider = normalizeByokProvider(config.provider);
  const model = buildModelForProvider(provider, config, env);

  const explicitApiKey = config.apiKey?.trim() || undefined;
  const effectiveApiKey = explicitApiKey ?? resolveEnvApiKey(provider, env);
  const safeFetch = options.fetchImpl ?? createSsrfSafeFetch({ ...options.ssrfOptions, env });

  const streamFn: StreamFn = (callModel, context, streamOpts) => {
    const mergedHeaders =
      config.headers || streamOpts?.headers
        ? { ...(config.headers ?? {}), ...(streamOpts?.headers ?? {}) }
        : undefined;

    const effectiveOpts: SimpleStreamOptions = {
      ...(streamOpts ?? {}),
      ...(effectiveApiKey ? { apiKey: effectiveApiKey } : {}),
      fetch: safeFetch,
      ...(mergedHeaders ? { headers: mergedHeaders } : {}),
      // Explicitly disable client-side retries on SSRF/local errors when unset? Keep adapter defaults
      // except ensure our safeFetch is always used on every attempt.
    };

    const rawStream = dispatchApiStreamSimple(callModel, context, effectiveOpts);
    return rawStream;
  };

  return {
    provider,
    model,
    streamFn,
    hasExplicitApiKey: Boolean(explicitApiKey),
    hasAnyApiKey: Boolean(effectiveApiKey),
  };
}

/**
 * Resolves primary analyst model/stream AND optional dedicated Report Designer model override.
 */
export function resolveByokSessionModels(
  config: ByokSessionConfig,
  options: ResolveByokOptions = {},
): ResolvedByokSessionModels {
  const primary = resolveByokModelAndStream(config, options);
  if (config.reportModel && config.reportModel.modelId?.trim()) {
    const reportCfg: ByokModelConfig = {
      ...config.reportModel,
      provider: config.reportModel.provider || config.provider,
      apiKey: config.reportModel.apiKey ?? config.apiKey,
      baseUrl: config.reportModel.baseUrl ?? (
        normalizeByokProvider(config.reportModel.provider || config.provider) === primary.provider
          ? config.baseUrl
          : undefined
      ),
    };
    const report = resolveByokModelAndStream(reportCfg, options);
    return {
      primary,
      report,
      hasDedicatedReportModel: true,
    };
  }
  return {
    primary,
    report: primary,
    hasDedicatedReportModel: false,
  };
}

function buildProbeTarget(
  provider: SupportedByokProvider,
  baseUrl: string,
  apiKey: string,
  extraHeaders?: Record<string, string>,
): { url: string; headers: Record<string, string> } {
  const normalized = normalizeBaseUrl(baseUrl);
  const baseHeaders: Record<string, string> = {
    Accept: "application/json",
    ...(extraHeaders ?? {}),
  };

  if (provider === "anthropic") {
    const modelsUrl = normalized.endsWith("/v1")
      ? `${normalized}/models`
      : `${normalized}/v1/models`;
    return {
      url: modelsUrl,
      headers: {
        ...baseHeaders,
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
    };
  }

  if (provider === "google") {
    const modelsUrl = `${normalized}/models`;
    return {
      url: modelsUrl,
      headers: {
        ...baseHeaders,
        "x-goog-api-key": apiKey,
      },
    };
  }

  // OpenAI, DeepSeek, OpenRouter, Custom OpenAI-compatible
  return {
    url: `${normalized}/models`,
    headers: {
      ...baseHeaders,
      Authorization: `Bearer ${apiKey}`,
    },
  };
}

/**
 * Performs an SSRF-protected connectivity probe for a BYOK provider configuration.
 * Never mutates `process.env`, never logs or returns the supplied `apiKey`.
 */
export async function testProviderConnection(
  config: ByokModelConfig,
  options: ResolveByokOptions & { timeoutMs?: number } = {},
): Promise<ProviderConnectionTestResult> {
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const provider = normalizeByokProvider(config.provider);
  const modelId = (config.modelId ?? "").trim() || "default";
  const explicitApiKey = config.apiKey?.trim() || undefined;
  const apiKey = explicitApiKey ?? resolveEnvApiKey(provider, env);

  let model: Model<Api>;
  try {
    model = buildModelForProvider(provider, { ...config, modelId }, env);
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [apiKey]);
    return {
      ok: false,
      provider,
      modelId,
      baseUrl: config.baseUrl ?? "",
      api: "openai-completions",
      latencyMs: Date.now() - startedAt,
      message: msg,
      errorCode: "MISSING_BASE_URL",
    };
  }

  // Always run SSRF URL validation FIRST (even before checking API key presence so SSRF probes
  // cannot enumerate key state or hit restricted hosts).
  try {
    await validateAndResolveSafeUrl(model.baseUrl, { ...options.ssrfOptions, env });
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return {
        ok: false,
        provider,
        modelId: model.id,
        baseUrl: model.baseUrl,
        api: model.api,
        latencyMs: Date.now() - startedAt,
        message: redactSecrets(err.message, [apiKey]),
        errorCode: err.code,
      };
    }
    return {
      ok: false,
      provider,
      modelId: model.id,
      baseUrl: model.baseUrl,
      api: model.api,
      latencyMs: Date.now() - startedAt,
      message: redactSecrets(err instanceof Error ? err.message : String(err), [apiKey]),
      errorCode: "SSRF_INVALID_URL",
    };
  }

  if (!apiKey) {
    return {
      ok: false,
      provider,
      modelId: model.id,
      baseUrl: model.baseUrl,
      api: model.api,
      latencyMs: Date.now() - startedAt,
      message: `Missing API key for provider '${provider}'. Supply apiKey in request or configure server environment default.`,
      errorCode: "MISSING_API_KEY",
    };
  }

  const safeFetch = options.fetchImpl ?? createSsrfSafeFetch({ ...options.ssrfOptions, env });
  const probe = buildProbeTarget(provider, model.baseUrl, apiKey, config.headers);
  const timeoutMs = options.timeoutMs ?? 12_000;

  try {
    const res = await safeFetch(probe.url, {
      method: "GET",
      headers: probe.headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    // Some OpenAI-compatible proxies (e.g. certain enterprise gateways) disable GET /models (404/405).
    // Fall back to a minimal 1-token chat completion probe if GET /models is unsupported.
    if (
      (res.status === 404 || res.status === 405) &&
      (provider === "openai" || provider === "deepseek" || provider === "openrouter" || provider === "custom")
    ) {
      const chatUrl = `${normalizeBaseUrl(model.baseUrl)}/chat/completions`;
      const chatRes = await safeFetch(chatUrl, {
        method: "POST",
        headers: {
          ...probe.headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: model.id,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!chatRes.ok) {
        const errBody = redactSecrets((await chatRes.text()).slice(0, 400), [apiKey]);
        return {
          ok: false,
          provider,
          modelId: model.id,
          baseUrl: model.baseUrl,
          api: model.api,
          latencyMs: Date.now() - startedAt,
          statusCode: chatRes.status,
          message: `Upstream returned HTTP ${chatRes.status}: ${errBody}`,
          errorCode: "UPSTREAM_ERROR",
        };
      }
      return {
        ok: true,
        provider,
        modelId: model.id,
        baseUrl: model.baseUrl,
        api: model.api,
        latencyMs: Date.now() - startedAt,
        statusCode: chatRes.status,
        message: "Connection verified via chat completions probe.",
      };
    }

    if (!res.ok) {
      const errBody = redactSecrets((await res.text()).slice(0, 400), [apiKey]);
      return {
        ok: false,
        provider,
        modelId: model.id,
        baseUrl: model.baseUrl,
        api: model.api,
        latencyMs: Date.now() - startedAt,
        statusCode: res.status,
        message: `Upstream returned HTTP ${res.status}: ${errBody}`,
        errorCode: "UPSTREAM_ERROR",
      };
    }

    let sample: string[] | undefined;
    let bodyNote = "Connection verified.";
    const rawText = await res.text();
    if (rawText.trim().startsWith("{")) {
      try {
        const json = JSON.parse(rawText) as {
          data?: Array<{ id?: string }>;
          models?: Array<{ name?: string; id?: string }>;
        };
        const list = Array.isArray(json.data)
          ? json.data.map((m) => m.id).filter((id): id is string => typeof id === "string")
          : Array.isArray(json.models)
            ? json.models.map((m) => m.id ?? m.name).filter((id): id is string => typeof id === "string")
            : [];
        if (list.length > 0) {
          sample = list.slice(0, 8);
        }
      } catch (parseErr) {
        bodyNote = `Connection verified (non-JSON model list response: ${
          parseErr instanceof Error ? parseErr.message : "parse error"
        }).`;
      }
    }

    return {
      ok: true,
      provider,
      modelId: model.id,
      baseUrl: model.baseUrl,
      api: model.api,
      latencyMs: Date.now() - startedAt,
      statusCode: res.status,
      ...(sample ? { availableModelsSample: sample } : {}),
      message: bodyNote,
    };
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return {
        ok: false,
        provider,
        modelId: model.id,
        baseUrl: model.baseUrl,
        api: model.api,
        latencyMs: Date.now() - startedAt,
        message: redactSecrets(err.message, [apiKey]),
        errorCode: err.code,
      };
    }
    return {
      ok: false,
      provider,
      modelId: model.id,
      baseUrl: model.baseUrl,
      api: model.api,
      latencyMs: Date.now() - startedAt,
      message: redactSecrets(err instanceof Error ? err.message : String(err), [apiKey]),
      errorCode: "NETWORK_ERROR",
    };
  }
}
