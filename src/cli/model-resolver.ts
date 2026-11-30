import fs from "node:fs";
import path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

let dotEnvLoaded = false;

/**
 * Loads `.env` and `.env.local` from cwd (without overriding already-exported env vars).
 */
export function loadDotEnvIfPresent(cwd = process.cwd()): void {
  if (dotEnvLoaded) return;
  dotEnvLoaded = true;
  for (const filename of [".env.local", ".env"]) {
    const filePath = path.join(cwd, filename);
    if (!fs.existsSync(filePath)) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      console.warn(`[SheetLens] Could not read ${filename}:`, err instanceof Error ? err.message : String(err));
      continue;
    }
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).replace(/^export\s+/, "").trim();
      let val = line.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key && val && !process.env[key]) {
        process.env[key] = val;
      }
    }
  }
}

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
  loadDotEnvIfPresent();
  const catalog = builtinModels();

  let targetProvider = options.provider ?? process.env.SHEETLENS_PROVIDER;
  let targetModelId = options.model ?? process.env.SHEETLENS_MODEL;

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
