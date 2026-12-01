import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ERROR_CODES } from "../contracts.js";

export const REPORT_VERSIONS_MANIFEST = "report_versions.json" as const;

export interface ReportVersionRecord {
  version: number;
  filename: string;
  artifactPath: string;
  aliasPath?: string | null;
  timestamp: string;
  prompt: string;
  revisionOf: number | null;
  gateVerdict: "PASS" | "FAIL";
  title: string;
  queryIds: string[];
  modelId?: string;
  byteLength: number;
  sha256: string;
}

export interface ReportVersionManifest {
  schemaVersion: 1;
  activeVersion: number | null;
  versions: ReportVersionRecord[];
}

export interface SaveReportVersionInput {
  html: string;
  title: string;
  prompt: string;
  revisionOf?: number | null;
  gateVerdict: "PASS" | "FAIL";
  queryIds?: readonly string[];
  modelId?: string;
  outputName?: string;
}

function sanitizeAliasFilename(outputName: string): string | null {
  const raw = outputName.trim();
  if (!raw) return null;
  const base = path.basename(raw);
  const cleaned = base
    .replace(/\.\./g, "")
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff-]/g, "_")
    .replace(/^_+/, "");
  if (!cleaned) return null;
  return cleaned.toLowerCase().endsWith(".html") ? cleaned : `${cleaned}.html`;
}

function computeSha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Manages immutable versioned HTML Evidence Report snapshots (`report_v1.html`,
 * `report_v2.html`, …) and their `report_versions.json` manifest inside
 * `<sessionDir>/deliverables/`.
 *
 * Invariants:
 * - Once written, `report_vN.html` is NEVER overwritten or mutated.
 * - Rollback updates `activeVersion` in the manifest and returns the immutable
 *   snapshot HTML directly without invoking any LLM.
 */
export class ReportVersionStore {
  readonly sessionDir: string;
  readonly deliverablesDir: string;
  readonly manifestPath: string;

  constructor(sessionDir: string) {
    this.sessionDir = path.resolve(sessionDir);
    this.deliverablesDir = path.resolve(this.sessionDir, "deliverables");
    this.manifestPath = path.resolve(this.deliverablesDir, REPORT_VERSIONS_MANIFEST);
  }

  getManifest(): ReportVersionManifest {
    if (!fs.existsSync(this.manifestPath)) {
      return {
        schemaVersion: 1,
        activeVersion: null,
        versions: [],
      };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.manifestPath, "utf8")) as Partial<ReportVersionManifest>;
      const versions = Array.isArray(parsed.versions) ? parsed.versions : [];
      const activeVersion = typeof parsed.activeVersion === "number" ? parsed.activeVersion : null;
      return {
        schemaVersion: 1,
        activeVersion,
        versions: versions.map((v) => structuredClone(v)),
      };
    } catch (err) {
      console.warn(
        `[ReportVersionStore] Failed to parse manifest at ${this.manifestPath}:`,
        err instanceof Error ? err.message : String(err),
      );
      return {
        schemaVersion: 1,
        activeVersion: null,
        versions: [],
      };
    }
  }

  private writeManifest(manifest: ReportVersionManifest): void {
    fs.mkdirSync(this.deliverablesDir, { recursive: true });
    const tmpPath = `${this.manifestPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2), "utf8");
    fs.renameSync(tmpPath, this.manifestPath);
  }

  listVersions(): ReportVersionRecord[] {
    return this.getManifest().versions;
  }

  getActiveVersion(): ReportVersionRecord | null {
    const manifest = this.getManifest();
    if (manifest.versions.length === 0) {
      return null;
    }
    if (manifest.activeVersion !== null) {
      const hit = manifest.versions.find((v) => v.version === manifest.activeVersion);
      if (hit) return hit;
    }
    return manifest.versions[manifest.versions.length - 1] ?? null;
  }

  getVersion(version: number): (ReportVersionRecord & { html: string }) | null {
    const manifest = this.getManifest();
    const record = manifest.versions.find((v) => v.version === version);
    if (!record) {
      return null;
    }
    const resolved = path.resolve(record.artifactPath);
    if (!resolved.startsWith(`${this.deliverablesDir}${path.sep}`)) {
      throw new Error(`${ERROR_CODES.INVALID_PARAMS}: Snapshot path escaped deliverables directory.`);
    }
    if (!fs.existsSync(resolved)) {
      return null;
    }
    const html = fs.readFileSync(resolved, "utf8");
    return {
      ...structuredClone(record),
      html,
    };
  }

  saveNewVersion(input: SaveReportVersionInput): ReportVersionRecord {
    fs.mkdirSync(this.deliverablesDir, { recursive: true });
    const manifest = this.getManifest();

    let nextVersion = manifest.versions.reduce((max, v) => Math.max(max, v.version), 0) + 1;
    let filename = `report_v${nextVersion}.html`;
    let snapshotPath = path.resolve(this.deliverablesDir, filename);

    // Guarantee immutability even if an orphan file already exists on disk
    while (fs.existsSync(snapshotPath)) {
      nextVersion += 1;
      filename = `report_v${nextVersion}.html`;
      snapshotPath = path.resolve(this.deliverablesDir, filename);
    }

    fs.writeFileSync(snapshotPath, input.html, { encoding: "utf8", flag: "wx" });

    let aliasPath: string | null = null;
    if (input.outputName) {
      const aliasName = sanitizeAliasFilename(input.outputName);
      if (aliasName && aliasName !== filename) {
        const resolvedAlias = path.resolve(this.deliverablesDir, aliasName);
        if (!resolvedAlias.startsWith(`${this.deliverablesDir}${path.sep}`)) {
          throw new Error(`${ERROR_CODES.INVALID_PARAMS}: Output report path escaped deliverables directory.`);
        }
        // Never allow an alias to overwrite an immutable report_vN.html snapshot
        if (!/^report_v\d+\.html$/i.test(aliasName)) {
          fs.writeFileSync(resolvedAlias, input.html, "utf8");
          aliasPath = resolvedAlias;
        }
      }
    }

    const record: ReportVersionRecord = {
      version: nextVersion,
      filename,
      artifactPath: snapshotPath,
      ...(aliasPath ? { aliasPath } : {}),
      timestamp: new Date().toISOString(),
      prompt: input.prompt,
      revisionOf: input.revisionOf ?? null,
      gateVerdict: input.gateVerdict,
      title: input.title,
      queryIds: [...new Set((input.queryIds ?? []).map((q) => q.trim()).filter(Boolean))],
      ...(input.modelId ? { modelId: input.modelId } : {}),
      byteLength: Buffer.byteLength(input.html, "utf8"),
      sha256: computeSha256(input.html),
    };

    manifest.versions.push(record);
    manifest.activeVersion = nextVersion;
    this.writeManifest(manifest);

    return structuredClone(record);
  }

  rollbackTo(version: number): ReportVersionRecord & { html: string } {
    const manifest = this.getManifest();
    const record = manifest.versions.find((v) => v.version === version);
    if (!record) {
      throw new Error(
        `${ERROR_CODES.INVALID_PARAMS}: Report snapshot version ${version} not found (available: ${manifest.versions.map((v) => v.version).join(", ") || "none"}).`,
      );
    }
    const resolved = path.resolve(record.artifactPath);
    if (!resolved.startsWith(`${this.deliverablesDir}${path.sep}`) || !fs.existsSync(resolved)) {
      throw new Error(
        `${ERROR_CODES.INVALID_PARAMS}: Snapshot file for report version ${version} is missing on disk.`,
      );
    }
    const html = fs.readFileSync(resolved, "utf8");
    manifest.activeVersion = version;
    this.writeManifest(manifest);
    return {
      ...structuredClone(record),
      html,
    };
  }
}
