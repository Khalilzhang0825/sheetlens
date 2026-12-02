import React, { useState } from "react";
import { testProvider, type HealthResponse } from "../lib/api";
import { t, type UiLocale } from "../lib/i18n";
import {
  PROVIDER_PRESETS,
  clearAllByokKeys,
  getPresetById,
  saveStoredSettings,
  type ByokProvider,
  type ByokSettings,
} from "../lib/settings-store";

interface SettingsModalProps {
  open: boolean;
  settings: ByokSettings;
  health: HealthResponse | null;
  onUpdateSettings: (next: ByokSettings) => void;
  onClose: () => void;
}

export function SettingsModal({
  open,
  settings,
  health,
  onUpdateSettings,
  onClose,
}: SettingsModalProps) {
  const [testState, setTestState] = useState<{
    status: "idle" | "testing" | "ok" | "err";
    msg: string;
  }>({ status: "idle", msg: "" });

  if (!open) return null;

  const locale: UiLocale = settings.locale;
  const activePreset = getPresetById(settings.provider);

  const updateField = <K extends keyof ByokSettings>(key: K, value: ByokSettings[K]) => {
    const next: ByokSettings = { ...settings, [key]: value };
    saveStoredSettings(next);
    onUpdateSettings(next);
  };

  const handleProviderChange = (provider: ByokProvider) => {
    const preset = getPresetById(provider);
    const next: ByokSettings = {
      ...settings,
      provider,
      baseUrl: provider === "custom" ? settings.baseUrl : preset.defaultBaseUrl,
      modelId: preset.suggestedModels[0] ?? settings.modelId,
    };
    saveStoredSettings(next);
    onUpdateSettings(next);
  };

  const handleClearAllKeys = () => {
    const cleared = clearAllByokKeys();
    const preservedLocale: ByokSettings = { ...cleared, locale: settings.locale };
    onUpdateSettings(preservedLocale);
    setTestState({
      status: "idle",
      msg:
        locale === "zh"
          ? "已彻底清空 sessionStorage 与 localStorage 中的全部密钥。"
          : "Cleared all API keys from both sessionStorage and localStorage.",
    });
  };

  const handleTest = async () => {
    setTestState({ status: "testing", msg: t(locale, "settings.testing") });
    try {
      const res = await testProvider(settings);
      setTestState({
        status: res.ok ? "ok" : "err",
        msg: res.ok
          ? `${locale === "zh" ? "连接成功" : "Connected"} (${res.latencyMs ?? 0}ms)`
          : `${res.errorCode ? `[${res.errorCode}] ` : ""}${res.message}`,
      });
    } catch (err) {
      console.error("[SheetLens UI] Provider connectivity test failed:", err);
      setTestState({
        status: "err",
        msg: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/50 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={t(locale, "settings.title")}
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-stone-200 px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-stone-900">{t(locale, "settings.title")}</h2>
            <p className="text-[11px] text-stone-500">
              Stateless BYOK · SSRF-protected · Zero server-side key storage
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => updateField("locale", locale === "zh" ? "en" : "zh")}
              className="rounded-md border border-stone-300 px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-100"
            >
              {locale === "zh" ? "中文 / EN" : "EN / 中文"}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md px-2 py-1 text-sm text-stone-500 hover:bg-stone-100 hover:text-stone-900"
              aria-label="Close settings"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {/* Storage Mode Toggle + Clear All Keys */}
          <div className="rounded-xl border border-stone-200 bg-stone-50 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-stone-800">{t(locale, "settings.storageMode")}</span>
              <button
                type="button"
                onClick={handleClearAllKeys}
                className="rounded-md border border-rose-300 bg-rose-50 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-100"
              >
                {t(locale, "settings.clearAllKeys")}
              </button>
            </div>
            <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label
                className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 ${
                  settings.storageMode === "session"
                    ? "border-emerald-500 bg-emerald-50/70"
                    : "border-stone-200 bg-white"
                }`}
              >
                <input
                  type="radio"
                  name="storage-mode"
                  checked={settings.storageMode === "session"}
                  onChange={() => updateField("storageMode", "session")}
                  className="mt-0.5"
                />
                <span className="text-[11px] font-medium text-stone-800">
                  {t(locale, "settings.sessionStorage")}
                </span>
              </label>

              <label
                className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 ${
                  settings.storageMode === "local"
                    ? "border-amber-500 bg-amber-50/70"
                    : "border-stone-200 bg-white"
                }`}
              >
                <input
                  type="radio"
                  name="storage-mode"
                  checked={settings.storageMode === "local"}
                  onChange={() => updateField("storageMode", "local")}
                  className="mt-0.5"
                />
                <span className="text-[11px] font-medium text-stone-800">
                  {t(locale, "settings.localStorage")}
                </span>
              </label>
            </div>
          </div>

          {/* Primary Provider Presets & Custom Model ID */}
          <div className="space-y-3 rounded-xl border border-stone-200 p-3.5">
            <div>
              <div className="mb-1.5 font-semibold text-stone-800">{t(locale, "settings.provider")}</div>
              <div className="flex flex-wrap gap-1.5">
                {PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handleProviderChange(preset.id)}
                    className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                      settings.provider === preset.id
                        ? "border-stone-900 bg-stone-900 text-white"
                        : "border-stone-300 bg-white text-stone-700 hover:bg-stone-100"
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="text-[11px] font-medium text-stone-600">{t(locale, "settings.modelId")}</span>
                <input
                  type="text"
                  value={settings.modelId}
                  onChange={(e) => updateField("modelId", e.target.value)}
                  placeholder={activePreset.placeholderModel}
                  className="mt-1 w-full rounded-md border border-stone-300 px-2.5 py-1.5 font-mono text-xs"
                />
                <div className="mt-1 flex flex-wrap gap-1">
                  {activePreset.suggestedModels.map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => updateField("modelId", m)}
                      className="rounded bg-stone-100 px-1.5 py-0.5 font-mono text-[10px] text-stone-600 hover:bg-stone-200"
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </label>

              <label className="block">
                <span className="text-[11px] font-medium text-stone-600">{t(locale, "settings.baseUrl")}</span>
                <input
                  type="url"
                  value={settings.baseUrl}
                  onChange={(e) => updateField("baseUrl", e.target.value)}
                  placeholder={activePreset.defaultBaseUrl || "https://your-openai-compatible-proxy/v1"}
                  className="mt-1 w-full rounded-md border border-stone-300 px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
            </div>

            <label className="block">
              <span className="text-[11px] font-medium text-stone-600">{t(locale, "settings.apiKey")}</span>
              <input
                type="password"
                value={settings.apiKey}
                onChange={(e) => updateField("apiKey", e.target.value)}
                placeholder="sk-..."
                autoComplete="off"
                className="mt-1 w-full rounded-md border border-stone-300 px-2.5 py-1.5 font-mono text-xs"
              />
            </label>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => void handleTest()}
                className="rounded-md bg-stone-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-stone-700"
              >
                {t(locale, "settings.testConnection")}
              </button>
              {testState.msg && (
                <span
                  className={`text-xs font-medium ${
                    testState.status === "ok"
                      ? "text-emerald-700"
                      : testState.status === "err"
                        ? "text-rose-700"
                        : "text-stone-500"
                  }`}
                >
                  {testState.msg}
                </span>
              )}
            </div>
          </div>

          {/* Dedicated Report Designer Model Override */}
          <div className="space-y-2.5 rounded-xl border border-stone-200 p-3.5">
            <div className="font-semibold text-stone-800">{t(locale, "settings.reportSection")}</div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="block">
                <span className="text-[11px] text-stone-600">{t(locale, "settings.reportProvider")}</span>
                <select
                  value={settings.reportProvider}
                  onChange={(e) => updateField("reportProvider", e.target.value as ByokProvider | "")}
                  className="mt-1 w-full rounded-md border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
                >
                  <option value="">(Same as Primary)</option>
                  {PROVIDER_PRESETS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="text-[11px] text-stone-600">{t(locale, "settings.reportModelId")}</span>
                <input
                  type="text"
                  value={settings.reportModelId}
                  onChange={(e) => updateField("reportModelId", e.target.value)}
                  placeholder="e.g. claude-sonnet-4-5-20250929"
                  className="mt-1 w-full rounded-md border border-stone-300 px-2.5 py-1.5 font-mono text-xs"
                />
              </label>

              <label className="block">
                <span className="text-[11px] text-stone-600">{t(locale, "settings.reportBaseUrl")}</span>
                <input
                  type="url"
                  value={settings.reportBaseUrl}
                  onChange={(e) => updateField("reportBaseUrl", e.target.value)}
                  placeholder="Optional override URL"
                  className="mt-1 w-full rounded-md border border-stone-300 px-2.5 py-1.5 font-mono text-xs"
                />
              </label>

              <label className="block">
                <span className="text-[11px] text-stone-600">{t(locale, "settings.reportApiKey")}</span>
                <input
                  type="password"
                  value={settings.reportApiKey}
                  onChange={(e) => updateField("reportApiKey", e.target.value)}
                  placeholder="Optional override key"
                  autoComplete="off"
                  className="mt-1 w-full rounded-md border border-stone-300 px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
            </div>
          </div>

          {/* Optional Server Access Token */}
          {(health?.authRequired || settings.accessToken) && (
            <div className="rounded-xl border border-stone-200 p-3.5">
              <label className="block">
                <span className="text-[11px] font-semibold text-stone-700">
                  {t(locale, "settings.accessToken")}
                </span>
                <input
                  type="password"
                  value={settings.accessToken}
                  onChange={(e) => updateField("accessToken", e.target.value)}
                  placeholder="Bearer token"
                  autoComplete="off"
                  className="mt-1 w-full rounded-md border border-stone-300 px-2.5 py-1.5 font-mono text-xs"
                />
              </label>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-200 bg-stone-50 px-5 py-3">
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-stone-500">
            {health && (
              <>
                <span
                  className={`rounded-full px-2 py-0.5 ${
                    health.libreoffice.available
                      ? "bg-emerald-100 text-emerald-800"
                      : "bg-stone-200 text-stone-600"
                  }`}
                >
                  {health.libreoffice.available
                    ? locale === "zh"
                      ? "公式自动重算：已就绪"
                      : "Formula Recalc: Ready"
                    : locale === "zh"
                      ? "公式重算：Excel 打开时自动计算"
                      : "Formula Recalc: On Excel Open"}
                </span>
                <span className="rounded-full bg-stone-200 px-2 py-0.5 text-stone-600">
                  {locale === "zh"
                    ? `中文字体：${health.cjkFonts.available ? "已就绪" : "回退"}`
                    : `CJK Fonts: ${health.cjkFonts.available ? "OK" : "Fallback"}`}
                </span>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-stone-900 px-4 py-1.5 text-xs font-medium text-white hover:bg-stone-700"
          >
            {t(locale, "settings.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
