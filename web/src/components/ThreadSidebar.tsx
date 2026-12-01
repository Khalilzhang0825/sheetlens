import React, { useState } from "react";
import {
  clearByokSecrets,
  saveByokSettings,
  testProvider,
  type ByokProvider,
  type ByokSettings,
  type HealthResponse,
  type SessionSummary,
  type WorkbookEntry,
} from "../lib/api";

interface ThreadSidebarProps {
  sessions: SessionSummary[];
  activeSessionId: string | null;
  workbooks: WorkbookEntry[];
  health: HealthResponse | null;
  settings: ByokSettings;
  uploading: boolean;
  onSelectSession: (id: string) => void;
  onCreateSession: () => void;
  onUploadFiles: (files: FileList) => void;
  onUpdateSettings: (next: ByokSettings) => void;
}

const PROVIDERS: Array<{ id: ByokProvider; label: string }> = [
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Anthropic" },
  { id: "deepseek", label: "DeepSeek" },
  { id: "google", label: "Google Gemini" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "custom", label: "Custom OpenAI-Compatible" },
];

export function ThreadSidebar({
  sessions,
  activeSessionId,
  workbooks,
  health,
  settings,
  uploading,
  onSelectSession,
  onCreateSession,
  onUploadFiles,
  onUpdateSettings,
}: ThreadSidebarProps) {
  const [showByok, setShowByok] = useState(false);
  const [testState, setTestState] = useState<{ status: "idle" | "testing" | "ok" | "err"; msg: string }>({
    status: "idle",
    msg: "",
  });

  const handleField = <K extends keyof ByokSettings>(key: K, value: ByokSettings[K]) => {
    const next = { ...settings, [key]: value };
    saveByokSettings(next);
    onUpdateSettings(next);
  };

  const handleClearKey = () => {
    const cleared = clearByokSecrets();
    onUpdateSettings(cleared);
    setTestState({ status: "idle", msg: "Keys cleared from browser storage." });
  };

  const handleTest = async () => {
    setTestState({ status: "testing", msg: "Testing connectivity..." });
    try {
      const res = await testProvider(settings);
      setTestState({
        status: res.ok ? "ok" : "err",
        msg: res.ok
          ? `Connected (${res.latencyMs ?? 0}ms)`
          : `${res.errorCode ? `[${res.errorCode}] ` : ""}${res.message}`,
      });
    } catch (err) {
      setTestState({
        status: "err",
        msg: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <aside className="flex h-full w-72 shrink-0 flex-col border-r border-stone-200 bg-white">
      <div className="flex items-center justify-between border-b border-stone-200 px-4 py-3">
        <div>
          <h1 className="text-sm font-semibold tracking-tight text-stone-900">SheetLens v2</h1>
          <p className="text-[11px] text-stone-500">M2 Live Preview Shell</p>
        </div>
        <button
          type="button"
          onClick={onCreateSession}
          className="rounded-md bg-stone-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-stone-700"
        >
          + New
        </button>
      </div>

      {/* Multi-file Workbook Workspace */}
      <div className="border-b border-stone-200 p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-stone-500">
            Workbook Workspace ({workbooks.length})
          </span>
          <label className="cursor-pointer rounded border border-stone-300 px-2 py-0.5 text-[11px] font-medium text-stone-700 hover:bg-stone-100">
            {uploading ? "Uploading..." : "+ Upload"}
            <input
              type="file"
              multiple
              accept=".xlsx,.xlsm,.csv"
              disabled={uploading}
              className="hidden"
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  onUploadFiles(e.target.files);
                  e.target.value = "";
                }
              }}
            />
          </label>
        </div>

        {workbooks.length === 0 ? (
          <p className="rounded border border-dashed border-stone-200 px-2.5 py-2 text-xs text-stone-400">
            Drop or upload one or more .xlsx / .csv files.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {workbooks.map((wb) => (
              <li
                key={wb.workbook_id}
                className="flex items-center justify-between rounded-md bg-stone-50 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-stone-800">{wb.filename}</div>
                  <div className="text-[10px] text-stone-500">
                    {wb.workbook_id} · {wb.sheet_names?.length ?? 0} sheets
                    {wb.fast_path ? " · fast-path" : ""}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Threads List */}
      <div className="flex-1 overflow-y-auto p-3">
        <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-stone-500">
          Sessions
        </div>
        <ul className="space-y-1">
          {sessions.map((s) => {
            const active = s.sessionId === activeSessionId;
            return (
              <li key={s.sessionId}>
                <button
                  type="button"
                  onClick={() => onSelectSession(s.sessionId)}
                  className={`w-full rounded-md px-2.5 py-2 text-left text-xs transition ${
                    active
                      ? "bg-amber-50 font-medium text-amber-950 ring-1 ring-amber-200"
                      : "text-stone-700 hover:bg-stone-100"
                  }`}
                >
                  <div className="truncate">{s.title || s.workbookName || s.sessionId.slice(0, 8)}</div>
                  <div className="mt-0.5 text-[10px] text-stone-400">
                    {s.status} · {s.turnCount} turn(s)
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      {/* BYOK & Health Footer */}
      <div className="border-t border-stone-200 bg-stone-50 p-3">
        <button
          type="button"
          onClick={() => setShowByok((v) => !v)}
          className="flex w-full items-center justify-between rounded-md border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-50"
        >
          <span>BYOK Model &amp; Keys</span>
          <span className="text-[10px] text-stone-400">{showByok ? "Hide" : settings.modelId || "Configure"}</span>
        </button>

        {showByok && (
          <div className="mt-2.5 space-y-2 rounded-md border border-stone-200 bg-white p-2.5 text-xs">
            <label className="block">
              <span className="text-[10px] font-medium text-stone-500">Provider</span>
              <select
                value={settings.provider}
                onChange={(e) => handleField("provider", e.target.value as ByokProvider)}
                className="mt-0.5 w-full rounded border border-stone-300 px-2 py-1 text-xs"
              >
                {PROVIDERS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="text-[10px] font-medium text-stone-500">Model ID (arbitrary custom allowed)</span>
              <input
                type="text"
                value={settings.modelId}
                onChange={(e) => handleField("modelId", e.target.value)}
                placeholder="e.g. deepseek-reasoner / qwen-max"
                className="mt-0.5 w-full rounded border border-stone-300 px-2 py-1 text-xs"
              />
            </label>

            <label className="block">
              <span className="text-[10px] font-medium text-stone-500">Base URL (optional / custom proxy)</span>
              <input
                type="url"
                value={settings.baseUrl}
                onChange={(e) => handleField("baseUrl", e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="mt-0.5 w-full rounded border border-stone-300 px-2 py-1 text-xs"
              />
            </label>

            <label className="block">
              <span className="text-[10px] font-medium text-stone-500">API Key ({settings.storageMode}Storage)</span>
              <input
                type="password"
                value={settings.apiKey}
                onChange={(e) => handleField("apiKey", e.target.value)}
                placeholder="sk-..."
                autoComplete="off"
                className="mt-0.5 w-full rounded border border-stone-300 px-2 py-1 text-xs"
              />
            </label>

            <label className="block">
              <span className="text-[10px] font-medium text-stone-500">Report Designer Model Override (optional)</span>
              <input
                type="text"
                value={settings.reportModelId}
                onChange={(e) => handleField("reportModelId", e.target.value)}
                placeholder="e.g. claude-sonnet-4-5-20250929"
                className="mt-0.5 w-full rounded border border-stone-300 px-2 py-1 text-xs"
              />
            </label>

            {health?.authRequired && (
              <label className="block">
                <span className="text-[10px] font-medium text-stone-500">Server Access Token</span>
                <input
                  type="password"
                  value={settings.accessToken}
                  onChange={(e) => handleField("accessToken", e.target.value)}
                  placeholder="SHEETLENS_ACCESS_TOKEN"
                  className="mt-0.5 w-full rounded border border-stone-300 px-2 py-1 text-xs"
                />
              </label>
            )}

            <div className="flex items-center justify-between gap-1.5 pt-1">
              <button
                type="button"
                onClick={handleTest}
                className="flex-1 rounded bg-stone-900 px-2 py-1 text-[11px] font-medium text-white hover:bg-stone-700"
              >
                Test Connection
              </button>
              <button
                type="button"
                onClick={handleClearKey}
                className="rounded border border-stone-300 px-2 py-1 text-[11px] text-stone-600 hover:bg-stone-100"
              >
                Clear Key
              </button>
            </div>

            {testState.msg && (
              <p
                className={`text-[11px] ${
                  testState.status === "ok"
                    ? "text-emerald-700"
                    : testState.status === "err"
                      ? "text-rose-700"
                      : "text-stone-500"
                }`}
              >
                {testState.msg}
              </p>
            )}
          </div>
        )}

        {health && (
          <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
            <span
              className={`rounded px-1.5 py-0.5 ${
                health.libreoffice.available
                  ? "bg-emerald-100 text-emerald-800"
                  : "bg-amber-100 text-amber-800"
              }`}
            >
              LO: {health.libreoffice.tier}
            </span>
            <span className="rounded bg-stone-200 px-1.5 py-0.5 text-stone-700">
              CJK: {health.cjkFonts.available ? "OK" : "Fallback"}
            </span>
          </div>
        )}
      </div>
    </aside>
  );
}
