import React, { useState } from "react";
import type {
  ByokSettings,
  HealthResponse,
  RecipeSchemaDriftView,
  ReferenceStyleSummary,
  SessionSummary,
  TableRecipeView,
  WorkbookEntry,
} from "../lib/api";
import { t, type UiLocale } from "../lib/i18n";

interface ThreadSidebarProps {
  sessions: SessionSummary[];
  activeSessionId: string | null;
  workbooks: WorkbookEntry[];
  referenceStyle: ReferenceStyleSummary | null;
  activeRecipe: TableRecipeView | null;
  recipeDrift: RecipeSchemaDriftView | null;
  health: HealthResponse | null;
  settings: ByokSettings;
  uploading: boolean;
  onSelectSession: (id: string) => void;
  onCreateSession: () => void;
  onUploadFiles: (files: FileList | File[]) => void;
  onUploadReferenceStyle: (payload: {
    kind: "html" | "text" | "screenshot_description";
    content: string;
    label?: string;
  }) => Promise<void>;
  onExportRecipe: (name?: string) => Promise<{ filename: string; recipe: TableRecipeView }>;
  onApplyRecipe: (rawRecipe: string) => Promise<{ recipe: TableRecipeView; drift: RecipeSchemaDriftView }>;
  onOpenSettings: () => void;
}

function formatFriendlySessionTitle(s: SessionSummary, locale: UiLocale): string {
  const raw = (s.title || "").trim();
  const isGeneric = !raw || raw === "New Workbook Session" || raw === "新表格分析";
  if (!isGeneric) return raw;
  if (s.workbookName && s.workbookName.trim()) return s.workbookName.trim();
  return locale === "zh" ? "新表格分析" : "Untitled analysis";
}

export function ThreadSidebar({
  sessions,
  activeSessionId,
  workbooks,
  referenceStyle,
  activeRecipe,
  recipeDrift,
  settings,
  uploading,
  onSelectSession,
  onCreateSession,
  onUploadFiles,
  onUploadReferenceStyle,
  onExportRecipe,
  onApplyRecipe,
  onOpenSettings,
}: ThreadSidebarProps) {
  const [dragOver, setDragOver] = useState(false);
  const [showRefDrawer, setShowRefDrawer] = useState(false);
  const [refText, setRefText] = useState("");
  const [savingRef, setSavingRef] = useState(false);
  const [showRecipeDrawer, setShowRecipeDrawer] = useState(false);
  const [recipePasteText, setRecipePasteText] = useState("");
  const [recipeBusy, setRecipeBusy] = useState(false);
  const [recipeError, setRecipeError] = useState<string | null>(null);
  const [recipeNotice, setRecipeNotice] = useState<string | null>(null);
  const locale: UiLocale = settings.locale;

  const hasApiKey = Boolean(settings.apiKey.trim()) || settings.provider === "custom";
  const hasAdvancedActive = Boolean(referenceStyle || activeRecipe);

  const handleSaveRecipe = async () => {
    setRecipeBusy(true);
    setRecipeError(null);
    setRecipeNotice(null);
    try {
      const { filename, recipe } = await onExportRecipe();
      const blob = new Blob([JSON.stringify(recipe, null, 2) + "\n"], {
        type: "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
      setRecipeNotice(locale === "zh" ? `已导出 ${filename}` : `Exported ${filename}`);
    } catch (err) {
      console.warn("[SheetLens UI] Failed to export Table Recipe:", err);
      setRecipeError(err instanceof Error ? err.message : String(err));
    } finally {
      setRecipeBusy(false);
    }
  };

  const handleApplyRecipeRaw = async (raw: string) => {
    if (!raw.trim()) return;
    setRecipeBusy(true);
    setRecipeError(null);
    setRecipeNotice(null);
    try {
      const res = await onApplyRecipe(raw.trim());
      setRecipePasteText("");
      setShowRecipeDrawer(false);
      setRecipeNotice(
        locale === "zh"
          ? `已套用模板「${res.recipe.name}」`
          : `Applied recipe "${res.recipe.name}"`,
      );
    } catch (err) {
      console.warn("[SheetLens UI] Failed to apply Table Recipe:", err);
      setRecipeError(err instanceof Error ? err.message : String(err));
    } finally {
      setRecipeBusy(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onUploadFiles(Array.from(e.dataTransfer.files));
    }
  };

  const handleRefFileChange = async (file: File) => {
    setSavingRef(true);
    try {
      const content = await file.text();
      const kind =
        file.name.toLowerCase().endsWith(".html") || file.name.toLowerCase().endsWith(".htm")
          ? "html"
          : "text";
      await onUploadReferenceStyle({ kind, content, label: file.name });
      setShowRefDrawer(false);
    } catch (err) {
      console.warn("[SheetLens UI] Failed to upload reference style:", err);
    } finally {
      setSavingRef(false);
    }
  };

  const handleRefTextSubmit = async () => {
    if (!refText.trim()) return;
    setSavingRef(true);
    try {
      const isHtml = /<html|<style|<div|<head/i.test(refText);
      await onUploadReferenceStyle({
        kind: isHtml ? "html" : "text",
        content: refText.trim(),
        label: isHtml ? "pasted-style.html" : "style-notes.txt",
      });
      setRefText("");
      setShowRefDrawer(false);
    } catch (err) {
      console.warn("[SheetLens UI] Failed to distill pasted reference style:", err);
    } finally {
      setSavingRef(false);
    }
  };

  return (
    <aside className="flex h-full w-64 shrink-0 flex-col border-r border-stone-200/80 bg-[#f5f5f4]">
      {/* Brand + New Chat */}
      <div className="flex items-center justify-between px-3.5 py-3">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-stone-900 text-xs font-bold text-white">
            S
          </div>
          <div>
            <h1 className="text-sm font-semibold tracking-tight text-stone-900">SheetLens</h1>
            <p className="text-[10px] text-stone-500">
              {locale === "zh" ? "AI 表格助手" : "AI Spreadsheet Assistant"}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onCreateSession}
          className="rounded-lg bg-stone-900 px-2.5 py-1.5 text-xs font-medium text-white shadow-2xs transition hover:bg-stone-700"
        >
          {locale === "zh" ? "+ 新对话" : "+ New"}
        </button>
      </div>

      {/* Multi-file Drag-and-Drop Workbook Section */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        className={`mx-2.5 mb-2 rounded-xl border p-2.5 transition ${
          dragOver
            ? "border-stone-900 bg-amber-50/80"
            : "border-stone-200/80 bg-white/90"
        }`}
      >
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[11px] font-semibold text-stone-600">
            {locale === "zh" ? "当前表格" : "Tables"} ({workbooks.length})
          </span>
          <label className="cursor-pointer rounded-md bg-stone-100 px-2 py-0.5 text-[11px] font-medium text-stone-700 transition hover:bg-stone-200">
            {uploading ? t(locale, "nav.uploading") : t(locale, "nav.upload")}
            <input
              type="file"
              multiple
              accept=".xlsx,.xlsm,.csv"
              disabled={uploading}
              className="hidden"
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  const picked = Array.from(e.target.files);
                  e.target.value = "";
                  onUploadFiles(picked);
                }
              }}
            />
          </label>
        </div>

        {workbooks.length === 0 ? (
          <p className="rounded-lg border border-dashed border-stone-200 px-2 py-2 text-center text-[11px] text-stone-400">
            {locale === "zh" ? "支持拖入 .xlsx / .csv 表格" : "Drop .xlsx / .csv here"}
          </p>
        ) : (
          <ul className="max-h-36 space-y-1.5 overflow-y-auto">
            {workbooks.map((wb) => (
              <li
                key={wb.workbook_id}
                className="flex items-center justify-between rounded-lg bg-stone-50 px-2.5 py-1.5 text-xs ring-1 ring-stone-200/60"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-stone-800">{wb.filename}</div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-stone-500">
                    <span className="rounded bg-stone-200/80 px-1 font-mono text-[9px] text-stone-700">
                      {wb.workbook_id}
                    </span>
                    <span>
                      {locale === "zh"
                        ? `${wb.sheet_names?.length ?? 0} 个工作表`
                        : `${wb.sheet_names?.length ?? 0} sheet(s)`}
                    </span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Sessions History List */}
      <div className="flex-1 overflow-y-auto px-2.5 py-1">
        <div className="mb-1.5 px-1.5 text-[11px] font-medium text-stone-400">
          {locale === "zh" ? "历史对话" : "Recent Chats"}
        </div>
        {sessions.length === 0 ? (
          <p className="px-1.5 py-2 text-[11px] text-stone-400">
            {locale === "zh" ? "暂无历史记录" : "No chats yet"}
          </p>
        ) : (
          <ul className="space-y-1">
            {sessions.map((s) => {
              const active = s.sessionId === activeSessionId;
              const title = formatFriendlySessionTitle(s, locale);
              return (
                <li key={s.sessionId}>
                  <button
                    type="button"
                    onClick={() => onSelectSession(s.sessionId)}
                    className={`w-full rounded-xl px-2.5 py-2 text-left text-xs transition ${
                      active
                        ? "bg-white font-medium text-stone-900 shadow-2xs ring-1 ring-stone-200"
                        : "text-stone-600 hover:bg-stone-200/50 hover:text-stone-900"
                    }`}
                  >
                    <div className="truncate">{title}</div>
                    <div className="mt-0.5 text-[10px] text-stone-400">
                      {s.turnCount > 0
                        ? locale === "zh"
                          ? `${s.turnCount} 步记录`
                          : `${s.turnCount} step(s)`
                        : locale === "zh"
                          ? "新会话"
                          : "New"}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Collapsible Advanced Tools (Reference Style & Periodic Recipe) */}
      <details
        open={hasAdvancedActive || undefined}
        className="mx-2.5 mb-2 rounded-xl border border-stone-200/80 bg-white/80 text-xs"
      >
        <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2 text-[11px] font-medium text-stone-600 select-none hover:text-stone-900">
          <span className="flex items-center gap-1.5">
            <span>{locale === "zh" ? "高级工具 · 模板与风格" : "Templates & Style"}</span>
            {hasAdvancedActive && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
          </span>
          <span className="text-stone-400">▾</span>
        </summary>

        <div className="space-y-3 border-t border-stone-100 p-2.5">
          {/* Reference Style */}
          <div>
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-stone-600">
                {t(locale, "nav.referenceStyle")}
              </span>
              <button
                type="button"
                onClick={() => setShowRefDrawer((v) => !v)}
                className="rounded border border-stone-200 px-1.5 py-0.5 text-[10px] text-stone-600 hover:bg-stone-100"
              >
                {showRefDrawer ? "×" : locale === "zh" ? "设置" : "Set"}
              </button>
            </div>

            {referenceStyle && (
              <div className="mt-1.5 rounded-lg bg-stone-50 p-1.5 text-[10px]">
                <div className="flex items-center justify-between font-medium text-stone-700">
                  <span className="truncate">{referenceStyle.label || referenceStyle.source_kind}</span>
                  <div className="flex items-center gap-0.5">
                    {[
                      referenceStyle.palette.background,
                      referenceStyle.palette.primary_ink,
                      referenceStyle.palette.accent,
                      referenceStyle.palette.alert,
                    ].map((hex, i) => (
                      <span
                        key={i}
                        title={hex}
                        className="h-2.5 w-2.5 rounded-xs border border-stone-300"
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                  </div>
                </div>
              </div>
            )}

            {showRefDrawer && (
              <div className="mt-1.5 space-y-1.5 rounded-lg bg-stone-50 p-2 text-[11px]">
                <label className="block cursor-pointer rounded border border-dashed border-stone-300 bg-white px-2 py-1 text-center text-[10px] text-stone-600 hover:bg-stone-100">
                  {savingRef ? "提取中..." : locale === "zh" ? "选择参考文件 (.html/.txt)" : "Choose .html/.txt"}
                  <input
                    type="file"
                    accept=".html,.htm,.txt,.md"
                    disabled={savingRef}
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleRefFileChange(f);
                      e.target.value = "";
                    }}
                  />
                </label>
                <textarea
                  rows={2}
                  value={refText}
                  onChange={(e) => setRefText(e.target.value)}
                  placeholder={locale === "zh" ? "或粘贴参考 HTML / 风格描述..." : "Paste style notes..."}
                  className="w-full rounded border border-stone-300 bg-white p-1.5 text-[11px]"
                />
                <button
                  type="button"
                  disabled={savingRef || !refText.trim()}
                  onClick={() => void handleRefTextSubmit()}
                  className="w-full rounded bg-stone-900 py-1 text-[10px] font-medium text-white hover:bg-stone-700 disabled:opacity-40"
                >
                  {locale === "zh" ? "保存报告风格" : "Save Style"}
                </button>
              </div>
            )}
          </div>

          {/* Periodic Table Recipe */}
          <div className="border-t border-stone-100 pt-2.5">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] font-medium text-stone-600">
                {locale === "zh" ? "复用分析模板" : "Reusable Recipe"}
              </span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={recipeBusy || !activeSessionId}
                  onClick={() => void handleSaveRecipe()}
                  className="rounded border border-stone-200 px-1.5 py-0.5 text-[10px] text-stone-600 hover:bg-stone-100 disabled:opacity-40"
                  title={t(locale, "nav.saveRecipe")}
                >
                  {locale === "zh" ? "保存" : "Save"}
                </button>
                <button
                  type="button"
                  disabled={recipeBusy}
                  onClick={() => {
                    setShowRecipeDrawer((v) => !v);
                    setRecipeError(null);
                  }}
                  className="rounded bg-stone-900 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-stone-700 disabled:opacity-40"
                >
                  {showRecipeDrawer ? "×" : locale === "zh" ? "套用" : "Apply"}
                </button>
              </div>
            </div>

            {recipeNotice && (
              <div className="mt-1.5 rounded bg-emerald-50 px-2 py-1 text-[10px] text-emerald-800">
                {recipeNotice}
              </div>
            )}
            {recipeError && (
              <div className="mt-1.5 rounded bg-rose-50 px-2 py-1 text-[10px] text-rose-800">
                {recipeError}
              </div>
            )}

            {activeRecipe && (
              <div className="mt-1.5 rounded-lg bg-stone-50 p-2 text-[10px]">
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate font-semibold text-stone-800">📋 {activeRecipe.name}</span>
                  {recipeDrift && (
                    <span
                      className={`shrink-0 rounded px-1 py-0.5 text-[9px] font-semibold ${
                        recipeDrift.severity === "breaking"
                          ? "bg-rose-200 text-rose-900"
                          : recipeDrift.severity === "warn"
                            ? "bg-amber-200 text-amber-900"
                            : "bg-emerald-100 text-emerald-800"
                      }`}
                    >
                      {recipeDrift.severity === "none"
                        ? locale === "zh"
                          ? "匹配"
                          : "OK"
                        : recipeDrift.severity}
                    </span>
                  )}
                </div>
                {recipeDrift && recipeDrift.has_drift && (
                  <div className="mt-1 text-amber-800">
                    {recipeDrift.severity === "breaking"
                      ? t(locale, "nav.recipeDriftBreaking")
                      : t(locale, "nav.recipeDriftWarn")}
                  </div>
                )}
              </div>
            )}

            {showRecipeDrawer && (
              <div className="mt-1.5 space-y-1.5 rounded-lg bg-stone-50 p-2 text-[11px]">
                <label className="block cursor-pointer rounded border border-dashed border-stone-300 bg-white px-2 py-1 text-center text-[10px] text-stone-600 hover:bg-stone-100">
                  {recipeBusy
                    ? locale === "zh"
                      ? "检测中..."
                      : "Checking..."
                    : locale === "zh"
                      ? "上传 recipe.json"
                      : "Choose recipe.json"}
                  <input
                    type="file"
                    accept=".json,application/json"
                    disabled={recipeBusy}
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) {
                        void f.text().then((txt) => handleApplyRecipeRaw(txt));
                      }
                      e.target.value = "";
                    }}
                  />
                </label>
                <textarea
                  rows={2}
                  value={recipePasteText}
                  onChange={(e) => setRecipePasteText(e.target.value)}
                  placeholder={locale === "zh" ? "或粘贴模板 JSON..." : "Or paste recipe JSON..."}
                  className="w-full rounded border border-stone-300 bg-white p-1.5 font-mono text-[10px]"
                />
                <button
                  type="button"
                  disabled={recipeBusy || !recipePasteText.trim()}
                  onClick={() => void handleApplyRecipeRaw(recipePasteText)}
                  className="w-full rounded bg-stone-900 py-1 text-[10px] font-medium text-white hover:bg-stone-700 disabled:opacity-40"
                >
                  {t(locale, "nav.applyRecipe")}
                </button>
              </div>
            )}
          </div>
        </div>
      </details>

      {/* Clean Minimalist Model & Settings Footer */}
      <div className="border-t border-stone-200/80 p-2.5">
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex w-full items-center justify-between rounded-xl bg-white px-3 py-2 text-xs font-medium text-stone-700 shadow-2xs ring-1 ring-stone-200/80 transition hover:bg-stone-50 hover:text-stone-900"
        >
          <span className="flex min-w-0 items-center gap-2">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                hasApiKey ? "bg-emerald-500" : "bg-amber-400"
              }`}
            />
            <span className="truncate">
              {hasApiKey
                ? settings.modelId || settings.provider
                : locale === "zh"
                  ? "配置 AI 模型"
                  : "Configure Model"}
            </span>
          </span>
          <span className="shrink-0 text-stone-400">⚙</span>
        </button>
      </div>
    </aside>
  );
}
