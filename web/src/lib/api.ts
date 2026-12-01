export type ByokProvider =
  | "openai"
  | "anthropic"
  | "deepseek"
  | "google"
  | "openrouter"
  | "custom";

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
}

export interface HealthResponse {
  status: string;
  libreoffice: { available: boolean; path: string | null; tier: string };
  cjkFonts: { available: boolean; fonts: string[] };
  playwright: { available: boolean };
  tiers: {
    formulaRecalc: string;
    cjkFontFidelity: string;
    visualSelfCheck: string;
  };
  authRequired: boolean;
  allowPrivateBaseUrl: boolean;
  maxUploadMb: number;
  webUi: string;
}

export interface WorkbookEntry {
  workbook_id: string;
  filename: string;
  sheet_names: string[];
  fast_path?: boolean;
  has_complex_objects?: boolean;
  recalc_status?: string;
}

export interface DeliverableEntry {
  format: string;
  filename: string;
  url: string;
  downloadUrl: string;
  previewUrl: string;
}

export interface SessionSummary {
  sessionId: string;
  title: string;
  workbookName: string;
  status: string;
  updatedAt: string;
  turnCount: number;
}

export interface ClarificationOption {
  id: string;
  label: string;
  impact: string;
}

export interface PendingClarification {
  toolCallId: string;
  ambiguity_type: string;
  summary_with_findings: string;
  options: ClarificationOption[];
  default_option_id: string;
}

export interface SessionSnapshot {
  sessionId: string;
  title: string;
  status: string;
  workbookName: string;
  workbooks?: WorkbookEntry[];
  sheets: string[];
  answerText: string;
  deliverables: DeliverableEntry[];
  pendingClarification: PendingClarification | null;
  ledger?: {
    queries?: Record<string, { query_id: string; sql: string; total_rows: number; provenance?: unknown }>;
    tables?: Record<string, { table_id: string; sheet: string; source_range: string; row_count: number }>;
  };
  error: string | null;
}

export interface SseFrame {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

const BYOK_STORAGE_KEY = "sheetlens_v2_byok_settings";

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
};

export function loadByokSettings(): ByokSettings {
  try {
    const raw =
      window.sessionStorage.getItem(BYOK_STORAGE_KEY) ??
      window.localStorage.getItem(BYOK_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_BYOK_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<ByokSettings>;
    return { ...DEFAULT_BYOK_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_BYOK_SETTINGS };
  }
}

export function saveByokSettings(settings: ByokSettings): void {
  const serialized = JSON.stringify(settings);
  if (settings.storageMode === "local") {
    window.localStorage.setItem(BYOK_STORAGE_KEY, serialized);
    window.sessionStorage.removeItem(BYOK_STORAGE_KEY);
  } else {
    window.sessionStorage.setItem(BYOK_STORAGE_KEY, serialized);
    window.localStorage.removeItem(BYOK_STORAGE_KEY);
  }
}

export function clearByokSecrets(): ByokSettings {
  window.sessionStorage.removeItem(BYOK_STORAGE_KEY);
  window.localStorage.removeItem(BYOK_STORAGE_KEY);
  return { ...DEFAULT_BYOK_SETTINGS };
}

function authHeaders(accessToken?: string): Record<string, string> {
  const token = accessToken?.trim();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export async function fetchHealth(): Promise<HealthResponse> {
  const res = await fetch("/api/health");
  if (!res.ok) throw new Error(`Health check failed: HTTP ${res.status}`);
  return (await res.json()) as HealthResponse;
}

export async function testProvider(settings: ByokSettings): Promise<{
  ok: boolean;
  message: string;
  errorCode?: string;
  latencyMs?: number;
}> {
  const res = await fetch("/api/providers/test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(settings.accessToken),
    },
    body: JSON.stringify({
      provider: settings.provider,
      modelId: settings.modelId,
      baseUrl: settings.baseUrl || undefined,
      apiKey: settings.apiKey || undefined,
    }),
  });
  return (await res.json()) as {
    ok: boolean;
    message: string;
    errorCode?: string;
    latencyMs?: number;
  };
}

export async function fetchSessions(accessToken?: string): Promise<SessionSummary[]> {
  const res = await fetch("/api/sessions", { headers: authHeaders(accessToken) });
  if (!res.ok) throw new Error(`Failed to load sessions: HTTP ${res.status}`);
  const data = (await res.json()) as { sessions: SessionSummary[] };
  return data.sessions ?? [];
}

export async function createEmptySession(
  title: string,
  accessToken?: string,
): Promise<{ sessionId: string }> {
  const res = await fetch("/api/sessions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(accessToken),
    },
    body: JSON.stringify({ title }),
  });
  const data = (await res.json()) as { sessionId?: string; error?: string };
  if (!res.ok || !data.sessionId) {
    throw new Error(data.error || `Failed to create session (HTTP ${res.status})`);
  }
  return { sessionId: data.sessionId };
}

export async function fetchSessionSnapshot(
  sessionId: string,
  accessToken?: string,
): Promise<SessionSnapshot> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    headers: authHeaders(accessToken),
  });
  if (!res.ok) throw new Error(`Failed to fetch session: HTTP ${res.status}`);
  return (await res.json()) as SessionSnapshot;
}

export async function uploadWorkbooks(
  sessionId: string,
  files: FileList | File[],
  accessToken?: string,
): Promise<{ workbooks: WorkbookEntry[] }> {
  const fd = new FormData();
  for (const file of Array.from(files)) {
    fd.append("files", file, file.name);
  }
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/workbooks`, {
    method: "POST",
    headers: authHeaders(accessToken),
    body: fd,
  });
  const data = (await res.json()) as { workbooks?: WorkbookEntry[]; error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Workbook upload failed (HTTP ${res.status})`);
  }
  return { workbooks: data.workbooks ?? [] };
}

async function extractHttpErrorMessage(res: Response, fallback: string): Promise<string> {
  const rawText = await res.text();
  if (rawText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawText) as { error?: string };
      if (parsed.error) return parsed.error;
    } catch (err) {
      console.warn("[SheetLens UI] Failed to parse JSON error payload:", err);
    }
  }
  return rawText.trim() || fallback;
}

export async function submitClarification(
  sessionId: string,
  optionId: string,
  note: string,
  accessToken?: string,
): Promise<void> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/clarify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders(accessToken),
    },
    body: JSON.stringify({ optionId, note: note || undefined }),
  });
  if (!res.ok) {
    throw new Error(await extractHttpErrorMessage(res, `Clarification failed (HTTP ${res.status})`));
  }
}

export async function abortSessionTurn(sessionId: string, accessToken?: string): Promise<void> {
  await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
    method: "POST",
    headers: authHeaders(accessToken),
  });
}

export async function fetchArtifactText(
  sessionId: string,
  filename: string,
  accessToken?: string,
): Promise<string> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(filename)}`,
    { headers: authHeaders(accessToken) },
  );
  if (!res.ok) throw new Error(`Artifact fetch failed: HTTP ${res.status}`);
  return res.text();
}

export async function streamChatTurn(
  sessionId: string,
  params: {
    prompt: string;
    settings: ByokSettings;
    reasoningEffort: string;
    verifyPolicy: string;
  },
  onFrame: (frame: SseFrame) => void,
  signal?: AbortSignal,
): Promise<void> {
  const body: Record<string, unknown> = {
    prompt: params.prompt,
    reasoningEffort: params.reasoningEffort,
    verifyPolicy: params.verifyPolicy,
    verify: params.verifyPolicy !== "off",
  };
  if (params.settings.modelId.trim()) {
    body.provider = params.settings.provider;
    body.modelId = params.settings.modelId.trim();
    if (params.settings.baseUrl.trim()) body.baseUrl = params.settings.baseUrl.trim();
    if (params.settings.apiKey.trim()) body.apiKey = params.settings.apiKey.trim();
  }
  if (params.settings.reportModelId.trim()) {
    body.reportModel = {
      provider: params.settings.reportProvider || params.settings.provider,
      modelId: params.settings.reportModelId.trim(),
      ...(params.settings.reportBaseUrl.trim() ? { baseUrl: params.settings.reportBaseUrl.trim() } : {}),
      ...(params.settings.reportApiKey.trim() ? { apiKey: params.settings.reportApiKey.trim() } : {}),
    };
  }

  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/chat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...authHeaders(params.settings.accessToken),
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok || !res.body) {
    throw new Error(await extractHttpErrorMessage(res, `Chat request failed (HTTP ${res.status})`));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let splitIdx = buffer.indexOf("\n\n");
    while (splitIdx !== -1) {
      const rawBlock = buffer.slice(0, splitIdx).trim();
      buffer = buffer.slice(splitIdx + 2);
      splitIdx = buffer.indexOf("\n\n");

      if (!rawBlock) continue;
      let id: string | undefined;
      let event = "message";
      const dataLines: string[] = [];
      for (const line of rawBlock.split("\n")) {
        if (line.startsWith("id:")) id = line.slice(3).trim();
        else if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length > 0) {
        try {
          const data = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
          onFrame({ id, event, data });
        } catch {
          // ignore malformed SSE chunk
        }
      }
    }
  }
}
