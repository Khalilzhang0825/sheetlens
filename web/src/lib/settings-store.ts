import type { UiLocale } from "./i18n.js";

export type ByokProvider =
  | "openai"
  | "anthropic"
  | "deepseek"
  | "google"
  | "openrouter"
  | "custom";

export interface ProviderPreset {
  id: ByokProvider;
  label: string;
  defaultBaseUrl: string;
  suggestedModels: string[];
  placeholderModel: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    defaultBaseUrl: "https://api.openai.com/v1",
    suggestedModels: ["gpt-4o", "gpt-4.1", "o3-mini"],
    placeholderModel: "gpt-4o",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    defaultBaseUrl: "https://api.anthropic.com",
    suggestedModels: ["claude-sonnet-4-5-20250929", "claude-opus-4-1-20250805"],
    placeholderModel: "claude-sonnet-4-5-20250929",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    placeholderModel: "deepseek-reasoner",
  },
  {
    id: "google",
    label: "Google Gemini",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    suggestedModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    placeholderModel: "gemini-2.5-pro",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    suggestedModels: ["anthropic/claude-sonnet-4.5", "openai/gpt-4o", "deepseek/deepseek-r1"],
    placeholderModel: "anthropic/claude-sonnet-4.5",
  },
  {
    id: "custom",
    label: "Custom OpenAI-Compatible",
    defaultBaseUrl: "",
    suggestedModels: ["qwen-max", "doubao-1-5-pro-32k", "glm-4-plus"],
    placeholderModel: "e.g. qwen-max / custom-model-id",
  },
];

export interface ByokSettings {
  provider: ByokProvider;
  modelId: string;
  baseUrl: string;
  apiKey: string;
  storageMode: "session" | "local";
  reportProvider: ByokProvider | "";
  reportModelId: string;
  reportBaseUrl: string;
  reportApiKey: string;
  accessToken: string;
  locale: UiLocale;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StoragePair {
  session: StorageLike;
  local: StorageLike;
}

export const BYOK_STORAGE_KEY = "sheetlens_v2_byok_settings";

export const DEFAULT_BYOK_SETTINGS: ByokSettings = {
  provider: "openai",
  modelId: "gpt-4o",
  baseUrl: "",
  apiKey: "",
  storageMode: "session",
  reportProvider: "",
  reportModelId: "",
  reportBaseUrl: "",
  reportApiKey: "",
  accessToken: "",
  locale: "zh",
};

function getBrowserStorages(): StoragePair | null {
  const g = globalThis as unknown as {
    sessionStorage?: StorageLike;
    localStorage?: StorageLike;
  };
  if (!g.sessionStorage || !g.localStorage) {
    return null;
  }
  return { session: g.sessionStorage, local: g.localStorage };
}

export function loadStoredSettings(storages?: StoragePair | null): ByokSettings {
  const pair = storages ?? getBrowserStorages();
  if (!pair) return { ...DEFAULT_BYOK_SETTINGS };
  try {
    const rawSession = pair.session.getItem(BYOK_STORAGE_KEY);
    const rawLocal = pair.local.getItem(BYOK_STORAGE_KEY);
    const raw = rawSession ?? rawLocal;
    if (!raw) return { ...DEFAULT_BYOK_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<ByokSettings>;
    const inferredMode: "session" | "local" =
      parsed.storageMode === "local" || (!rawSession && Boolean(rawLocal)) ? "local" : "session";
    return {
      ...DEFAULT_BYOK_SETTINGS,
      ...parsed,
      storageMode: inferredMode,
      locale: parsed.locale === "en" ? "en" : "zh",
    };
  } catch {
    return { ...DEFAULT_BYOK_SETTINGS };
  }
}

export function saveStoredSettings(settings: ByokSettings, storages?: StoragePair | null): void {
  const pair = storages ?? getBrowserStorages();
  if (!pair) return;
  const serialized = JSON.stringify(settings);
  if (settings.storageMode === "local") {
    pair.local.setItem(BYOK_STORAGE_KEY, serialized);
    pair.session.removeItem(BYOK_STORAGE_KEY);
  } else {
    pair.session.setItem(BYOK_STORAGE_KEY, serialized);
    pair.local.removeItem(BYOK_STORAGE_KEY);
  }
}

/**
 * Wipes ALL BYOK API keys and access tokens from BOTH `sessionStorage` and `localStorage`,
 * returning a clean default settings object.
 */
export function clearAllByokKeys(storages?: StoragePair | null): ByokSettings {
  const pair = storages ?? getBrowserStorages();
  if (pair) {
    pair.session.removeItem(BYOK_STORAGE_KEY);
    pair.local.removeItem(BYOK_STORAGE_KEY);
  }
  return { ...DEFAULT_BYOK_SETTINGS };
}

export function getPresetById(id: ByokProvider): ProviderPreset {
  return PROVIDER_PRESETS.find((p) => p.id === id) ?? PROVIDER_PRESETS[0];
}
