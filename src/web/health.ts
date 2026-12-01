import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface RuntimeHealthCapabilities {
  libreoffice: {
    available: boolean;
    path: string | null;
    tier: "recalculated_verified" | "static_only_uncached";
  };
  cjkFonts: {
    available: boolean;
    fonts: string[];
  };
  playwright: {
    available: boolean;
  };
  tiers: {
    formulaRecalc: "recalculated_verified" | "static_only_uncached";
    cjkFontFidelity: "verified" | "fallback";
    visualSelfCheck: "playwright" | "static_only";
  };
}

let cachedHealth: { ts: number; data: RuntimeHealthCapabilities } | null = null;
const CACHE_TTL_MS = 60_000;

function findRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cur = here;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, "package.json"))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return process.cwd();
}

function findBinaryOnPath(candidates: string[]): string | null {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of candidates) {
    if (path.isAbsolute(name)) {
      if (fs.existsSync(name)) return name;
      continue;
    }
    for (const dir of dirs) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          // non-executable or inaccessible candidate; continue checking next PATH dir
        }
      }
    }
  }
  return null;
}

function detectLibreOffice(): { available: boolean; path: string | null } {
  const found = findBinaryOnPath([
    "soffice",
    "libreoffice",
    "/Applications/LibreOffice.app/Contents/MacOS/soffice",
    "/usr/bin/soffice",
    "/usr/local/bin/soffice",
  ]);
  return { available: Boolean(found), path: found };
}

function detectCjkFonts(): { available: boolean; fonts: string[] } {
  const fonts = new Set<string>();

  const fcList = findBinaryOnPath(["fc-list", "/usr/bin/fc-list", "/opt/homebrew/bin/fc-list"]);
  if (fcList) {
    try {
      const out = execFileSync(fcList, [":lang=zh", "family"], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of out.split(/\r?\n/)) {
        const cleaned = line.trim().split(",")[0]?.trim();
        if (cleaned) fonts.add(cleaned);
        if (fonts.size >= 8) break;
      }
    } catch (err) {
      console.warn(
        "[SheetLens] fc-list CJK font probe failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  // Fallback filesystem check for Noto CJK / PingFang / Songti / WenQuanYi
  if (fonts.size === 0) {
    const knownFontPaths: Array<[string, string]> = [
      ["/usr/share/fonts/opentype/noto", "Noto Sans CJK"],
      ["/usr/share/fonts/noto-cjk", "Noto Sans CJK"],
      ["/System/Library/Fonts/PingFang.ttc", "PingFang SC"],
      ["/System/Library/Fonts/STHeiti Light.ttc", "STHeiti"],
      ["/System/Library/Fonts/Supplemental/Songti.ttc", "Songti SC"],
    ];
    for (const [fontPath, label] of knownFontPaths) {
      if (fs.existsSync(fontPath)) {
        fonts.add(label);
      }
    }
  }

  const list = [...fonts].slice(0, 8);
  return { available: list.length > 0, fonts: list };
}

function detectPlaywright(): { available: boolean } {
  const repoRoot = findRepoRoot();
  const venvPy = path.join(repoRoot, ".venv", "bin", "python");
  if (fs.existsSync(venvPy)) {
    try {
      const out = execFileSync(
        venvPy,
        ["-c", "import importlib.util; print('1' if importlib.util.find_spec('playwright') else '0')"],
        { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      if (out === "1") {
        return { available: true };
      }
    } catch (err) {
      console.warn(
        "[SheetLens] Python Playwright probe failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  const pwBin = findBinaryOnPath(["playwright"]);
  return { available: Boolean(pwBin) };
}

export function probeRuntimeHealth(options?: { forceRefresh?: boolean }): RuntimeHealthCapabilities {
  const now = Date.now();
  if (!options?.forceRefresh && cachedHealth && now - cachedHealth.ts < CACHE_TTL_MS) {
    return cachedHealth.data;
  }

  const lo = detectLibreOffice();
  const cjk = detectCjkFonts();
  const pw = detectPlaywright();

  const formulaRecalc = lo.available ? "recalculated_verified" : "static_only_uncached";
  const data: RuntimeHealthCapabilities = {
    libreoffice: {
      available: lo.available,
      path: lo.path,
      tier: formulaRecalc,
    },
    cjkFonts: cjk,
    playwright: pw,
    tiers: {
      formulaRecalc,
      cjkFontFidelity: cjk.available ? "verified" : "fallback",
      visualSelfCheck: pw.available ? "playwright" : "static_only",
    },
  };

  cachedHealth = { ts: now, data };
  return data;
}
