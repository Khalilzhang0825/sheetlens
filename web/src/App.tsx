import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  abortSessionTurn,
  createEmptySession,
  fetchArtifactText,
  fetchHealth,
  fetchSessionSnapshot,
  fetchSessions,
  loadByokSettings,
  streamChatTurn,
  submitClarification,
  uploadWorkbooks,
  type ByokSettings,
  type DeliverableEntry,
  type HealthResponse,
  type PendingClarification,
  type SessionSummary,
  type WorkbookEntry,
} from "./lib/api";
import { ChatStreamPane, type ChatTimelineItem } from "./components/ChatStreamPane";
import { ReportPreviewPane } from "./components/ReportPreviewPane";
import { ThreadSidebar } from "./components/ThreadSidebar";

export function App() {
  const [settings, setSettings] = useState<ByokSettings>(() => loadByokSettings());
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [workbooks, setWorkbooks] = useState<WorkbookEntry[]>([]);
  const [deliverables, setDeliverables] = useState<DeliverableEntry[]>([]);
  const [selectedReport, setSelectedReport] = useState<string | null>(null);
  const [reportHtml, setReportHtml] = useState("");
  const [highlightedQueryId, setHighlightedQueryId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatTimelineItem[]>([]);
  const [pendingClarification, setPendingClarification] = useState<PendingClarification | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [reasoningEffort, setReasoningEffort] = useState("auto");
  const [verifyPolicy, setVerifyPolicy] = useState("smart");
  const abortRef = useRef<AbortController | null>(null);

  const refreshSessions = useCallback(async () => {
    try {
      const list = await fetchSessions(settings.accessToken);
      setSessions(list);
    } catch (err) {
      console.warn("[SheetLens UI] Could not refresh sessions:", err);
    }
  }, [settings.accessToken]);

  const loadSession = useCallback(
    async (sessionId: string) => {
      setActiveSessionId(sessionId);
      setHighlightedQueryId(null);
      try {
        const snap = await fetchSessionSnapshot(sessionId, settings.accessToken);
        setWorkbooks(snap.workbooks ?? []);
        setDeliverables(snap.deliverables ?? []);
        setPendingClarification(snap.pendingClarification ?? null);
        if (snap.answerText) {
          setMessages([{ id: `snap-${sessionId}`, role: "assistant", text: snap.answerText }]);
        } else {
          setMessages([]);
        }
        const firstHtml = (snap.deliverables ?? []).find((d) =>
          d.filename.toLowerCase().endsWith(".html"),
        );
        if (firstHtml) {
          setSelectedReport(firstHtml.filename);
          const html = await fetchArtifactText(sessionId, firstHtml.filename, settings.accessToken);
          setReportHtml(html);
        } else {
          setSelectedReport(null);
          setReportHtml("");
        }
      } catch (err) {
        setMessages([
          {
            id: `err-${Date.now()}`,
            role: "error",
            text: err instanceof Error ? err.message : String(err),
          },
        ]);
      }
    },
    [settings.accessToken],
  );

  useEffect(() => {
    void fetchHealth()
      .then(setHealth)
      .catch((err) => console.warn("[SheetLens UI] Health fetch failed:", err));
    void refreshSessions();
  }, [refreshSessions]);

  const ensureSession = async (): Promise<string> => {
    if (activeSessionId) return activeSessionId;
    const { sessionId } = await createEmptySession("New Workbook Session", settings.accessToken);
    setActiveSessionId(sessionId);
    setWorkbooks([]);
    setDeliverables([]);
    setReportHtml("");
    setMessages([]);
    await refreshSessions();
    return sessionId;
  };

  const handleCreateSession = async () => {
    try {
      const { sessionId } = await createEmptySession("New Workbook Session", settings.accessToken);
      setActiveSessionId(sessionId);
      setWorkbooks([]);
      setDeliverables([]);
      setSelectedReport(null);
      setReportHtml("");
      setMessages([]);
      setPendingClarification(null);
      await refreshSessions();
    } catch (err) {
      setMessages([
        {
          id: `err-${Date.now()}`,
          role: "error",
          text: err instanceof Error ? err.message : String(err),
        },
      ]);
    }
  };

  const handleUploadFiles = async (files: FileList) => {
    setUploading(true);
    try {
      const sid = await ensureSession();
      const res = await uploadWorkbooks(sid, files, settings.accessToken);
      setWorkbooks(res.workbooks);
      await refreshSessions();
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `upload-err-${Date.now()}`,
          role: "error",
          text: err instanceof Error ? err.message : String(err),
        },
      ]);
    } finally {
      setUploading(false);
    }
  };

  const handleSelectDeliverable = async (filename: string) => {
    if (!activeSessionId) return;
    setSelectedReport(filename);
    try {
      const html = await fetchArtifactText(activeSessionId, filename, settings.accessToken);
      setReportHtml(html);
    } catch (err) {
      console.warn("[SheetLens UI] Failed to load report artifact:", err);
    }
  };

  const handleSendMessage = async (prompt: string) => {
    const sid = await ensureSession();
    const userMsgId = `user-${Date.now()}`;
    const assistantMsgId = `asst-${Date.now()}`;
    setMessages((prev) => [...prev, { id: userMsgId, role: "user", text: prompt }]);
    setStreaming(true);

    const ac = new AbortController();
    abortRef.current = ac;

    try {
      await streamChatTurn(
        sid,
        { prompt, settings, reasoningEffort, verifyPolicy },
        (frame) => {
          if (frame.event === "message_update") {
            const fullText = String(frame.data.fullText ?? "");
            setMessages((prev) => {
              const idx = prev.findIndex((m) => m.id === assistantMsgId);
              if (idx === -1) {
                return [...prev, { id: assistantMsgId, role: "assistant", text: fullText }];
              }
              const next = [...prev];
              next[idx] = { ...next[idx], text: fullText };
              return next;
            });
          } else if (frame.event === "tool_execution_start") {
            const toolName = String(frame.data.toolName ?? "tool");
            const semantic = frame.data.semantic as { title?: string } | undefined;
            setMessages((prev) => [
              ...prev,
              {
                id: `tool-${frame.id ?? Date.now()}`,
                role: "tool",
                meta: toolName,
                text: semantic?.title ?? "running...",
              },
            ]);
          } else if (frame.event === "clarification_requested") {
            setPendingClarification(frame.data as unknown as PendingClarification);
          } else if (frame.event === "clarification_resolved") {
            setPendingClarification(null);
          } else if (frame.event === "session_error") {
            setMessages((prev) => [
              ...prev,
              {
                id: `err-${Date.now()}`,
                role: "error",
                text: String(frame.data.error ?? "Model error"),
              },
            ]);
          } else if (frame.event === "session_complete") {
            const delivs = (frame.data.deliverables as DeliverableEntry[] | undefined) ?? [];
            setDeliverables(delivs);
            const htmlDoc = [...delivs].reverse().find((d) => d.filename.toLowerCase().endsWith(".html"));
            if (htmlDoc) {
              setSelectedReport(htmlDoc.filename);
              void fetchArtifactText(sid, htmlDoc.filename, settings.accessToken)
                .then(setReportHtml)
                .catch((e) => console.warn("[SheetLens UI] Could not load report:", e));
            }
          }
        },
        ac.signal,
      );
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        setMessages((prev) => [
          ...prev,
          {
            id: `chat-err-${Date.now()}`,
            role: "error",
            text: err instanceof Error ? err.message : String(err),
          },
        ]);
      }
    } finally {
      setStreaming(false);
      abortRef.current = null;
      await refreshSessions();
    }
  };

  const handleResolveClarification = async (optionId: string, note: string) => {
    if (!activeSessionId) return;
    try {
      await submitClarification(activeSessionId, optionId, note, settings.accessToken);
      setPendingClarification(null);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `clarify-err-${Date.now()}`,
          role: "error",
          text: err instanceof Error ? err.message : String(err),
        },
      ]);
    }
  };

  const handleAbort = async () => {
    abortRef.current?.abort();
    if (activeSessionId) {
      await abortSessionTurn(activeSessionId, settings.accessToken);
    }
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-stone-50">
      <ThreadSidebar
        sessions={sessions}
        activeSessionId={activeSessionId}
        workbooks={workbooks}
        health={health}
        settings={settings}
        uploading={uploading}
        onSelectSession={loadSession}
        onCreateSession={handleCreateSession}
        onUploadFiles={handleUploadFiles}
        onUpdateSettings={setSettings}
      />
      <ChatStreamPane
        messages={messages}
        pendingClarification={pendingClarification}
        streaming={streaming}
        reasoningEffort={reasoningEffort}
        verifyPolicy={verifyPolicy}
        onChangeReasoningEffort={setReasoningEffort}
        onChangeVerifyPolicy={setVerifyPolicy}
        onSendMessage={handleSendMessage}
        onResolveClarification={handleResolveClarification}
        onAbort={handleAbort}
      />
      <ReportPreviewPane
        sessionId={activeSessionId}
        deliverables={deliverables}
        selectedFilename={selectedReport}
        reportHtml={reportHtml}
        highlightedQueryId={highlightedQueryId}
        onSelectDeliverable={handleSelectDeliverable}
        onJumpQuery={setHighlightedQueryId}
      />
    </div>
  );
}
export default App;
