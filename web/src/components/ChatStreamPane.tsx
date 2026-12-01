import React, { useState } from "react";
import type { PendingClarification } from "../lib/api";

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
  reasoningEffort: string;
  verifyPolicy: string;
  onChangeReasoningEffort: (v: string) => void;
  onChangeVerifyPolicy: (v: string) => void;
  onSendMessage: (prompt: string) => void;
  onResolveClarification: (optionId: string, note: string) => void;
  onAbort: () => void;
}

export function ChatStreamPane({
  messages,
  pendingClarification,
  streaming,
  reasoningEffort,
  verifyPolicy,
  onChangeReasoningEffort,
  onChangeVerifyPolicy,
  onSendMessage,
  onResolveClarification,
  onAbort,
}: ChatStreamPaneProps) {
  const [input, setInput] = useState("");
  const [selectedOption, setSelectedOption] = useState("");
  const [clarifyNote, setClarifyNote] = useState("");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || streaming) return;
    setInput("");
    onSendMessage(trimmed);
  };

  const handleClarifySubmit = () => {
    if (!pendingClarification) return;
    const chosen = selectedOption || pendingClarification.default_option_id;
    onResolveClarification(chosen, clarifyNote.trim());
    setSelectedOption("");
    setClarifyNote("");
  };

  return (
    <main className="flex h-full min-w-0 flex-1 flex-col bg-stone-50">
      <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
        {messages.length === 0 ? (
          <div className="mx-auto mt-16 max-w-md rounded-xl border border-stone-200 bg-white p-6 text-center shadow-xs">
            <h2 className="text-base font-semibold text-stone-900">
              Enterprise Spreadsheet Workbench
            </h2>
            <p className="mt-2 text-xs leading-relaxed text-stone-500">
              Upload one or more .xlsx / .csv files on the left, configure BYOK or server defaults,
              and ask SheetLens to audit, reconcile, transform, or design an Evidence Report.
            </p>
          </div>
        ) : (
          messages.map((msg) => {
            if (msg.role === "user") {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div className="max-w-xl rounded-xl bg-stone-900 px-3.5 py-2.5 text-sm text-white">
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
                    Reasoning trace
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
                {msg.text}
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
                placeholder="Optional note or style adjustment..."
                className="flex-1 rounded-md border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
              />
              <button
                type="button"
                onClick={handleClarifySubmit}
                className="rounded-md bg-amber-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-800"
              >
                Confirm
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Composer */}
      <form onSubmit={handleSubmit} className="border-t border-stone-200 bg-white p-3">
        <div className="mb-2 flex items-center gap-3 text-[11px] text-stone-600">
          <label className="flex items-center gap-1">
            <span>Reasoning:</span>
            <select
              value={reasoningEffort}
              onChange={(e) => onChangeReasoningEffort(e.target.value)}
              className="rounded border border-stone-300 bg-stone-50 px-1.5 py-0.5 text-[11px]"
            >
              <option value="auto">auto</option>
              <option value="off">off</option>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
            </select>
          </label>
          <label className="flex items-center gap-1">
            <span>Critic Verify:</span>
            <select
              value={verifyPolicy}
              onChange={(e) => onChangeVerifyPolicy(e.target.value)}
              className="rounded border border-stone-300 bg-stone-50 px-1.5 py-0.5 text-[11px]"
            >
              <option value="smart">smart</option>
              <option value="always">always</option>
              <option value="off">off</option>
            </select>
          </label>
        </div>
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask a question about your workbooks or request an Evidence Report..."
            className="flex-1 rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-stone-500 focus:outline-none"
          />
          {streaming ? (
            <button
              type="button"
              onClick={onAbort}
              className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-700"
            >
              Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              className="rounded-lg bg-stone-900 px-4 py-2 text-xs font-medium text-white hover:bg-stone-700 disabled:opacity-40"
            >
              Send
            </button>
          )}
        </div>
      </form>
    </main>
  );
}
