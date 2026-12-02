#!/usr/bin/env node
/**
 * SheetLens v2 — Zero-Bloat Local Desktop App Launcher
 *
 * Launches the local SheetLens v2 workbench with persistent `~/.sheetlens/sessions`
 * storage and opens it in a standalone frameless desktop app window (Chrome/Edge/Brave
 * `--app=` mode, with automatic fallback to the OS default browser).
 *
 * 100% local execution — sensitive spreadsheets never leave your computer.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const port = Number(process.env.PORT || process.env.SHEETLENS_PORT || 3456);
const url = `http://127.0.0.1:${port}`;
const sessionsDir = process.env.SHEETLENS_SESSIONS_DIR || path.join(os.homedir(), ".sheetlens", "sessions");

fs.mkdirSync(sessionsDir, { recursive: true });

// Build web/dist automatically on first launch if missing
const webIndex = path.join(repoRoot, "web", "dist", "index.html");
if (!fs.existsSync(webIndex)) {
  console.log("[SheetLens Desktop] First-time setup: building web workbench UI...");
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const buildRes = spawnSync(npmCmd, ["run", "web:build"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (buildRes.status !== 0) {
    console.error("[SheetLens Desktop] Failed to build web UI. Run `npm install && npm --prefix web install` first.");
    process.exit(1);
  }
}

async function isServerUp() {
  try {
    const res = await fetch(`${url}/api/health`);
    return res.ok;
  } catch {
    return false;
  }
}

function openDesktopWindow(targetUrl) {
  const platform = process.platform;
  const appArg = `--app=${targetUrl}`;

  if (platform === "darwin") {
    const macBrowsers = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Arc.app/Contents/MacOS/Arc",
    ];
    for (const bin of macBrowsers) {
      if (fs.existsSync(bin)) {
        spawn(bin, [appArg, "--window-size=1440,900"], { detached: true, stdio: "ignore" }).unref();
        return;
      }
    }
    spawn("open", [targetUrl], { detached: true, stdio: "ignore" }).unref();
    return;
  }

  if (platform === "win32") {
    const winBrowsers = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ];
    for (const bin of winBrowsers) {
      if (fs.existsSync(bin)) {
        spawn(bin, [appArg, "--window-size=1440,900"], { detached: true, stdio: "ignore" }).unref();
        return;
      }
    }
    spawn("cmd", ["/c", "start", "", targetUrl], { detached: true, stdio: "ignore" }).unref();
    return;
  }

  spawn("xdg-open", [targetUrl], { detached: true, stdio: "ignore" }).unref();
}

async function main() {
  if (await isServerUp()) {
    console.log(`[SheetLens Desktop] Already running at ${url} — opening desktop window...`);
    openDesktopWindow(url);
    return;
  }

  console.log(`[SheetLens Desktop] Starting local workbench on ${url} (sessions: ${sessionsDir})...`);
  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const server = spawn(npxCmd, ["tsx", "src/web/server.ts"], {
    cwd: repoRoot,
    stdio: "inherit",
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      SHEETLENS_SESSIONS_DIR: sessionsDir,
    },
  });

  const cleanup = () => {
    if (!server.killed) server.kill("SIGTERM");
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  for (let i = 0; i < 60; i++) {
    if (await isServerUp()) {
      console.log(`[SheetLens Desktop] Ready! Opening SheetLens Desktop window (${url})...`);
      openDesktopWindow(url);
      break;
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  server.on("exit", (code) => {
    process.exit(code ?? 0);
  });
}

void main();
