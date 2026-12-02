import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, UserMessage } from "@earendil-works/pi-ai";
import { buildDeterministicLedgerAnchor } from "./compaction.js";
import { SessionLedger, type SerializedSessionLedger } from "./ledger.js";

export type RolloutRecordType =
  | "user_message"
  | "assistant_message"
  | "tool_call"
  | "tool_result"
  | "clarification"
  | "plan_update"
  | "compaction"
  | "critic_verdict";

export type SessionStatus = "active" | "completed" | "error" | "aborted";

export interface SessionMetaRecord {
  sessionId: string;
  workbookPath?: string;
  workbookName?: string;
  workbookSha256?: string;
  title: string;
  modelId: string;
  provider: string;
  createdAt: string;
  updatedAt: string;
  status: SessionStatus;
  turnCount: number;
  verify: boolean;
  ownerClientId?: string;
}

export interface RolloutRecord {
  seq: number;
  timestamp: string;
  type: RolloutRecordType;
  turnIndex?: number;
  payload: Record<string, unknown>;
}

export interface LoadedSessionBundle {
  sessionId: string;
  sessionDir: string;
  meta: SessionMetaRecord | null;
  ledger: SessionLedger | null;
  rollout: RolloutRecord[];
}

export function sanitizeSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    throw new Error("sessionId must not be empty");
  }
  const safe = trimmed.replace(/[^A-Za-z0-9._-]/g, "_");
  if (safe === "." || safe === ".." || safe.includes("..")) {
    throw new Error(`Invalid sessionId '${sessionId}'`);
  }
  return safe;
}

export function computeFileSha256Safe(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  try {
    if (!fs.existsSync(filePath)) return undefined;
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return undefined;
  }
}

export function defaultSessionsRoot(cwd = process.cwd()): string {
  return path.resolve(cwd, ".sheetlens", "sessions");
}

/**
 * File-backed session persistence store (`meta.json`, `rollout.jsonl`, `ledger.json`)
 * enabling lossless session listing, inspection, and DuckDB-backed `--resume`.
 */
export class SessionStore {
  readonly sessionsRoot: string;

  constructor(sessionsRoot = defaultSessionsRoot()) {
    this.sessionsRoot = path.resolve(sessionsRoot);
  }

  getSessionDir(sessionId: string): string {
    const safeId = sanitizeSessionId(sessionId);
    const resolved = path.resolve(this.sessionsRoot, safeId);
    const rel = path.relative(this.sessionsRoot, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Invalid session path for '${sessionId}'`);
    }
    return resolved;
  }

  ensureSessionDir(sessionId: string): string {
    const dir = this.getSessionDir(sessionId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  saveMeta(meta: SessionMetaRecord): void {
    const dir = this.ensureSessionDir(meta.sessionId);
    const metaPath = path.join(dir, "meta.json");
    const existingOwner = meta.ownerClientId ?? this.readMeta(meta.sessionId)?.ownerClientId;
    const merged: SessionMetaRecord = existingOwner ? { ...meta, ownerClientId: existingOwner } : meta;
    const tmpPath = path.join(dir, `.meta.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(merged, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, metaPath);
  }

  readMeta(sessionId: string): SessionMetaRecord | null {
    const dir = this.getSessionDir(sessionId);
    const metaPath = path.join(dir, "meta.json");
    if (!fs.existsSync(metaPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as SessionMetaRecord;
      return parsed && typeof parsed.sessionId === "string" ? parsed : null;
    } catch {
      return null;
    }
  }

  appendRollout(
    sessionId: string,
    entry: {
      type: RolloutRecordType;
      turnIndex?: number;
      payload: Record<string, unknown>;
      timestamp?: string;
    },
  ): RolloutRecord {
    const dir = this.ensureSessionDir(sessionId);
    const rolloutPath = path.join(dir, "rollout.jsonl");
    const existing = this.readRollout(sessionId);
    const nextSeq = existing.length > 0 ? existing[existing.length - 1].seq + 1 : 1;

    const record: RolloutRecord = {
      seq: nextSeq,
      timestamp: entry.timestamp ?? new Date().toISOString(),
      type: entry.type,
      ...(entry.turnIndex !== undefined ? { turnIndex: entry.turnIndex } : {}),
      payload: entry.payload,
    };

    fs.appendFileSync(rolloutPath, JSON.stringify(record) + "\n", "utf8");
    return record;
  }

  readRollout(sessionId: string): RolloutRecord[] {
    const dir = this.getSessionDir(sessionId);
    const rolloutPath = path.join(dir, "rollout.jsonl");
    if (!fs.existsSync(rolloutPath)) return [];
    const raw = fs.readFileSync(rolloutPath, "utf8");
    const records: RolloutRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as RolloutRecord;
        if (parsed && typeof parsed.type === "string") {
          records.push(parsed);
        }
      } catch {
        // Ignore trailing partial line if a crash occurred mid-write
      }
    }
    return records;
  }

  saveLedger(sessionId: string, ledger: SessionLedger): void {
    const dir = this.ensureSessionDir(sessionId);
    const ledgerPath = path.join(dir, "ledger.json");
    const tmpPath = path.join(dir, `.ledger.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(ledger.toJSON(), null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, ledgerPath);
  }

  loadLedger(sessionId: string): SessionLedger | null {
    const dir = this.getSessionDir(sessionId);
    const ledgerPath = path.join(dir, "ledger.json");
    if (!fs.existsSync(ledgerPath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(ledgerPath, "utf8")) as SerializedSessionLedger;
      return SessionLedger.fromJSON(raw);
    } catch {
      return null;
    }
  }

  loadSession(sessionId: string): LoadedSessionBundle | null {
    const dir = this.getSessionDir(sessionId);
    if (!fs.existsSync(dir)) return null;
    const meta = this.readMeta(sessionId);
    const ledger = this.loadLedger(sessionId);
    const rollout = this.readRollout(sessionId);
    if (!meta && !ledger && rollout.length === 0) {
      return null;
    }
    return {
      sessionId: meta?.sessionId ?? sanitizeSessionId(sessionId),
      sessionDir: dir,
      meta,
      ledger,
      rollout,
    };
  }

  listSessions(): SessionMetaRecord[] {
    if (!fs.existsSync(this.sessionsRoot)) return [];
    const entries = fs.readdirSync(this.sessionsRoot, { withFileTypes: true });
    const metas: SessionMetaRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const meta = this.readMeta(entry.name);
      if (meta) {
        metas.push(meta);
      }
    }
    metas.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return metas;
  }

  findLatestSession(filter?: { workbookPath?: string; workbookSha256?: string }): SessionMetaRecord | null {
    const sessions = this.listSessions();
    if (!filter) {
      return sessions[0] ?? null;
    }
    const targetPath = filter.workbookPath ? path.resolve(filter.workbookPath) : undefined;
    for (const s of sessions) {
      if (filter.workbookSha256 && s.workbookSha256 === filter.workbookSha256) {
        return s;
      }
      if (targetPath && s.workbookPath && path.resolve(s.workbookPath) === targetPath) {
        return s;
      }
    }
    return null;
  }
}

/**
 * Reconstructs compact resume context messages from a persisted session bundle
 * so follow-up turns reuse verified Canonical Tables and `query_id`s in `session.duckdb`
 * without re-parsing or re-normalizing.
 */
export function buildResumedContextMessages(
  bundle: LoadedSessionBundle,
  model: Model<Api>,
): AgentMessage[] {
  const lines: string[] = [
    `## RESUMED SESSION (${bundle.sessionId})`,
  ];
  if (bundle.meta) {
    lines.push(
      `- workbook: \`${bundle.meta.workbookName ?? bundle.meta.workbookPath ?? "unknown"}\``,
      `- previous turns: ${bundle.meta.turnCount} (status=${bundle.meta.status})`,
    );
  }

  const recentConversations: string[] = [];
  for (const rec of bundle.rollout) {
    if (rec.type === "user_message" && typeof rec.payload.text === "string") {
      recentConversations.push(`- USER: ${rec.payload.text.slice(0, 400)}`);
    } else if (rec.type === "assistant_message" && typeof rec.payload.text === "string" && rec.payload.text.trim()) {
      recentConversations.push(`- ASSISTANT: ${rec.payload.text.trim().slice(0, 600)}`);
    }
  }
  if (recentConversations.length > 0) {
    lines.push("", "### Prior Conversation Summary", ...recentConversations.slice(-8));
  }

  if (bundle.ledger) {
    lines.push(
      "",
      "### Restored SessionLedger & Re-Attached DuckDB State",
      "The persistent session.duckdb has been re-attached. All active Canonical Tables and cached query_ids listed below are already live and queryable via query_canonical without re-normalizing:",
      "",
      buildDeterministicLedgerAnchor(bundle.ledger),
    );
  }

  const resumeUser: UserMessage = {
    role: "user",
    content: lines.join("\n"),
    timestamp: Date.now(),
  };

  const resumeAssistant: AssistantMessage = {
    role: "assistant",
    content: [
      {
        type: "text",
        text: "Session state and SessionLedger restored. Ready for follow-up queries over the re-attached DuckDB session.",
      },
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };

  return [resumeUser, resumeAssistant];
}
