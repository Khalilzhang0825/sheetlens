import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { WorkbookDiffData, WorkbookEntryInfo } from "../contracts.js";
import type { MechanicalAuditTrailer, SessionLedger } from "../runtime/ledger.js";
import { exportTableRecipe, type TableRecipe } from "../runtime/recipe.js";
import { ReportVersionStore } from "../runtime/report-versions.js";

export interface ZipEntryInput {
  name: string;
  content: Buffer | string;
  mtime?: Date;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * Pure Node.js standard ZIP archive writer (PKZIP 2.0, deflate + UTF-8 flag bit 0x0800).
 * Zero external npm dependencies; preserves CJK filenames cleanly across macOS/Windows/Python zipfile.
 */
export function createZipBuffer(entries: readonly ZipEntryInput[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  const seenNames = new Set<string>();

  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/, "").replace(/\\/g, "/");
    if (!cleanName || cleanName.includes("..") || seenNames.has(cleanName)) {
      continue;
    }
    seenNames.add(cleanName);

    const nameBuf = Buffer.from(cleanName, "utf8");
    const rawBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const crc = crc32(rawBuf);
    const deflated = zlib.deflateRawSync(rawBuf);
    const useDeflate = deflated.length < rawBuf.length;
    const bodyBuf = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;
    const flags = 0x0800; // UTF-8 filename encoding
    const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? new Date());

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(bodyBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra field len

    localChunks.push(localHeader, nameBuf, bodyBuf);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(bodyBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + bodyBuf.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const entryCount = seenNames.size;

  // End of Central Directory record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function readConfinedFile(
  deliverablesDir: string,
  realDeliverablesDir: string,
  filename: string,
): { filePath: string; bytes: Buffer; mtime: Date } | null {
  if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
    return null;
  }
  const candidate = path.resolve(deliverablesDir, filename);
  if (!candidate.startsWith(deliverablesDir + path.sep) || !fs.existsSync(candidate)) {
    return null;
  }
  const lstat = fs.lstatSync(candidate);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return null;
  }
  const realTarget = fs.realpathSync(candidate);
  if (!realTarget.startsWith(realDeliverablesDir + path.sep)) {
    return null;
  }
  return {
    filePath: realTarget,
    bytes: fs.readFileSync(realTarget),
    mtime: lstat.mtime,
  };
}

export interface BundleBuildInput {
  sessionId: string;
  title: string;
  sessionDir: string;
  workbooks: readonly WorkbookEntryInfo[];
  ledger: SessionLedger | null;
  auditTrailer: MechanicalAuditTrailer | null;
  recipe?: TableRecipe | null;
}

export function buildAuditAndReconciliationMarkdown(params: {
  sessionId: string;
  title: string;
  workbooks: readonly WorkbookEntryInfo[];
  ledger: SessionLedger | null;
  auditTrailer: MechanicalAuditTrailer | null;
  diffSidecars: Array<{ filename: string; diff: WorkbookDiffData }>;
  bundledFiles: string[];
}): string {
  const { sessionId, title, workbooks, ledger, auditTrailer, diffSidecars, bundledFiles } = params;
  const lines: string[] = [
    `# SheetLens Audit & Reconciliation Summary`,
    "",
    `- **Session ID**: \`${sessionId}\``,
    `- **Title**: ${title || sessionId}`,
    `- **Generated At**: ${new Date().toISOString()}`,
    `- **Bundled Artifacts**: ${bundledFiles.length > 0 ? bundledFiles.map((f) => `\`${f}\``).join(", ") : "None"}`,
    "",
    `## 1. Workspace Workbooks (${workbooks.length})`,
  ];

  if (workbooks.length === 0) {
    lines.push("- No source workbooks recorded.");
  } else {
    for (const wb of workbooks) {
      const sheets = wb.sheet_names?.length ? wb.sheet_names.join(", ") : "—";
      lines.push(
        `- \`${wb.workbook_id}\` — **${wb.filename}** (sheets: ${sheets}${wb.fast_path ? ", fast-path" : ""})`,
      );
    }
  }

  lines.push("", "## 2. Normalized Canonical Tables & Gate Controls");
  const tables = ledger ? [...ledger.activeTables.values()] : [];
  if (tables.length === 0) {
    lines.push("- No canonical tables normalized in this session.");
  } else {
    for (const tbl of tables) {
      const summaryCount = tbl.excluded_summary_rows?.length ?? 0;
      const hiddenCount = tbl.excluded_hidden_rows?.length ?? 0;
      lines.push(
        `- **${tbl.table_id}** (\`${tbl.workbook_id || "wb_01"}!${tbl.sheet}\`, ${tbl.source_range}): ` +
          `${tbl.row_count} rows, status=\`${tbl.status}\`, excluded_subtotals=${summaryCount}, excluded_hidden=${hiddenCount}`,
      );
      for (const ov of tbl.gate_overrides ?? []) {
        lines.push(`  - Gate Override \`${ov.gate_id}\`: ${ov.reason}`);
      }
    }
  }

  lines.push("", "## 3. Executed Verifiable SQL Queries");
  const queries = ledger ? [...ledger.executedQueries.values()] : [];
  if (queries.length === 0) {
    lines.push("- No SQL queries executed.");
  } else {
    for (const q of queries) {
      const sqlOneLine = q.sql.replace(/\s+/g, " ").trim();
      lines.push(`- **[\`${q.query_id}\`]** (${q.total_rows} rows, tables: ${q.table_ids.join(", ") || "—"}): \`${sqlOneLine}\``);
    }
  }

  lines.push("", "## 4. Reconciliation Mismatches, Gate Overrides & Analytical Traps");
  const mismatches = auditTrailer?.reconciliation_mismatches ?? [];
  const overrides = auditTrailer?.gate_overrides ?? [];
  if (mismatches.length === 0 && overrides.length === 0) {
    lines.push("- No summary-row reconciliation mismatches or gate overrides recorded.");
  } else {
    for (const m of mismatches) {
      lines.push(
        `- **[Summary Mismatch]** \`${m.table_id}\` Row ${m.summary_row} (${m.column}): recorded=${m.recorded ?? "null"} vs recomputed=${m.recomputed}`,
      );
    }
    for (const ov of overrides) {
      lines.push(`- **[Gate Override]** \`${ov.gate_id}\` (${ov.table_id ?? "session"}): ${ov.reason}`);
    }
  }

  lines.push("", "## 5. Independent Critic Verdict");
  const verdicts = ledger?.criticVerdicts ?? auditTrailer?.critic_verdicts ?? [];
  if (verdicts.length === 0) {
    lines.push("- Independent Critic was not triggered for this session.");
  } else {
    const latest = verdicts[verdicts.length - 1];
    lines.push(`- **Latest Verdict**: \`${latest.status}\` (attempt #${latest.attempt}, findings=${latest.findings.length})`);
    for (const f of latest.findings) {
      const ref = f.evidence_query_id ? ` [\`${f.evidence_query_id}\`]` : "";
      lines.push(`  - [${f.severity.toUpperCase()}] **${f.kind}**${ref}: ${f.summary || f.detail}`);
    }
  }

  lines.push("", "## 6. Business Workbook Diff & 4-Bucket Reconciliation Summary");
  if (diffSidecars.length === 0) {
    lines.push("- No Derived Workbook diff sidecars recorded.");
  } else {
    for (const { filename, diff } of diffSidecars) {
      lines.push(`### Deliverable: \`${filename}\``);
      if (diff.summary) {
        lines.push(`- **Diff Summary**: ${diff.summary}`);
      }
      if (diff.added_sheets && diff.added_sheets.length > 0) {
        lines.push(`- **Added Sheets**: ${diff.added_sheets.join(", ")}`);
      }
      if (diff.modified_sheets && diff.modified_sheets.length > 0) {
        lines.push(`- **Modified Sheets**: ${diff.modified_sheets.join(", ")}`);
      }
      if (typeof diff.formula_cells_count === "number") {
        lines.push(`- **Formula Cells**: ${diff.formula_cells_count}`);
      }
      const recon = diff.reconciliation_summary;
      if (recon) {
        lines.push(
          `- **4-Bucket Reconciliation** (\`${recon.left_table}\` vs \`${recon.right_table}\`):`,
          `  - Left Total: ${recon.left_total} | Right Total: ${recon.right_total} | Raw Difference: ${recon.raw_difference}`,
          `  - Bucket 1 (Left Only): count=${recon.left_only.count}, total_amount=${recon.left_only.total_amount}`,
          `  - Bucket 2 (Right Only): count=${recon.right_only.count}, total_amount=${recon.right_only.total_amount}`,
          `  - Bucket 3 (Value Delta): count=${recon.value_delta.count}, net_delta=${recon.value_delta.net_delta}`,
          `  - Bucket 4 (Suspected Key-Format Collision): count=${recon.suspected_key_collision.count}, net_delta=${recon.suspected_key_collision.net_delta}`,
          `  - Bridge Closed: ${recon.bridge.closed ? "Yes" : "No"} (residual=${recon.bridge.residual})`,
        );
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

export function buildDeliverableBundleZip(input: BundleBuildInput): {
  filename: string;
  zipBuffer: Buffer;
  includedFiles: string[];
} {
  const deliverablesDir = path.resolve(input.sessionDir, "deliverables");
  const entries: ZipEntryInput[] = [];
  const diffSidecars: Array<{ filename: string; diff: WorkbookDiffData }> = [];
  const includedArtifactNames: string[] = [];

  if (fs.existsSync(deliverablesDir) && fs.statSync(deliverablesDir).isDirectory()) {
    const realDeliverablesDir = fs.realpathSync(deliverablesDir);
    const allFiles = fs.readdirSync(deliverablesDir).sort((a, b) => a.localeCompare(b));

    // 1. Collect all confined non-symlink Derived Workbooks (.xlsx, .xlsm, .csv)
    for (const file of allFiles) {
      const lower = file.toLowerCase();
      if (!lower.endsWith(".xlsx") && !lower.endsWith(".xlsm") && !lower.endsWith(".csv")) {
        continue;
      }
      const resolved = readConfinedFile(deliverablesDir, realDeliverablesDir, file);
      if (!resolved) continue;
      entries.push({ name: file, content: resolved.bytes, mtime: resolved.mtime });
      includedArtifactNames.push(file);

      // Load accompanying <deliverable>.diff.json sidecar if present & confined
      const sidecar = readConfinedFile(deliverablesDir, realDeliverablesDir, `${file}.diff.json`);
      if (sidecar) {
        try {
          const parsedDiff = JSON.parse(sidecar.bytes.toString("utf8")) as WorkbookDiffData;
          diffSidecars.push({ filename: file, diff: parsedDiff });
        } catch (err) {
          console.warn(
            `[SheetLens] Skipping malformed diff sidecar for ${file}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }

    // 2. Collect latest active offline Evidence Report HTML (from ReportVersionStore if available, else newest .html)
    let activeHtmlAdded = false;
    try {
      const versionStore = new ReportVersionStore(input.sessionDir);
      const activeVer = versionStore.getActiveVersion();
      if (activeVer) {
        const htmlFile = readConfinedFile(deliverablesDir, realDeliverablesDir, activeVer.filename);
        if (htmlFile) {
          entries.push({
            name: activeVer.filename,
            content: htmlFile.bytes,
            mtime: htmlFile.mtime,
          });
          includedArtifactNames.push(activeVer.filename);
          activeHtmlAdded = true;
        }
      }
    } catch (err) {
      console.warn(
        `[SheetLens] Could not read ReportVersionStore while bundling ${input.sessionId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }

    if (!activeHtmlAdded) {
      let newestHtml: { name: string; bytes: Buffer; mtime: Date } | null = null;
      for (const file of allFiles) {
        if (!file.toLowerCase().endsWith(".html")) continue;
        const resolved = readConfinedFile(deliverablesDir, realDeliverablesDir, file);
        if (!resolved) continue;
        if (!newestHtml || resolved.mtime.getTime() >= newestHtml.mtime.getTime()) {
          newestHtml = { name: file, bytes: resolved.bytes, mtime: resolved.mtime };
        }
      }
      if (newestHtml) {
        entries.push({
          name: newestHtml.name,
          content: newestHtml.bytes,
          mtime: newestHtml.mtime,
        });
        includedArtifactNames.push(newestHtml.name);
      }
    }
  }

  // 3. Optional portable recipe.json snapshot when tables, calibers, or design plan exist
  let recipeToInclude = input.recipe ?? null;
  if (!recipeToInclude && input.ledger) {
    const hasRecipeData =
      input.ledger.activeTables.size > 0 ||
      input.ledger.clarifications.length > 0 ||
      Boolean(input.ledger.lastReportDesignPlan);
    if (hasRecipeData) {
      recipeToInclude = exportTableRecipe({ ledger: input.ledger });
    }
  }
  if (recipeToInclude) {
    entries.push({
      name: "recipe.json",
      content: JSON.stringify(recipeToInclude, null, 2) + "\n",
    });
    includedArtifactNames.push("recipe.json");
  }

  // 4. Generated AUDIT_AND_RECONCILIATION_SUMMARY.md
  const summaryMd = buildAuditAndReconciliationMarkdown({
    sessionId: input.sessionId,
    title: input.title,
    workbooks: input.workbooks,
    ledger: input.ledger,
    auditTrailer: input.auditTrailer,
    diffSidecars,
    bundledFiles: includedArtifactNames,
  });
  entries.push({
    name: "AUDIT_AND_RECONCILIATION_SUMMARY.md",
    content: summaryMd,
  });

  const safeSessionSlug = input.sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return {
    filename: `sheetlens-bundle-${safeSessionSlug}.zip`,
    zipBuffer: createZipBuffer(entries),
    includedFiles: [...includedArtifactNames, "AUDIT_AND_RECONCILIATION_SUMMARY.md"],
  };
}
