import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

export interface ModelResolutionOptions {
  provider?: string;
  model?: string;
}

export interface ResolvedModelAndStream {
  model: Model<Api>;
  streamFn: StreamFn;
}

export async function resolveCliModelAndStream(
  options: ModelResolutionOptions = {},
): Promise<ResolvedModelAndStream> {
  const catalog = builtinModels();

  let targetProvider = options.provider;
  let targetModelId = options.model;

  if (targetModelId && targetModelId.includes("/") && !targetProvider) {
    const slashIdx = targetModelId.indexOf("/");
    targetProvider = targetModelId.slice(0, slashIdx);
    targetModelId = targetModelId.slice(slashIdx + 1);
  }

  let resolvedModel: Model<Api> | undefined;

  if (targetProvider && targetModelId) {
    resolvedModel = catalog.getModel(targetProvider, targetModelId);
    if (!resolvedModel) {
      throw new Error(`Model '${targetModelId}' not found for provider '${targetProvider}'.`);
    }
  } else if (targetModelId) {
    const available = await catalog.getAvailable();
    resolvedModel =
      available.find((m) => m.id === targetModelId) ??
      catalog.getModels().find((m) => m.id === targetModelId);
    if (!resolvedModel) {
      throw new Error(`Model '${targetModelId}' not found in any built-in provider catalog.`);
    }
  } else {
    const available = await catalog.getAvailable(targetProvider);
    resolvedModel = available[0];
    if (!resolvedModel) {
      throw new Error(
        targetProvider
          ? `No configured credentials or available models for provider '${targetProvider}'.`
          : "No configured LLM provider found in environment/auth store. Pass --provider/--model or set an API key (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY).",
      );
    }
  }

  const streamFn: StreamFn = (model, context, streamOpts) =>
    catalog.streamSimple(model, context, streamOpts);

  return { model: resolvedModel, streamFn };
}
