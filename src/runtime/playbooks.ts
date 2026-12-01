import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonObject } from "@earendil-works/pi-ai";
import { obj, str, type Static } from "@earendil-works/pi-schema";

export const LOAD_PLAYBOOK_TOOL_NAME = "load_playbook" as const;

export const BUILTIN_PLAYBOOK_NAMES = [
  "dirty-table-audit",
  "multi-table-consolidate",
  "reconciliation-check",
  "excel-craft-builder",
  "executive-report-design",
] as const;

export type BuiltinPlaybookName = (typeof BUILTIN_PLAYBOOK_NAMES)[number];

export const LoadPlaybookParamsSchema = obj({
  name: str({
    minLength: 1,
    description:
      "Exact playbook name from the Available Domain Playbooks catalog (e.g., 'dirty-table-audit', 'reconciliation-check', 'excel-craft-builder').",
  }),
});

export type LoadPlaybookParams = Static<typeof LoadPlaybookParamsSchema>;

export interface PlaybookMeta {
  name: string;
  description: string;
  triggers: string[];
  version: string;
  source: "builtin" | "custom";
  path: string;
}

export interface PlaybookCatalogEntry {
  name: string;
  description: string;
  triggers: string[];
  version: string;
  source: "builtin" | "custom";
}

export interface PlaybookDocument {
  meta: PlaybookMeta;
  body: string;
}

export interface DiscoverPlaybooksOptions {
  builtinDir?: string;
  customDir?: string | null;
  env?: NodeJS.ProcessEnv;
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'");
  }
  return trimmed;
}

function parseInlineArray(raw: string): string[] {
  const inner = raw.trim().slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === "\\" && i + 1 < inner.length) {
        current += inner[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ",") {
      const val = stripQuotes(current);
      if (val) items.push(val);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = stripQuotes(current);
  if (tail) items.push(tail);
  return items;
}

/**
 * Parses Markdown with YAML frontmatter (`--- ... ---`) into metadata + body.
 * Requires `name`, `description`, `triggers`, and `version`.
 */
export function parsePlaybookMarkdown(
  raw: string,
  sourcePath: string,
  source: "builtin" | "custom",
): PlaybookDocument {
  const normalized = raw.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    throw new Error(`Playbook '${sourcePath}' is missing valid YAML frontmatter (--- ... ---).`);
  }

  const frontmatterRaw = match[1];
  const body = match[2].trim();

  const scalars: Record<string, string> = {};
  const lists: Record<string, string[]> = {};
  let currentListKey: string | null = null;

  for (const line of frontmatterRaw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    if (currentListKey && /^\s*-\s+/.test(line)) {
      const itemText = line.replace(/^\s*-\s+/, "").trim();
      const val = stripQuotes(itemText);
      if (val) {
        lists[currentListKey].push(val);
      }
      continue;
    }

    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) {
      continue;
    }
    const key = kvMatch[1].trim();
    const rest = kvMatch[2].trim();

    if (rest === "") {
      currentListKey = key;
      lists[key] = lists[key] ?? [];
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      currentListKey = null;
      lists[key] = parseInlineArray(rest);
    } else {
      currentListKey = null;
      scalars[key] = stripQuotes(rest);
    }
  }

  const name = scalars.name?.trim() ?? "";
  const description = scalars.description?.trim() ?? "";
  const version = scalars.version?.trim() ?? "";
  const triggers =
    lists.triggers && lists.triggers.length > 0
      ? lists.triggers
      : scalars.triggers
        ? scalars.triggers
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

  if (!name) {
    throw new Error(`Playbook '${sourcePath}' frontmatter is missing required field 'name'.`);
  }
  if (!description) {
    throw new Error(`Playbook '${sourcePath}' frontmatter is missing required field 'description'.`);
  }
  if (triggers.length === 0) {
    throw new Error(`Playbook '${sourcePath}' frontmatter is missing required field 'triggers'.`);
  }
  if (!version) {
    throw new Error(`Playbook '${sourcePath}' frontmatter is missing required field 'version'.`);
  }
  if (!body) {
    throw new Error(`Playbook '${sourcePath}' has an empty markdown body.`);
  }

  return {
    meta: {
      name,
      description,
      triggers,
      version,
      source,
      path: sourcePath,
    },
    body,
  };
}

export function resolveDefaultPlaybooksDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../playbooks"),
    path.resolve(here, "../../../playbooks"),
    path.resolve(process.cwd(), "playbooks"),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      return dir;
    }
  }
  return candidates[0];
}

function loadPlaybooksFromDirectory(
  dirPath: string,
  source: "builtin" | "custom",
): PlaybookDocument[] {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return [];
  }
  const stat = fs.statSync(dirPath);
  if (!stat.isDirectory()) {
    return [];
  }
  const entries = fs
    .readdirSync(dirPath)
    .filter((f) => f.toLowerCase().endsWith(".md"))
    .sort((a, b) => a.localeCompare(b));

  const docs: PlaybookDocument[] = [];
  for (const filename of entries) {
    const fullPath = path.join(dirPath, filename);
    if (!fs.statSync(fullPath).isFile()) continue;
    const raw = fs.readFileSync(fullPath, "utf8");
    docs.push(parsePlaybookMarkdown(raw, fullPath, source));
  }
  return docs;
}

export class PlaybookRegistry {
  private readonly docs = new Map<string, PlaybookDocument>();

  constructor(documents: readonly PlaybookDocument[] = []) {
    for (const doc of documents) {
      this.docs.set(doc.meta.name, doc);
    }
  }

  get size(): number {
    return this.docs.size;
  }

  has(name: string): boolean {
    return this.docs.has(name);
  }

  get(name: string): PlaybookDocument | undefined {
    return this.docs.get(name);
  }

  listNames(): string[] {
    return [...this.docs.keys()].sort((a, b) => a.localeCompare(b));
  }

  listCatalog(): PlaybookCatalogEntry[] {
    const builtinOrder = new Map<string, number>(
      BUILTIN_PLAYBOOK_NAMES.map((n, i) => [n, i]),
    );
    const ordered = [...this.docs.values()].sort((a, b) => {
      const idxA = builtinOrder.get(a.meta.name);
      const idxB = builtinOrder.get(b.meta.name);
      if (idxA !== undefined && idxB !== undefined) return idxA - idxB;
      if (idxA !== undefined) return -1;
      if (idxB !== undefined) return 1;
      return a.meta.name.localeCompare(b.meta.name);
    });
    return ordered.map((d) => ({
      name: d.meta.name,
      description: d.meta.description,
      triggers: [...d.meta.triggers],
      version: d.meta.version,
      source: d.meta.source,
    }));
  }

  /**
   * Formats ONLY compact catalog metadata (`name` + 1-line trigger description)
   * for injection into the stable system prompt prefix. Full playbook bodies are
   * NEVER embedded here so prompt caching stays lean and deterministic.
   */
  formatCatalogForSystemPrompt(): string {
    const catalog = this.listCatalog();
    if (catalog.length === 0) {
      return "";
    }
    const lines: string[] = [
      "Available Domain Playbooks (on-demand spreadsheet methodology — call `load_playbook({ name })` ONLY when the task matches; do NOT preload unnecessarily):",
    ];
    for (const item of catalog) {
      const triggerHint = item.triggers.slice(0, 4).join(" / ");
      lines.push(`- \`${item.name}\`: ${item.description} [triggers: ${triggerHint}]`);
    }
    return lines.join("\n");
  }
}

export function discoverPlaybooks(options: DiscoverPlaybooksOptions = {}): PlaybookRegistry {
  const builtinDir = options.builtinDir ?? resolveDefaultPlaybooksDir();
  const env = options.env ?? process.env;
  const customDir =
    options.customDir !== undefined
      ? options.customDir
      : env.SHEETLENS_PLAYBOOKS_DIR?.trim() || null;

  const merged = new Map<string, PlaybookDocument>();
  for (const doc of loadPlaybooksFromDirectory(builtinDir, "builtin")) {
    merged.set(doc.meta.name, doc);
  }
  if (customDir) {
    for (const doc of loadPlaybooksFromDirectory(customDir, "custom")) {
      merged.set(doc.meta.name, doc);
    }
  }

  return new PlaybookRegistry([...merged.values()]);
}

export function formatPlaybookContextMessage(doc: PlaybookDocument): string {
  return [
    `<domain_playbook name="${doc.meta.name}" version="${doc.meta.version}" source="${doc.meta.source}">`,
    doc.body,
    "</domain_playbook>",
  ].join("\n");
}

export interface LoadPlaybookToolDetails {
  toolName: string;
  meta?: JsonObject;
}

export function createLoadPlaybookTool(
  registry: PlaybookRegistry,
  onLoaded?: (doc: PlaybookDocument) => void | Promise<void>,
): AgentTool<typeof LoadPlaybookParamsSchema, LoadPlaybookToolDetails> {
  return {
    name: LOAD_PLAYBOOK_TOOL_NAME,
    label: "Load Playbook",
    description:
      "Load the full methodology instructions of a domain spreadsheet playbook on demand by exact name from the Available Domain Playbooks catalog.",
    parameters: LoadPlaybookParamsSchema,
    executionMode: "sequential",
    execute: async (_toolCallId, params: LoadPlaybookParams): Promise<AgentToolResult<LoadPlaybookToolDetails>> => {
      const requested = params.name.trim();
      const doc = registry.get(requested);
      if (!doc) {
        const available = registry.listNames();
        return {
          content: [
            {
              type: "text",
              text: `[load_playbook] status=error error_code=PLAYBOOK_NOT_FOUND\nUnknown playbook '${requested}'. Available playbooks: ${available.join(", ") || "none"}.`,
            },
          ],
          details: {
            toolName: LOAD_PLAYBOOK_TOOL_NAME,
            meta: {
              requested,
              available,
            },
          },
          isError: true,
        };
      }

      await onLoaded?.(doc);

      return {
        content: [
          {
            type: "text",
            text: formatPlaybookContextMessage(doc),
          },
        ],
        details: {
          toolName: LOAD_PLAYBOOK_TOOL_NAME,
          meta: {
            name: doc.meta.name,
            version: doc.meta.version,
            source: doc.meta.source,
          },
        },
        isError: false,
      };
    },
  };
}
