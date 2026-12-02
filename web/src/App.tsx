import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  abortSessionTurn,
  applySessionRecipe,
  createEmptySession,
  downloadSessionBundleZip,
  exportSessionRecipe,
  fetchArtifactText,
  fetchHealth,
  fetchQueryProvenance,
  fetchReportVersions,
  fetchSessionSnapshot,
  fetchSessions,
  loadByokSettings,
  rollbackReportVersion,
  saveByokSettings,
  streamChatTurn,
  submitClarification,
  uploadReferenceStyle,
  uploadWorkbooks,
  type AuditTrailerView,
  type ByokSettings,
  type CriticVerdictRecord,
  type DeliverableEntry,
  type HealthResponse,
  type LedgerTableView,
  type PendingClarification,
  type RecipeSchemaDriftView,
  type ReferenceStyleSummary,
  type ReportVersionRecord,
  type SessionSummary,
  type SourceCellCoord,
  type TableRecipeView,
  type WorkbookEntry,
} from "./lib/api";
import { t, type UiLocale } from "./lib/i18n";
import {
  resolveProvenanceHighlights,
  resolveReconJump,
  type GridSelectionChip,
  type RightInspectorTab,
  type SourceGridHighlightState,
} from "./lib/workbench-state";
import { AuditRiskTab } from "./components/AuditRiskTab";
import { ChatStreamPane, type ChatTimelineItem } from "./components/ChatStreamPane";
import { DerivedGridTab } from "./components/DerivedGridTab";
import { ReportPreviewPane } from "./components/ReportPreviewPane";
import { SettingsModal } from "./components/SettingsModal";
import { SourceGridTab } from "./components/SourceGridTab";
import { ThreadSidebar } from "./components/ThreadSidebar";

function buildAutoSessionTitle(files?: File[], prompt?: string, locale: UiLocale = "zh"): string {
  if (files && files.length > 0) {
    const names = files.map((f) => f.name).filter(Boolean);
    if (names.length === 1) return names[0];
    if (names.length === 2) return `${names[0]} + ${names[1]}`;
    return `${names[0]} 等 ${names.length} 张表`;
  }
  if (prompt && prompt.trim()) {
    const compact = prompt.trim().replace(/\s+/g, " ");
    return compact.length > 26 ? `${compact.slice(0, 26)}…` : compact;
  }
  return locale === "zh" ? "新表格分析" : "New Analysis";
}

export function App() {
  const [settings, setSettings] = useState<ByokSettings>(() => loadByokSettings());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [workbooks, setWorkbooks] = useState<WorkbookEntry[]>([]);
  const [tables, setTables] = useState<Record<string, LedgerTableView>>({});
  const [auditTrailer, setAuditTrailer] = useState<AuditTrailerView | null>(null);
  const [criticVerdicts, setCriticVerdicts] = useState<CriticVerdictRecord[]>([]);
  const [deliverables, setDeliverables] = useState<DeliverableEntry[]>([]);
  const [reportVersions, setReportVersions] = useState<ReportVersionRecord[]>([]);
  const [activeReportVersion, setActiveReportVersion] = useState<number | null>(null);
  const [referenceStyle, setReferenceStyle] = useState<ReferenceStyleSummary | null>(null);
  const [activeRecipe, setActiveRecipe] = useState<TableRecipeView | null>(null);
  const [recipeDrift, setRecipeDrift] = useState<RecipeSchemaDriftView | null>(null);
  const [selectedReport, setSelectedReport] = useState<string | null>(null);
  const [reportHtml, setReportHtml] = useState("");
  const [activeTab, setActiveTab] = useState<RightInspectorTab>("source");
  const [rightPaneOpen, setRightPaneOpen] = useState(false);
  const [sourceHighlight, setSourceHighlight] = useState<SourceGridHighlightState | null>(null);
  const [highlightedQueryId, setHighlightedQueryId] = useState<string | null>(null);
  const [selectionChips, setSelectionChips] = useState<GridSelectionChip[]>([]);
  const [activePlaybooks, setActivePlaybooks] = useState<string[]>([]);
  const [messages, setMessages] = useState<ChatTimelineItem[]>([]);
  const [pendingClarification, setPendingClarification] = useState<PendingClarification | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [reasoningEffort, setReasoningEffort] = useState("medium");
  const [verifyPolicy, setVerifyPolicy] = useState("smart");
  const abortRef = useRef<AbortController | null>(null);

  const locale: UiLocale = settings.locale;

  const updateSettings = useCallback((next: ByokSettings) => {
    saveByokSettings(next);
    setSettings(next);
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const list = await fetchSessions(settings.accessToken);
      setSessions(list);
    } catch (err) {
      console.warn("[SheetLens UI] Could not refresh sessions:", err);
    }
  }, [settings.accessToken]);

  const activeSessionTitle = useMemo(() => {
    if (!activeSessionId) return undefined;
    const found = sessions.find((s) => s.sessionId === activeSessionId);
    const raw = (found?.title || "").trim();
    if (raw && raw !== "New Workbook Session") return raw;
    if (workbooks.length === 1) return workbooks[0].filename;
    if (workbooks.length > 1) return `${workbooks[0].filename} + ${workbooks[1].filename}`;
    return found?.workbookName || undefined;
  }, [activeSessionId, sessions, workbooks]);

  const loadSession = useCallback(
    async (sessionId: string) => {
      setActiveSessionId(sessionId);
      setHighlightedQueryId(null);
      setSourceHighlight(null);
      setSelectionChips([]);
      setActivePlaybooks([]);
      try {
        const snap = await fetchSessionSnapshot(sessionId, settings.accessToken);
        const wbs = snap.workbooks ?? [];
        const delivs = snap.deliverables ?? [];
        setWorkbooks(wbs);
        setTables(snap.ledger?.tables ?? {});
        setAuditTrailer(snap.auditTrailer ?? null);
        setCriticVerdicts(snap.ledger?.criticVerdicts ?? snap.auditTrailer?.critic_verdicts ?? []);
        setDeliverables(delivs);
        setReportVersions(snap.reportVersions ?? []);
        setActiveReportVersion(snap.activeReportVersion ?? null);
        setReferenceStyle(snap.referenceStyle ?? null);
        setActiveRecipe(snap.activeRecipe ?? null);
        setRecipeDrift(snap.recipeDrift ?? null);
        setPendingClarification(snap.pendingClarification ?? null);
        setRightPaneOpen(wbs.length > 0 || delivs.length > 0);
        if (snap.answerText) {
          setMessages([{ id: `snap-${sessionId}`, role: "assistant", text: snap.answerText }]);
        } else {
          setMessages([]);
        }
        const firstHtml = delivs.find((d) => d.filename.toLowerCase().endsWith(".html"));
        if (firstHtml) {
          setSelectedReport(firstHtml.filename);
          const html = await fetchArtifactText(sessionId, firstHtml.filename, settings.accessToken);
          setReportHtml(html);
        } else {
          setSelectedReport(null);
          setReportHtml("");
        }
      } catch (err) {
        console.error("[SheetLens UI] Failed to load session:", err);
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

  const ensureSession = async (initialTitle?: string): Promise<string> => {
    if (activeSessionId) return activeSessionId;
    const title = initialTitle || (locale === "zh" ? "新表格分析" : "New Analysis");
    const { sessionId } = await createEmptySession(title, settings.accessToken);
    setActiveSessionId(sessionId);
    setWorkbooks([]);
    setTables({});
    setDeliverables([]);
    setReportVersions([]);
    setActiveReportVersion(null);
    setReferenceStyle(null);
    setReportHtml("");
    setMessages([]);
    await refreshSessions();
    return sessionId;
  };

  const handleCreateSession = async () => {
    try {
      const title = locale === "zh" ? "新表格分析" : "New Analysis";
      const { sessionId } = await createEmptySession(title, settings.accessToken);
      setActiveSessionId(sessionId);
      setWorkbooks([]);
      setTables({});
      setAuditTrailer(null);
      setCriticVerdicts([]);
      setDeliverables([]);
      setReportVersions([]);
      setActiveReportVersion(null);
      setReferenceStyle(null);
      setActiveRecipe(null);
      setRecipeDrift(null);
      setSelectedReport(null);
      setReportHtml("");
      setSourceHighlight(null);
      setHighlightedQueryId(null);
      setSelectionChips([]);
      setActivePlaybooks([]);
      setMessages([]);
      setPendingClarification(null);
      setActiveTab("source");
      setRightPaneOpen(false);
      await refreshSessions();
    } catch (err) {
      console.error("[SheetLens UI] Failed to create session:", err);
      setMessages([
        {
          id: `err-${Date.now()}`,
          role: "error",
          text: err instanceof Error ? err.message : String(err),
        },
      ]);
    }
  };

  const handleUploadFiles = async (files: FileList | File[]) => {
    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;
    setUploading(true);
    try {
      const sid = await ensureSession(buildAutoSessionTitle(fileArray, undefined, locale));
      const res = await uploadWorkbooks(sid, fileArray, settings.accessToken);
      setWorkbooks(res.workbooks);
      setActiveTab("source");
      setRightPaneOpen(true);
      await refreshSessions();
    } catch (err) {
      console.error("[SheetLens UI] Workbook upload failed:", err);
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

  const handleUploadReferenceStyle = async (payload: {
    kind: "html" | "text" | "screenshot_description";
    content: string;
    label?: string;
  }) => {
    const sid = await ensureSession();
    const res = await uploadReferenceStyle(sid, payload, settings.accessToken);
    setReferenceStyle(res.referenceStyle);
  };

  const handleExportRecipe = async (name?: string) => {
    const sid = await ensureSession();
    const res = await exportSessionRecipe(sid, name ? { name } : {}, settings.accessToken);
    return { filename: res.filename, recipe: res.recipe };
  };

  const handleApplyRecipe = async (rawRecipe: string) => {
    const sid = await ensureSession();
    const res = await applySessionRecipe(sid, rawRecipe, settings.accessToken);
    setActiveRecipe(res.recipe);
    setRecipeDrift(res.drift);
    if (res.preloadedPlaybooks.length > 0) {
      setActivePlaybooks((prev) => [...new Set([...prev, ...res.preloadedPlaybooks])]);
    }
    return { recipe: res.recipe, drift: res.drift };
  };

  const handleDownloadBundleZip = async () => {
    if (!activeSessionId) return;
    await downloadSessionBundleZip(activeSessionId, settings.accessToken);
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

  const handleRollbackVersion = async (version: number) => {
    if (!activeSessionId) return;
    const res = await rollbackReportVersion(activeSessionId, version, settings.accessToken);
    setReportHtml(res.html);
    setSelectedReport(res.filename);
    setActiveReportVersion(res.activeVersion);
    setReportVersions(res.versions);
  };

  // Tri-linked jump: clicking [q_01] from Chat, Report iframe, or Critic finding -> Source Grid highlight!
  const handleJumpQuery = useCallback(
    async (queryId: string) => {
      setHighlightedQueryId(queryId);
      setActiveTab("source");
      setRightPaneOpen(true);
      if (!activeSessionId) return;
      try {
        const prov = await fetchQueryProvenance(activeSessionId, queryId, settings.accessToken);
        setSourceHighlight(resolveProvenanceHighlights(prov));
      } catch (err) {
        console.warn(`[SheetLens UI] Could not resolve provenance for ${queryId}:`, err);
      }
    },
    [activeSessionId, settings.accessToken],
  );

  // Tri-linked jump: clicking a source coordinate in 4-Bucket Reconciliation -> Source Grid highlight!
  const handleJumpToSourceCoord = useCallback((coord: SourceCellCoord, label?: string) => {
    setSourceHighlight(resolveReconJump(coord, label));
    setActiveTab("source");
    setRightPaneOpen(true);
  }, []);

  const handleAddSelectionChip = useCallback((chip: GridSelectionChip) => {
    setSelectionChips((prev) => (prev.some((c) => c.id === chip.id) ? prev : [...prev, chip]));
  }, []);

  const handleSendMessage = async (prompt: string) => {
    const sid = await ensureSession(buildAutoSessionTitle(undefined, prompt, locale));
    const userMsgId = `user-${Date.now()}`;
    const assistantMsgId = `asst-${Date.now()}`;
    setMessages((prev) => [...prev, { id: userMsgId, role: "user", text: prompt }]);
    setStreaming(true);

    const ac = new AbortController();
    abortRef.current = ac;

    try {
      await streamChatTurn(
        sid,
        {
          prompt,
          settings,
          reasoningEffort,
          verifyPolicy,
          preloadPlaybooks: activePlaybooks,
        },
        (frame) => {
          if (frame.event === "message_update") {
            const actor = String(frame.data.actor ?? "analyst");
            if (actor !== "analyst") return;
            const fullText = String(frame.data.fullText ?? "");
            if (!fullText) return;
            setMessages((prev) => {
              const withoutCurrent = prev.filter((m) => m.id !== assistantMsgId);
              return [...withoutCurrent, { id: assistantMsgId, role: "assistant", text: fullText }];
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
          } else if (frame.event === "critic_verdict") {
            const all = frame.data.allVerdicts as CriticVerdictRecord[] | undefined;
            if (all) setCriticVerdicts(all);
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
            const wbs = frame.data.workbooks as WorkbookEntry[] | undefined;
            const trailer = frame.data.auditTrailer as AuditTrailerView | undefined;
            const finalAnswer = typeof frame.data.answerText === "string" ? frame.data.answerText : "";
            if (finalAnswer.trim()) {
              setMessages((prev) => {
                const withoutCurrent = prev.filter((m) => m.id !== assistantMsgId);
                return [...withoutCurrent, { id: assistantMsgId, role: "assistant", text: finalAnswer }];
              });
            }
            setDeliverables(delivs);
            if (wbs && wbs.length > 0) setWorkbooks(wbs);
            if (trailer) setAuditTrailer(trailer);

            void fetchSessionSnapshot(sid, settings.accessToken)
              .then((snap) => {
                setTables(snap.ledger?.tables ?? {});
                setCriticVerdicts(snap.ledger?.criticVerdicts ?? snap.auditTrailer?.critic_verdicts ?? []);
                setReportVersions(snap.reportVersions ?? []);
                setActiveReportVersion(snap.activeReportVersion ?? null);
              })
              .catch((e) => console.warn("[SheetLens UI] Post-turn snapshot refresh failed:", e));

            const htmlDoc = [...delivs].reverse().find((d) => d.filename.toLowerCase().endsWith(".html"));
            const spreadsheetDoc = [...delivs].reverse().find((d) => {
              const l = d.filename.toLowerCase();
              return l.endsWith(".xlsx") || l.endsWith(".xlsm") || l.endsWith(".csv");
            });

            if (htmlDoc) {
              setSelectedReport(htmlDoc.filename);
              setActiveTab("report");
              setRightPaneOpen(true);
              void fetchArtifactText(sid, htmlDoc.filename, settings.accessToken)
                .then(setReportHtml)
                .catch((e) => console.warn("[SheetLens UI] Could not load report:", e));
              void fetchReportVersions(sid, settings.accessToken)
                .then((rv) => {
                  setReportVersions(rv.versions);
                  setActiveReportVersion(rv.activeVersion);
                })
                .catch((e) => console.warn("[SheetLens UI] Could not load report versions:", e));
            } else if (spreadsheetDoc) {
              setActiveTab("derived");
              setRightPaneOpen(true);
            }
          }
        },
        ac.signal,
      );
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        console.error("[SheetLens UI] Chat turn failed:", err);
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
      console.error("[SheetLens UI] Failed to submit clarification:", err);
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

  const derivedCount = deliverables.filter((d) => {
    const l = d.filename.toLowerCase();
    return l.endsWith(".xlsx") || l.endsWith(".xlsm") || l.endsWith(".csv");
  }).length;
  const htmlCount = deliverables.filter((d) => d.filename.toLowerCase().endsWith(".html")).length;
  const userDeliverableCount = derivedCount + htmlCount;

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#fafaf9]">
      <ThreadSidebar
        sessions={sessions}
        activeSessionId={activeSessionId}
        workbooks={workbooks}
        referenceStyle={referenceStyle}
        activeRecipe={activeRecipe}
        recipeDrift={recipeDrift}
        health={health}
        settings={settings}
        uploading={uploading}
        onSelectSession={loadSession}
        onCreateSession={handleCreateSession}
        onUploadFiles={handleUploadFiles}
        onUploadReferenceStyle={handleUploadReferenceStyle}
        onExportRecipe={handleExportRecipe}
        onApplyRecipe={handleApplyRecipe}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <ChatStreamPane
        sessionTitle={activeSessionTitle}
        messages={messages}
        pendingClarification={pendingClarification}
        streaming={streaming}
        uploading={uploading}
        workbooks={workbooks}
        deliverableCount={userDeliverableCount}
        rightPaneOpen={rightPaneOpen}
        settings={settings}
        reasoningEffort={reasoningEffort}
        verifyPolicy={verifyPolicy}
        selectionChips={selectionChips}
        activePlaybooks={activePlaybooks}
        onToggleRightPane={() => setRightPaneOpen((v) => !v)}
        onTogglePlaybook={(id) =>
          setActivePlaybooks((prev) =>
            prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id],
          )
        }
        onRemoveSelectionChip={(id) =>
          setSelectionChips((prev) => prev.filter((c) => c.id !== id))
        }
        onClearSelectionChips={() => setSelectionChips([])}
        onUploadFiles={handleUploadFiles}
        onUploadReferenceStyle={handleUploadReferenceStyle}
        onChangeReasoningEffort={setReasoningEffort}
        onChangeVerifyPolicy={setVerifyPolicy}
        onQuickSwitchModel={(modelId) => updateSettings({ ...settings, modelId })}
        onToggleLocale={(nextLocale) => updateSettings({ ...settings, locale: nextLocale })}
        onOpenSettings={() => setSettingsOpen(true)}
        onJumpQuery={(qid) => void handleJumpQuery(qid)}
        onSendMessage={handleSendMessage}
        onResolveClarification={handleResolveClarification}
        onAbort={handleAbort}
      />

      {/* Adaptive Claude/ChatGPT-Canvas Style Right Inspector */}
      {rightPaneOpen && (
        <section className="flex h-full w-[46%] min-w-[400px] flex-col border-l border-stone-200/90 bg-white">
          <nav
            aria-label="Tri-Linked Inspector Tabs"
            className="flex items-center justify-between border-b border-stone-200 bg-stone-50/90 px-2 pt-1.5"
          >
            <div className="flex items-center">
              {(
                [
                  { id: "source", label: t(locale, "tab.sourceGrid"), badge: workbooks.length },
                  { id: "derived", label: t(locale, "tab.derivedGrid"), badge: derivedCount },
                  {
                    id: "report",
                    label: t(locale, "tab.reportPreview"),
                    badge: reportVersions.length || htmlCount,
                  },
                  { id: "audit", label: t(locale, "tab.auditRisk"), badge: criticVerdicts.length },
                ] as const
              ).map((tab) => {
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`flex items-center gap-1.5 rounded-t-lg border-x border-t px-3 py-2 text-xs font-medium transition ${
                      active
                        ? "border-stone-200 bg-white text-stone-900"
                        : "border-transparent text-stone-500 hover:text-stone-800"
                    }`}
                  >
                    <span>{tab.label}</span>
                    {tab.badge > 0 && (
                      <span className="rounded-full bg-stone-200/80 px-1.5 py-0.5 text-[10px] font-semibold text-stone-700">
                        {tab.badge}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            {activeSessionId && userDeliverableCount > 0 && (
              <button
                type="button"
                onClick={() => void handleDownloadBundleZip()}
                title={t(locale, "audit.downloadBundleZip")}
                className="mb-1 rounded-lg border border-stone-300 bg-white px-2.5 py-1 text-[11px] font-medium text-stone-700 transition hover:bg-stone-100"
              >
                📦 {locale === "zh" ? "打包下载" : ".zip"}
              </button>
            )}
          </nav>

          <div className="min-h-0 flex-1 overflow-hidden">
            {activeTab === "source" && (
              <SourceGridTab
                sessionId={activeSessionId}
                workbooks={workbooks}
                tables={tables}
                highlight={sourceHighlight}
                accessToken={settings.accessToken}
                locale={locale}
                onAddSelectionChip={handleAddSelectionChip}
                onClearHighlight={() => {
                  setSourceHighlight(null);
                  setHighlightedQueryId(null);
                }}
              />
            )}

            {activeTab === "derived" && (
              <DerivedGridTab
                sessionId={activeSessionId}
                deliverables={deliverables}
                accessToken={settings.accessToken}
                locale={locale}
                onPromotedWorkbooks={setWorkbooks}
                onJumpToSourceCoord={handleJumpToSourceCoord}
              />
            )}

            {activeTab === "report" && (
              <ReportPreviewPane
                sessionId={activeSessionId}
                deliverables={deliverables}
                selectedFilename={selectedReport}
                reportHtml={reportHtml}
                reportVersions={reportVersions}
                activeReportVersion={activeReportVersion}
                highlightedQueryId={highlightedQueryId}
                locale={locale}
                onSelectDeliverable={handleSelectDeliverable}
                onRollbackVersion={handleRollbackVersion}
                onJumpQuery={(qid) => void handleJumpQuery(qid)}
              />
            )}

            {activeTab === "audit" && (
              <AuditRiskTab
                sessionId={activeSessionId}
                deliverables={deliverables}
                auditTrailer={auditTrailer}
                tables={tables}
                criticVerdicts={criticVerdicts}
                locale={locale}
                onJumpQuery={(qid) => void handleJumpQuery(qid)}
                onDownloadBundleZip={handleDownloadBundleZip}
              />
            )}
          </div>
        </section>
      )}

      <SettingsModal
        open={settingsOpen}
        settings={settings}
        health={health}
        onUpdateSettings={updateSettings}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}

export default App;
