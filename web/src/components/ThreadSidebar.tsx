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

export function ThreadSidebar({
  sessions,
  activeSessionId,
  workbooks,
  referenceStyle,
  activeRecipe,
  recipeDrift,
  health,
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
      console.warn("[SheetLens UI] Failed to export Table Recipe:", err);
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
    <aside className="flex h-full w-68 shrink-0 flex-col border-r border-stone-200 bg-white">
      <div className="flex items-center justify-between border-b border-stone-200 px-3.5 py-3">
        <div>
          <h1 className="text-sm font-semibold tracking-tight text-stone-900">
            {t(locale, "app.title")}
          </h1>
          <p className="text-[11px] text-stone-500">{t(locale, "app.subtitle")}</p>
        </div>
        <button
          type="button"
          onClick={onCreateSession}
          className="rounded-md bg-stone-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-stone-700"
        >
          {t(locale, "nav.newSession")}
        </button>
      </div>

      {/* Multi-file Drag-and-Drop Workbook Workspace */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        className={`border-b border-stone-200 p-3 transition ${
          dragOver ? "bg-amber-50/70" : ""
        }`}
      >
        <div className="mb-2 flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-stone-500">
            {t(locale, "nav.workspace")} ({workbooks.length})
          </span>
          <label className="cursor-pointer rounded border border-stone-300 px-2 py-0.5 text-[11px] font-medium text-stone-700 hover:bg-stone-100">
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
          <p className="rounded border border-dashed border-stone-300 px-2.5 py-2.5 text-center text-[11px] text-stone-400">
            {t(locale, "nav.dropHint")}
          </p>
        ) : (
          <ul className="max-h-36 space-y-1.5 overflow-y-auto">
            {workbooks.map((wb) => (
              <li
                key={wb.workbook_id}
                className="flex items-center justify-between rounded-md bg-stone-50 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-stone-800">{wb.filename}</div>
                  <div className="text-[10px] text-stone-500">
                    <span className="font-mono font-semibold text-stone-700">{wb.workbook_id}</span> ·{" "}
                    {wb.sheet_names?.length ?? 0} sheets
                    {wb.fast_path ? " · fast-path" : ""}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Reference Style 5-Token Distiller */}
      <div className="border-b border-stone-200 p-3">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-stone-500">
            {t(locale, "nav.referenceStyle")}
          </span>
          <button
            type="button"
            onClick={() => setShowRefDrawer((v) => !v)}
            className="rounded border border-stone-300 px-2 py-0.5 text-[10px] font-medium text-stone-700 hover:bg-stone-100"
          >
            {showRefDrawer ? "×" : t(locale, "nav.uploadStyle")}
          </button>
        </div>

        {referenceStyle && (
          <div className="mt-2 rounded-md border border-stone-200 bg-stone-50 p-2 text-[10px]">
            <div className="flex items-center justify-between font-medium text-stone-800">
              <span className="truncate">{referenceStyle.label || referenceStyle.source_kind}</span>
              <div className="flex items-center gap-1">
                {[
                  referenceStyle.palette.background,
                  referenceStyle.palette.primary_ink,
                  referenceStyle.palette.accent,
                  referenceStyle.palette.alert,
                ].map((hex, i) => (
                  <span
                    key={i}
                    title={hex}
                    className="h-3 w-3 rounded-xs border border-stone-300"
                    style={{ backgroundColor: hex }}
                  />
                ))}
              </div>
            </div>
            <div className="mt-1 truncate text-stone-500">
              {referenceStyle.layout_rhythm.structure} · {referenceStyle.tone.voice}
            </div>
          </div>
        )}

        {showRefDrawer && (
          <div className="mt-2 space-y-2 rounded-md border border-stone-200 bg-stone-50 p-2 text-[11px]">
            <label className="block cursor-pointer rounded border border-dashed border-stone-300 bg-white px-2 py-1.5 text-center text-[10px] text-stone-600 hover:bg-stone-100">
              {savingRef ? "Distilling..." : "Choose .html / .txt reference"}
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
              placeholder={
                locale === "zh"
                  ? "或粘贴参考 HTML / 风格描述..."
                  : "Or paste reference HTML / style notes..."
              }
              className="w-full rounded border border-stone-300 bg-white p-1.5 text-[11px]"
            />
            <button
              type="button"
              disabled={savingRef || !refText.trim()}
              onClick={() => void handleRefTextSubmit()}
              className="w-full rounded bg-stone-900 py-1 text-[11px] font-medium text-white hover:bg-stone-700 disabled:opacity-40"
            >
              {locale === "zh" ? "提取 5-Token 视觉风格" : "Distill 5-Token Style"}
            </button>
          </div>
        )}
      </div>

      {/* Periodic Table Recipe (Save / Apply + Upfront Schema-Drift Inspection) */}
      <div className="border-b border-stone-200 p-3">
        <div className="flex items-center justify-between gap-1">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-stone-500">
            {t(locale, "nav.recipeTitle")}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={recipeBusy || !activeSessionId}
              onClick={() => void handleSaveRecipe()}
              className="rounded border border-stone-300 px-1.5 py-0.5 text-[10px] font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-40"
              title={t(locale, "nav.saveRecipe")}
            >
              {locale === "zh" ? "保存模板" : "Save"}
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
              {showRecipeDrawer ? "×" : locale === "zh" ? "套用模板" : "Apply"}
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
          <div className="mt-2 rounded-md border border-stone-200 bg-stone-50 p-2 text-[10px]">
            <div className="flex items-center justify-between gap-1">
              <span className="truncate font-semibold text-stone-800">
                📋 {activeRecipe.name}
              </span>
              {recipeDrift && (
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase ${
                    recipeDrift.severity === "breaking"
                      ? "bg-rose-200 text-rose-900"
                      : recipeDrift.severity === "warn"
                        ? "bg-amber-200 text-amber-900"
                        : "bg-emerald-100 text-emerald-800"
                  }`}
                >
                  {recipeDrift.severity}
                </span>
              )}
            </div>

            {recipeDrift && (
              <div className="mt-1.5 space-y-1">
                <div
                  className={`text-[10px] font-medium ${
                    recipeDrift.severity === "breaking"
                      ? "text-rose-800"
                      : recipeDrift.severity === "warn"
                        ? "text-amber-800"
                        : "text-emerald-700"
                  }`}
                >
                  {recipeDrift.severity === "breaking"
                    ? t(locale, "nav.recipeDriftBreaking")
                    : recipeDrift.severity === "warn"
                      ? t(locale, "nav.recipeDriftWarn")
                      : t(locale, "nav.recipeNoDrift")}
                </div>
                {recipeDrift.has_drift && (
                  <ul className="max-h-24 space-y-0.5 overflow-y-auto rounded bg-white p-1.5 text-[10px] text-stone-700 ring-1 ring-stone-200">
                    {recipeDrift.missing_sheets.map((m, i) => (
                      <li key={`ms-${i}`} className="text-rose-700">
                        • [Missing Sheet] {m.workbook_id}!{m.sheet}
                      </li>
                    ))}
                    {recipeDrift.removed_columns.map((c, i) => (
                      <li key={`rc-${i}`} className="text-rose-700">
                        • [Removed] {c.sheet}.{c.column}
                      </li>
                    ))}
                    {recipeDrift.suspected_renamed_columns.map((r, i) => (
                      <li key={`rn-${i}`} className="text-amber-800">
                        • [Renamed?] {r.sheet}: {r.from} → {r.to}
                      </li>
                    ))}
                    {recipeDrift.added_columns.map((c, i) => (
                      <li key={`ac-${i}`} className="text-sky-800">
                        • [Added] {c.sheet}.{c.column}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        {showRecipeDrawer && (
          <div className="mt-2 space-y-2 rounded-md border border-stone-200 bg-stone-50 p-2 text-[11px]">
            <label className="block cursor-pointer rounded border border-dashed border-stone-300 bg-white px-2 py-1.5 text-center text-[10px] text-stone-600 hover:bg-stone-100">
              {recipeBusy
                ? locale === "zh"
                  ? "正在检测结构漂移..."
                  : "Checking schema drift..."
                : locale === "zh"
                  ? "上传 recipe.json 模板文件"
                  : "Choose recipe.json file"}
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
              placeholder={
                locale === "zh"
                  ? "或粘贴 recipe.json 内容..."
                  : "Or paste recipe.json content..."
              }
              className="w-full rounded border border-stone-300 bg-white p-1.5 font-mono text-[10px]"
            />
            <button
              type="button"
              disabled={recipeBusy || !recipePasteText.trim()}
              onClick={() => void handleApplyRecipeRaw(recipePasteText)}
              className="w-full rounded bg-stone-900 py-1 text-[11px] font-medium text-white hover:bg-stone-700 disabled:opacity-40"
            >
              {t(locale, "nav.applyRecipe")}
            </button>
          </div>
        )}
      </div>

      {/* Sessions List */}
      <div className="flex-1 overflow-y-auto p-3">
        <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-stone-500">
          {t(locale, "nav.sessions")}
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

      {/* Settings Trigger & Runtime Health Footer */}
      <div className="border-t border-stone-200 bg-stone-50 p-3">
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex w-full items-center justify-between rounded-md border border-stone-300 bg-white px-2.5 py-2 text-xs font-medium text-stone-800 hover:bg-stone-100"
        >
          <span>⚙ {t(locale, "nav.settings")}</span>
          <span className="max-w-[95px] truncate rounded bg-stone-100 px-1.5 py-0.5 font-mono text-[10px] text-stone-600">
            {settings.modelId || settings.provider}
          </span>
        </button>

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
            <span className="rounded bg-stone-200 px-1.5 py-0.5 text-stone-700">
              Key: {settings.storageMode}
            </span>
          </div>
        )}
      </div>
    </aside>
  );
}
