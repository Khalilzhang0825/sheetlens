import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ByokSettings, PendingClarification, WorkbookEntry } from "../lib/api";
import { t, toggleLocale, type UiLocale } from "../lib/i18n";
import { RichMarkdown } from "../lib/markdown";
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
  sessionTitle?: string;
  messages: ChatTimelineItem[];
  pendingClarification: PendingClarification | null;
  streaming: boolean;
  uploading: boolean;
  workbooks: WorkbookEntry[];
  deliverableCount: number;
  rightPaneOpen: boolean;
  settings: ByokSettings;
  reasoningEffort: string;
  verifyPolicy: string;
  selectionChips: GridSelectionChip[];
  activePlaybooks: string[];
  onToggleRightPane: () => void;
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

const FRIENDLY_TASK_CARDS: Record<
  string,
  { icon: string; zhTitle: string; zhDesc: string; enTitle: string; enDesc: string }
> = {
  "dirty-table-audit": {
    icon: "🧹",
    zhTitle: "找表里的错漏和坑",
    zhDesc: "自动排查合并表头、隐藏行、重复小计与公式错误",
    enTitle: "Audit Dirty Tables",
    enDesc: "Spot merged headers, hidden rows, subtotal traps & formula errors",
  },
  "multi-table-consolidate": {
    icon: "🔗",
    zhTitle: "合并多张表格",
    zhDesc: "把多张表按统一口径对齐汇总，自动算出关键指标",
    enTitle: "Merge Multiple Sheets",
    enDesc: "Align columns across workbooks and summarize key metrics",
  },
  "reconciliation-check": {
    icon: "⚖️",
    zhTitle: "两张表核对找差异",
    zhDesc: "一眼找出漏记、金额不一致和编号格式错位的明细",
    enTitle: "Reconcile & Find Diffs",
    enDesc: "Pinpoint missing rows, value deltas & ID format mismatches",
  },
  "excel-craft-builder": {
    icon: "📊",
    zhTitle: "生成带公式的成品 Excel",
    zhDesc: "输出排版整洁、自带真公式的新表格，下载直接能用",
    enTitle: "Build Formula Excel",
    enDesc: "Create a clean, formatted .xlsx with live Excel formulas",
  },
  "executive-report-design": {
    icon: "📑",
    zhTitle: "做一份可视化分析报告",
    zhDesc: "先确认大纲，再生成带图表的精美离线网页报告",
    enTitle: "Design Visual Report",
    enDesc: "Confirm a quick outline, then generate an interactive HTML report",
  },
};

function friendlyToolLabel(toolName: string, fallbackText: string, locale: UiLocale): string {
  const mapZh: Record<string, string> = {
    inspect_workbook: "查看表格结构与工作表",
    peek_region: "预览关键区域数据",
    normalize_region: "整理规范化数据表",
    query_canonical: "执行精准数值计算",
    transform_workbook: "生成带公式的新表格",
    design_report: "生成可视化分析报告",
    load_playbook: "加载专业分析流程",
    ask_user: "等待你的确认",
    promote_deliverable: "将结果表加入工作区",
  };
  const mapEn: Record<string, string> = {
    inspect_workbook: "Inspecting workbook layout",
    peek_region: "Previewing table cells",
    normalize_region: "Cleaning & normalizing table",
    query_canonical: "Running exact calculation",
    transform_workbook: "Building formula Excel file",
    design_report: "Designing visual report",
    load_playbook: "Loading analysis guide",
    ask_user: "Waiting for your confirmation",
    promote_deliverable: "Adding output sheet to workspace",
  };
  const dict = locale === "zh" ? mapZh : mapEn;
  return dict[toolName] ?? (fallbackText || toolName);
}

type TimelineRenderBlock =
  | { kind: "item"; item: ChatTimelineItem }
  | { kind: "steps"; id: string; items: ChatTimelineItem[] };

function groupTimelineItems(messages: ChatTimelineItem[]): TimelineRenderBlock[] {
  const blocks: TimelineRenderBlock[] = [];
  for (const msg of messages) {
    if (msg.role === "tool" || msg.role === "thinking") {
      const last = blocks[blocks.length - 1];
      if (last && last.kind === "steps") {
        last.items.push(msg);
      } else {
        blocks.push({ kind: "steps", id: `steps-${msg.id}`, items: [msg] });
      }
    } else {
      blocks.push({ kind: "item", item: msg });
    }
  }
  return blocks;
}

export function ChatStreamPane({
  sessionTitle,
  messages,
  pendingClarification,
  streaming,
  uploading,
  workbooks,
  deliverableCount,
  rightPaneOpen,
  settings,
  reasoningEffort,
  verifyPolicy,
  selectionChips,
  activePlaybooks,
  onToggleRightPane,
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
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [heroDragOver, setHeroDragOver] = useState(false);
  const [refStyleMode, setRefStyleMode] = useState<"text" | "html" | "screenshot_description">("text");
  const [refStyleText, setRefStyleText] = useState("");
  const [refStyleBusy, setRefStyleBusy] = useState(false);
  const [selectedOption, setSelectedOption] = useState("");
  const [clarifyNote, setClarifyNote] = useState("");

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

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

  const timelineBlocks = useMemo(() => groupTimelineItems(messages), [messages]);

  // Smooth auto-scroll when new messages arrive if near the bottom
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    if (distanceFromBottom < 220 || streaming) {
      endRef.current?.scrollIntoView({ behavior: streaming ? "auto" : "smooth", block: "end" });
    }
  }, [messages, pendingClarification, streaming]);

  // Auto-resize textarea height cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 160)}px`;
  }, [input]);

  const handleInsertAtCandidate = (token: string) => {
    const pos = textareaRef.current?.selectionStart ?? cursorPos;
    const { nextText, nextCursor } = insertAtMentionToken(input, pos, token);
    setInput(nextText);
    setCursorPos(nextCursor);
    setAtPickerForced(false);
    setAtSelectedIndex(0);
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(nextCursor, nextCursor);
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
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  };

  const triggerSend = () => {
    if (streaming) return;
    const finalPrompt = buildPromptWithSelections(input, selectionChips);
    if (!finalPrompt) return;
    setInput("");
    setCursorPos(0);
    setAtPickerForced(false);
    setQuickInsertOpen(false);
    setOptionsOpen(false);
    onClearSelectionChips();
    onSendMessage(finalPrompt);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    triggerSend();
  };

  const handleClarifySubmit = () => {
    if (!pendingClarification) return;
    const chosen = selectedOption || pendingClarification.default_option_id;
    onResolveClarification(chosen, clarifyNote.trim());
    setSelectedOption("");
    setClarifyNote("");
  };

  const hasWorkspaceItems = workbooks.length > 0 || deliverableCount > 0;
  const needsApiKey = !settings.apiKey.trim() && settings.provider !== "custom";

  return (
    <main className="flex h-full min-w-[340px] flex-1 flex-col bg-[#fafaf9]">
      {/* Slim Top Context Header */}
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-stone-200/80 bg-white/80 px-4 backdrop-blur-xs">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-stone-800">
            {sessionTitle || (locale === "zh" ? "AI 表格助手" : "AI Spreadsheet Assistant")}
          </span>
          {workbooks.length > 0 && (
            <span className="shrink-0 rounded-full bg-stone-100 px-2 py-0.5 text-[11px] font-medium text-stone-600">
              {locale === "zh" ? `${workbooks.length} 张表格` : `${workbooks.length} sheet(s)`}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {needsApiKey && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="rounded-full border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-medium text-amber-800 transition hover:bg-amber-100"
            >
              {locale === "zh" ? "⚙ 先配置 API Key" : "⚙ Add API Key"}
            </button>
          )}

          {hasWorkspaceItems && (
            <button
              type="button"
              onClick={onToggleRightPane}
              className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                rightPaneOpen
                  ? "border-stone-200 bg-stone-100 text-stone-700 hover:bg-stone-200/70"
                  : "border-stone-900 bg-stone-900 text-white hover:bg-stone-700"
              }`}
            >
              {rightPaneOpen
                ? locale === "zh"
                  ? "收起右侧表格"
                  : "Hide Workspace"
                : locale === "zh"
                  ? `查看表格与结果${deliverableCount > 0 ? ` (${deliverableCount})` : ""}`
                  : `Show Tables & Outputs${deliverableCount > 0 ? ` (${deliverableCount})` : ""}`}
            </button>
          )}
        </div>
      </header>

      {/* Scrollable Conversation Area */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-4 py-6 sm:px-6">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          {messages.length === 0 ? (
            <div className="mt-4 flex flex-col items-center text-center sm:mt-8">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-stone-900 text-lg text-white shadow-xs">
                ✦
              </div>
              <h2 className="mt-4 text-xl font-semibold tracking-tight text-stone-900">
                {locale === "zh"
                  ? "把表格交给我，一句话搞定分析与出表"
                  : "Drop your spreadsheets, ask in plain language"}
              </h2>
              <p className="mt-1.5 max-w-md text-xs leading-relaxed text-stone-500">
                {locale === "zh"
                  ? "支持乱表体检、多表合并、两表核对找差异，还能直接生成带公式的新 Excel 或可视化报告，绝不改动你的原文件。"
                  : "Clean messy sheets, merge or reconcile multiple files, and build formula-ready Excel workbooks or visual reports — without ever altering your originals."}
              </p>

              {/* Center Giant Drag-and-Drop Upload Card when no workbooks yet */}
              {workbooks.length === 0 ? (
                <label
                  onDragOver={(e) => {
                    e.preventDefault();
                    setHeroDragOver(true);
                  }}
                  onDragLeave={() => setHeroDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setHeroDragOver(false);
                    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                      onUploadFiles(Array.from(e.dataTransfer.files));
                    }
                  }}
                  className={`mt-6 flex w-full cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-7 transition ${
                    heroDragOver
                      ? "border-stone-900 bg-amber-50/70"
                      : "border-stone-300 bg-white hover:border-stone-400 hover:bg-stone-50/80"
                  }`}
                >
                  <div className="text-2xl">📄</div>
                  <div className="mt-2 text-sm font-medium text-stone-800">
                    {uploading
                      ? locale === "zh"
                        ? "正在读取表格..."
                        : "Uploading workbooks..."
                      : locale === "zh"
                        ? "点击选择，或把 Excel / CSV 表格拖到这里"
                        : "Click to choose or drop .xlsx / .csv files here"}
                  </div>
                  <div className="mt-1 text-[11px] text-stone-400">
                    {locale === "zh"
                      ? "支持一次上传多张表格 · 只读分析不破坏原文件"
                      : "Upload one or multiple files at once · Read-only safe"}
                  </div>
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
              ) : (
                <div className="mt-5 flex flex-wrap items-center justify-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50/70 px-4 py-2.5 text-xs text-emerald-900">
                  <span className="font-medium">
                    {locale === "zh"
                      ? `✓ 已准备好 ${workbooks.length} 张表格：`
                      : `✓ ${workbooks.length} workbook(s) ready:`}
                  </span>
                  {workbooks.map((wb) => (
                    <span
                      key={wb.workbook_id}
                      className="rounded-md bg-white px-2 py-0.5 font-medium text-stone-700 ring-1 ring-emerald-200"
                    >
                      {wb.filename}
                    </span>
                  ))}
                </div>
              )}

              {/* 1-Click Friendly Task Cards */}
              <div className="mt-6 w-full text-left">
                <div className="mb-2.5 text-center text-[11px] font-medium text-stone-400">
                  {locale === "zh" ? "或者直接点一个常用任务试试" : "Or pick a common task to get started"}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {PLAYBOOK_SCENARIOS.map((pb, idx) => {
                    const card = FRIENDLY_TASK_CARDS[pb.id];
                    const active = activePlaybooks.includes(pb.id);
                    const isWideLast =
                      PLAYBOOK_SCENARIOS.length % 2 === 1 && idx === PLAYBOOK_SCENARIOS.length - 1;
                    return (
                      <button
                        key={pb.id}
                        type="button"
                        onClick={() => handlePlaybookChipClick(pb.id)}
                        className={`flex items-start gap-3 rounded-xl border p-3 text-left transition ${
                          isWideLast ? "sm:col-span-2" : ""
                        } ${
                          active
                            ? "border-stone-900 bg-stone-900 text-white shadow-xs"
                            : "border-stone-200/90 bg-white text-stone-800 hover:border-stone-300 hover:bg-stone-50"
                        }`}
                      >
                        <span className="mt-0.5 text-base leading-none">{card?.icon ?? "✨"}</span>
                        <div className="min-w-0">
                          <div className="text-xs font-semibold">
                            {locale === "zh" ? (card?.zhTitle ?? pb.zhLabel) : (card?.enTitle ?? pb.enLabel)}
                          </div>
                          <div
                            className={`mt-0.5 text-[11px] leading-snug ${
                              active ? "text-stone-300" : "text-stone-500"
                            }`}
                          >
                            {locale === "zh" ? card?.zhDesc : card?.enDesc}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : (
            timelineBlocks.map((block, bIdx) => {
              if (block.kind === "steps") {
                const isLastBlock = bIdx === timelineBlocks.length - 1;
                const isRunningNow = streaming && isLastBlock;
                const latestStep = block.items[block.items.length - 1];
                const latestFriendly = friendlyToolLabel(
                  latestStep.meta ?? "",
                  latestStep.text,
                  locale,
                );
                return (
                  <details
                    key={block.id}
                    className="group rounded-xl border border-stone-200/80 bg-white/80 text-xs text-stone-600"
                  >
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2.5 select-none hover:bg-stone-50 rounded-xl">
                      <div className="flex min-w-0 items-center gap-2">
                        {isRunningNow ? (
                          <span className="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-500" />
                        ) : (
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-[10px] font-bold text-emerald-700">
                            ✓
                          </span>
                        )}
                        <span className="truncate font-medium text-stone-700">
                          {isRunningNow
                            ? locale === "zh"
                              ? `正在处理：${latestFriendly}（第 ${block.items.length} 步）`
                              : `Working: ${latestFriendly} (step ${block.items.length})`
                            : locale === "zh"
                              ? `已完成 ${block.items.length} 步数据核验与处理`
                              : `Completed ${block.items.length} verification & analysis step(s)`}
                        </span>
                      </div>
                      <span className="shrink-0 text-[11px] text-stone-400 group-open:rotate-180 transition-transform">
                        ▾
                      </span>
                    </summary>
                    <ol className="space-y-1 border-t border-stone-100 px-3.5 py-2.5 text-[11px] text-stone-600">
                      {block.items.map((step, sIdx) => (
                        <li key={step.id} className="flex items-center justify-between gap-2">
                          <span className="truncate">
                            <span className="mr-1.5 text-stone-400">{sIdx + 1}.</span>
                            {friendlyToolLabel(step.meta ?? "", step.text, locale)}
                          </span>
                          {step.meta && (
                            <span className="shrink-0 rounded bg-stone-100 px-1.5 py-0.5 font-mono text-[10px] text-stone-400">
                              {step.meta}
                            </span>
                          )}
                        </li>
                      ))}
                    </ol>
                  </details>
                );
              }

              const msg = block.item;
              if (msg.role === "user") {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-tr-sm bg-stone-900 px-4 py-2.5 text-[14px] leading-relaxed text-white shadow-2xs">
                      {msg.text}
                    </div>
                  </div>
                );
              }

              if (msg.role === "error") {
                return (
                  <div
                    key={msg.id}
                    className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs leading-relaxed text-rose-800"
                  >
                    <span className="mr-1.5 font-semibold">⚠</span>
                    {msg.text}
                  </div>
                );
              }

              return (
                <div
                  key={msg.id}
                  className="rounded-2xl border border-stone-200/80 bg-white px-5 py-4 text-stone-900 shadow-2xs"
                >
                  <RichMarkdown text={msg.text} onJumpQuery={onJumpQuery} />
                </div>
              );
            })
          )}

          {/* Inline Outline & HITL Clarification Card */}
          {pendingClarification && (
            <div className="rounded-2xl border border-amber-300 bg-amber-50/90 p-4 shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-amber-900">
                  {locale === "zh" ? "需要你确认一下方案" : "Please confirm before continuing"}
                </span>
              </div>
              <div className="mt-2 text-stone-800">
                <RichMarkdown
                  text={pendingClarification.summary_with_findings}
                  onJumpQuery={onJumpQuery}
                />
              </div>
              <div className="mt-3 space-y-2">
                {pendingClarification.options.map((opt) => {
                  const isSelected =
                    (selectedOption || pendingClarification.default_option_id) === opt.id;
                  return (
                    <label
                      key={opt.id}
                      className={`flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 text-xs transition ${
                        isSelected
                          ? "border-amber-500 bg-white shadow-2xs"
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
                        <div className="mt-0.5 text-stone-500">{opt.impact}</div>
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
                  placeholder={
                    locale === "zh" ? "补充说明或微调要求（可选）..." : "Optional note or adjustment..."
                  }
                  className="flex-1 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs focus:border-stone-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleClarifySubmit}
                  className="rounded-lg bg-stone-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-stone-700"
                >
                  {locale === "zh" ? "确认并继续" : "Confirm"}
                </button>
              </div>
            </div>
          )}

          <div ref={endRef} />
        </div>
      </div>

      {/* Elevated Claude / ChatGPT Style Composer */}
      <div className="shrink-0 bg-gradient-to-t from-[#fafaf9] via-[#fafaf9] to-transparent px-4 pb-4 pt-2 sm:px-6">
        <form onSubmit={handleSubmit} className="relative mx-auto w-full max-w-2xl">
          {/* Quick-Insert Popover (+): Multi-file Upload & Reference Style */}
          {quickInsertOpen && (
            <div className="absolute bottom-full left-0 z-20 mb-2 w-80 rounded-2xl border border-stone-200 bg-white p-3.5 text-xs shadow-xl">
              <div className="mb-2.5 flex items-center justify-between">
                <span className="font-semibold text-stone-800">{t(locale, "composer.quickInsert")}</span>
                <button
                  type="button"
                  onClick={() => setQuickInsertOpen(false)}
                  className="rounded px-1.5 py-0.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700"
                >
                  ×
                </button>
              </div>
              <label className="mb-2.5 flex cursor-pointer items-center justify-between rounded-xl border border-dashed border-stone-300 bg-stone-50 px-3 py-2.5 text-xs font-medium text-stone-700 hover:bg-stone-100">
                <span>
                  {uploading ? t(locale, "nav.uploading") : `📎 ${t(locale, "composer.uploadWorkbooks")}`}
                </span>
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

              <details className="rounded-xl border border-stone-200 bg-stone-50/70 p-2.5">
                <summary className="cursor-pointer text-[11px] font-medium text-stone-700 select-none">
                  🎨 {t(locale, "composer.uploadRefStyle")}
                </summary>
                <div className="mt-2 space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-stone-600">
                    <span>{locale === "zh" ? "参考类型" : "Type"}</span>
                    <select
                      value={refStyleMode}
                      onChange={(e) =>
                        setRefStyleMode(e.target.value as "text" | "html" | "screenshot_description")
                      }
                      className="rounded border border-stone-300 bg-white px-1.5 py-0.5 text-[10px]"
                    >
                      <option value="text">{locale === "zh" ? "文字描述" : "Text"}</option>
                      <option value="html">HTML</option>
                      <option value="screenshot_description">
                        {locale === "zh" ? "截图描述" : "Screenshot Desc"}
                      </option>
                    </select>
                  </div>
                  <label className="block cursor-pointer rounded-lg border border-stone-300 bg-white px-2 py-1 text-center text-[10px] text-stone-600 hover:bg-stone-100">
                    {refStyleBusy
                      ? locale === "zh"
                        ? "提取中..."
                        : "Extracting..."
                      : locale === "zh"
                        ? "选择 .html / .txt 风格文件"
                        : "Choose .html / .txt file"}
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
                        ? "或粘贴喜欢的配色/排版描述..."
                        : "Or paste style/color notes..."
                    }
                    className="w-full rounded-lg border border-stone-300 bg-white p-1.5 text-[11px]"
                  />
                  <button
                    type="button"
                    disabled={refStyleBusy || !refStyleText.trim()}
                    onClick={() => void handleQuickRefSubmit()}
                    className="w-full rounded-lg bg-stone-900 py-1 text-[11px] font-medium text-white hover:bg-stone-700 disabled:opacity-40"
                  >
                    {locale === "zh" ? "应用该报告风格" : "Apply Style"}
                  </button>
                </div>
              </details>
            </div>
          )}

          {/* Compact Advanced Options Popover (Reasoning, Verify, Language) */}
          {optionsOpen && (
            <div className="absolute bottom-full right-0 z-20 mb-2 w-72 rounded-2xl border border-stone-200 bg-white p-3.5 text-xs shadow-xl">
              <div className="mb-2.5 flex items-center justify-between">
                <span className="font-semibold text-stone-800">
                  {locale === "zh" ? "分析选项" : "Analysis Options"}
                </span>
                <button
                  type="button"
                  onClick={() => setOptionsOpen(false)}
                  className="rounded px-1.5 py-0.5 text-stone-400 hover:bg-stone-100 hover:text-stone-700"
                >
                  ×
                </button>
              </div>
              <div className="space-y-2.5">
                <label className="flex items-center justify-between gap-2">
                  <span className="text-stone-600">{t(locale, "composer.reasoning")}</span>
                  <select
                    aria-label="Reasoning Effort"
                    value={reasoningEffort}
                    onChange={(e) => onChangeReasoningEffort(e.target.value)}
                    className="rounded-lg border border-stone-300 bg-stone-50 px-2 py-1 text-[11px]"
                  >
                    <option value="low">{locale === "zh" ? "快速 (low)" : "Fast (low)"}</option>
                    <option value="medium">{locale === "zh" ? "均衡 (medium)" : "Balanced (medium)"}</option>
                    <option value="high">{locale === "zh" ? "深度 (high)" : "Deep (high)"}</option>
                    <option value="auto">{locale === "zh" ? "自动 (auto)" : "Auto"}</option>
                  </select>
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span className="text-stone-600">{t(locale, "composer.verify")}</span>
                  <select
                    aria-label="Verify Policy"
                    value={verifyPolicy}
                    onChange={(e) => onChangeVerifyPolicy(e.target.value)}
                    className="rounded-lg border border-stone-300 bg-stone-50 px-2 py-1 text-[11px]"
                  >
                    <option value="off">{t(locale, "composer.verifyOff")}</option>
                    <option value="smart">{t(locale, "composer.verifySmart")}</option>
                    <option value="strict">{t(locale, "composer.verifyStrict")}</option>
                  </select>
                </label>

                <div className="flex items-center justify-between border-t border-stone-100 pt-2">
                  <span className="text-stone-600">{locale === "zh" ? "界面语言" : "Language"}</span>
                  <button
                    type="button"
                    onClick={() => onToggleLocale(toggleLocale(locale))}
                    className="rounded-lg border border-stone-300 bg-stone-50 px-2.5 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-100"
                  >
                    {locale === "zh" ? "切换为 English" : "切换为中文"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Lightweight @ Picker Popover (@workbook & @sheet tokens) */}
          {atPickerOpen && (
            <div
              role="listbox"
              aria-label="Workbook and Sheet Mention Picker"
              className="absolute bottom-full left-0 right-0 z-20 mb-2 max-h-52 overflow-y-auto rounded-2xl border border-stone-200 bg-white p-1.5 shadow-xl"
            >
              <div className="px-2.5 py-1 text-[10px] font-semibold text-stone-400">
                {locale === "zh"
                  ? "选择要引用的表格（如需精确单元格，可在右侧表格中直接点击）"
                  : "Insert @workbook / @sheet (click cells in the table to reference exact ranges)"}
              </div>
              {atCandidates.length === 0 ? (
                <div className="px-2.5 py-2 text-xs text-stone-400">
                  {locale === "zh" ? "没有匹配的表格" : "No matching workbook or sheet"}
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
                      className={`flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs ${
                        selected ? "bg-stone-900 text-white" : "text-stone-800 hover:bg-stone-100"
                      }`}
                    >
                      <span className="truncate font-mono font-medium">{cand.label}</span>
                      <span
                        className={`ml-2 shrink-0 text-[10px] ${
                          selected ? "text-stone-300" : "text-stone-400"
                        }`}
                      >
                        {cand.kind === "workbook"
                          ? locale === "zh"
                            ? "工作簿"
                            : "workbook"
                          : locale === "zh"
                            ? "工作表"
                            : "sheet"}{" "}
                        · {cand.detail}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}

          {/* Rounded Elevated Composer Box */}
          <div className="rounded-2xl border border-stone-300/90 bg-white p-2.5 shadow-sm transition focus-within:border-stone-500 focus-within:shadow-md">
            {/* Active Playbook Badges & Grid-to-Chat Selection Chips */}
            {(activePlaybooks.length > 0 || selectionChips.length > 0) && (
              <div className="mb-2 flex flex-wrap items-center gap-1.5 px-1">
                {activePlaybooks.map((pbId) => {
                  const pb = PLAYBOOK_SCENARIOS.find((p) => p.id === pbId);
                  const card = FRIENDLY_TASK_CARDS[pbId];
                  return (
                    <span
                      key={pbId}
                      className="inline-flex items-center gap-1 rounded-full bg-stone-900 px-2.5 py-0.5 text-[11px] font-medium text-white"
                    >
                      <span>{card?.icon ?? "✨"}</span>
                      <span>{locale === "zh" ? (pb?.zhLabel ?? pbId) : (pb?.enLabel ?? pbId)}</span>
                      <button
                        type="button"
                        onClick={() => onTogglePlaybook(pbId)}
                        className="ml-0.5 opacity-75 hover:opacity-100"
                        aria-label={`Remove ${pbId}`}
                      >
                        ×
                      </button>
                    </span>
                  );
                })}
                {selectionChips.map((chip) => (
                  <span
                    key={chip.id}
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-mono text-[11px] ${
                      chip.isAnomaly
                        ? "bg-rose-100 text-rose-900 ring-1 ring-rose-300"
                        : "bg-sky-50 text-sky-900 ring-1 ring-sky-200"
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

            {/* Multi-line IME-Safe Textarea */}
            <textarea
              ref={textareaRef}
              rows={1}
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                setCursorPos(e.target.selectionStart ?? e.target.value.length);
                setAtSelectedIndex(0);
                if (
                  atPickerForced &&
                  !detectActiveAtMention(e.target.value, e.target.selectionStart ?? e.target.value.length)
                ) {
                  setAtPickerForced(false);
                }
              }}
              onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? input.length)}
              onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? input.length)}
              onKeyDown={(e) => {
                // Never submit while composing Chinese/Japanese/Korean IME text
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;

                if (atPickerOpen && atCandidates.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setAtSelectedIndex((i) => (i + 1) % atCandidates.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setAtSelectedIndex((i) => (i - 1 + atCandidates.length) % atCandidates.length);
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    handleInsertAtCandidate(atCandidates[clampedAtIndex].token);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setAtPickerForced(false);
                    return;
                  }
                }

                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  triggerSend();
                }
              }}
              placeholder={
                workbooks.length === 0
                  ? locale === "zh"
                    ? "先上传表格，或直接告诉我你想怎么分析数据..."
                    : "Upload a spreadsheet or tell me what you want to analyze..."
                  : locale === "zh"
                    ? "直接输入你的问题（Enter 发送，Shift+Enter 换行，输入 @ 可引用表格）..."
                    : "Ask anything about your spreadsheets (Enter to send, @ to mention a sheet)..."
              }
              className="w-full resize-none bg-transparent px-1.5 py-1 text-sm leading-relaxed text-stone-900 placeholder:text-stone-400 focus:outline-none"
            />

            {/* Clean Bottom Toolbar */}
            <div className="mt-1.5 flex items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label="Quick Insert"
                  title={t(locale, "composer.quickInsert")}
                  onClick={() => {
                    setQuickInsertOpen((v) => !v);
                    setOptionsOpen(false);
                    setAtPickerForced(false);
                  }}
                  className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-stone-600 transition hover:bg-stone-100 hover:text-stone-900"
                >
                  <span className="text-base leading-none">+</span>
                  <span className="hidden sm:inline">{locale === "zh" ? "传表" : "Add"}</span>
                </button>

                <button
                  type="button"
                  aria-label="Insert @workbook or @sheet"
                  title={t(locale, "composer.atMentionHint")}
                  disabled={workbooks.length === 0}
                  onClick={() => {
                    setQuickInsertOpen(false);
                    setOptionsOpen(false);
                    setAtPickerForced((v) => !v);
                    setAtSelectedIndex(0);
                    requestAnimationFrame(() => textareaRef.current?.focus());
                  }}
                  className="inline-flex h-8 items-center gap-1 rounded-lg px-2 font-mono text-xs font-medium text-stone-600 transition hover:bg-stone-100 hover:text-stone-900 disabled:opacity-35"
                >
                  @
                </button>

                {/* Quick scenario switcher when already in a conversation */}
                {messages.length > 0 && (
                  <div className="hidden md:flex items-center gap-1 pl-1">
                    {PLAYBOOK_SCENARIOS.slice(0, 3).map((pb) => {
                      const active = activePlaybooks.includes(pb.id);
                      return (
                        <button
                          key={pb.id}
                          type="button"
                          onClick={() => handlePlaybookChipClick(pb.id)}
                          className={`rounded-full px-2 py-0.5 text-[11px] transition ${
                            active
                              ? "bg-stone-900 text-white"
                              : "bg-stone-100 text-stone-600 hover:bg-stone-200/80"
                          }`}
                        >
                          {locale === "zh" ? pb.zhLabel : pb.enLabel}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-1.5">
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
                  className="max-w-[140px] rounded-lg border border-transparent bg-stone-100/80 px-2 py-1 font-mono text-[11px] text-stone-600 hover:bg-stone-200/70 focus:border-stone-300 focus:outline-none"
                >
                  {modelChoices.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                  <option value="__settings__">⚙ {locale === "zh" ? "更多模型设置..." : "More settings..."}</option>
                </select>

                <button
                  type="button"
                  aria-label="Analysis Options"
                  title={locale === "zh" ? "分析选项与语言" : "Analysis options & language"}
                  onClick={() => {
                    setOptionsOpen((v) => !v);
                    setQuickInsertOpen(false);
                  }}
                  className={`flex h-8 w-8 items-center justify-center rounded-lg text-xs transition ${
                    optionsOpen
                      ? "bg-stone-900 text-white"
                      : "text-stone-500 hover:bg-stone-100 hover:text-stone-900"
                  }`}
                >
                  ⚙
                </button>

                {streaming ? (
                  <button
                    type="button"
                    onClick={onAbort}
                    className="rounded-xl bg-rose-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-2xs transition hover:bg-rose-700"
                  >
                    {t(locale, "composer.stop")}
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={!input.trim() && selectionChips.length === 0}
                    className="rounded-xl bg-stone-900 px-3.5 py-1.5 text-xs font-medium text-white shadow-2xs transition hover:bg-stone-700 disabled:opacity-35"
                  >
                    {t(locale, "composer.send")}
                  </button>
                )}
              </div>
            </div>
          </div>
        </form>
      </div>
    </main>
  );
}
