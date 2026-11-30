/**
 * SheetLens v1.5 — Warm Editorial Evidence Workbench UI.
 *
 * Original visual identity: warm linen paper (#F9F8F4), warm stone sidebar (#F2F0E8),
 * elevated white Artifact sheet (#FFFFFF), and Deep Optical Pine (#1F6B52) accent,
 * with custom geometric lens-grid iconography, zero emojis, zero external CDN assets,
 * default zh-CN with instant zh-CN / en-US switching, and full Phase 1B REST + SSE wiring.
 */
export function renderWebViewportHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>SheetLens — 智能脏表取证工作台 · SheetLens Evidence Viewport</title>
<style>
:root {
  --paper: #F9F8F4;
  --stone: #F2F0E8;
  --stone-hover: #E9E6DC;
  --surface: #FFFFFF;
  --ink: #161615;
  --ink-secondary: #484742;
  --muted: #78766F;
  --hairline: rgba(22, 22, 21, 0.08);
  --hairline-strong: rgba(22, 22, 21, 0.14);

  /* Original SheetLens Optical Pine Accent (distinct from Anthropic terracotta) */
  --pine: #1F6B52;
  --pine-hover: #17523E;
  --pine-tint: #E9F3EE;
  --pine-border: rgba(31, 107, 82, 0.28);

  /* Semantic Audit Accents */
  --amber: #A6600C;
  --amber-bg: #FBF4E6;
  --amber-border: rgba(166, 96, 12, 0.30);
  --crimson: #B83227;
  --crimson-bg: #FCECEB;

  /* Spreadsheet Row Semantics */
  --row-part-bg: rgba(31, 107, 82, 0.08);
  --row-spot-bg: rgba(31, 107, 82, 0.16);
  --row-group-bg: #FAF6E8;
  --row-total-bg: #F2EFE4;
  --row-hidden-bg: #F5F5F3;

  --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  --ease-drawer: cubic-bezier(0.32, 0.72, 0, 1);
  --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", sans-serif;
  --font-serif: "Iowan Old Style", "New York", "Songti SC", "STSong", "Noto Serif SC", Georgia, serif;
  --font-mono: "SF Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--paper);
  color: var(--ink);
  font-family: var(--font-sans);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  overflow: hidden;
}
button, input, textarea, select { font-family: inherit; }
svg.ico { display: inline-block; vertical-align: middle; flex-shrink: 0; }

.pressable {
  transition: transform 140ms var(--ease-out), background-color 150ms ease, border-color 150ms ease, color 150ms ease;
}
.pressable:active { transform: scale(0.97); }

/* Smooth height accordion via grid-template-rows */
.acc-grid {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition: grid-template-rows 240ms var(--ease-out), opacity 180ms ease;
}
.acc-grid.open {
  grid-template-rows: 1fr;
  opacity: 1;
}
.acc-inner { overflow: hidden; }

@keyframes gentleReveal {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes pulseDot {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(0.86); }
}
@keyframes rowFlash {
  0% { background-color: rgba(31, 107, 82, 0.28); }
  100% { background-color: var(--row-spot-bg); }
}
.reveal { animation: gentleReveal 240ms var(--ease-out) forwards; }

::-webkit-scrollbar { width: 5px; height: 5px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: rgba(120, 118, 111, 0.24); border-radius: 999px; }
::-webkit-scrollbar-thumb:hover { background: rgba(120, 118, 111, 0.42); }

@media (prefers-reduced-motion: reduce) {
  .reveal { animation: none !important; }
  * { transition-duration: 0.01ms !important; }
}

/* ============================================================================
   APP SHELL: 3-Column Editorial Workbench (Sidebar · Conversation · Artifact)
   ============================================================================ */
.app-shell {
  width: 100vw;
  height: 100vh;
  display: grid;
  grid-template-columns: 244px minmax(420px, 1fr) minmax(440px, 0.98fr);
  overflow: hidden;
  transition: grid-template-columns 260ms var(--ease-drawer);
}
.app-shell.artifact-hidden {
  grid-template-columns: 244px 1fr 0px;
}
.app-shell.welcome-mode {
  grid-template-columns: 244px 1fr 0px;
}
@media (max-width: 1080px) {
  .app-shell { grid-template-columns: 210px 1fr 420px; }
}

/* ============================================================================
   LEFT SIDEBAR (Warm Stone #F2F0E8)
   ============================================================================ */
.sidebar {
  background: var(--stone);
  border-right: 1px solid var(--hairline);
  display: flex;
  flex-direction: column;
  padding: 16px 12px 14px;
  gap: 16px;
  overflow-y: auto;
  min-width: 0;
}
.brand-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 6px;
}
.brand-mark {
  display: flex;
  align-items: center;
  gap: 9px;
}
.brand-name {
  font-family: var(--font-serif);
  font-size: 17.5px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: var(--ink);
}
.lang-toggle {
  border: 1px solid var(--hairline-strong);
  background: var(--paper);
  color: var(--ink-secondary);
  border-radius: 7px;
  padding: 3px 7px;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.lang-toggle:hover { background: var(--surface); color: var(--ink); }

.new-session-btn {
  width: 100%;
  height: 36px;
  border-radius: 10px;
  border: 1px solid var(--hairline-strong);
  background: var(--paper);
  color: var(--ink);
  font-size: 13px;
  font-weight: 500;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 11px;
  cursor: pointer;
}
.new-session-btn:hover { background: var(--surface); border-color: var(--pine-border); }

.side-section-title {
  font-size: 11px;
  font-weight: 500;
  color: var(--muted);
  padding: 0 8px;
  margin-bottom: 5px;
  letter-spacing: 0.02em;
}
.session-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.session-item {
  width: 100%;
  border: none;
  background: transparent;
  text-align: left;
  padding: 8px 9px;
  border-radius: 9px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
  color: var(--ink-secondary);
}
.session-item:hover { background: rgba(22, 22, 21, 0.045); }
.session-item.active { background: var(--stone-hover); color: var(--ink); }
.session-item-title {
  font-size: 12.5px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.session-item-meta {
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sidebar-foot {
  margin-top: auto;
  padding: 12px 6px 2px;
  border-top: 1px solid var(--hairline);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 11.5px;
  color: var(--muted);
}
.side-action-link {
  border: none;
  background: transparent;
  padding: 5px 4px;
  border-radius: 7px;
  color: var(--ink-secondary);
  font-size: 12px;
  font-weight: 500;
  display: flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
  text-align: left;
}
.side-action-link:hover { background: rgba(22, 22, 21, 0.05); color: var(--ink); }
.side-action-link:disabled { opacity: 0.45; cursor: not-allowed; }

/* ============================================================================
   CENTER COLUMN: Welcome Drop Stage OR Borderless Editorial Conversation
   ============================================================================ */
.center-col {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  background: var(--paper);
  position: relative;
}

/* Welcome / New Investigation Upload Stage */
.welcome-stage {
  flex: 1;
  overflow-y: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 36px 28px;
}
.welcome-card {
  width: 100%;
  max-width: 600px;
}
.welcome-eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  font-weight: 500;
  color: var(--pine);
  margin-bottom: 10px;
}
.welcome-title {
  font-family: var(--font-serif);
  font-size: 28px;
  font-weight: 600;
  letter-spacing: -0.025em;
  line-height: 1.25;
  margin: 0 0 10px 0;
  color: var(--ink);
}
.welcome-desc {
  font-size: 14px;
  line-height: 1.65;
  color: var(--ink-secondary);
  margin: 0 0 22px 0;
}
.upload-box {
  background: var(--surface);
  border: 1px solid var(--hairline-strong);
  border-radius: 18px;
  padding: 18px;
  box-shadow: 0 6px 24px rgba(22, 22, 21, 0.045);
}
.dropzone {
  border: 1.5px dashed rgba(22, 22, 21, 0.18);
  border-radius: 13px;
  padding: 22px 18px;
  text-align: center;
  background: var(--paper);
  cursor: pointer;
  transition: border-color 150ms ease, background 150ms ease;
  margin-bottom: 14px;
}
.dropzone:hover, .dropzone.dragover {
  border-color: var(--pine);
  background: var(--pine-tint);
}
.dropzone-title {
  font-size: 13.5px;
  font-weight: 550;
  color: var(--ink);
  margin-top: 8px;
}
.dropzone-sub {
  font-size: 12px;
  color: var(--muted);
  margin-top: 3px;
}
.welcome-textarea {
  width: 100%;
  border: 1px solid var(--hairline-strong);
  border-radius: 12px;
  padding: 11px 13px;
  font-size: 14px;
  line-height: 1.55;
  color: var(--ink);
  background: var(--paper);
  resize: vertical;
  min-height: 76px;
  outline: none;
  margin-bottom: 12px;
}
.welcome-textarea:focus {
  border-color: var(--pine);
  background: var(--surface);
  box-shadow: 0 0 0 3px rgba(31, 107, 82, 0.12);
}
.welcome-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.verify-check {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  color: var(--ink-secondary);
  cursor: pointer;
  user-select: none;
}
.verify-check input { accent-color: var(--pine); width: 15px; height: 15px; cursor: pointer; }
.btn-pine {
  height: 36px;
  padding: 0 16px;
  border-radius: 10px;
  border: none;
  background: var(--pine);
  color: #FFFFFF;
  font-size: 13px;
  font-weight: 550;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  cursor: pointer;
}
.btn-pine:hover { background: var(--pine-hover); }
.btn-pine:disabled { opacity: 0.45; cursor: not-allowed; }
.btn-ghost {
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--ink-secondary);
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}
.btn-ghost:hover { background: var(--stone); color: var(--ink); }
.btn-ghost.active { background: var(--pine-tint); color: var(--pine); border-color: var(--pine-border); }

/* Active Conversation Header */
.chat-head {
  height: 50px;
  padding: 0 22px;
  border-bottom: 1px solid var(--hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
}
.chat-head-left {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}
.chat-title {
  font-size: 13.5px;
  font-weight: 550;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.file-pill {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--muted);
  background: var(--stone);
  padding: 2px 8px;
  border-radius: 6px;
  white-space: nowrap;
}
.status-dot {
  width: 7px; height: 7px;
  border-radius: 50%;
  background: var(--pine);
  flex-shrink: 0;
}
.status-dot.running { animation: pulseDot 1.3s ease-in-out infinite; }
.status-dot.warn { background: var(--amber); }
.status-dot.err { background: var(--crimson); }

/* Sticky Dynamic Plan Strip (update_plan) */
.plan-strip {
  padding: 9px 22px;
  border-bottom: 1px solid var(--hairline);
  background: rgba(242, 240, 232, 0.55);
  display: none;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}
.plan-strip.visible { display: flex; }
.plan-strip-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--muted);
}
.plan-steps-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.plan-chip {
  font-size: 11.5px;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(22, 22, 21, 0.05);
  color: var(--muted);
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.plan-chip.completed { background: var(--pine-tint); color: var(--pine); }
.plan-chip.in_progress {
  background: var(--surface);
  color: var(--ink);
  font-weight: 550;
  box-shadow: 0 0 0 1px var(--pine-border) inset;
}
.plan-chip.blocked { background: var(--amber-bg); color: var(--amber); }

/* Conversation Stream (borderless prose on paper) */
.chat-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 24px 28px 22px;
}
.chat-stream {
  max-width: 680px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.user-bubble {
  align-self: flex-end;
  max-width: 88%;
  background: var(--stone);
  color: var(--ink);
  padding: 12px 16px;
  border-radius: 16px;
  font-size: 14px;
  line-height: 1.62;
  white-space: pre-wrap;
}

/* Reasoning & Tool Hairline Rail */
.thought-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.thought-toggle {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  background: transparent;
  border: none;
  padding: 3px 0;
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  align-self: flex-start;
}
.thought-toggle:hover { color: var(--ink); }
.thought-toggle .chev { transition: transform 180ms var(--ease-out); }
.thought-toggle.open .chev { transform: rotate(90deg); }
.thought-body {
  margin-left: 6px;
  padding: 4px 0 6px 15px;
  border-left: 1.5px solid var(--hairline-strong);
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--ink-secondary);
  white-space: pre-wrap;
}

/* Quiet Semantic Tool Step */
.tool-step {
  border-radius: 9px;
  padding: 7px 10px;
  margin-left: -10px;
  cursor: pointer;
  transition: background 140ms ease;
}
.tool-step:hover { background: rgba(22, 22, 21, 0.038); }
.tool-step-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 13px;
  color: var(--ink);
}
.tool-step-left {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}
.tool-dot {
  width: 6px; height: 6px;
  border-radius: 50%;
  background: var(--pine);
  flex-shrink: 0;
}
.tool-dot.running { animation: pulseDot 1.2s infinite; }
.tool-dot.warn { background: var(--amber); }
.tool-dot.err { background: var(--crimson); }
.tool-step-sub {
  font-size: 11.5px;
  color: var(--muted);
  margin-left: 15px;
  margin-top: 2px;
}
.tool-step-meta {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
}
.tool-code {
  margin: 8px 0 2px 15px;
  padding: 9px 11px;
  border-radius: 9px;
  background: var(--stone);
  border: 1px solid var(--hairline);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.55;
  color: var(--ink-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow: auto;
}

/* Inline Clarification (non-blocking inside stream) */
.clarify-card {
  display: none;
  border-left: 2.5px solid var(--amber);
  background: var(--amber-bg);
  padding: 14px 16px;
  border-radius: 0 12px 12px 0;
}
.clarify-card.visible { display: block; }
.clarify-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--amber);
  margin-bottom: 6px;
  display: flex;
  align-items: center;
  gap: 7px;
}
.clarify-summary {
  font-size: 13px;
  line-height: 1.6;
  color: var(--ink-secondary);
  margin-bottom: 10px;
  white-space: pre-wrap;
}
.clarify-options {
  display: flex;
  flex-direction: column;
  gap: 7px;
  margin-bottom: 10px;
}
.clarify-opt {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid var(--amber-border);
  background: var(--surface);
  cursor: pointer;
  font-size: 12.5px;
}
.clarify-opt:hover { border-color: var(--pine); }
.clarify-opt input { margin-top: 2px; accent-color: var(--pine); }
.clarify-note {
  width: 100%;
  border: 1px solid var(--hairline-strong);
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 12.5px;
  background: var(--surface);
  margin-bottom: 9px;
  outline: none;
}

/* Editorial Assistant Prose */
.prose {
  font-size: 14.5px;
  line-height: 1.76;
  color: var(--ink);
}
.prose h1, .prose h2, .prose h3 {
  font-family: var(--font-serif);
  font-weight: 600;
  letter-spacing: -0.02em;
  margin: 14px 0 8px 0;
  color: var(--ink);
}
.prose h2 { font-size: 19px; }
.prose h3 { font-size: 16px; }
.prose p { margin: 0 0 10px 0; }
.prose ul, .prose ol { margin: 6px 0 12px 20px; padding: 0; }
.prose li { margin-bottom: 5px; }
.prose code {
  font-family: var(--font-mono);
  font-size: 12.5px;
  background: var(--stone);
  padding: 1px 5px;
  border-radius: 5px;
}
.prose pre {
  background: var(--stone);
  border: 1px solid var(--hairline);
  border-radius: 10px;
  padding: 11px 13px;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.55;
}

.cite-pill {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  height: 20px;
  border-radius: 5px;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 550;
  background: var(--pine-tint);
  color: var(--pine);
  border: 1px solid var(--pine-border);
  cursor: pointer;
  margin: 0 2px;
  vertical-align: 1px;
}
.cite-pill:hover { background: var(--pine); color: #FFFFFF; border-color: var(--pine); }

.compaction-divider {
  text-align: center;
  font-size: 11.5px;
  color: var(--muted);
  padding: 7px 0;
  border-top: 1px dashed var(--hairline-strong);
  border-bottom: 1px dashed var(--hairline-strong);
}

.audit-footer {
  font-size: 12px;
  color: var(--muted);
  border-top: 1px solid var(--hairline);
  padding-top: 10px;
  margin-top: 6px;
  line-height: 1.6;
}

/* Floating Multi-Turn Composer */
.composer-wrap {
  padding: 10px 24px 16px;
  flex-shrink: 0;
}
.composer {
  max-width: 680px;
  margin: 0 auto;
  background: var(--surface);
  border: 1px solid var(--hairline-strong);
  border-radius: 17px;
  padding: 10px 12px 9px 15px;
  box-shadow: 0 4px 18px rgba(22, 22, 21, 0.045);
  transition: border-color 150ms ease, box-shadow 150ms ease;
}
.composer:focus-within {
  border-color: var(--pine);
  box-shadow: 0 6px 24px rgba(31, 107, 82, 0.1);
}
.composer input {
  width: 100%;
  border: none;
  outline: none;
  background: transparent;
  font-size: 14px;
  color: var(--ink);
  padding: 2px 0 7px;
}
.composer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.composer-hint {
  font-size: 11.5px;
  color: var(--muted);
}
.send-btn {
  width: 30px;
  height: 30px;
  border-radius: 9px;
  border: none;
  background: var(--pine);
  color: #FFFFFF;
  display: grid;
  place-items: center;
  cursor: pointer;
}
.send-btn:hover { background: var(--pine-hover); }
.send-btn.stop { background: var(--crimson); }
.send-btn:disabled { opacity: 0.4; cursor: not-allowed; }

/* ============================================================================
   RIGHT ARTIFACT EVIDENCE SHEET (Pure White #FFFFFF)
   ============================================================================ */
.artifact-pane {
  background: var(--surface);
  border-left: 1px solid var(--hairline);
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}
.app-shell.artifact-hidden .artifact-pane,
.app-shell.welcome-mode .artifact-pane {
  opacity: 0;
  pointer-events: none;
  border-left: none;
}
.art-head {
  height: 50px;
  padding: 0 18px;
  border-bottom: 1px solid var(--hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-shrink: 0;
}
.seg-tabs {
  display: inline-flex;
  background: var(--stone);
  padding: 3px;
  border-radius: 9px;
  gap: 2px;
}
.seg-tabs button {
  border: none;
  background: transparent;
  padding: 5px 10px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 500;
  color: var(--muted);
  cursor: pointer;
}
.seg-tabs button.active {
  background: var(--surface);
  color: var(--ink);
  box-shadow: 0 1px 2px rgba(22, 22, 21, 0.08);
}
.art-body {
  flex: 1;
  overflow: auto;
  padding: 16px 18px 20px;
}

/* Sheet Controls & Read-Only Table */
.sheet-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.sheet-select {
  border: 1px solid var(--hairline-strong);
  border-radius: 8px;
  padding: 5px 9px;
  font-size: 12.5px;
  background: var(--paper);
  color: var(--ink);
}
.legend-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 10px;
  font-size: 11.5px;
  color: var(--muted);
}
.legend-item { display: inline-flex; align-items: center; gap: 5px; }
.swatch { width: 9px; height: 9px; border-radius: 2px; display: inline-block; }

.table-frame {
  border: 1px solid var(--hairline-strong);
  border-radius: 11px;
  overflow: auto;
  max-height: calc(100vh - 210px);
}
#sheet-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
#sheet-table th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--paper);
  color: var(--muted);
  font-weight: 550;
  font-size: 11px;
  text-align: left;
  padding: 7px 9px;
  border-bottom: 1px solid var(--hairline-strong);
  white-space: nowrap;
}
#sheet-table td {
  padding: 7px 9px;
  border-bottom: 1px solid var(--hairline);
  color: var(--ink);
  white-space: nowrap;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
}
#sheet-table td.row-num {
  position: sticky;
  left: 0;
  z-index: 1;
  background: var(--paper);
  color: var(--muted);
  font-family: var(--font-mono);
  font-size: 11px;
  text-align: right;
  padding-right: 10px;
  width: 44px;
}
#sheet-table tr.row-participating td { background: var(--row-part-bg); }
#sheet-table tr.row-spotlight td { background: var(--row-spot-bg); animation: rowFlash 850ms var(--ease-out); }
#sheet-table tr.row-summary-group td { background: var(--row-group-bg); font-weight: 550; }
#sheet-table tr.row-summary-total td { background: var(--row-total-bg); font-weight: 600; }
#sheet-table tr.row-hidden td { background: var(--row-hidden-bg); color: var(--muted); text-decoration: line-through; }
.row-tag {
  display: inline-block;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  margin-left: 5px;
  font-weight: 550;
  background: var(--stone);
  color: var(--ink-secondary);
}
.row-tag.warn { background: var(--amber-bg); color: var(--amber); }
.row-tag.err { background: var(--crimson-bg); color: var(--crimson); }

.art-card {
  border-bottom: 1px solid var(--hairline);
  padding: 12px 0;
}
.art-card:last-child { border-bottom: none; }
.art-card-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
  margin-bottom: 5px;
}
.art-sql {
  margin: 6px 0 0;
  padding: 9px 11px;
  border-radius: 8px;
  background: var(--paper);
  border: 1px solid var(--hairline);
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.55;
  overflow-x: auto;
  white-space: pre-wrap;
}
.deliv-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--hairline-strong);
  border-radius: 10px;
  background: var(--paper);
  margin-bottom: 8px;
}
.report-iframe {
  width: 100%;
  height: 460px;
  border: 1px solid var(--hairline-strong);
  border-radius: 10px;
  margin-top: 10px;
  background: #FFFFFF;
}
.empty-hint {
  color: var(--muted);
  font-size: 13px;
  padding: 28px 12px;
  text-align: center;
}
</style>
</head>
<body>
<div class="app-shell welcome-mode" id="app-shell">
  <!-- LEFT SIDEBAR -->
  <aside class="sidebar">
    <div class="brand-row">
      <div class="brand-mark" title="SheetLens Evidence Viewport">
        <!-- Original SheetLens Optical-Grid Monogram (NOT a starburst) -->
        <svg class="ico" width="22" height="22" viewBox="0 0 24 24" fill="none">
          <rect x="2.5" y="3.5" width="14" height="14" rx="3" stroke="#161615" stroke-width="1.6"/>
          <path d="M2.5 8.5h14M8.5 3.5v14" stroke="#161615" stroke-width="1.4" stroke-opacity="0.45"/>
          <circle cx="15.5" cy="15.5" r="4.8" fill="#F9F8F4" stroke="#1F6B52" stroke-width="1.8"/>
          <path d="M19 19l2.6 2.6" stroke="#1F6B52" stroke-width="2" stroke-linecap="round"/>
        </svg>
        <span class="brand-name">SheetLens</span>
      </div>
      <button class="lang-toggle pressable" id="lang-toggle" type="button">EN</button>
    </div>

    <button class="new-session-btn pressable" id="new-session-btn" type="button">
      <svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
      <span data-i18n="newSession">新建表格调查</span>
    </button>

    <div>
      <div class="side-section-title" data-i18n="recentSessions">历史调查会话</div>
      <div class="session-list" id="session-list">
        <div class="empty-hint" style="padding:12px 6px;font-size:12px;" data-i18n="noSessions">暂无历史会话</div>
      </div>
    </div>

    <div class="sidebar-foot">
      <div id="session-meta-foot" data-i18n="readyMeta">就绪 · 只读 DuckDB 引擎</div>
      <button class="side-action-link pressable" id="compact-btn" type="button" disabled>
        <svg class="ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/><path d="M3 17l9 5 9-5"/></svg>
        <span data-i18n="compactCtx">压缩上下文 (/compact)</span>
      </button>
    </div>
  </aside>

  <!-- CENTER COLUMN -->
  <main class="center-col">
    <!-- Welcome Upload Stage -->
    <section class="welcome-stage" id="welcome-stage">
      <div class="welcome-card reveal">
        <div class="welcome-eyebrow">
          <svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 4v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V7l7-4z"/><path d="M9 12l2 2 4-4"/></svg>
          <span data-i18n="eyebrow">SheetLens Evidence Viewport · 非破坏性脏表取证</span>
        </div>
        <h1 class="welcome-title" data-i18n="welcomeTitle">把复杂脏表交给我，每一笔数字都可溯源。</h1>
        <p class="welcome-desc" data-i18n="welcomeDesc">
          自动隔离多级合并表头、小计/总计行与隐藏行，执行 5 项确定性门禁与只读 DuckDB 查询，实时展开深度思维链并生成离线证据报告。
        </p>

        <form class="upload-box" id="upload-form">
          <div class="dropzone" id="dropzone">
            <input type="file" id="file-input" accept=".xlsx,.xlsm,.csv" style="display:none;"/>
            <svg class="ico" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#1F6B52" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/></svg>
            <div class="dropzone-title" id="dropzone-label" data-i18n="dropTitle">拖放 .xlsx / .csv 工作簿到此处，或点击选择文件</div>
            <div class="dropzone-sub" data-i18n="dropSub">源工作簿保持严格只读，绝不原地改写任何单元格或公式</div>
          </div>

          <textarea class="welcome-textarea" id="question-input" data-i18n-placeholder="questionPlaceholder" placeholder="输入你的分析或核查问题，例如：请分析各区域 Q3 利润，核对华南小计是否存在账实不符，并导出离线 HTML 证据报告。"></textarea>

          <div class="welcome-controls">
            <label class="verify-check">
              <input type="checkbox" id="verify-toggle" checked/>
              <span data-i18n="verifyLabel">开启 Independent Critic 独立复核（--verify）</span>
            </label>
            <button type="submit" class="btn-pine pressable" id="start-btn">
              <span data-i18n="startInvestigate">开始取证调查</span>
              <svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
            </button>
          </div>
          <div id="upload-error" style="color:var(--crimson);font-size:12.5px;margin-top:8px;display:none;"></div>
        </form>
      </div>
    </section>

    <!-- Active Investigation Stage -->
    <header class="chat-head" id="chat-head" style="display:none;">
      <div class="chat-head-left">
        <span class="status-dot" id="status-dot"></span>
        <span class="chat-title" id="chat-title">SheetLens</span>
        <span class="file-pill" id="chat-file-pill"></span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;">
        <button class="btn-ghost pressable" id="header-verify-btn" type="button">
          <svg class="ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 4v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V7l7-4z"/><path d="M9 12l2 2 4-4"/></svg>
          <span data-i18n="criticShort">Critic 复核</span>
        </button>
        <button class="btn-ghost pressable" id="toggle-artifact-btn" type="button">
          <svg class="ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>
          <span data-i18n="evidencePanel">证据面板</span>
        </button>
      </div>
    </header>

    <div class="plan-strip" id="plan-strip">
      <div class="plan-strip-head">
        <span data-i18n="planTitle">动态调查计划（update_plan）</span>
        <span id="plan-explanation"></span>
      </div>
      <div class="plan-steps-row" id="plan-steps-row"></div>
    </div>

    <div class="chat-scroll" id="chat-scroll" style="display:none;">
      <div class="chat-stream" id="chat-stream"></div>

      <!-- Inline Clarification Container (keeps id="clarification-modal" for test contract) -->
      <div style="max-width:680px;margin:16px auto 0;">
        <div class="clarify-card" id="clarification-modal">
          <div class="clarify-title">
            <svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4m0 4h.01"/></svg>
            <span id="clarify-heading" data-i18n="clarifyHeading">需要确认业务口径</span>
          </div>
          <div class="clarify-summary" id="clarify-summary"></div>
          <div class="clarify-options" id="clarify-options"></div>
          <input class="clarify-note" id="clarify-note" data-i18n-placeholder="clarifyNotePh" placeholder="补充说明（可选）"/>
          <button class="btn-pine pressable" id="clarify-submit-btn" type="button" data-i18n="clarifySubmit">确认并继续调查</button>
        </div>
      </div>
    </div>

    <!-- Multi-turn Follow-up Composer -->
    <div class="composer-wrap" id="composer-wrap" style="display:none;">
      <form class="composer" id="followup-form">
        <input id="followup-input" data-i18n-placeholder="followupPh" placeholder="继续向当前工作簿追问，复用同一 DuckDB 会话与规范表…" autocomplete="off"/>
        <div class="composer-bar">
          <span class="composer-hint" id="composer-hint" data-i18n="composerHint">按 Enter 发送追问 · 点击 [q_01] 高亮右侧表格溯源</span>
          <button type="submit" class="send-btn pressable" id="send-btn" aria-label="Send">
            <svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
          </button>
        </div>
      </form>
    </div>
  </main>

  <!-- RIGHT ARTIFACT EVIDENCE SHEET -->
  <aside class="artifact-pane" id="artifact-pane">
    <header class="art-head">
      <div class="seg-tabs" id="art-tabs">
        <button class="active" data-tab="sheet" type="button" data-i18n="tabSheet">原始表格</button>
        <button data-tab="sql" type="button" data-i18n="tabSql">标准表与 SQL</button>
        <button data-tab="audit" type="button" data-i18n="tabAudit">门禁与交付</button>
      </div>
      <span style="font-family:var(--font-mono);font-size:11px;color:var(--muted);" id="art-focus-label"></span>
    </header>

    <div class="art-body">
      <!-- Tab 1: Read-Only Spreadsheet Viewport -->
      <div id="tab-sheet">
        <div class="sheet-toolbar">
          <div style="display:flex;align-items:center;gap:8px;">
            <select class="sheet-select" id="sheet-select"></select>
            <span style="font-size:11.5px;color:var(--muted);" id="sheet-range-label"></span>
          </div>
          <div style="display:flex;gap:5px;">
            <button class="btn-ghost pressable" id="prev-page-btn" type="button" data-i18n="prevPage">上一页</button>
            <button class="btn-ghost pressable" id="next-page-btn" type="button" data-i18n="nextPage">下一页</button>
          </div>
        </div>
        <div class="legend-strip">
          <span class="legend-item"><span class="swatch" style="background:rgba(31,107,82,0.35);"></span><span data-i18n="legPart">参与计算行</span></span>
          <span class="legend-item"><span class="swatch" style="background:#E6C255;"></span><span data-i18n="legGroup">小计行（已隔离）</span></span>
          <span class="legend-item"><span class="swatch" style="background:#C8BFA2;"></span><span data-i18n="legTotal">总计行（已隔离）</span></span>
          <span class="legend-item"><span class="swatch" style="background:#C5C4BE;"></span><span data-i18n="legHidden">隐藏行</span></span>
        </div>
        <div class="table-frame">
          <table id="sheet-table">
            <thead id="sheet-thead"></thead>
            <tbody id="sheet-tbody"></tbody>
          </table>
        </div>
      </div>

      <!-- Tab 2: Canonical Tables & Executed DuckDB Queries -->
      <div id="tab-sql" style="display:none;">
        <div id="sql-content" class="empty-hint" data-i18n="emptySql">执行只读 DuckDB 查询后，这里将展示规范表与 SQL 溯源。</div>
      </div>

      <!-- Tab 3: Verification Gates, Critic & Deliverables -->
      <div id="tab-audit" style="display:none;">
        <div id="audit-content"></div>
        <div id="deliverables-content" style="margin-top:16px;"></div>
        <div id="report-preview-wrap"></div>
      </div>
    </div>
  </aside>
</div>

<script>
(function () {
  const I18N = {
    "zh-CN": {
      newSession: "新建表格调查",
      recentSessions: "历史调查会话",
      noSessions: "暂无历史会话",
      readyMeta: "就绪 · 只读 DuckDB 引擎",
      compactCtx: "压缩上下文 (/compact)",
      eyebrow: "SheetLens Evidence Viewport · 非破坏性脏表取证",
      welcomeTitle: "把复杂脏表交给我，每一笔数字都可溯源。",
      welcomeDesc: "自动隔离多级合并表头、小计/总计行与隐藏行，执行 5 项确定性门禁与只读 DuckDB 查询，实时展开深度思维链并生成离线证据报告。",
      dropTitle: "拖放 .xlsx / .csv 工作簿到此处，或点击选择文件",
      dropSub: "源工作簿保持严格只读，绝不原地改写任何单元格或公式",
      questionPlaceholder: "输入你的分析或核查问题，例如：请分析各区域 Q3 利润，核对华南小计是否存在账实不符，并导出离线 HTML 证据报告。",
      verifyLabel: "开启 Independent Critic 独立复核（--verify）",
      startInvestigate: "开始取证调查",
      criticShort: "Critic 复核",
      evidencePanel: "证据面板",
      planTitle: "动态调查计划（update_plan）",
      clarifyHeading: "需要确认业务口径",
      clarifyNotePh: "补充说明（可选）",
      clarifySubmit: "确认并继续调查",
      followupPh: "继续向当前工作簿追问，复用同一 DuckDB 会话与规范表…",
      composerHint: "按 Enter 发送追问 · 点击 [q_01] 高亮右侧表格溯源",
      tabSheet: "原始表格",
      tabSql: "标准表与 SQL",
      tabAudit: "门禁与交付",
      prevPage: "上一页",
      nextPage: "下一页",
      legPart: "参与计算行",
      legGroup: "小计行（已隔离）",
      legTotal: "总计行（已隔离）",
      legHidden: "隐藏行",
      emptySql: "执行只读 DuckDB 查询后，这里将展示规范表与 SQL 溯源。",
      thinkingActive: "正在深度思考…",
      thinkingDone: "深度思考过程",
      selectFileErr: "请先选择一个 .xlsx 或 .csv 工作簿文件。",
      enterQErr: "请输入你想调查或分析的问题。",
      uploading: "正在启动会话…",
      runningTurn: "正在取证分析… 点击红色按钮可随时中止",
      aborted: "已中止当前推理，已完成结果已保留。",
      compactedMsg: "上下文已压缩并机械重注 SessionLedger 锚点",
      previewHtml: "预览报告",
      download: "下载",
      noDeliverables: "本次会话尚未导出交付物（可在追问中要求导出离线 HTML 报告或标注副本）。",
      noGates: "暂无门禁或质控记录。",
      groupTag: "小计",
      totalTag: "合计",
      hiddenTag: "隐藏",
      unverifiedSql: "本次回答未执行 SQL（unverified_by_sql: true）",
    },
    "en-US": {
      newSession: "New Investigation",
      recentSessions: "Recent Sessions",
      noSessions: "No saved sessions yet",
      readyMeta: "Ready · Read-only DuckDB Engine",
      compactCtx: "Compact Context (/compact)",
      eyebrow: "SheetLens Evidence Viewport · Non-Destructive Audit",
      welcomeTitle: "Hand me any messy workbook — every figure stays traceable.",
      welcomeDesc: "Isolates multi-level headers, subtotals, and hidden rows with 5 deterministic Verification Gates, read-only DuckDB SQL, live reasoning streams, and offline HTML Evidence Reports.",
      dropTitle: "Drop .xlsx / .csv workbook here, or click to choose",
      dropSub: "Source workbooks stay strictly read-only — original cells & formulas are never mutated",
      questionPlaceholder: "Ask an investigative question, e.g. Analyze Q3 regional profit, audit South China subtotals, and export an offline HTML Evidence Report.",
      verifyLabel: "Enable Independent Critic verification (--verify)",
      startInvestigate: "Start Investigation",
      criticShort: "Critic",
      evidencePanel: "Evidence",
      planTitle: "Dynamic Investigation Plan (update_plan)",
      clarifyHeading: "Clarification Required",
      clarifyNotePh: "Optional note",
      clarifySubmit: "Confirm & Continue",
      followupPh: "Ask a follow-up on this workbook (reuses DuckDB tables & ledger)…",
      composerHint: "Press Enter to follow up · Click [q_01] badges to highlight source rows",
      tabSheet: "Source Sheet",
      tabSql: "Tables & SQL",
      tabAudit: "Gates & Export",
      prevPage: "Prev",
      nextPage: "Next",
      legPart: "Participating",
      legGroup: "Group Subtotal",
      legTotal: "Grand Total",
      legHidden: "Hidden Row",
      emptySql: "Canonical tables and read-only DuckDB queries will appear here.",
      thinkingActive: "Thinking…",
      thinkingDone: "Reasoning trace",
      selectFileErr: "Please select an .xlsx or .csv workbook first.",
      enterQErr: "Please enter an investigation question.",
      uploading: "Starting session…",
      runningTurn: "Investigating… click Stop to cancel safely",
      aborted: "Turn aborted cleanly; completed ledger state preserved.",
      compactedMsg: "Context compacted with deterministic SessionLedger anchor",
      previewHtml: "Preview",
      download: "Download",
      noDeliverables: "No deliverables exported yet. Ask a follow-up to export an HTML report or Annotated Copy.",
      noGates: "No gate or critic records yet.",
      groupTag: "Subtotal",
      totalTag: "Total",
      hiddenTag: "Hidden",
      unverifiedSql: "Answered without SQL (unverified_by_sql: true)",
    }
  };

  let locale = localStorage.getItem("sheetlens_locale") || "zh-CN";
  if (!I18N[locale]) locale = "zh-CN";
  const t = (key) => (I18N[locale] && I18N[locale][key]) || I18N["zh-CN"][key] || key;

  function applyI18n() {
    document.documentElement.lang = locale;
    document.getElementById("lang-toggle").textContent = locale === "zh-CN" ? "EN" : "中文";
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const k = el.getAttribute("data-i18n");
      if (k && I18N[locale][k]) el.textContent = I18N[locale][k];
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      const k = el.getAttribute("data-i18n-placeholder");
      if (k && I18N[locale][k]) el.setAttribute("placeholder", I18N[locale][k]);
    });
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function colLetters(col1) {
    let n = Number(col1) || 1;
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  function renderMarkdownWithCitations(raw) {
    const safe = esc(raw || "");
    const lines = safe.split("\\n");
    let html = "";
    let inList = false;
    let inCode = false;
    let codeBuf = [];

    function inlineFmt(s) {
      return s
        .replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>")
        .replace(/\`([^\`]+)\`/g, "<code>$1</code>")
        .replace(/\\[(q_\\d+)\\]/g, (_, qid) => '<button type="button" class="cite-pill pressable" data-qid="' + qid + '">' + qid + "</button>");
    }

    for (const line of lines) {
      if (line.trim().startsWith("\`\`\`")) {
        if (!inCode) {
          if (inList) { html += "</ul>"; inList = false; }
          inCode = true; codeBuf = [];
        } else {
          html += "<pre>" + codeBuf.join("\\n") + "</pre>";
          inCode = false;
        }
        continue;
      }
      if (inCode) { codeBuf.push(line); continue; }
      if (/^###\\s+/.test(line)) {
        if (inList) { html += "</ul>"; inList = false; }
        html += "<h3>" + inlineFmt(line.replace(/^###\\s+/, "")) + "</h3>";
      } else if (/^##\\s+/.test(line)) {
        if (inList) { html += "</ul>"; inList = false; }
        html += "<h2>" + inlineFmt(line.replace(/^##\\s+/, "")) + "</h2>";
      } else if (/^[-*]\\s+/.test(line)) {
        if (!inList) { html += "<ul>"; inList = true; }
        html += "<li>" + inlineFmt(line.replace(/^[-*]\\s+/, "")) + "</li>";
      } else if (line.trim() === "") {
        if (inList) { html += "</ul>"; inList = false; }
      } else {
        if (inList) { html += "</ul>"; inList = false; }
        html += "<p>" + inlineFmt(line) + "</p>";
      }
    }
    if (inList) html += "</ul>";
    if (inCode) html += "<pre>" + codeBuf.join("\\n") + "</pre>";
    return html;
  }

  /* State */
  let selectedFile = null;
  let activeSessionId = null;
  let activeSnapshot = null;
  let eventSource = null;
  let currentSheet = null;
  let sheetStartRow = 1;
  const PAGE_SIZE = 60;
  let highlightedRows = new Set();
  let spotlightRows = new Set();
  let activeTurn = null; // { thoughtToggle, thoughtAcc, thoughtBody, stepsWrap, answerEl, toolMap }
  let isBusy = false;

  const shell = document.getElementById("app-shell");
  const welcomeStage = document.getElementById("welcome-stage");
  const chatHead = document.getElementById("chat-head");
  const chatScroll = document.getElementById("chat-scroll");
  const chatStream = document.getElementById("chat-stream");
  const composerWrap = document.getElementById("composer-wrap");
  const planStrip = document.getElementById("plan-strip");
  const clarifyBox = document.getElementById("clarification-modal");

  function setBusy(busy) {
    isBusy = busy;
    const dot = document.getElementById("status-dot");
    const btn = document.getElementById("send-btn");
    const hint = document.getElementById("composer-hint");
    dot.className = "status-dot" + (busy ? " running" : "");
    if (busy) {
      btn.classList.add("stop");
      btn.innerHTML = '<svg class="ico" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';
      hint.textContent = t("runningTurn");
    } else {
      btn.classList.remove("stop");
      btn.innerHTML = '<svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
      hint.textContent = t("composerHint");
    }
  }

  function showWelcome() {
    if (eventSource) { eventSource.close(); eventSource = null; }
    activeSessionId = null;
    activeSnapshot = null;
    shell.classList.add("welcome-mode");
    welcomeStage.style.display = "flex";
    chatHead.style.display = "none";
    planStrip.classList.remove("visible");
    chatScroll.style.display = "none";
    composerWrap.style.display = "none";
    clarifyBox.classList.remove("visible");
    document.getElementById("compact-btn").disabled = true;
    refreshSessionsList();
  }

  function showWorkspace() {
    shell.classList.remove("welcome-mode");
    welcomeStage.style.display = "none";
    chatHead.style.display = "flex";
    chatScroll.style.display = "block";
    composerWrap.style.display = "block";
    document.getElementById("compact-btn").disabled = false;
  }

  function ensureTurnGroup() {
    if (activeTurn) return activeTurn;
    const group = document.createElement("div");
    group.className = "reveal";
    group.style.cssText = "display:flex;flex-direction:column;gap:12px;";

    const thoughtWrap = document.createElement("div");
    thoughtWrap.className = "thought-block";
    thoughtWrap.style.display = "none";
    thoughtWrap.innerHTML =
      '<button type="button" class="thought-toggle open">' +
      '<svg class="ico chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>' +
      '<span class="thought-label">' + esc(t("thinkingActive")) + "</span></button>" +
      '<div class="acc-grid open"><div class="acc-inner"><div class="thought-body"></div></div></div>';

    const tToggle = thoughtWrap.querySelector(".thought-toggle");
    const tAcc = thoughtWrap.querySelector(".acc-grid");
    const tBody = thoughtWrap.querySelector(".thought-body");
    const tLabel = thoughtWrap.querySelector(".thought-label");
    tToggle.addEventListener("click", () => {
      tToggle.classList.toggle("open");
      tAcc.classList.toggle("open");
    });

    const stepsWrap = document.createElement("div");
    stepsWrap.style.cssText = "display:flex;flex-direction:column;gap:2px;";

    const answerEl = document.createElement("article");
    answerEl.className = "prose";

    group.appendChild(thoughtWrap);
    group.appendChild(stepsWrap);
    group.appendChild(answerEl);
    chatStream.appendChild(group);

    activeTurn = { group, thoughtWrap, tToggle, tAcc, tBody, tLabel, stepsWrap, answerEl, toolMap: new Map() };
    return activeTurn;
  }

  function appendUserBubble(text) {
    activeTurn = null;
    const div = document.createElement("div");
    div.className = "user-bubble reveal";
    div.textContent = text;
    chatStream.appendChild(div);
    chatScroll.scrollTop = chatScroll.scrollHeight;
  }

  function renderPlan(plan) {
    if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
      planStrip.classList.remove("visible");
      return;
    }
    planStrip.classList.add("visible");
    document.getElementById("plan-explanation").textContent = plan.explanation || "";
    const row = document.getElementById("plan-steps-row");
    row.innerHTML = plan.steps
      .map((s) => {
        const mark = s.status === "completed" ? "✓" : s.status === "in_progress" ? "●" : s.status === "blocked" ? "!" : "○";
        return '<span class="plan-chip ' + esc(s.status) + '">' + mark + " " + esc(s.title) + "</span>";
      })
      .join("");
  }

  function renderToolStepStart(d) {
    const turn = ensureTurnGroup();
    const id = d.toolCallId || ("tc_" + Math.random().toString(36).slice(2));
    const semantic = d.semantic || {};
    const title = semantic.title || d.toolName || "tool";
    const subtitle = semantic.subtitle || "";

    const el = document.createElement("div");
    el.className = "tool-step";
    el.innerHTML =
      '<div class="tool-step-top">' +
      '<div class="tool-step-left"><span class="tool-dot running"></span><span class="ts-title">' + esc(title) + "</span></div>" +
      '<span class="tool-step-meta">…</span>' +
      "</div>" +
      (subtitle ? '<div class="tool-step-sub">' + esc(subtitle) + "</div>" : "") +
      '<div class="acc-grid"><div class="acc-inner"><div class="tool-code">' + esc(JSON.stringify(d.args || {}, null, 2)) + "</div></div></div>";

    const acc = el.querySelector(".acc-grid");
    el.addEventListener("click", () => acc.classList.toggle("open"));
    turn.stepsWrap.appendChild(el);
    turn.toolMap.set(id, el);
    chatScroll.scrollTop = chatScroll.scrollHeight;
  }

  function renderToolStepEnd(d) {
    const turn = ensureTurnGroup();
    let el = d.toolCallId ? turn.toolMap.get(d.toolCallId) : null;
    if (!el) {
      renderToolStepStart(d);
      el = d.toolCallId ? turn.toolMap.get(d.toolCallId) : turn.stepsWrap.lastElementChild;
    }
    if (!el) return;
    const semantic = d.semantic || {};
    const dot = el.querySelector(".tool-dot");
    const titleEl = el.querySelector(".ts-title");
    const metaEl = el.querySelector(".tool-step-meta");
    const codeEl = el.querySelector(".tool-code");

    const status = d.status || (d.isError ? "error" : "ok");
    dot.classList.remove("running");
    if (status === "hard_blocked" || status === "error" || d.isError) dot.classList.add("err");
    else if (status === "soft_blocked" || status === "clarification_required") dot.classList.add("warn");

    if (semantic.title) titleEl.textContent = semantic.title;
    const ms = typeof d.durationMs === "number" ? d.durationMs + " ms" : "";
    const badge = semantic.summaryBadge ? semantic.summaryBadge + (ms ? " · " + ms : "") : ms;
    metaEl.textContent = badge || status;

    const env = d.envelope || {};
    const detailsText = env.data ? JSON.stringify(env.data, null, 2) : JSON.stringify(d, null, 2);
    codeEl.textContent = detailsText.slice(0, 2200);

    if (d.focusTarget && d.focusTarget.sheet && activeSessionId) {
      currentSheet = d.focusTarget.sheet;
      const sr = Number(d.focusTarget.startRow || 1);
      sheetStartRow = Math.max(1, sr - 3);
      loadSheetWindow();
    }
  }

  function bindCitationClicks(container) {
    container.querySelectorAll(".cite-pill[data-qid]").forEach((btn) => {
      btn.onclick = () => window.highlightSheetLensQuery(btn.getAttribute("data-qid"));
    });
  }

  function showClarification(c) {
    if (!c) { clarifyBox.classList.remove("visible"); return; }
    clarifyBox.classList.add("visible");
    document.getElementById("clarify-summary").textContent = c.summary_with_findings || "";
    const optsWrap = document.getElementById("clarify-options");
    optsWrap.innerHTML = "";
    (c.options || []).forEach((opt, i) => {
      const checked = opt.id === c.default_option_id || i === 0 ? "checked" : "";
      const lbl = document.createElement("label");
      lbl.className = "clarify-opt";
      lbl.innerHTML =
        '<input type="radio" name="clarify-opt" value="' + esc(opt.id) + '" ' + checked + "/>" +
        '<div><div style="font-weight:550;color:var(--ink);">' + esc(opt.label) + "</div>" +
        (opt.impact ? '<div style="font-size:11.5px;color:var(--muted);margin-top:2px;">' + esc(opt.impact) + "</div>" : "") +
        "</div>";
      optsWrap.appendChild(lbl);
    });
    document.getElementById("clarify-note").value = "";
    chatScroll.scrollTop = chatScroll.scrollHeight;
  }

  /* Artifact Panel Rendering */
  async function loadSheetWindow() {
    if (!activeSessionId || !currentSheet) return;
    const url = "/api/sessions/" + encodeURIComponent(activeSessionId) +
      "/sheet-window?sheet=" + encodeURIComponent(currentSheet) +
      "&start_row=" + sheetStartRow + "&end_row=" + (sheetStartRow + PAGE_SIZE - 1);
    const res = await fetch(url);
    if (!res.ok) return;
    const data = await res.json();
    const thead = document.getElementById("sheet-thead");
    const tbody = document.getElementById("sheet-tbody");
    const totalCols = Math.min(Math.max(Number(data.total_cols || 0), 1), 40);

    let hRow = "<tr><th>#</th>";
    for (let c = 1; c <= totalCols; c++) hRow += "<th>" + colLetters(c) + "</th>";
    hRow += "</tr>";
    thead.innerHTML = hRow;

    const rows = Array.isArray(data.rows) ? data.rows : [];
    tbody.innerHTML = rows
      .map((r) => {
        const cls = [];
        if (r.is_hidden) cls.push("row-hidden");
        if (r.summary_tag === "group") cls.push("row-summary-group");
        if (r.summary_tag === "total") cls.push("row-summary-total");
        if (spotlightRows.has(r.row)) cls.push("row-spotlight");
        else if (highlightedRows.has(r.row)) cls.push("row-participating");

        const cellMap = new Map();
        (r.cells || []).forEach((cell) => cellMap.set(cell.col, cell));

        let tagHtml = "";
        if (r.summary_tag === "group") tagHtml = '<span class="row-tag warn">' + esc(t("groupTag")) + "</span>";
        else if (r.summary_tag === "total") tagHtml = '<span class="row-tag">' + esc(t("totalTag")) + "</span>";
        else if (r.is_hidden) tagHtml = '<span class="row-tag">' + esc(t("hiddenTag")) + "</span>";

        let tr = '<tr class="' + cls.join(" ") + '" data-row="' + r.row + '"><td class="row-num">' + r.row + "</td>";
        for (let c = 1; c <= totalCols; c++) {
          const cell = cellMap.get(c);
          const val = cell && cell.value !== null && cell.value !== undefined ? String(cell.value) : "";
          const haz = cell && cell.hazard_tag ? '<span class="row-tag err">' + esc(cell.hazard_tag) + "</span>" : "";
          tr += "<td>" + esc(val) + (c === 1 ? tagHtml : "") + haz + "</td>";
        }
        tr += "</tr>";
        return tr;
      })
      .join("");

    document.getElementById("sheet-range-label").textContent =
      "R" + data.start_row + "–" + data.end_row + " / " + (data.total_rows || rows.length);
    document.getElementById("prev-page-btn").disabled = sheetStartRow <= 1;
    document.getElementById("next-page-btn").disabled = !data.has_more;

    const spotEl = tbody.querySelector("tr.row-spotlight");
    if (spotEl) spotEl.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function renderSqlAndAudit(snap) {
    if (!snap) return;
    const ledger = snap.ledger || {};
    const queries = ledger.queries || {};
    const tables = ledger.tables || {};
    const qIds = Object.keys(queries);
    const tIds = Object.keys(tables);

    const sqlBox = document.getElementById("sql-content");
    if (qIds.length === 0 && tIds.length === 0) {
      sqlBox.className = "empty-hint";
      sqlBox.textContent = t("emptySql");
    } else {
      sqlBox.className = "";
      let out = "";
      for (const qid of qIds) {
        const q = queries[qid];
        const gran = (q.provenance && q.provenance.granularity) || "query_scoped";
        out +=
          '<div class="art-card">' +
          '<div class="art-card-head">' +
          '<div><button type="button" class="cite-pill pressable" data-qid="' + esc(qid) + '">' + esc(qid) + "</button> " +
          '<span style="font-size:12px;color:var(--muted);">' + esc(gran) + " · " + esc(q.total_rows ?? 0) + " rows</span></div>" +
          "</div>" +
          '<pre class="art-sql">' + esc(q.sql || "") + "</pre>" +
          "</div>";
      }
      for (const tid of tIds) {
        const tb = tables[tid];
        out +=
          '<div class="art-card">' +
          '<div class="art-card-head"><strong style="font-size:13px;">' + esc(tid) + '</strong><span style="font-size:11.5px;color:var(--muted);">' +
          esc(tb.sheet || "") + " · " + esc(tb.verification_basis || "") + " · " + esc(tb.row_count ?? 0) + " rows</span></div>" +
          "</div>";
      }
      sqlBox.innerHTML = out;
      bindCitationClicks(sqlBox);
    }

    // Audit & Deliverables Tab
    const auditEl = document.getElementById("audit-content");
    const trailer = snap.auditTrailer || {};
    const criticVerdicts = ledger.criticVerdicts || [];
    let auditHtml = "";
    if (trailer.unverified_by_sql) {
      auditHtml += '<div class="art-card" style="color:var(--amber);font-size:12.5px;">' + esc(t("unverifiedSql")) + "</div>";
    }
    if (criticVerdicts.length > 0) {
      criticVerdicts.forEach((cv) => {
        const col = cv.status === "PASS" ? "var(--pine)" : cv.status === "FAIL" ? "var(--crimson)" : "var(--amber)";
        auditHtml +=
          '<div class="art-card"><div class="art-card-head"><strong style="font-size:13px;">Independent Critic #' + esc(cv.attempt || 1) +
          '</strong><span style="font-family:var(--font-mono);font-size:12px;font-weight:600;color:' + col + ';">' + esc(cv.status) + "</span></div></div>";
      });
    }
    for (const tid of tIds) {
      const tb = tables[tid];
      (tb.gate_verdicts || []).forEach((g) => {
        const col = g.severity === "HARD_BLOCK" ? "var(--crimson)" : g.severity === "SOFT_BLOCK" ? "var(--amber)" : "var(--pine)";
        auditHtml +=
          '<div class="art-card"><div class="art-card-head"><span style="font-size:12.5px;font-weight:550;">' + esc(g.id) +
          '</span><span style="font-size:11px;font-weight:600;color:' + col + ';">' + esc(g.severity) + "</span></div>" +
          '<div style="font-size:12px;color:var(--ink-secondary);">' + esc(g.message || "") + "</div></div>";
      });
    }
    auditEl.innerHTML = auditHtml || '<div class="empty-hint" style="padding:14px 0;">' + esc(t("noGates")) + "</div>";

    const delivEl = document.getElementById("deliverables-content");
    const delivs = snap.deliverables || [];
    if (delivs.length === 0) {
      delivEl.innerHTML = '<div class="empty-hint" style="padding:14px 0;">' + esc(t("noDeliverables")) + "</div>";
    } else {
      delivEl.innerHTML = delivs
        .map((d) => {
          const isHtml = d.format === "html_report" || String(d.filename || "").endsWith(".html");
          return (
            '<div class="deliv-row">' +
            '<div><div style="font-size:13px;font-weight:550;">' + esc(d.filename) + '</div>' +
            '<div style="font-size:11.5px;color:var(--muted);">' + esc(d.format) + (d.degradedReason ? " · " + esc(d.degradedReason) : "") + "</div></div>" +
            '<div style="display:flex;gap:6px;">' +
            (isHtml ? '<button type="button" class="btn-ghost active pressable" data-preview-url="' + esc(d.previewUrl || d.url) + '">' + esc(t("previewHtml")) + "</button>" : "") +
            '<a class="btn-ghost pressable" href="' + esc(d.downloadUrl || d.url) + '" download style="text-decoration:none;border:1px solid var(--hairline-strong);">' + esc(t("download")) + "</a>" +
            "</div></div>"
          );
        })
        .join("");

      delivEl.querySelectorAll("[data-preview-url]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const wrap = document.getElementById("report-preview-wrap");
          wrap.innerHTML = '<iframe class="report-iframe" src="' + esc(btn.getAttribute("data-preview-url")) + '"></iframe>';
        });
      });
    }
  }

  /* Public provenance highlighting API (required by contract & tests) */
  window.highlightSheetLensQuery = async function (queryId) {
    if (!activeSnapshot || !activeSnapshot.ledger || !activeSnapshot.ledger.queries) return;
    const q = activeSnapshot.ledger.queries[queryId];
    if (!q || !q.provenance) return;
    const prov = q.provenance;
    highlightedRows = new Set();
    spotlightRows = new Set();
    let targetSheet = currentSheet;
    let firstRow = null;

    if (Array.isArray(prov.exact_cells) && prov.exact_cells.length > 0) {
      prov.exact_cells.forEach((ec) => {
        if (ec.sheet && !targetSheet) targetSheet = ec.sheet;
        if (typeof ec.row === "number") {
          highlightedRows.add(ec.row);
          spotlightRows.add(ec.row);
          if (firstRow === null || ec.row < firstRow) firstRow = ec.row;
        }
      });
    }
    if (Array.isArray(prov.group_ranges)) {
      prov.group_ranges.forEach((gr) => {
        if (gr.sheet) targetSheet = gr.sheet;
        (gr.row_ranges || []).forEach((rng) => {
          const a = Number(rng[0]);
          const b = Number(rng[1]);
          for (let r = a; r <= b && r <= a + 500; r++) {
            highlightedRows.add(r);
            spotlightRows.add(r);
          }
          if (firstRow === null || a < firstRow) firstRow = a;
        });
      });
    }

    shell.classList.remove("artifact-hidden");
    switchArtTab("sheet");
    document.getElementById("art-focus-label").textContent = queryId + (firstRow ? " · R" + firstRow : "");
    if (targetSheet) {
      currentSheet = targetSheet;
      document.getElementById("sheet-select").value = targetSheet;
    }
    if (firstRow !== null) {
      sheetStartRow = Math.max(1, firstRow - 4);
    }
    await loadSheetWindow();
  };

  function switchArtTab(tabName) {
    document.querySelectorAll("#art-tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
    document.getElementById("tab-sheet").style.display = tabName === "sheet" ? "block" : "none";
    document.getElementById("tab-sql").style.display = tabName === "sql" ? "block" : "none";
    document.getElementById("tab-audit").style.display = tabName === "audit" ? "block" : "none";
  }

  async function refreshSnapshot() {
    if (!activeSessionId) return;
    const res = await fetch("/api/sessions/" + encodeURIComponent(activeSessionId));
    if (!res.ok) return;
    activeSnapshot = await res.json();

    document.getElementById("chat-title").textContent = activeSnapshot.title || activeSnapshot.workbookName || "SheetLens";
    document.getElementById("chat-file-pill").textContent = activeSnapshot.workbookName || "";
    document.getElementById("header-verify-btn").classList.toggle("active", Boolean(activeSnapshot.verify));
    document.getElementById("session-meta-foot").textContent =
      (activeSnapshot.workbookName || "") + " · T" + (activeSnapshot.turnCount || 1);

    renderPlan(activeSnapshot.currentPlan);
    renderSqlAndAudit(activeSnapshot);
    showClarification(activeSnapshot.pendingClarification);

    const sel = document.getElementById("sheet-select");
    const sheets = activeSnapshot.sheets || [];
    if (sheets.length > 0) {
      const prev = sel.value;
      sel.innerHTML = sheets.map((s) => '<option value="' + esc(s) + '">' + esc(s) + "</option>").join("");
      currentSheet = sheets.includes(prev) ? prev : sheets[0];
      sel.value = currentSheet;
      loadSheetWindow();
    }
    setBusy(activeSnapshot.status === "running");
  }

  function connectSse(sessionId) {
    if (eventSource) { eventSource.close(); eventSource = null; }
    eventSource = new EventSource("/api/sessions/" + encodeURIComponent(sessionId) + "/events?keepAlive=1");

    eventSource.addEventListener("user_message", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      if (d.text) appendUserBubble(d.text);
      setBusy(true);
    });

    eventSource.addEventListener("plan_update", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      renderPlan(d);
    });

    eventSource.addEventListener("thinking_update", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      const turn = ensureTurnGroup();
      turn.thoughtWrap.style.display = "flex";
      if (typeof d.fullThinking === "string" && d.fullThinking.length > 0) {
        turn.tBody.textContent = d.fullThinking;
      } else if (typeof d.delta === "string") {
        turn.tBody.textContent += d.delta;
      }
      if (d.isDone) {
        const sec = typeof d.durationMs === "number" ? " (" + (d.durationMs / 1000).toFixed(1) + "s)" : "";
        turn.tLabel.textContent = t("thinkingDone") + sec;
      } else {
        turn.tLabel.textContent = t("thinkingActive");
      }
      chatScroll.scrollTop = chatScroll.scrollHeight;
    });

    eventSource.addEventListener("message_update", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      const turn = ensureTurnGroup();
      const txt = typeof d.fullText === "string" && d.fullText.length > 0 ? d.fullText : (d.delta || "");
      if (txt) {
        turn.answerEl.innerHTML = renderMarkdownWithCitations(txt);
        bindCitationClicks(turn.answerEl);
        chatScroll.scrollTop = chatScroll.scrollHeight;
      }
    });

    eventSource.addEventListener("tool_execution_start", (ev) => {
      renderToolStepStart(JSON.parse(ev.data || "{}"));
    });

    eventSource.addEventListener("tool_execution_end", (ev) => {
      renderToolStepEnd(JSON.parse(ev.data || "{}"));
      refreshSnapshot();
    });

    eventSource.addEventListener("clarification_requested", (ev) => {
      showClarification(JSON.parse(ev.data || "{}"));
    });

    eventSource.addEventListener("clarification_resolved", () => {
      showClarification(null);
    });

    eventSource.addEventListener("context_compaction", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      if (d.phase === "end") {
        const div = document.createElement("div");
        div.className = "compaction-divider reveal";
        div.textContent = t("compactedMsg") + " (" + (d.tokensBefore || "?") + " → " + (d.tokensAfter || "?") + " tokens)";
        chatStream.appendChild(div);
      }
    });

    eventSource.addEventListener("turn_complete", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      if (d.answerText) {
        const turn = ensureTurnGroup();
        turn.answerEl.innerHTML = renderMarkdownWithCitations(d.answerText);
        bindCitationClicks(turn.answerEl);
      }
      setBusy(false);
      refreshSnapshot();
      refreshSessionsList();
    });

    eventSource.addEventListener("session_complete", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      if (d.aborted) {
        const div = document.createElement("div");
        div.className = "compaction-divider reveal";
        div.textContent = t("aborted");
        chatStream.appendChild(div);
      } else if (d.answerText) {
        const turn = ensureTurnGroup();
        turn.answerEl.innerHTML = renderMarkdownWithCitations(d.answerText);
        bindCitationClicks(turn.answerEl);
      }
      setBusy(false);
      refreshSnapshot();
      refreshSessionsList();
    });

    eventSource.addEventListener("session_error", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      const div = document.createElement("div");
      div.className = "reveal";
      div.style.cssText = "color:var(--crimson);font-size:13px;padding:10px 12px;border-radius:10px;background:var(--crimson-bg);";
      div.textContent = d.error || "Session error";
      chatStream.appendChild(div);
      setBusy(false);
    });
  }

  async function openSession(sessionId) {
    activeSessionId = sessionId;
    chatStream.innerHTML = "";
    activeTurn = null;
    highlightedRows = new Set();
    spotlightRows = new Set();
    showWorkspace();
    await refreshSnapshot();
    if (activeSnapshot && activeSnapshot.answerText && chatStream.children.length === 0) {
      if (activeSnapshot.question) appendUserBubble(activeSnapshot.question);
      const turn = ensureTurnGroup();
      if (activeSnapshot.thinking && activeSnapshot.thinking.fullThinking) {
        turn.thoughtWrap.style.display = "flex";
        turn.tBody.textContent = activeSnapshot.thinking.fullThinking;
        turn.tLabel.textContent = t("thinkingDone");
        turn.tToggle.classList.remove("open");
        turn.tAcc.classList.remove("open");
      }
      turn.answerEl.innerHTML = renderMarkdownWithCitations(activeSnapshot.answerText);
      bindCitationClicks(turn.answerEl);
    }
    connectSse(sessionId);
    refreshSessionsList();
  }

  async function refreshSessionsList() {
    try {
      const res = await fetch("/api/sessions");
      if (!res.ok) return;
      const data = await res.json();
      const list = document.getElementById("session-list");
      const items = data.sessions || [];
      if (items.length === 0) {
        list.innerHTML = '<div class="empty-hint" style="padding:12px 6px;font-size:12px;">' + esc(t("noSessions")) + "</div>";
        return;
      }
      list.innerHTML = items
        .map((s) => {
          const active = s.sessionId === activeSessionId ? " active" : "";
          return (
            '<button type="button" class="session-item pressable' + active + '" data-sid="' + esc(s.sessionId) + '">' +
            '<span class="session-item-title">' + esc(s.title || s.workbookName || s.sessionId) + "</span>" +
            '<span class="session-item-meta">' + esc(s.workbookName || "") + " · T" + esc(s.turnCount || 1) + "</span>" +
            "</button>"
          );
        })
        .join("");
      list.querySelectorAll("[data-sid]").forEach((btn) => {
        btn.addEventListener("click", () => openSession(btn.getAttribute("data-sid")));
      });
    } catch {
      // non-fatal
    }
  }

  /* Event Wiring */
  document.getElementById("lang-toggle").addEventListener("click", () => {
    locale = locale === "zh-CN" ? "en-US" : "zh-CN";
    localStorage.setItem("sheetlens_locale", locale);
    applyI18n();
    if (activeSnapshot) renderSqlAndAudit(activeSnapshot);
  });

  document.getElementById("new-session-btn").addEventListener("click", showWelcome);

  document.getElementById("toggle-artifact-btn").addEventListener("click", () => {
    shell.classList.toggle("artifact-hidden");
  });

  document.getElementById("header-verify-btn").addEventListener("click", (e) => {
    e.currentTarget.classList.toggle("active");
    if (activeSnapshot) activeSnapshot.verify = e.currentTarget.classList.contains("active");
  });

  document.querySelectorAll("#art-tabs button").forEach((btn) => {
    btn.addEventListener("click", () => switchArtTab(btn.dataset.tab));
  });

  document.getElementById("sheet-select").addEventListener("change", (e) => {
    currentSheet = e.target.value;
    sheetStartRow = 1;
    loadSheetWindow();
  });
  document.getElementById("prev-page-btn").addEventListener("click", () => {
    sheetStartRow = Math.max(1, sheetStartRow - PAGE_SIZE);
    loadSheetWindow();
  });
  document.getElementById("next-page-btn").addEventListener("click", () => {
    sheetStartRow += PAGE_SIZE;
    loadSheetWindow();
  });

  /* Upload dropzone */
  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("file-input");
  const dropLabel = document.getElementById("dropzone-label");
  dropzone.addEventListener("click", () => fileInput.click());
  dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      selectedFile = e.dataTransfer.files[0];
      dropLabel.textContent = selectedFile.name;
    }
  });
  fileInput.addEventListener("change", () => {
    if (fileInput.files && fileInput.files[0]) {
      selectedFile = fileInput.files[0];
      dropLabel.textContent = selectedFile.name;
    }
  });

  document.getElementById("upload-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("upload-error");
    errEl.style.display = "none";
    const question = document.getElementById("question-input").value.trim();
    if (!selectedFile) { errEl.textContent = t("selectFileErr"); errEl.style.display = "block"; return; }
    if (!question) { errEl.textContent = t("enterQErr"); errEl.style.display = "block"; return; }

    const startBtn = document.getElementById("start-btn");
    startBtn.disabled = true;
    try {
      const fd = new FormData();
      fd.append("file", selectedFile, selectedFile.name);
      fd.append("question", question);
      fd.append("verify", document.getElementById("verify-toggle").checked ? "true" : "false");
      fd.append("locale", locale);

      const res = await fetch("/api/sessions", { method: "POST", body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Upload failed");
      await openSession(data.sessionId);
    } catch (err) {
      errEl.textContent = err instanceof Error ? err.message : String(err);
      errEl.style.display = "block";
    } finally {
      startBtn.disabled = false;
    }
  });

  /* Clarification submit */
  document.getElementById("clarify-submit-btn").addEventListener("click", async () => {
    if (!activeSessionId) return;
    const chosen = document.querySelector('input[name="clarify-opt"]:checked');
    if (!chosen) return;
    const note = document.getElementById("clarify-note").value.trim();
    await fetch("/api/sessions/" + encodeURIComponent(activeSessionId) + "/clarify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ optionId: chosen.value, note: note || undefined }),
    });
    showClarification(null);
  });

  /* Multi-turn follow-up & Abort */
  document.getElementById("followup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!activeSessionId) return;
    if (isBusy) {
      await fetch("/api/sessions/" + encodeURIComponent(activeSessionId) + "/abort", { method: "POST" });
      return;
    }
    const inp = document.getElementById("followup-input");
    const prompt = inp.value.trim();
    if (!prompt) return;
    inp.value = "";
    const verify = document.getElementById("header-verify-btn").classList.contains("active");
    await fetch("/api/sessions/" + encodeURIComponent(activeSessionId) + "/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, verify, locale }),
    });
  });

  /* Manual /compact */
  document.getElementById("compact-btn").addEventListener("click", async () => {
    if (!activeSessionId) return;
    await fetch("/api/sessions/" + encodeURIComponent(activeSessionId) + "/compact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
  });

  /* Init */
  applyI18n();
  refreshSessionsList();
  const initialSession = new URLSearchParams(location.search).get("session");
  if (initialSession) {
    openSession(initialSession);
  }
})();
</script>
</body>
</html>`;
}
