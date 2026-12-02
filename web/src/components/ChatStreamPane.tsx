import React, { useMemo, useRef, useState } from "react";
import type { ByokSettings, PendingClarification, WorkbookEntry } from "../lib/api";
import { t, toggleLocale, type UiLocale } from "../lib/i18n";
import { getPresetById } from "../lib/settings-store";
import {
  PLAYBOOK_SCENARIOS,
  applyPlaybookScenarioScaffold,
  buildAtMentionCandidates,
  buildPromptWithSelections,
  detectActiveAtMention,
  insertAtMentionToken,
  type GridSelectionChip,
} from "../lib/workbench-state";

export interface ChatTimelineItem {
  id: string;
  role: "user" | "assistant" | "tool" | "thinking" | "error";
  text: string;
  meta?: string;
}

interface ChatStreamPaneProps {
  messages: ChatTimelineItem[];
  pendingClarification: PendingClarification | null;
  streaming: boolean;
  uploading: boolean;
  workbooks: WorkbookEntry[];
  settings: ByokSettings;
  reasoningEffort: string;
  verifyPolicy: string;
  selectionChips: GridSelectionChip[];
  activePlaybooks: string[];
  onTogglePlaybook: (id: string) => void;
  onRemoveSelectionChip: (id: string) => void;
  onClearSelectionChips: () => void;
  onUploadFiles: (files: FileList | File[]) => void;
  onUploadReferenceStyle: (payload: {
    kind: "html" | "text" | "screenshot_description";
    content: string;
    label?: string;
  }) => Promise<void>;
  onChangeReasoningEffort: (v: string) => void;
  onChangeVerifyPolicy: (v: string) => void;
  onQuickSwitchModel: (modelId: string) => void;
  onToggleLocale: (next: UiLocale) => void;
  onOpenSettings: () => void;
  onJumpQuery: (queryId: string) => void;
  onSendMessage: (prompt: string) => void;
  onResolveClarification: (optionId: string, note: string) => void;
  onAbort: () => void;
}

function renderMessageWithQueryBadges(
  text: string,
  onJumpQuery: (qid: string) => void,
): React.ReactNode {
  const parts = text.split(/(\[q_\d+\])/g);
  return parts.map((part, idx) => {
    const m = part.match(/^\[(q_\d+)\]$/);
    if (m) {
      const qid = m[1];
      return (
        <button
          key={idx}
          type="button"
          onClick={() => onJumpQuery(qid)}
          className="mx-0.5 inline-flex items-center rounded bg-emerald-100 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-800 hover:bg-emerald-200"
          title={`Jump to Source Grid provenance for ${qid}`}
        >
          [{qid}]
        </button>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

export function ChatStreamPane({
  messages,
  pendingClarification,
  streaming,
  uploading,
  workbooks,
  settings,
  reasoningEffort,
  verifyPolicy,
  selectionChips,
  activePlaybooks,
  onTogglePlaybook,
  onRemoveSelectionChip,
  onClearSelectionChips,
  onUploadFiles,
  onUploadReferenceStyle,
  onChangeReasoningEffort,
  onChangeVerifyPolicy,
  onQuickSwitchModel,
  onToggleLocale,
  onOpenSettings,
  onJumpQuery,
  onSendMessage,
  onResolveClarification,
  onAbort,
}: ChatStreamPaneProps) {
  const [input, setInput] = useState("");
  const [cursorPos, setCursorPos] = useState(0);
  const [atPickerForced, setAtPickerForced] = useState(false);
  const [atSelectedIndex, setAtSelectedIndex] = useState(0);
  const [quickInsertOpen, setQuickInsertOpen] = useState(false);
  const [refStyleMode, setRefStyleMode] = useState<"text" | "html" | "screenshot_description">("text");
  const [refStyleText, setRefStyleText] = useState("");
  const [refStyleBusy, setRefStyleBusy] = useState(false);
  const [selectedOption, setSelectedOption] = useState("");
  const [clarifyNote, setClarifyNote] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  const locale: UiLocale = settings.locale;
  const preset = getPresetById(settings.provider);

  const activeAt = useMemo(() => detectActiveAtMention(input, cursorPos), [input, cursorPos]);
  const atPickerOpen = (Boolean(activeAt) || atPickerForced) && workbooks.length > 0;
  const atCandidates = useMemo(
    () => buildAtMentionCandidates(workbooks, activeAt ? activeAt.query : ""),
    [workbooks, activeAt],
  );
  const clampedAtIndex = atCandidates.length > 0 ? Math.min(atSelectedIndex, atCandidates.length - 1) : 0;

  const modelChoices = useMemo(() => {
    const list = new Set<string>(preset.suggestedModels);
    if (settings.modelId.trim()) {
      list.add(settings.modelId.trim());
    }
    return [...list];
  }, [preset.suggestedModels, settings.modelId]);

  const handleInsertAtCandidate = (token: string) => {
    const pos = inputRef.current?.selectionStart ?? cursorPos;
    const { nextText, nextCursor } = insertAtMentionToken(input, pos, token);
    setInput(nextText);
    setCursorPos(nextCursor);
    setAtPickerForced(false);
    setAtSelectedIndex(0);
    requestAnimationFrame(() => {
      if (inputRef.current) {
        inputRef.current.focus();
        inputRef.current.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const handleQuickRefFile = async (file: File) => {
    setRefStyleBusy(true);
    try {
      const content = await file.text();
      const lower = file.name.toLowerCase();
      const kind = lower.endsWith(".html") || lower.endsWith(".htm") ? "html" : "text";
      await onUploadReferenceStyle({ kind, content, label: file.name });
      setQuickInsertOpen(false);
    } catch (err) {
      console.warn("[SheetLens UI] Failed to upload reference style from composer:", err);
    } finally {
      setRefStyleBusy(false);
    }
  };

  const handleQuickRefSubmit = async () => {
    if (!refStyleText.trim()) return;
    setRefStyleBusy(true);
    try {
      const kind =
        refStyleMode === "text" && /<html|<style|<div|<head/i.test(refStyleText)
          ? "html"
          : refStyleMode;
      await onUploadReferenceStyle({
        kind,
        content: refStyleText.trim(),
        label:
          kind === "html"
            ? "composer-ref.html"
            : kind === "screenshot_description"
              ? "screenshot-style.txt"
              : "style-notes.txt",
      });
      setRefStyleText("");
      setQuickInsertOpen(false);
    } catch (err) {
      console.warn("[SheetLens UI] Failed to submit reference style from composer:", err);
    } finally {
      setRefStyleBusy(false);
    }
  };

  const handlePlaybookChipClick = (scenarioId: string) => {
    const willActivate = !activePlaybooks.includes(scenarioId);
    onTogglePlaybook(scenarioId);
    if (willActivate) {
      setInput((prev) => applyPlaybookScenarioScaffold(prev, scenarioId, locale));
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (streaming) return;
    const finalPrompt = buildPromptWithSelections(input, selectionChips);
    if (!finalPrompt) return;
    setInput("");
    setCursorPos(0);
    setAtPickerForced(false);
    onClearSelectionChips();
    onSendMessage(finalPrompt);
  };

  const handleClarifySubmit = () => {
    if (!pendingClarification) return;
    const chosen = selectedOption || pendingClarification.default_option_id;
    onResolveClarification(chosen, clarifyNote.trim());
    setSelectedOption("");
    setClarifyNote("");
  };

  return (
    <main className="flex h-full min-w-[320px] flex-1 flex-col bg-stone-50">
      <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
        {messages.length === 0 ? (
          <div className="mx-auto mt-12 max-w-lg rounded-xl border border-stone-200 bg-white p-6 text-center shadow-xs">
            <h2 className="text-base font-semibold text-stone-900">
              {t(locale, "app.subtitle")}
            </h2>
            <p className="mt-2 text-xs leading-relaxed text-stone-500">
              {locale === "zh"
                ? "在左侧上传一张或多张 .xlsx / .csv 表格，在右侧源表网格直接点击/框选提问，或选择一个场景 Playbook 启动审计、对账、公式建表与高管报告。"
                : "Upload one or more .xlsx / .csv workbooks on the left, click or drag ranges in the Source Grid on the right, or pick a Domain Playbook below."}
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            if (msg.role === "user") {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-xl whitespace-pre-wrap rounded-xl bg-stone-900 px-3.5 py-2.5 text-sm text-white">
                    {msg.text}
                  </div>
                </div>
              );
            }
            if (msg.role === "tool") {
              return (
                <div
                  key={msg.id}
                  className="rounded-lg border border-stone-200 bg-white px-3 py-1.5 text-xs text-stone-600"
                >
                  <span className="font-mono font-semibold text-stone-800">{msg.meta || "tool"}</span>{" "}
                  <span>{msg.text}</span>
                </div>
              );
            }
            if (msg.role === "thinking") {
              return (
                <details
                  key={msg.id}
                  className="rounded-lg border border-stone-200 bg-stone-100/70 px-3 py-1.5 text-xs text-stone-600"
                >
                  <summary className="cursor-pointer font-medium text-stone-700">
                    {locale === "zh" ? "推理过程" : "Reasoning trace"}
                  </summary>
                  <pre className="mt-1 whitespace-pre-wrap font-sans text-xs text-stone-600">
                    {msg.text}
                  </pre>
                </details>
              );
            }
            if (msg.role === "error") {
              return (
                <div
                  key={msg.id}
                  className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800"
                >
                  {msg.text}
                </div>
              );
            }
            return (
              <div
                key={msg.id}
                className="rounded-xl border border-stone-200 bg-white px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap text-stone-900 shadow-2xs"
              >
                {renderMessageWithQueryBadges(msg.text, onJumpQuery)}
              </div>
            );
          })
        )}

        {/* Inline Outline & HITL Clarification Card */}
        {pendingClarification && (
          <div className="rounded-xl border border-amber-300 bg-amber-50/80 p-4 shadow-xs">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wide text-amber-900">
                Confirmation Required · {pendingClarification.ambiguity_type}
              </span>
            </div>
            <p className="mt-2 whitespace-pre-wrap text-sm text-stone-800">
              {pendingClarification.summary_with_findings}
            </p>
            <div className="mt-3 space-y-2">
              {pendingClarification.options.map((opt) => {
                const isSelected =
                  (selectedOption || pendingClarification.default_option_id) === opt.id;
                return (
                  <label
                    key={opt.id}
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 text-xs ${
                      isSelected
                        ? "border-amber-500 bg-white"
                        : "border-stone-200 bg-white/70 hover:bg-white"
                    }`}
                  >
                    <input
                      type="radio"
                      name="sheetlens-clarify"
                      checked={isSelected}
                      onChange={() => setSelectedOption(opt.id)}
                      className="mt-0.5"
                    />
                    <div>
                      <div className="font-medium text-stone-900">{opt.label}</div>
                      <div className="text-stone-500">{opt.impact}</div>
                    </div>
                  </label>
                );
              })}
            </div>
            <div className="mt-3 flex items-center gap-2">
              <input
                type="text"
                value={clarifyNote}
                onChange={(e) => setClarifyNote(e.target.value)}
                placeholder={locale === "zh" ? "补充说明或风格微调（可选）..." : "Optional note or adjustment..."}
                className="flex-1 rounded-md border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              />
              <button
                type="button"
                onClick={handleClarifySubmit}
                className="rounded-md bg-amber-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-800"
              >
                {locale === "zh" ? "确认继续" : "Confirm"}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Composer */}
      <form onSubmit={handleSubmit} className="relative border-t border-stone-200 bg-white p-3">
        {/* Domain Playbook Scenario Chips (5 built-in scenarios) */}
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {PLAYBOOK_SCENARIOS.map((pb) => {
            const active = activePlaybooks.includes(pb.id);
            return (
              <button
                key={pb.id}
                type="button"
                onClick={() => handlePlaybookChipClick(pb.id)}
                title={locale === "zh" ? pb.zhScaffold : pb.enScaffold}
                className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
                  active
                    ? "border-stone-900 bg-stone-900 text-white"
                    : "border-stone-200 bg-stone-50 text-stone-600 hover:bg-stone-100"
                }`}
              >
                {locale === "zh" ? pb.zhLabel : pb.enLabel}
              </button>
            );
          })}
        </div>

        {/* Grid-to-Chat Selection Chips */}
        {selectionChips.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            {selectionChips.map((chip) => (
              <span
                key={chip.id}
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-mono text-[11px] ${
                  chip.isAnomaly
                    ? "bg-rose-100 text-rose-900 ring-1 ring-rose-300"
                    : "bg-sky-100 text-sky-900 ring-1 ring-sky-300"
                }`}
              >
                <span>{chip.label}</span>
                <button
                  type="button"
                  onClick={() => onRemoveSelectionChip(chip.id)}
                  className="font-sans font-bold opacity-70 hover:opacity-100"
                  aria-label={`Remove ${chip.label}`}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Quick-Insert Popover (+): Multi-file Upload & Reference Style */}
        {quickInsertOpen && (
          <div className="absolute bottom-full left-3 z-20 mb-1.5 w-80 rounded-xl border border-stone-200 bg-white p-3 text-xs shadow-lg">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold text-stone-800">{t(locale, "composer.quickInsert")}</span>
              <button
                type="button"
                onClick={() => setQuickInsertOpen(false)}
                className="rounded px-1.5 py-0.5 text-stone-500 hover:bg-stone-100"
              >
                ×
              </button>
            </div>
            <label className="mb-2.5 flex cursor-pointer items-center justify-between rounded-lg border border-dashed border-stone-300 bg-stone-50 px-3 py-2 text-[11px] font-medium text-stone-700 hover:bg-stone-100">
              <span>{uploading ? t(locale, "nav.uploading") : `📎 ${t(locale, "composer.uploadWorkbooks")}`}</span>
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
                    setQuickInsertOpen(false);
                    onUploadFiles(picked);
                  }
                }}
              />
            </label>

            <div className="space-y-1.5 rounded-lg border border-stone-200 bg-stone-50/70 p-2">
              <div className="flex items-center justify-between text-[11px] font-medium text-stone-700">
                <span>🎨 {t(locale, "composer.uploadRefStyle")}</span>
                <select
                  value={refStyleMode}
                  onChange={(e) =>
                    setRefStyleMode(e.target.value as "text" | "html" | "screenshot_description")
                  }
                  className="rounded border border-stone-300 bg-white px-1 py-0.5 text-[10px]"
                >
                  <option value="text">Text</option>
                  <option value="html">HTML</option>
                  <option value="screenshot_description">Screenshot Desc</option>
                </select>
              </div>
              <label className="block cursor-pointer rounded border border-stone-300 bg-white px-2 py-1 text-center text-[10px] text-stone-600 hover:bg-stone-100">
                {refStyleBusy ? "Distilling..." : locale === "zh" ? "选择 .html / .txt 风格文件" : "Choose .html / .txt file"}
                <input
                  type="file"
                  accept=".html,.htm,.txt,.md"
                  disabled={refStyleBusy}
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleQuickRefFile(f);
                    e.target.value = "";
                  }}
                />
              </label>
              <textarea
                rows={2}
                value={refStyleText}
                onChange={(e) => setRefStyleText(e.target.value)}
                placeholder={
                  locale === "zh"
                    ? "或粘贴参考 HTML / 截图风格描述..."
                    : "Or paste HTML / screenshot style description..."
                }
                className="w-full rounded border border-stone-300 bg-white p-1.5 text-[11px]"
              />
              <button
                type="button"
                disabled={refStyleBusy || !refStyleText.trim()}
                onClick={() => void handleQuickRefSubmit()}
                className="w-full rounded bg-stone-900 py-1 text-[11px] font-medium text-white hover:bg-stone-700 disabled:opacity-40"
              >
                {locale === "zh" ? "提取 5-Token 风格" : "Distill 5-Token Style"}
              </button>
            </div>
          </div>
        )}

        {/* Lightweight @ Picker Popover (@workbook & @sheet tokens only) */}
        {atPickerOpen && (
          <div
            role="listbox"
            aria-label="Workbook and Sheet Mention Picker"
            className="absolute bottom-full left-12 right-20 z-20 mb-1.5 max-h-52 overflow-y-auto rounded-xl border border-stone-200 bg-white p-1.5 shadow-lg"
          >
            <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-stone-400">
              {locale === "zh"
                ? "引用工作簿 / 工作表（精确单元格请在右侧源表框选）"
                : "Insert @workbook / @sheet (select exact cells in Source Grid)"}
            </div>
            {atCandidates.length === 0 ? (
              <div className="px-2 py-2 text-xs text-stone-400">
                {locale === "zh" ? "无匹配的工作簿或工作表" : "No matching workbook or sheet"}
              </div>
            ) : (
              atCandidates.map((cand, idx) => {
                const selected = idx === clampedAtIndex;
                return (
                  <button
                    key={cand.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      handleInsertAtCandidate(cand.token);
                    }}
                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs ${
                      selected ? "bg-stone-900 text-white" : "text-stone-800 hover:bg-stone-100"
                    }`}
                  >
                    <span className="truncate font-mono font-medium">{cand.label}</span>
                    <span
                      className={`ml-2 shrink-0 text-[10px] ${
                        selected ? "text-stone-300" : "text-stone-400"
                      }`}
                    >
                      {cand.kind === "workbook" ? "workbook" : "sheet"} · {cand.detail}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}

        {/* Quick-Insert (+), @ Picker Trigger, Input + Send */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Quick Insert"
            title={t(locale, "composer.quickInsert")}
            onClick={() => {
              setQuickInsertOpen((v) => !v);
              setAtPickerForced(false);
            }}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-stone-300 bg-stone-50 text-base font-medium text-stone-700 hover:bg-stone-100"
          >
            +
          </button>
          <button
            type="button"
            aria-label="Insert @workbook or @sheet"
            title={t(locale, "composer.atMentionHint")}
            disabled={workbooks.length === 0}
            onClick={() => {
              setQuickInsertOpen(false);
              setAtPickerForced((v) => !v);
              setAtSelectedIndex(0);
              requestAnimationFrame(() => inputRef.current?.focus());
            }}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-stone-300 bg-stone-50 font-mono text-xs font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-40"
          >
            @
          </button>
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setCursorPos(e.target.selectionStart ?? e.target.value.length);
              setAtSelectedIndex(0);
              if (atPickerForced && !detectActiveAtMention(e.target.value, e.target.selectionStart ?? e.target.value.length)) {
                setAtPickerForced(false);
              }
            }}
            onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? input.length)}
            onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? input.length)}
            onKeyDown={(e) => {
              if (!atPickerOpen || atCandidates.length === 0) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setAtSelectedIndex((i) => (i + 1) % atCandidates.length);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setAtSelectedIndex((i) => (i - 1 + atCandidates.length) % atCandidates.length);
              } else if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                handleInsertAtCandidate(atCandidates[clampedAtIndex].token);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setAtPickerForced(false);
              }
            }}
            placeholder={t(locale, "composer.placeholder")}
            className="flex-1 rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-stone-500 focus:outline-none"
          />
          {streaming ? (
            <button
              type="button"
              onClick={onAbort}
              className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-700"
            >
              {t(locale, "composer.stop")}
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim() && selectionChips.length === 0}
              className="rounded-lg bg-stone-900 px-4 py-2 text-xs font-medium text-white hover:bg-stone-700 disabled:opacity-40"
            >
              {t(locale, "composer.send")}
            </button>
          )}
        </div>

        {/* Composer Bottom Bar: Mid-thread Model Switcher + Reasoning Effort + Verify Policy + 中文/EN */}
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-600">
          <div className="flex flex-wrap items-center gap-2.5">
            <label className="flex items-center gap-1">
              <span>{t(locale, "composer.model")}:</span>
              <select
                aria-label="Mid-thread Model Switcher"
                value={settings.modelId}
                onChange={(e) => {
                  if (e.target.value === "__settings__") {
                    onOpenSettings();
                  } else {
                    onQuickSwitchModel(e.target.value);
                  }
                }}
                className="max-w-[165px] rounded border border-stone-300 bg-stone-50 px-1.5 py-0.5 font-mono text-[11px]"
              >
                {modelChoices.map((m) => (
                  <option key={m} value={m}>
                    {settings.provider}/{m}
                  </option>
                ))}
                <option value="__settings__">⚙ Custom / Settings...</option>
              </select>
            </label>

            <label className="flex items-center gap-1">
              <span>{t(locale, "composer.reasoning")}:</span>
              <select
                aria-label="Reasoning Effort"
                value={reasoningEffort}
                onChange={(e) => onChangeReasoningEffort(e.target.value)}
                className="rounded border border-stone-300 bg-stone-50 px-1.5 py-0.5 text-[11px]"
              >
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
                <option value="auto">auto</option>
              </select>
            </label>

            <label className="flex items-center gap-1">
              <span>{t(locale, "composer.verify")}:</span>
              <select
                aria-label="Verify Policy"
                value={verifyPolicy}
                onChange={(e) => onChangeVerifyPolicy(e.target.value)}
                className="rounded border border-stone-300 bg-stone-50 px-1.5 py-0.5 text-[11px]"
              >
                <option value="off">{t(locale, "composer.verifyOff")}</option>
                <option value="smart">{t(locale, "composer.verifySmart")}</option>
                <option value="strict">{t(locale, "composer.verifyStrict")}</option>
              </select>
            </label>
          </div>

          <button
            type="button"
            onClick={() => onToggleLocale(toggleLocale(locale))}
            className="rounded border border-stone-300 bg-stone-50 px-2 py-0.5 text-[11px] font-medium text-stone-700 hover:bg-stone-100"
          >
            {locale === "zh" ? "中文 / EN" : "EN / 中文"}
          </button>
        </div>
      </form>
    </main>
  );
}
