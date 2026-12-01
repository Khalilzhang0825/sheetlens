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
.app-shell.sidebar-hidden {
  grid-template-columns: 0px minmax(420px, 1fr) minmax(440px, 0.98fr);
}
.app-shell.sidebar-hidden.artifact-hidden {
  grid-template-columns: 0px 1fr 0px;
}
.app-shell.welcome-mode {
  grid-template-columns: 244px 1fr 0px;
}
.app-shell.welcome-mode.sidebar-hidden {
  grid-template-columns: 0px 1fr 0px;
}
.app-shell.sidebar-hidden .sidebar {
  opacity: 0;
  pointer-events: none;
  padding: 0;
  border-right: none;
  overflow: hidden;
}
@media (max-width: 1080px) {
  .app-shell { grid-template-columns: 210px 1fr 420px; }
  .app-shell.sidebar-hidden { grid-template-columns: 0px 1fr 420px; }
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
  white-space: nowrap;
  flex-shrink: 0;
}
.btn-ghost:hover { background: var(--stone); color: var(--ink); }
.btn-ghost.active { background: var(--pine-tint); color: var(--pine); border-color: var(--pine-border); }

/* Active Conversation Header */
.chat-head {
  height: 50px;
  padding: 0 18px;
  border-bottom: 1px solid var(--hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-shrink: 0;
}
.chat-head-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.chat-head-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.chat-title {
  font-size: 13.5px;
  font-weight: 550;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 60px;
}
.file-pill {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--muted);
  background: var(--stone);
  padding: 2px 8px;
  border-radius: 6px;
  white-space: nowrap;
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  flex-shrink: 1;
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

/* Reasoning & Tool Collapsible Hairline Rails */
.thought-block, .steps-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
  border: 1px solid var(--hairline);
  border-radius: 11px;
  background: rgba(242, 240, 232, 0.42);
  padding: 4px 10px;
}
.thought-toggle, .steps-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  gap: 8px;
  background: transparent;
  border: none;
  padding: 4px 2px;
  color: var(--ink-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
}
.thought-toggle:hover, .steps-toggle:hover { color: var(--ink); }
.toggle-left {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.toggle-label-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.toggle-hint {
  font-size: 11px;
  color: var(--muted);
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(22, 22, 21, 0.045);
}
.thought-toggle .chev, .steps-toggle .chev { transition: transform 180ms var(--ease-out); flex-shrink: 0; }
.thought-toggle.open .chev, .steps-toggle.open .chev { transform: rotate(90deg); }
.thought-body {
  margin: 2px 0 6px 6px;
  padding: 6px 10px 6px 14px;
  border-left: 1.5px solid var(--hairline-strong);
  font-size: 12.5px;
  line-height: 1.68;
  color: var(--ink-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 190px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.thought-block.user-expanded .thought-body {
  max-height: 360px;
}
.steps-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 2px 0 6px;
  max-height: 240px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.steps-block.user-expanded .steps-list {
  max-height: 440px;
}
.turn-note {
  font-size: 12px;
  line-height: 1.55;
  color: var(--muted);
  padding: 4px 10px 4px 15px;
  border-left: 1.5px solid var(--hairline);
  margin: 2px 0 4px 6px;
}

/* Status / Turn-Cap / Critic / Error Banners */
.status-banner {
  border-radius: 12px;
  padding: 12px 15px;
  font-size: 13px;
  line-height: 1.6;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.status-banner.warn {
  background: var(--amber-bg);
  border: 1px solid var(--amber-border);
  color: var(--ink);
}
.status-banner.err {
  background: var(--crimson-bg);
  border: 1px solid rgba(184, 50, 39, 0.25);
  color: var(--crimson);
}
.status-banner.ok {
  background: var(--pine-tint);
  border: 1px solid var(--pine-border);
  color: var(--pine);
}
.status-banner-title {
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 7px;
}
.status-banner.warn .status-banner-title { color: var(--amber); }
.status-banner-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.status-banner-sub {
  font-size: 12.5px;
  color: var(--ink-secondary);
  line-height: 1.55;
}
.critic-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 2px;
}
.critic-item {
  background: rgba(255, 255, 255, 0.72);
  border: 1px solid var(--hairline-strong);
  border-radius: 9px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.critic-item-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.critic-tag {
  font-size: 11px;
  font-weight: 600;
  color: var(--ink);
  background: var(--stone);
  border: 1px solid var(--hairline-strong);
  border-radius: 999px;
  padding: 1px 8px;
}
.critic-sev {
  font-size: 11px;
  font-weight: 600;
  border-radius: 999px;
  padding: 1px 7px;
}
.critic-sev.high { background: var(--crimson-bg); color: var(--crimson); }
.critic-sev.medium { background: var(--amber-bg); color: var(--amber); }
.critic-sev.low { background: rgba(22, 22, 21, 0.06); color: var(--ink-secondary); }
.critic-row {
  font-size: 12.5px;
  line-height: 1.58;
  color: var(--ink-secondary);
}
.critic-label {
  font-weight: 600;
  color: var(--ink);
  margin-right: 4px;
}
.critic-more {
  font-size: 12px;
  color: var(--muted);
  margin-top: 2px;
}
.critic-more summary {
  cursor: pointer;
  user-select: none;
  font-weight: 500;
}
.critic-more[open] summary {
  margin-bottom: 6px;
}

/* Floating Jump-to-Bottom Pill when scrolled up */
.jump-bottom-btn {
  position: absolute;
  left: 50%;
  bottom: 94px;
  transform: translateX(-50%) translateY(8px);
  z-index: 10;
  height: 30px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--hairline-strong);
  background: var(--surface);
  color: var(--ink);
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  box-shadow: 0 4px 14px rgba(22, 22, 21, 0.10);
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition: opacity 160ms ease, transform 180ms var(--ease-out);
}
.jump-bottom-btn.visible {
  opacity: 1;
  pointer-events: auto;
  transform: translateX(-50%) translateY(0);
}
.jump-bottom-btn:hover {
  border-color: var(--pine-border);
  color: var(--pine);
}

/* Quiet Semantic Tool Step */
.tool-step {
  border-radius: 8px;
  padding: 6px 8px;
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
.prose h1, .prose h2, .prose h3, .prose h4 {
  font-family: var(--font-serif);
  font-weight: 600;
  letter-spacing: -0.02em;
  margin: 16px 0 8px 0;
  color: var(--ink);
}
.prose h1 { font-size: 21px; }
.prose h2 { font-size: 18px; border-bottom: 1px solid var(--hairline); padding-bottom: 5px; }
.prose h3 { font-size: 15.5px; }
.prose h4 { font-size: 14.5px; }
.prose p { margin: 0 0 10px 0; }
.prose ul, .prose ol { margin: 6px 0 12px 22px; padding: 0; }
.prose li { margin-bottom: 5px; }
.prose blockquote {
  margin: 10px 0 12px;
  padding: 9px 14px;
  border-left: 3px solid var(--pine);
  background: rgba(31, 107, 82, 0.05);
  border-radius: 0 9px 9px 0;
  color: var(--ink-secondary);
  font-size: 13.5px;
}
.prose hr {
  border: none;
  border-top: 1px solid var(--hairline-strong);
  margin: 14px 0;
}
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

/* Rich Structured GFM Markdown Tables */
.md-table-wrap {
  width: 100%;
  overflow-x: auto;
  margin: 10px 0 14px;
  border: 1px solid var(--hairline-strong);
  border-radius: 11px;
  background: var(--surface);
}
.md-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}
.md-table thead th {
  background: var(--stone);
  color: var(--ink);
  font-weight: 600;
  font-size: 12.5px;
  padding: 9px 12px;
  border-bottom: 1px solid var(--hairline-strong);
  text-align: left;
  white-space: nowrap;
}
.md-table tbody td {
  padding: 8px 12px;
  border-bottom: 1px solid var(--hairline);
  color: var(--ink);
  vertical-align: top;
}
.md-table tbody tr:last-child td { border-bottom: none; }
.md-table tbody tr:nth-child(even) td { background: rgba(249, 248, 244, 0.55); }
.md-table tbody tr:hover td { background: rgba(31, 107, 82, 0.045); }
.md-table .num-cell { text-align: right; font-family: var(--font-mono); font-size: 12.5px; }

/* Answer Copy / Download Action Bar */
.answer-actions {
  display: none;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--hairline);
}
.answer-actions.visible { display: flex; }
.action-pill {
  height: 28px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--hairline-strong);
  background: var(--surface);
  color: var(--ink-secondary);
  font-size: 12px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  text-decoration: none;
  white-space: nowrap;
}
.action-pill:hover { border-color: var(--pine-border); color: var(--pine); background: var(--pine-tint); }
.action-pill.copied { border-color: var(--pine); color: var(--pine); background: var(--pine-tint); }

/* Right Artifact Helper & Collapsible SQL */
.art-helper-tip {
  font-size: 12px;
  line-height: 1.5;
  color: var(--ink-secondary);
  background: var(--pine-tint);
  border: 1px solid var(--pine-border);
  border-radius: 9px;
  padding: 8px 11px;
  margin-bottom: 12px;
}
.sql-details {
  margin-top: 8px;
}
.sql-details summary {
  cursor: pointer;
  font-size: 11.5px;
  color: var(--muted);
  user-select: none;
}
.sql-details summary:hover { color: var(--pine); }
.mini-table-wrap {
  margin-top: 8px;
  border: 1px solid var(--hairline);
  border-radius: 8px;
  overflow-x: auto;
  max-height: 210px;
}
.mini-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.mini-table th {
  background: var(--paper);
  color: var(--muted);
  font-weight: 550;
  text-align: left;
  padding: 5px 8px;
  border-bottom: 1px solid var(--hairline);
  white-space: nowrap;
}
.mini-table td {
  padding: 5px 8px;
  border-bottom: 1px solid var(--hairline);
  color: var(--ink);
  white-space: nowrap;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mini-table tr:last-child td { border-bottom: none; }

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
  flex-wrap: nowrap;
}
.sheet-select {
  border: 1px solid var(--hairline-strong);
  border-radius: 8px;
  padding: 5px 9px;
  font-size: 12.5px;
  background: var(--paper);
  color: var(--ink);
  max-width: 190px;
  min-width: 80px;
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
  width: max-content;
  min-width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
#sheet-table th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--stone);
  color: var(--ink-secondary);
  font-weight: 600;
  font-size: 11px;
  text-align: center;
  padding: 6px 10px;
  border-bottom: 1px solid var(--hairline-strong);
  border-right: 1px solid var(--hairline);
  white-space: nowrap;
  min-width: 76px;
}
#sheet-table th:first-child {
  position: sticky;
  left: 0;
  z-index: 3;
  min-width: 44px;
  width: 44px;
}
#sheet-table td {
  padding: 6px 10px;
  border-bottom: 1px solid var(--hairline);
  border-right: 1px solid var(--hairline);
  color: var(--ink);
  white-space: nowrap;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
}
#sheet-table td.num {
  text-align: right;
  font-family: var(--font-mono);
  font-size: 11.5px;
}
#sheet-table td.err-cell {
  color: var(--crimson);
  background: var(--crimson-bg);
  font-weight: 600;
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
  min-width: 44px;
  border-right: 1px solid var(--hairline-strong);
}

/* 3-Part Plain-Language Risk Cards (风险现象 / 可能后果 / 建议操作) */
.risk-card {
  border: 1px solid var(--hairline-strong);
  border-radius: 11px;
  background: var(--paper);
  padding: 12px 13px;
  margin-bottom: 10px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.risk-card.warn { border-color: var(--amber-border); background: #FCF8F0; }
.risk-card.err { border-color: rgba(184, 50, 39, 0.28); background: #FDF4F3; }
.risk-card.ok { border-color: var(--pine-border); background: #F4FAF7; }
.risk-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.risk-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}
.risk-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 999px;
  white-space: nowrap;
}
.risk-badge.warn { background: var(--amber-bg); color: var(--amber); }
.risk-badge.err { background: var(--crimson-bg); color: var(--crimson); }
.risk-badge.ok { background: var(--pine-tint); color: var(--pine); }
.risk-row {
  font-size: 12.5px;
  line-height: 1.58;
  color: var(--ink-secondary);
}
.risk-label {
  font-weight: 600;
  color: var(--ink);
  margin-right: 4px;
}
.risk-detail {
  font-size: 11.5px;
  color: var(--muted);
  background: rgba(22, 22, 21, 0.035);
  border-radius: 7px;
  padding: 6px 8px;
  font-family: var(--font-mono);
  word-break: break-word;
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
      <span data-i18n="newSession">新建表格分析</span>
    </button>

    <div>
      <div class="side-section-title" data-i18n="recentSessions">最近分析记录</div>
      <div class="session-list" id="session-list">
        <div class="empty-hint" style="padding:12px 6px;font-size:12px;" data-i18n="noSessions">暂无分析记录</div>
      </div>
    </div>

    <div class="sidebar-foot">
      <div id="session-meta-foot" data-i18n="readyMeta">源表格只读保护中</div>
      <button class="side-action-link pressable" id="compact-btn" type="button" disabled title="对话较长时自动整理记忆，不影响已读取的表格数据">
        <svg class="ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/><path d="M3 17l9 5 9-5"/></svg>
        <span data-i18n="compactCtx">精简对话记忆</span>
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
        <button class="btn-ghost pressable" id="toggle-sidebar-btn" type="button" title="展开/收起左侧历史记录" style="padding:0 6px;">
          <svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>
        </button>
        <span class="status-dot" id="status-dot"></span>
        <span class="chat-title" id="chat-title">SheetLens</span>
        <span class="file-pill" id="chat-file-pill"></span>
      </div>
      <div class="chat-head-right">
        <button class="btn-ghost pressable" id="header-verify-btn" type="button" title="开启后由独立复核助手再次核验计算结果">
          <svg class="ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 4v5c0 5-3.5 8-7 9-3.5-1-7-4-7-9V7l7-4z"/><path d="M9 12l2 2 4-4"/></svg>
          <span data-i18n="criticShort">双重复核</span>
        </button>
        <button class="btn-ghost pressable" id="toggle-artifact-btn" type="button" title="展开/收起右侧原表核对与导出面板">
          <svg class="ico" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>
          <span data-i18n="evidencePanel">对照原表</span>
        </button>
      </div>
    </header>

    <div class="plan-strip" id="plan-strip">
      <div class="plan-strip-head">
        <span data-i18n="planTitle">分析进度</span>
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

    <!-- Floating Jump-to-Bottom Pill -->
    <button type="button" class="jump-bottom-btn pressable" id="jump-bottom-btn">
      <svg class="ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12l7 7 7-7"/></svg>
      <span data-i18n="jumpBottom">回到底部</span>
    </button>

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
        <button class="active" data-tab="sheet" type="button" data-i18n="tabSheet">原表核对</button>
        <button data-tab="sql" type="button" data-i18n="tabSql">计算依据</button>
        <button data-tab="audit" type="button" data-i18n="tabAudit">风险与导出</button>
      </div>
      <span style="font-family:var(--font-mono);font-size:11px;color:var(--muted);" id="art-focus-label"></span>
    </header>

    <div class="art-body">
      <!-- Tab 1: Read-Only Spreadsheet Viewport -->
      <div id="tab-sheet">
        <div class="art-helper-tip" data-i18n="sheetTip">点击左侧回答中的绿色编号（如 [q_01]），这里会自动定位并高亮参与计算的原始行。</div>
        <div class="sheet-toolbar">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden;">
            <select class="sheet-select" id="sheet-select"></select>
            <span style="font-size:11.5px;color:var(--muted);white-space:nowrap;" id="sheet-range-label"></span>
          </div>
          <div style="display:flex;gap:4px;flex-shrink:0;">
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
      newSession: "新建表格分析",
      recentSessions: "最近分析记录",
      noSessions: "暂无分析记录",
      readyMeta: "源表格只读保护中",
      compactCtx: "精简对话记忆",
      eyebrow: "SheetLens 智能表格分析 · 源表只读安全核对",
      welcomeTitle: "把复杂表格交给我，每一笔数字都可溯源。",
      welcomeDesc: "自动识别多层合并表头、小计/合计行与隐藏行，核对账实差异并输出清晰表格报告，每一项统计都能一键定位回原始数据行。",
      dropTitle: "拖放 .xlsx / .csv 表格文件到此处，或点击选择",
      dropSub: "原始表格严格只读，绝不改动您的任何原始数据或公式",
      questionPlaceholder: "输入您想分析或核对的问题，例如：请帮我汇总这份报价表的金额结构、找出潜在异常项，并给出清晰汇总表。",
      verifyLabel: "开启双重复核（由独立复核助手再次核对关键数字）",
      startInvestigate: "开始分析表格",
      criticShort: "双重复核",
      evidencePanel: "对照原表",
      planTitle: "分析进度",
      clarifyHeading: "需要您确认统计口径",
      clarifyNotePh: "补充说明（可选）",
      clarifySubmit: "确认并继续分析",
      followupPh: "继续针对这份表格追问（可要求导出 Excel / 离线报告）…",
      composerHint: "按 Enter 发送追问 · 点击回答中的 [q_01] 可直接高亮右侧原表行",
      tabSheet: "原表核对",
      tabSql: "计算依据",
      tabAudit: "风险与导出",
      sheetTip: "点击左侧回答中的绿色编号（如 [q_01]），这里会自动定位并高亮参与计算的原始行。",
      prevPage: "上一页",
      nextPage: "下一页",
      legPart: "参与计算行",
      legGroup: "小计行（已自动隔离）",
      legTotal: "总计行（已自动隔离）",
      legHidden: "隐藏行",
      emptySql: "开始统计表格数据后，这里会展示每笔数字对应的明细结果与计算依据。",
      thinkingActive: "正在深度思考…",
      thinkingDone: "查看思考过程",
      expand: "展开",
      collapse: "收起",
      jumpBottom: "回到底部",
      stepsRunning: "正在分析表格",
      stepsDone: "已完成表格核对步骤",
      stepsPaused: "分析暂挂",
      stepProgress: "第 {step}/{max} 步",
      maxTurnsTitle: "已达到单轮最大分析步数（{used}/{max} 步），分析已安全暂挂",
      maxTurnsBody: "此前整理好的数据与统计结果均已保留。点击下方按钮即可直接续接并输出最终完整结论。",
      continueInvestigate: "继续完成分析",
      continuePrompt: "请基于前面已经整理和统计好的结果，继续未完成步骤，用通俗易懂的中文和标准 Markdown 表格给出最终完整结论（关键数字标注 [q_xx]）。",
      retryBtn: "重试当前问题",
      sseDisconnected: "实时连接已断开，正在尝试重新连接…",
      criticPass: "双重复核通过",
      criticFail: "双重复核发现需关注问题",
      selectFileErr: "请先选择一个 .xlsx 或 .csv 表格文件。",
      enterQErr: "请输入您想分析或核查的问题。",
      uploading: "正在读取表格…",
      runningTurn: "正在分析中… 点击红色按钮可随时停止",
      aborted: "已停止当前分析，已完成的数据结果已保留。",
      compactedMsg: "已精简对话记忆，已读取的表格数据与统计结果保持完整",
      previewHtml: "在线预览",
      download: "下载",
      noDeliverables: "暂未导出独立文件。您可点击下方按钮快速生成清洗表或离线报告。",
      noGates: "暂未发现数据风险或异常提醒。",
      groupTag: "小计",
      totalTag: "合计",
      hiddenTag: "隐藏",
      unverifiedSql: "提示：本轮回答未执行明细表统计核对",
      copyAnswer: "复制全文",
      copied: "已复制",
      copyTables: "复制表格 (贴入 Excel)",
      downloadMd: "下载报告 (.md)",
      exportHtmlQuick: "生成离线 HTML 报告",
      exportXlsxQuick: "导出清洗后 Excel",
      exportHtmlPrompt: "请把本次分析的核心结论、汇总表和图表导出为一份美观的离线 HTML 报告（export_deliverable format='html_report'）。",
      exportXlsxPrompt: "请把清洗整理后的标准数据表导出为干净的 Excel 文件（export_deliverable format='clean_xlsx'）。",
      viewRawSql: "查看底层计算公式 (SQL)",
      rowsCount: "共 {n} 行结果",
      recognizedTables: "已识别数据区域",
      riskChecks: "数据质量与风险检查",
      exportedFiles: "已生成的导出文件",
      statusDone: "已完成",
      statusRunning: "分析中",
      statusPaused: "可继续",
    },
    "en-US": {
      newSession: "New Analysis",
      recentSessions: "Recent Analyses",
      noSessions: "No saved sessions yet",
      readyMeta: "Source workbook protected (read-only)",
      compactCtx: "Trim Chat Memory",
      eyebrow: "SheetLens Evidence Viewport · Non-Destructive Analysis",
      welcomeTitle: "Hand me any messy workbook — every figure stays traceable.",
      welcomeDesc: "Automatically handles multi-level headers, subtotals, and hidden rows, presenting clean structured tables where every figure traces back to its exact source rows.",
      dropTitle: "Drop .xlsx / .csv workbook here, or click to choose",
      dropSub: "Source workbooks stay strictly read-only — original cells & formulas are never modified",
      questionPlaceholder: "Ask an analytical question, e.g. Summarize this quote sheet by category, flag anomalies, and provide a clean breakdown table.",
      verifyLabel: "Enable double-check verification (Independent Critic)",
      startInvestigate: "Start Analysis",
      criticShort: "Double-Check",
      evidencePanel: "Source Sheet",
      planTitle: "Progress",
      clarifyHeading: "Please Confirm Calculation Rule",
      clarifyNotePh: "Optional note",
      clarifySubmit: "Confirm & Continue",
      followupPh: "Ask a follow-up question (or request Excel / HTML export)…",
      composerHint: "Press Enter to send · Click [q_01] badges to highlight source rows",
      tabSheet: "Source Sheet",
      tabSql: "Calculations",
      tabAudit: "Risks & Export",
      sheetTip: "Click any green badge like [q_01] in the answer to jump straight to its exact source rows here.",
      prevPage: "Prev",
      nextPage: "Next",
      legPart: "Participating",
      legGroup: "Subtotal (isolated)",
      legTotal: "Total (isolated)",
      legHidden: "Hidden Row",
      emptySql: "Verified calculation previews and underlying formulas will appear here.",
      thinkingActive: "Thinking…",
      thinkingDone: "View reasoning",
      expand: "Expand",
      collapse: "Collapse",
      jumpBottom: "Jump to latest",
      stepsRunning: "Analyzing",
      stepsDone: "Verification steps completed",
      stepsPaused: "Analysis paused",
      stepProgress: "Step {step}/{max}",
      maxTurnsTitle: "Reached per-turn step limit ({used}/{max}) — paused safely",
      maxTurnsBody: "All parsed tables and query results remain saved in this session. Click below to continue and produce the final report.",
      continueInvestigate: "Continue & Finish",
      continuePrompt: "Continue from the existing verified calculations in this session and present the complete final answer in plain language with clean Markdown tables citing [q_xx].",
      retryBtn: "Retry Question",
      sseDisconnected: "Live connection dropped; attempting to reconnect…",
      criticPass: "Double-check passed",
      criticFail: "Double-check flagged items to review",
      selectFileErr: "Please select an .xlsx or .csv workbook first.",
      enterQErr: "Please enter a question to analyze.",
      uploading: "Reading workbook…",
      runningTurn: "Analyzing… click Stop anytime",
      aborted: "Analysis stopped; completed results were preserved.",
      compactedMsg: "Chat memory trimmed while keeping all parsed tables and results intact",
      previewHtml: "Preview",
      download: "Download",
      noDeliverables: "No files exported yet. Use the quick buttons below to export an HTML report or clean Excel.",
      noGates: "No data anomalies or risk alerts detected.",
      groupTag: "Subtotal",
      totalTag: "Total",
      hiddenTag: "Hidden",
      unverifiedSql: "Note: This reply did not run a table verification query.",
      copyAnswer: "Copy Answer",
      copied: "Copied",
      copyTables: "Copy Table (Excel)",
      downloadMd: "Download (.md)",
      exportHtmlQuick: "Export HTML Report",
      exportXlsxQuick: "Export Clean Excel",
      exportHtmlPrompt: "Please export the key findings, summary tables, and charts as an offline HTML report (export_deliverable format='html_report').",
      exportXlsxPrompt: "Please export the cleaned canonical tables as a clean Excel workbook (export_deliverable format='clean_xlsx').",
      viewRawSql: "View underlying formula (SQL)",
      rowsCount: "{n} rows",
      recognizedTables: "Parsed Data Regions",
      riskChecks: "Data Quality & Risk Checks",
      exportedFiles: "Exported Files",
      statusDone: "Done",
      statusRunning: "Running",
      statusPaused: "Paused",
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

  function splitMdRow(line) {
    let trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
    const cells = [];
    let buf = "";
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed[i] === "\\\\" && trimmed[i + 1] === "|") {
        buf += "|";
        i++;
      } else if (trimmed[i] === "|") {
        cells.push(buf.trim());
        buf = "";
      } else {
        buf += trimmed[i];
      }
    }
    cells.push(buf.trim());
    return cells;
  }

  function isMdTableSep(line) {
    const tLine = line.trim();
    if (!tLine.includes("|") && !tLine.includes("-")) return false;
    const cells = splitMdRow(tLine);
    return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
  }

  function parseMdAlignments(sepLine) {
    return splitMdRow(sepLine).map((c) => {
      if (c.startsWith(":") && c.endsWith(":")) return "center";
      if (c.endsWith(":")) return "right";
      return "left";
    });
  }

  function looksNumericCell(text) {
    const clean = text.replace(/<[^>]+>/g, "").replace(/\\[(q_\\d+)\\]/g, "").trim();
    if (!clean || clean === "-" || clean === "—" || clean === "N/A") return false;
    return /^[+-]?(?:¥|\\$|€|£)?\\d[\\d,]*(?:\\.\\d+)?(?:%|万|亿|元|台|套|米|根|件|个|项|行)?$/.test(clean);
  }

  function renderMarkdownWithCitations(raw) {
    const safe = esc(String(raw || "").replace(/\\r\\n/g, "\\n"));
    const lines = safe.split("\\n");
    let html = "";
    let listTag = null; // "ul" | "ol" | null
    let inCode = false;
    let codeBuf = [];
    let quoteBuf = [];

    function closeList() {
      if (listTag) {
        html += "</" + listTag + ">";
        listTag = null;
      }
    }
    function flushQuote() {
      if (quoteBuf.length > 0) {
        html += "<blockquote>" + quoteBuf.map((l) => inlineFmt(l)).join("<br/>") + "</blockquote>";
        quoteBuf = [];
      }
    }

    function inlineFmt(s) {
      return s
        .replace(/\`([^\`]+)\`/g, "<code>$1</code>")
        .replace(/\\*\\*([^*]+)\\*\\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*])\\*([^*\\n]+)\\*(?!\\*)/g, "$1<em>$2</em>")
        .replace(/\\[(q_\\d+)\\]/g, (_, qid) => '<button type="button" class="cite-pill pressable" data-qid="' + qid + '">' + qid + "</button>");
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();

      if (trimmed.startsWith("\`\`\`")) {
        flushQuote();
        closeList();
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          html += "<pre>" + codeBuf.join("\\n") + "</pre>";
          inCode = false;
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(line);
        continue;
      }

      /* GFM Markdown Table detection */
      if (trimmed.includes("|") && i + 1 < lines.length && isMdTableSep(lines[i + 1])) {
        flushQuote();
        closeList();
        const headers = splitMdRow(line);
        const aligns = parseMdAlignments(lines[i + 1]);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
          if (isMdTableSep(lines[i])) { i++; continue; }
          bodyRows.push(splitMdRow(lines[i]));
          i++;
        }
        i -= 1;

        let tbl = '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
        for (let c = 0; c < headers.length; c++) {
          const al = aligns[c] || "left";
          tbl += '<th style="text-align:' + al + ';">' + inlineFmt(headers[c]) + "</th>";
        }
        tbl += "</tr></thead><tbody>";
        for (const r of bodyRows) {
          tbl += "<tr>";
          for (let c = 0; c < headers.length; c++) {
            const rawCell = r[c] ?? "";
            const al = aligns[c] && aligns[c] !== "left" ? aligns[c] : (looksNumericCell(rawCell) ? "right" : "left");
            const cls = al === "right" ? ' class="num-cell"' : "";
            tbl += "<td" + cls + ' style="text-align:' + al + ';">' + inlineFmt(rawCell) + "</td>";
          }
          tbl += "</tr>";
        }
        tbl += "</tbody></table></div>";
        html += tbl;
        continue;
      }

      /* Blockquote */
      if (/^&gt;\\s?/.test(trimmed)) {
        closeList();
        quoteBuf.push(trimmed.replace(/^&gt;\\s?/, ""));
        continue;
      }
      flushQuote();

      if (/^---+$|^\\*\\*\\*+$/.test(trimmed)) {
        closeList();
        html += "<hr/>";
      } else if (/^####\\s+/.test(trimmed)) {
        closeList();
        html += "<h4>" + inlineFmt(trimmed.replace(/^####\\s+/, "")) + "</h4>";
      } else if (/^###\\s+/.test(trimmed)) {
        closeList();
        html += "<h3>" + inlineFmt(trimmed.replace(/^###\\s+/, "")) + "</h3>";
      } else if (/^##\\s+/.test(trimmed)) {
        closeList();
        html += "<h2>" + inlineFmt(trimmed.replace(/^##\\s+/, "")) + "</h2>";
      } else if (/^#\\s+/.test(trimmed)) {
        closeList();
        html += "<h1>" + inlineFmt(trimmed.replace(/^#\\s+/, "")) + "</h1>";
      } else if (/^[-*•]\\s+/.test(trimmed)) {
        if (listTag !== "ul") { closeList(); html += "<ul>"; listTag = "ul"; }
        html += "<li>" + inlineFmt(trimmed.replace(/^[-*•]\\s+/, "")) + "</li>";
      } else if (/^\\d+[\\.\\)]\\s+/.test(trimmed)) {
        if (listTag !== "ol") { closeList(); html += "<ol>"; listTag = "ol"; }
        html += "<li>" + inlineFmt(trimmed.replace(/^\\d+[\\.\\)]\\s+/, "")) + "</li>";
      } else if (trimmed === "") {
        closeList();
      } else {
        closeList();
        html += "<p>" + inlineFmt(line) + "</p>";
      }
    }
    flushQuote();
    closeList();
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
  let activeTurn = null;
  let isBusy = false;
  let autoScrollEnabled = true;
  let lastUserPrompt = "";
  let currentStepNum = 0;
  let currentMaxTurns = 28;
  let snapshotFallbackRendered = false;

  const shell = document.getElementById("app-shell");
  const welcomeStage = document.getElementById("welcome-stage");
  const chatHead = document.getElementById("chat-head");
  const chatScroll = document.getElementById("chat-scroll");
  const chatStream = document.getElementById("chat-stream");
  const composerWrap = document.getElementById("composer-wrap");
  const planStrip = document.getElementById("plan-strip");
  const clarifyBox = document.getElementById("clarification-modal");
  const jumpBottomBtn = document.getElementById("jump-bottom-btn");

  function fmt(key, vars) {
    let s = t(key);
    if (vars) {
      for (const k of Object.keys(vars)) {
        s = s.replace("{" + k + "}", String(vars[k]));
      }
    }
    return s;
  }

  function isNearBottom(el, threshold) {
    if (!el) return true;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    return gap <= (threshold ?? 64);
  }

  function updateJumpBottomBtn() {
    if (!jumpBottomBtn) return;
    const hasOverflow = chatScroll.scrollHeight > chatScroll.clientHeight + 80;
    const shouldShow = hasOverflow && !autoScrollEnabled && chatScroll.style.display !== "none";
    jumpBottomBtn.classList.toggle("visible", shouldShow);
  }

  function scrollToBottomIfPinned(force) {
    if (force) {
      autoScrollEnabled = true;
    }
    if (autoScrollEnabled) {
      chatScroll.scrollTop = chatScroll.scrollHeight;
    }
    updateJumpBottomBtn();
  }

  chatScroll.addEventListener(
    "wheel",
    (e) => {
      if (e.deltaY < 0) {
        autoScrollEnabled = false;
        updateJumpBottomBtn();
      }
    },
    { passive: true },
  );
  chatScroll.addEventListener(
    "touchstart",
    () => {
      if (!isNearBottom(chatScroll, 48)) {
        autoScrollEnabled = false;
        updateJumpBottomBtn();
      }
    },
    { passive: true },
  );
  chatScroll.addEventListener(
    "scroll",
    () => {
      autoScrollEnabled = isNearBottom(chatScroll, 64);
      updateJumpBottomBtn();
    },
    { passive: true },
  );
  jumpBottomBtn.addEventListener("click", () => {
    autoScrollEnabled = true;
    chatScroll.scrollTo({ top: chatScroll.scrollHeight, behavior: "smooth" });
    updateJumpBottomBtn();
  });

  function updateBusyHint() {
    const hint = document.getElementById("composer-hint");
    if (!isBusy) {
      hint.textContent = t("composerHint");
      return;
    }
    if (currentStepNum > 0) {
      hint.textContent =
        t("stepsRunning") + "（" + fmt("stepProgress", { step: currentStepNum, max: currentMaxTurns }) + "）· " + t("runningTurn");
    } else {
      hint.textContent = t("runningTurn");
    }
  }

  function setBusy(busy) {
    isBusy = busy;
    const dot = document.getElementById("status-dot");
    const btn = document.getElementById("send-btn");
    dot.className = "status-dot" + (busy ? " running" : "");
    if (busy) {
      btn.classList.add("stop");
      btn.innerHTML = '<svg class="ico" width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';
    } else {
      btn.classList.remove("stop");
      btn.innerHTML = '<svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
    }
    updateBusyHint();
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
    jumpBottomBtn.classList.remove("visible");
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

  function setCollapsibleOpen(block, toggleBtn, accEl, hintEl, isOpen, isUserAction) {
    toggleBtn.classList.toggle("open", isOpen);
    accEl.classList.toggle("open", isOpen);
    if (hintEl) hintEl.textContent = isOpen ? t("collapse") : t("expand");
    if (isUserAction) {
      block.classList.toggle("user-expanded", isOpen);
    }
  }

  function ensureTurnGroup() {
    if (activeTurn) return activeTurn;
    const group = document.createElement("div");
    group.className = "reveal";
    group.style.cssText = "display:flex;flex-direction:column;gap:10px;";

    /* Collapsible Bounded Thinking Rail */
    const thoughtWrap = document.createElement("div");
    thoughtWrap.className = "thought-block";
    thoughtWrap.style.display = "none";
    thoughtWrap.innerHTML =
      '<button type="button" class="thought-toggle open">' +
      '<span class="toggle-left">' +
      '<svg class="ico chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>' +
      '<span class="tool-dot running thought-dot"></span>' +
      '<span class="toggle-label-text thought-label">' + esc(t("thinkingActive")) + "</span>" +
      "</span>" +
      '<span class="toggle-hint thought-hint">' + esc(t("collapse")) + "</span>" +
      "</button>" +
      '<div class="acc-grid open"><div class="acc-inner"><div class="thought-body"></div></div></div>';

    const tToggle = thoughtWrap.querySelector(".thought-toggle");
    const tAcc = thoughtWrap.querySelector(".acc-grid");
    const tBody = thoughtWrap.querySelector(".thought-body");
    const tLabel = thoughtWrap.querySelector(".thought-label");
    const tHint = thoughtWrap.querySelector(".thought-hint");
    const tDot = thoughtWrap.querySelector(".thought-dot");

    /* Collapsible Investigation Steps Rail */
    const stepsWrap = document.createElement("div");
    stepsWrap.className = "steps-block";
    stepsWrap.style.display = "none";
    stepsWrap.innerHTML =
      '<button type="button" class="steps-toggle open">' +
      '<span class="toggle-left">' +
      '<svg class="ico chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>' +
      '<span class="tool-dot running steps-dot"></span>' +
      '<span class="toggle-label-text steps-label">' + esc(t("stepsRunning")) + "</span>" +
      "</span>" +
      '<span class="toggle-hint steps-hint">' + esc(t("collapse")) + "</span>" +
      "</button>" +
      '<div class="acc-grid open"><div class="acc-inner"><div class="steps-list"></div></div></div>';

    const sToggle = stepsWrap.querySelector(".steps-toggle");
    const sAcc = stepsWrap.querySelector(".acc-grid");
    const sList = stepsWrap.querySelector(".steps-list");
    const sLabel = stepsWrap.querySelector(".steps-label");
    const sHint = stepsWrap.querySelector(".steps-hint");
    const sDot = stepsWrap.querySelector(".steps-dot");

    const answerEl = document.createElement("article");
    answerEl.className = "prose";

    const actionsBar = document.createElement("div");
    actionsBar.className = "answer-actions";

    const bannerWrap = document.createElement("div");
    bannerWrap.style.cssText = "display:flex;flex-direction:column;gap:8px;";

    group.appendChild(thoughtWrap);
    group.appendChild(stepsWrap);
    group.appendChild(answerEl);
    group.appendChild(actionsBar);
    group.appendChild(bannerWrap);
    chatStream.appendChild(group);

    const turn = {
      group,
      thoughtWrap,
      tToggle,
      tAcc,
      tBody,
      tLabel,
      tHint,
      tDot,
      userToggledThought: false,
      thinkingSegments: [],
      thinkingCurrent: "",
      thinkingTotalMs: 0,
      stepsWrap,
      sToggle,
      sAcc,
      sList,
      sLabel,
      sHint,
      sDot,
      userToggledSteps: false,
      stepCount: 0,
      lastToolTitle: "",
      answerEl,
      actionsBar,
      rawAnswerText: "",
      bannerWrap,
      completedBannerShown: false,
      criticBannerEl: null,
      prevCriticFindings: [],
      toolMap: new Map(),
    };

    tToggle.addEventListener("click", () => {
      turn.userToggledThought = true;
      const nextOpen = !tToggle.classList.contains("open");
      setCollapsibleOpen(thoughtWrap, tToggle, tAcc, tHint, nextOpen, true);
    });

    sToggle.addEventListener("click", () => {
      turn.userToggledSteps = true;
      const nextOpen = !sToggle.classList.contains("open");
      setCollapsibleOpen(stepsWrap, sToggle, sAcc, sHint, nextOpen, true);
    });

    activeTurn = turn;
    return activeTurn;
  }

  function updateStepsHeader(turn, mode) {
    if (!turn || turn.stepCount === 0) return;
    if (mode === "running") {
      turn.sDot.className = "tool-dot running steps-dot";
      const progress = currentStepNum > 0 ? " · " + fmt("stepProgress", { step: currentStepNum, max: currentMaxTurns }) : "";
      turn.sLabel.textContent =
        (turn.lastToolTitle || t("stepsRunning")) + "（" + turn.stepCount + "）" + progress;
    } else if (mode === "paused") {
      turn.sDot.className = "tool-dot warn steps-dot";
      turn.sLabel.textContent =
        t("stepsPaused") + "（" + turn.stepCount + " " + (locale === "zh-CN" ? "项取证步骤" : "steps") + "）";
    } else if (mode === "error") {
      turn.sDot.className = "tool-dot err steps-dot";
      turn.sLabel.textContent =
        t("stepsPaused") + "（" + turn.stepCount + " " + (locale === "zh-CN" ? "项取证步骤" : "steps") + "）";
    } else {
      turn.sDot.className = "tool-dot steps-dot";
      turn.sLabel.textContent =
        t("stepsDone") + "（" + turn.stepCount + " " + (locale === "zh-CN" ? "项" : "steps") + "）";
    }
  }

  function appendUserBubble(text) {
    activeTurn = null;
    currentStepNum = 0;
    lastUserPrompt = text;
    const div = document.createElement("div");
    div.className = "user-bubble reveal";
    div.textContent = text;
    chatStream.appendChild(div);
    scrollToBottomIfPinned(true);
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

  function flushIntermediateTextToSteps(turn) {
    if (!turn || !turn.rawAnswerText || !turn.rawAnswerText.trim()) return;
    const note = document.createElement("div");
    note.className = "turn-note";
    note.textContent = turn.rawAnswerText.trim();
    turn.sList.appendChild(note);
    turn.rawAnswerText = "";
    turn.answerEl.innerHTML = "";
  }

  function friendlyToolTitle(toolName, fallbackTitle) {
    if (locale === "zh-CN") {
      const zh = {
        inspect_workbook: "查看工作簿结构",
        search_workbook: "查找表格内容",
        peek_region: "查看单元格明细",
        normalize_region: "整理并校验数据表",
        query_canonical: "统计核对数据",
        export_deliverable: "生成导出文件",
        request_clarification: "向您确认统计口径",
        update_plan: "更新分析步骤",
      };
      if (zh[toolName]) return zh[toolName];
    }
    return fallbackTitle || toolName || "tool";
  }

  function renderToolStepStart(d) {
    const turn = ensureTurnGroup();
    turn.stepsWrap.style.display = "flex";
    if (!turn.userToggledThought && turn.tToggle.classList.contains("open")) {
      setCollapsibleOpen(turn.thoughtWrap, turn.tToggle, turn.tAcc, turn.tHint, false, false);
    }
    flushIntermediateTextToSteps(turn);

    const id = d.toolCallId || ("tc_" + Math.random().toString(36).slice(2));
    const semantic = d.semantic || {};
    const title = friendlyToolTitle(d.toolName, semantic.title);
    const rawSub = semantic.subtitle || "";
    const subtitle = d.toolName === "query_canonical" ? "" : rawSub;

    turn.stepCount += 1;
    turn.lastToolTitle = title;
    updateStepsHeader(turn, "running");

    const innerPinned = isNearBottom(turn.sList, 36);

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
    turn.sList.appendChild(el);
    turn.toolMap.set(id, el);
    if (innerPinned) turn.sList.scrollTop = turn.sList.scrollHeight;
    scrollToBottomIfPinned(false);
  }

  function renderToolStepEnd(d) {
    const turn = ensureTurnGroup();
    let el = d.toolCallId ? turn.toolMap.get(d.toolCallId) : null;
    if (!el) {
      renderToolStepStart(d);
      el = d.toolCallId ? turn.toolMap.get(d.toolCallId) : turn.sList.lastElementChild;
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

    if (semantic.title || d.toolName) titleEl.textContent = friendlyToolTitle(d.toolName, semantic.title);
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

  async function sendFollowUpPrompt(promptText) {
    if (!activeSessionId || !promptText || isBusy) return;
    const verify = document.getElementById("header-verify-btn").classList.contains("active");
    await fetch("/api/sessions/" + encodeURIComponent(activeSessionId) + "/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: promptText, verify, locale }),
    });
  }

  function renderTurnCapBanner(turn, used, max) {
    if (!turn || turn.completedBannerShown) return;
    turn.completedBannerShown = true;
    const card = document.createElement("div");
    card.className = "status-banner warn reveal";
    card.innerHTML =
      '<div class="status-banner-title">' +
      '<svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v4m0 4h.01"/></svg>' +
      "<span>" + esc(fmt("maxTurnsTitle", { used: used || currentMaxTurns, max: max || currentMaxTurns })) + "</span>" +
      "</div>" +
      '<div style="color:var(--ink-secondary);font-size:12.5px;">' + esc(t("maxTurnsBody")) + "</div>" +
      '<div class="status-banner-actions"><button type="button" class="btn-pine pressable continue-btn">' + esc(t("continueInvestigate")) + "</button></div>";

    const btn = card.querySelector(".continue-btn");
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      await sendFollowUpPrompt(t("continuePrompt"));
    });
    turn.bannerWrap.appendChild(card);
    scrollToBottomIfPinned(false);
  }

  function renderErrorBanner(message) {
    const turn = ensureTurnGroup();
    if (turn.stepCount > 0) updateStepsHeader(turn, "error");
    turn.tDot.classList.remove("running");
    const card = document.createElement("div");
    card.className = "status-banner err reveal";
    card.innerHTML =
      '<div class="status-banner-title">' +
      '<svg class="ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6M9 9l6 6"/></svg>' +
      "<span>" + esc(message || "Session error") + "</span>" +
      "</div>" +
      (lastUserPrompt
        ? '<div class="status-banner-actions"><button type="button" class="btn-ghost pressable retry-btn" style="border-color:rgba(184,50,39,0.3);color:var(--crimson);">' + esc(t("retryBtn")) + "</button></div>"
        : "");
    const retryBtn = card.querySelector(".retry-btn");
    if (retryBtn) {
      retryBtn.addEventListener("click", async () => {
        retryBtn.disabled = true;
        await sendFollowUpPrompt(lastUserPrompt);
      });
    }
    turn.bannerWrap.appendChild(card);
    scrollToBottomIfPinned(false);
  }

  async function copyTextToClipboard(text, btnEl) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.cssText = "position:fixed;opacity:0;";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      if (btnEl) {
        const orig = btnEl.innerHTML;
        btnEl.classList.add("copied");
        btnEl.textContent = t("copied");
        setTimeout(() => {
          btnEl.classList.remove("copied");
          btnEl.innerHTML = orig;
        }, 1600);
      }
    } catch (err) {
      console.warn("Clipboard copy failed:", err);
    }
  }

  function extractTablesAsTsv(container) {
    const tables = container.querySelectorAll("table");
    if (!tables.length) return "";
    const blocks = [];
    tables.forEach((tbl) => {
      const rows = [];
      tbl.querySelectorAll("tr").forEach((tr) => {
        const cells = [];
        tr.querySelectorAll("th, td").forEach((cell) => {
          cells.push(String(cell.textContent || "").replace(/\\s+/g, " ").trim());
        });
        if (cells.length > 0) rows.push(cells.join("\\t"));
      });
      if (rows.length > 0) blocks.push(rows.join("\\n"));
    });
    return blocks.join("\\n\\n");
  }

  function downloadMarkdownText(rawText) {
    const base = String((activeSnapshot && activeSnapshot.workbookName) || "SheetLens")
      .replace(/\\.[^.]+$/, "")
      .replace(/[^A-Za-z0-9._\\-\\u4e00-\\u9fa5]/g, "_");
    const filename = base + (locale === "zh-CN" ? "-分析报告.md" : "-analysis.md");
    const blob = new Blob([rawText], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderAnswerActions(turn, deliverables) {
    if (!turn || !turn.actionsBar) return;
    const raw = (turn.rawAnswerText || "").trim();
    if (!raw) {
      turn.actionsBar.classList.remove("visible");
      turn.actionsBar.innerHTML = "";
      return;
    }
    const hasTable = turn.answerEl.querySelectorAll("table").length > 0;
    const delivs = Array.isArray(deliverables) ? deliverables : ((activeSnapshot && activeSnapshot.deliverables) || []);

    let html =
      '<button type="button" class="action-pill pressable act-copy">' +
      '<svg class="ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>' +
      "<span>" + esc(t("copyAnswer")) + "</span></button>" +
      (hasTable
        ? '<button type="button" class="action-pill pressable act-copy-tbl">' +
          '<svg class="ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/></svg>' +
          "<span>" + esc(t("copyTables")) + "</span></button>"
        : "") +
      '<button type="button" class="action-pill pressable act-dl-md">' +
      '<svg class="ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>' +
      "<span>" + esc(t("downloadMd")) + "</span></button>";

    delivs.slice(0, 3).forEach((d) => {
      html +=
        '<a class="action-pill pressable" href="' + esc(d.downloadUrl || d.url) + '" download>' +
        '<svg class="ico" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>' +
        "<span>" + esc(d.filename) + "</span></a>";
    });

    turn.actionsBar.innerHTML = html;
    turn.actionsBar.classList.add("visible");

    const copyBtn = turn.actionsBar.querySelector(".act-copy");
    if (copyBtn) copyBtn.addEventListener("click", () => copyTextToClipboard(raw, copyBtn));

    const copyTblBtn = turn.actionsBar.querySelector(".act-copy-tbl");
    if (copyTblBtn) {
      copyTblBtn.addEventListener("click", () => {
        const tsv = extractTablesAsTsv(turn.answerEl);
        if (tsv) copyTextToClipboard(tsv, copyTblBtn);
      });
    }

    const dlBtn = turn.actionsBar.querySelector(".act-dl-md");
    if (dlBtn) dlBtn.addEventListener("click", () => downloadMarkdownText(raw));
  }

  function finalizeTurnUi(d) {
    const turn = activeTurn || ensureTurnGroup();
    turn.tDot.classList.remove("running");
    if (!turn.userToggledThought && turn.tToggle.classList.contains("open")) {
      setCollapsibleOpen(turn.thoughtWrap, turn.tToggle, turn.tAcc, turn.tHint, false, false);
    }

    const hitCap = Boolean(d.hitTurnCap) || d.stoppedReason === "max_turns";
    if (turn.stepCount > 0) {
      updateStepsHeader(turn, hitCap ? "paused" : "done");
      if (!turn.userToggledSteps && turn.stepCount > 3 && !hitCap) {
        setCollapsibleOpen(turn.stepsWrap, turn.sToggle, turn.sAcc, turn.sHint, false, false);
      }
    }

    if (d.aborted) {
      if (!turn.completedBannerShown) {
        turn.completedBannerShown = true;
        const div = document.createElement("div");
        div.className = "compaction-divider reveal";
        div.textContent = t("aborted");
        turn.bannerWrap.appendChild(div);
      }
    } else if (d.answerText) {
      turn.rawAnswerText = d.answerText;
      turn.answerEl.innerHTML = renderMarkdownWithCitations(d.answerText);
      bindCitationClicks(turn.answerEl);
      renderAnswerActions(turn, d.deliverables);
    }

    if (hitCap) {
      renderTurnCapBanner(turn, d.turnsUsed, d.maxTurns);
    }
    scrollToBottomIfPinned(false);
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
    scrollToBottomIfPinned(false);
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
    const rows = Array.isArray(data.rows) ? data.rows : [];

    // ViewportSliceData stores per-cell col indices (1-based) rather than total_cols.
    let maxCol = 0;
    rows.forEach((r) => {
      (r.cells || []).forEach((cell) => {
        const cIdx = Number(cell.col || 0);
        if (cIdx > maxCol) maxCol = cIdx;
      });
    });
    if (activeSnapshot && Array.isArray(activeSnapshot.sheetMaps)) {
      const sm = activeSnapshot.sheetMaps.find((s) => s.name === currentSheet);
      if (sm && Number(sm.used_cols) > maxCol) {
        maxCol = Math.min(Number(sm.used_cols), 40);
      }
    }
    const totalCols = Math.min(Math.max(Number(data.total_cols || 0), maxCol, 1), 60);

    let hRow = "<tr><th>#</th>";
    for (let c = 1; c <= totalCols; c++) hRow += "<th>" + colLetters(c) + "</th>";
    hRow += "</tr>";
    thead.innerHTML = hRow;

    tbody.innerHTML = rows
      .map((r) => {
        const cls = [];
        if (r.is_hidden) cls.push("row-hidden");
        if (r.summary_tag === "group") cls.push("row-summary-group");
        if (r.summary_tag === "total") cls.push("row-summary-total");
        if (spotlightRows.has(r.row)) cls.push("row-spotlight");
        else if (highlightedRows.has(r.row)) cls.push("row-participating");

        const cellMap = new Map();
        (r.cells || []).forEach((cell) => cellMap.set(Number(cell.col), cell));

        let tagHtml = "";
        if (r.summary_tag === "group") tagHtml = '<span class="row-tag warn">' + esc(t("groupTag")) + "</span>";
        else if (r.summary_tag === "total") tagHtml = '<span class="row-tag">' + esc(t("totalTag")) + "</span>";
        else if (r.is_hidden) tagHtml = '<span class="row-tag">' + esc(t("hiddenTag")) + "</span>";

        let tr = '<tr class="' + cls.join(" ") + '" data-row="' + r.row + '"><td class="row-num">' + r.row + "</td>";
        for (let c = 1; c <= totalCols; c++) {
          const cell = cellMap.get(c);
          const rawVal = cell && cell.value !== null && cell.value !== undefined ? cell.value : "";
          const isNum = cell && (cell.data_type === "number" || typeof rawVal === "number");
          const isErr = cell && cell.data_type === "error";
          const val = isNum && typeof rawVal === "number"
            ? (Number.isInteger(rawVal) ? rawVal.toLocaleString("en-US") : Number(rawVal.toFixed(4)).toLocaleString("en-US"))
            : String(rawVal);
          const tdCls = isErr ? ' class="err-cell"' : (isNum ? ' class="num"' : "");
          const haz = cell && cell.hazard_tag ? '<span class="row-tag err">' + esc(cell.hazard_tag) + "</span>" : "";
          const tip = val ? ' title="' + esc(val) + '"' : "";
          tr += "<td" + tdCls + tip + ">" + esc(val) + (c === 1 ? tagHtml : "") + haz + "</td>";
        }
        tr += "</tr>";
        return tr;
      })
      .join("");

    document.getElementById("sheet-range-label").textContent =
      "第 " + data.start_row + "–" + data.end_row + " 行 / 共 " + (data.total_rows || rows.length) + " 行 · " + totalCols + " 列";
    document.getElementById("prev-page-btn").disabled = sheetStartRow <= 1;
    document.getElementById("next-page-btn").disabled = !data.has_more;

    const spotEl = tbody.querySelector("tr.row-spotlight");
    if (spotEl) spotEl.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function humanizeBasis(basis) {
    if (locale === "zh-CN") {
      if (basis === "reconciled") return "已与原表合计核对一致";
      if (basis === "no_source_checksum") return "原表无合计行，已按明细统计";
      if (basis === "override_accepted") return "已按确认口径统计";
      return basis || "已整理";
    }
    return basis || "verified";
  }

  function formatScalarCell(v) {
    if (v === null || v === undefined || v === "") return "—";
    if (typeof v === "number") {
      return Number.isInteger(v) ? v.toLocaleString("en-US") : Number(v.toFixed(2)).toLocaleString("en-US");
    }
    return String(v);
  }

  function renderMiniPreviewTable(cols, rows) {
    if (!Array.isArray(cols) || cols.length === 0 || !Array.isArray(rows) || rows.length === 0) return "";
    // QueryColumnSchema is { name: string, type/duckdb_type: string } (or string fallback)
    const colNames = cols.map((col, idx) => {
      if (typeof col === "string") return col;
      if (col && typeof col === "object") return col.name || col.column_name || ("列" + (idx + 1));
      return "列" + (idx + 1);
    });
    const maxCols = Math.min(colNames.length, 10);
    const maxRows = Math.min(rows.length, 12);
    let h = '<div class="mini-table-wrap"><table class="mini-table"><thead><tr>';
    for (let c = 0; c < maxCols; c++) h += "<th>" + esc(colNames[c]) + "</th>";
    h += "</tr></thead><tbody>";
    for (let r = 0; r < maxRows; r++) {
      const row = rows[r];
      h += "<tr>";
      for (let c = 0; c < maxCols; c++) {
        const key = colNames[c];
        const raw = Array.isArray(row) ? row[c] : (row && typeof row === "object" ? row[key] : "");
        const txt = formatScalarCell(raw);
        const isNum = typeof raw === "number";
        h += '<td' + (isNum ? ' style="text-align:right;font-family:var(--font-mono);"' : "") + ' title="' + esc(txt) + '">' + esc(txt) + "</td>";
      }
      h += "</tr>";
    }
    h += "</tbody></table></div>";
    return h;
  }

  function explainRiskInPlainLanguage(item, sheetName) {
    const id = String(item.id || "");
    const sev = String(item.severity || "WARN");
    const msg = String(item.message || "");
    const sheetTag = sheetName ? "《" + sheetName + "》" : "当前表格";
    const tone = (sev === "HARD_BLOCK" || sev === "FAIL") ? "err" : (sev === "PASS" ? "ok" : "warn");
    const badge = sev === "HARD_BLOCK" ? "高风险 · 已拦截"
      : sev === "SOFT_BLOCK" ? "中风险 · 需关注"
      : sev === "CLARIFY" ? "待确认口径"
      : sev === "PASS" ? "核对正常"
      : "留意提醒";

    if (id.includes("G2_SUMMARY") || id.includes("RECONCILIATION")) {
      return {
        tone,
        badge,
        title: sheetTag + "小计/合计与明细对不上",
        what: "原表里的小计或总计数值，和系统把原始明细逐行相加算出来的数字存在差额。",
        impact: "如果直接照搬原表的小计/合计去报价或汇报，会导致总金额多算、漏算或口径失真。",
        action: "系统已自动把小计/总计行隔离，按原始明细行重新统计；建议你对照下方具体单元格，确认原表是否有手工调价或漏项。",
        detail: msg,
      };
    }
    if (id.includes("G3_HIDDEN") || id.includes("HIDDEN")) {
      return {
        tone,
        badge,
        title: sheetTag + "存在被隐藏的行或筛选数据",
        what: "表格中发现被隐藏的数据行（可能是历史草稿、废弃项或筛选折叠内容）。",
        impact: "普通工具或人工拉公式容易把隐藏行误算进总价，或者漏掉本来应该计入的项目。",
        action: "系统默认已排除隐藏行以避免误算；如果这些隐藏行其实需要计入最终汇总，请在左侧追问告诉我“包含隐藏行重新计算”。",
        detail: msg,
      };
    }
    if (id.includes("G4_FORMULA") || id.includes("FORMULA")) {
      return {
        tone,
        badge,
        title: sheetTag + "存在公式报错或未算出结果的单元格",
        what: "部分单元格包含 Excel 公式错误（如 #REF!、#DIV/0!、#VALUE!）或缺少缓存计算值。",
        impact: "继续汇总会导致对应金额缺失或整列合计失真，甚至算出错误总价。",
        action: "建议你在 Excel 中打开原表检查并修复下方报错单元格的公式，保存后再重新上传核验。",
        detail: msg,
      };
    }
    if (id.includes("G5_UNIT") || id.includes("UNIT")) {
      return {
        tone,
        badge,
        title: sheetTag + "同一列可能混用了不同单位或量纲",
        what: "系统在同一数值列里发现单位标识不一致，或数值跨度存在异常数量级差异（如元与万元混用）。",
        impact: "直接相加会把不同单位的数字硬凑到一起，导致汇总结果差出几倍甚至上万倍。",
        action: "请检查下方提示的列名与数值，确认是否需要统一换算单位后再汇总。",
        detail: msg,
      };
    }
    if (id.includes("G1_STRUCTURE") || id.includes("STRUCTURE")) {
      return {
        tone,
        badge,
        title: sheetTag + "表头层级或区域边界较复杂",
        what: "工作表包含多层合并表头、注释区或多块独立子表，并非标准一维明细表。",
        impact: "直接用普通工具导入容易错位列标题或把备注文字当成数据。",
        action: "系统已自动拆解表头并定位主数据区；如你发现某块子表未被纳入，请在左侧追问指定工作表和行号范围。",
        detail: msg,
      };
    }
    if (id.includes("GHOST_GROUP")) {
      return {
        tone: "warn",
        badge: "数据口径提醒",
        title: sheetTag + "同一名称存在隐形空格或写法差异",
        what: "分类名称中存在多余空格或轻微拼写差异，导致同一个项目被拆成了多行。",
        impact: "按名称分组汇总时，原本同一项的数量和金额会被分散统计，容易误判排名或漏看真实总额。",
        action: "建议核对分组名称并在后续导出清洗表时做统一去空格归并。",
        detail: msg,
      };
    }
    if (id.includes("SKEW") || id.includes("CONCENTRATION") || id.includes("SMALL_BASE")) {
      return {
        tone: "warn",
        badge: "数值分布提醒",
        title: sheetTag + "存在极端大额项或占比高度集中",
        what: "个别条目的数值远高于其余项，或单一项占到了整体的绝大部分比例。",
        impact: "用平均值评估整体水平会被极端项拉偏，少数条目出错就会显著影响最终总额。",
        action: "建议优先复核金额最大的前几项明细单价和数量是否录入准确。",
        detail: msg,
      };
    }
    return {
      tone,
      badge,
      title: sheetTag + (id || "数据检查提醒"),
      what: msg || "检测到需要留意的数据特征。",
      impact: "可能影响统计口径的一致性或最终汇总结果的准确度。",
      action: "建议结合左侧分析结论复核相关原始数据行，确认是否符合你的业务口径。",
      detail: "",
    };
  }

  function explainCriticFinding(f) {
    const kind = String((f && f.kind) || "claim_sql_mismatch");
    const sev = String((f && f.severity) || "medium").toLowerCase();
    const rawDetail = String((f && f.detail) || "").trim();
    const rawSummary = String((f && f.summary) || "").trim();
    const rawAction = String((f && f.action) || "").trim();
    const qid = f && typeof f.evidence_query_id === "string" && f.evidence_query_id.trim()
      ? f.evidence_query_id.trim()
      : null;

    const isZh = locale !== "en-US";
    const isMalformedDegraded = rawDetail.includes("could not be parsed as strict verdict JSON");

    const kindMap = {
      claim_sql_mismatch: {
        tagZh: "数据与出处核对",
        tagEn: "Figure & Source Check",
        riskZh: "回答里的部分数字或出处描述，和系统逐行核对的结果存在出入。",
        riskEn: "Some figures or source descriptions differ slightly from the verified table results.",
        actZh: "对外汇报前请核对相关单元格或点击下方按钮让助手直接按原表修正。",
        actEn: "Verify the referenced cells or click below to let the assistant fix this directly.",
      },
      unexecuted_caliber: {
        tagZh: "统计口径待确认",
        tagEn: "Calculation Scope",
        riskZh: "回答提到的某个口径或筛选条件还没有做完逐行明细复算。",
        riskEn: "A stated metric scope or filter was not backed by a dedicated row-level check.",
        actZh: "如需严格确认该口径，可点击下方按钮让助手按明细行重新核算一次。",
        actEn: "Ask the assistant to recalculate this scope directly from the detail rows.",
      },
      sample_overlap: {
        tagZh: "重复计数 / 范围风险",
        tagEn: "Overlap / Double-Count Risk",
        riskZh: "统计范围可能混入了小计行、隐藏行或重复条目，存在多算/漏算风险。",
        riskEn: "The aggregation range may include overlapping, hidden, or subtotal rows.",
        actZh: "请确认是否需要排除隐藏行或小计行，必要时让助手重算并给出双口径对比。",
        actEn: "Confirm whether hidden or subtotal rows should be excluded and recalculate if needed.",
      },
      derived_or_window_bias: {
        tagZh: "比例或周期提醒",
        tagEn: "Ratio / Period Caveat",
        riskZh: "相关占比、增长率或趋势结论可能受样本基数偏小或统计周期不完整影响。",
        riskEn: "A ratio, growth rate, or trend may be affected by a small base or incomplete period.",
        actZh: "对外展示结论时，建议同时注明样本量或数据截止时间，避免误读。",
        actEn: "Add sample size or period cut-off notes when sharing this takeaway.",
      },
    };
    const meta = kindMap[kind] || kindMap.claim_sql_mismatch;

    const sevLabel = sev === "high"
      ? (isZh ? "高风险 · 需重点核对" : "High · Must Check")
      : sev === "low"
        ? (isZh ? "细节提醒" : "Minor Note")
        : (isZh ? "中风险 · 建议核对" : "Medium · Review");

    if (isMalformedDegraded) {
      return {
        category: isZh ? "复核格式提醒" : "Review Format Notice",
        sev,
        sevLabel: isZh ? "系统提示" : "Notice",
        qid,
        what: isZh
          ? "独立复核助手本次返回格式不完整，未能自动完成结构化复核，已安全降级为人工留意提醒。"
          : "The independent reviewer returned an incomplete format and safely fell back to a manual reminder.",
        detail: "",
        action: isZh
          ? "建议你点击回答中的 [q_xx] 编号快速抽查关键数字，或点击下方按钮再复核一次。"
          : "Spot-check key figures using the [q_xx] citations or click below to re-verify.",
      };
    }

    const what = rawSummary || rawDetail || (isZh ? meta.riskZh : meta.riskEn);
    const detail = rawSummary && rawDetail && rawDetail !== rawSummary ? rawDetail : "";
    const action = rawAction || (isZh ? meta.actZh : meta.actEn);

    return {
      category: isZh ? meta.tagZh : meta.tagEn,
      sev: sev === "high" || sev === "low" ? sev : "medium",
      sevLabel,
      qid,
      what,
      detail,
      action,
    };
  }

  function renderCriticFindingsHtml(findings) {
    const isZh = locale !== "en-US";
    return (
      '<div class="critic-list">' +
      findings
        .map((raw) => {
          const item = explainCriticFinding(raw);
          return (
            '<div class="critic-item">' +
            '<div class="critic-item-head">' +
            '<span class="critic-tag">' + esc(item.category) + "</span>" +
            '<span class="critic-sev ' + esc(item.sev) + '">' + esc(item.sevLabel) + "</span>" +
            (item.qid
              ? '<button type="button" class="cite-pill pressable" data-qid="' + esc(item.qid) + '">' + esc(item.qid) + "</button>"
              : "") +
            "</div>" +
            '<div class="critic-row"><span class="critic-label">' +
            esc(isZh ? "发现的问题：" : "What was found:") +
            "</span>" + esc(item.what) + "</div>" +
            (item.detail
              ? '<div class="critic-row" style="font-size:12px;color:var(--muted);"><span class="critic-label" style="color:var(--ink-secondary);">' +
                esc(isZh ? "具体说明：" : "Details:") +
                "</span>" + esc(item.detail) + "</div>"
              : "") +
            '<div class="critic-row"><span class="critic-label">' +
            esc(isZh ? "建议怎么处理：" : "Recommended action:") +
            "</span>" + esc(item.action) + "</div>" +
            "</div>"
          );
        })
        .join("") +
      "</div>"
    );
  }

  function renderCriticVerdictCard(turn, v) {
    if (!turn) return;
    const isZh = locale !== "en-US";
    const status = String(v.status || "WARN").toUpperCase();
    const attempt = Number(v.attempt || 1);
    const findings = Array.isArray(v.findings) ? v.findings : [];

    let card = turn.criticBannerEl;
    if (!card) {
      card = document.createElement("div");
      turn.criticBannerEl = card;
      turn.bannerWrap.appendChild(card);
    }

    if (status === "PASS") {
      const fixedPrev = Array.isArray(turn.prevCriticFindings) ? turn.prevCriticFindings : [];
      card.className = "status-banner ok reveal";
      card.innerHTML =
        '<div class="status-banner-title">✓ ' +
        esc(
          fixedPrev.length > 0
            ? (isZh
                ? "双重复核通过（已自动修正 " + fixedPrev.length + " 处问题）"
                : "Double-check passed (" + fixedPrev.length + " issue(s) auto-fixed)")
            : t("criticPass"),
        ) +
        "</div>" +
        '<div class="status-banner-sub">' +
        esc(
          isZh
            ? "独立复核助手已交叉核对关键数字与原表明细，未发现计算错误或口径冲突，你可以放心参考。"
            : "Independent verification cross-checked key figures against source rows with no numeric conflicts.",
        ) +
        "</div>" +
        (fixedPrev.length > 0
          ? '<details class="critic-more"><summary>' +
            esc(isZh ? "查看此前自动修正的问题" : "View previously auto-fixed items") +
            "</summary>" + renderCriticFindingsHtml(fixedPrev) + "</details>"
          : "");
      bindCitationClicks(card);
      return;
    }

    if (status === "FAIL" && attempt === 1) {
      turn.prevCriticFindings = findings.slice();
      card.className = "status-banner warn reveal";
      card.innerHTML =
        '<div class="status-banner-title">' +
        esc(
          isZh
            ? "双重复核发现 " + Math.max(findings.length, 1) + " 处问题，正在自动重新核对并修正…"
            : "Double-check spotted " + Math.max(findings.length, 1) + " issue(s) — auto-correcting now…",
        ) +
        "</div>" +
        '<div class="status-banner-sub">' +
        esc(
          isZh
            ? "系统已把以下问题打回给分析助手重查原表并修正，请稍等片刻："
            : "The analyst is re-checking the workbook to fix the items below:",
        ) +
        "</div>" +
        (findings.length > 0 ? renderCriticFindingsHtml(findings) : "");
      bindCitationClicks(card);
      return;
    }

    const isUnresolvedFail = status === "FAIL";
    const count = findings.length;
    const onlyMinorNotes =
      !isUnresolvedFail &&
      count > 0 &&
      findings.every((f) => String((f && f.severity) || "medium").toLowerCase() === "low");

    if (onlyMinorNotes) {
      card.className = "status-banner ok reveal";
      card.innerHTML =
        '<div class="status-banner-title">✓ ' +
        esc(
          isZh
            ? "双重复核通过 · 附 " + count + " 条细节说明"
            : "Double-check passed · " + count + " minor note(s)",
        ) +
        "</div>" +
        '<div class="status-banner-sub">' +
        esc(
          isZh
            ? "核心汇总数字已核对无误，以下为不影响主结论的补充细节，按需展开查看即可："
            : "Core figures verified accurately. Expand below if you want to inspect minor notes:",
        ) +
        "</div>" +
        '<details class="critic-more"><summary>' +
        esc(isZh ? "展开查看细节说明（" + count + " 条）" : "Show minor notes (" + count + ")") +
        "</summary>" + renderCriticFindingsHtml(findings) + "</details>";
      bindCitationClicks(card);
      return;
    }

    card.className = "status-banner " + (isUnresolvedFail ? "err" : "warn") + " reveal";
    card.innerHTML =
      '<div class="status-banner-title">' +
      esc(
        isUnresolvedFail
          ? (isZh
              ? "复核仍存在分歧 · 建议重点核对以下 " + Math.max(count, 1) + " 处风险"
              : "Unresolved review conflict · " + Math.max(count, 1) + " risk(s) need attention")
          : (isZh
              ? "复核提醒 · 有 " + Math.max(count, 1) + " 处细节建议你核对"
              : "Review reminder · " + Math.max(count, 1) + " detail(s) to check"),
      ) +
      "</div>" +
      '<div class="status-banner-sub">' +
      esc(
        isUnresolvedFail
          ? (isZh
              ? "经过二次核对后，以下问题仍需要你结合原表确认后再对外使用："
              : "After a second pass, please verify the items below against the source sheet before sharing:")
          : (isZh
              ? "核心数字已核对，但以下几处出处或统计细节值得你留意与处理："
              : "Core numbers were checked, with a few caveats or source details worth reviewing:"),
      ) +
      "</div>" +
      (count > 0 ? renderCriticFindingsHtml(findings) : "") +
      '<div class="status-banner-actions" style="margin-top:2px;">' +
      '<button type="button" class="btn-pine pressable critic-fix-btn">' +
      esc(isZh ? "让助手按复核意见修正" : "Ask Assistant to Fix These") +
      "</button>" +
      '<button type="button" class="btn-ghost pressable critic-open-risks-btn" style="border:1px solid var(--hairline-strong);">' +
      esc(isZh ? "查看右侧风险清单" : "Open Risk Checklist") +
      "</button>" +
      "</div>";

    bindCitationClicks(card);
    const fixBtn = card.querySelector(".critic-fix-btn");
    if (fixBtn) {
      fixBtn.addEventListener("click", () => {
        const summaryLines = findings
          .map((raw, idx) => {
            const item = explainCriticFinding(raw);
            return (idx + 1) + ". " + item.what + (item.action ? "（处理要求：" + item.action + "）" : "");
          })
          .join("\\n");
        const prompt = isZh
          ? "请针对刚才双重复核指出的以下问题逐条重新核对原表并修正你的回答（确保工作表名称、单元格出处和统计口径完全准确，用大白话和清晰表格重新输出）：\\n" + summaryLines
          : "Please re-check the source workbook and fix each of the review findings below, then present a corrected plain-language summary:\\n" + summaryLines;
        sendFollowUpPrompt(prompt);
      });
    }
    const riskBtn = card.querySelector(".critic-open-risks-btn");
    if (riskBtn) {
      riskBtn.addEventListener("click", () => {
        shell.classList.remove("artifact-hidden");
        switchArtTab("audit");
      });
    }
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
        out +=
          '<div class="art-card" data-qcard="' + esc(qid) + '">' +
          '<div class="art-card-head">' +
          '<div style="display:flex;align-items:center;gap:6px;"><button type="button" class="cite-pill pressable" data-qid="' + esc(qid) + '">' + esc(qid) + "</button>" +
          '<span style="font-size:12px;color:var(--muted);">' + esc(fmt("rowsCount", { n: q.total_rows ?? 0 })) + "</span></div>" +
          '<button type="button" class="action-pill pressable copy-qtable-btn" style="height:24px;font-size:11px;padding:0 8px;">复制此表</button>' +
          "</div>" +
          renderMiniPreviewTable(q.columns, q.preview_rows) +
          '<details class="sql-details"><summary>' + esc(t("viewRawSql")) + "</summary>" +
          '<pre class="art-sql">' + esc(q.sql || "") + "</pre></details>" +
          "</div>";
      }
      if (tIds.length > 0) {
        out += '<div style="font-size:11.5px;font-weight:600;color:var(--muted);margin:14px 0 4px;">' + esc(t("recognizedTables")) + "</div>";
      }
      for (const tid of tIds) {
        const tb = tables[tid];
        out +=
          '<div class="art-card">' +
          '<div class="art-card-head"><strong style="font-size:13px;">' + esc(tb.sheet || tid) + '</strong><span style="font-size:11.5px;color:var(--muted);">' +
          esc(humanizeBasis(tb.verification_basis)) + " · " + esc(fmt("rowsCount", { n: tb.row_count ?? 0 })) + "</span></div>" +
          "</div>";
      }
      sqlBox.innerHTML = out;
      bindCitationClicks(sqlBox);
      sqlBox.querySelectorAll(".copy-qtable-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const card = btn.closest("[data-qcard]");
          const tsv = card ? extractTablesAsTsv(card) : "";
          if (tsv) copyTextToClipboard(tsv, btn);
        });
      });
    }

    // Tab 3: Plain-Language 3-Part Risk Cards & Quick Exports
    const auditEl = document.getElementById("audit-content");
    const trailer = snap.auditTrailer || {};
    const criticVerdicts = ledger.criticVerdicts || [];
    const riskCards = [];

    if (trailer.unverified_by_sql) {
      riskCards.push({
        tone: "warn",
        badge: "提示",
        title: "本轮回答未直接执行明细表统计",
        what: "当前回答仅基于表结构预览或文字说明生成，尚未做逐行汇总核对。",
        impact: "如果回答中涉及汇总金额或计数，可能未经过全量明细复核。",
        action: "建议你在左侧追问“请按明细行帮我核算具体数字”，系统会自动逐行计算并生成可溯源编号。",
        detail: "",
      });
    }

    if (criticVerdicts.length > 0) {
      const latestCv = criticVerdicts[criticVerdicts.length - 1];
      const pass = latestCv.status === "PASS";
      const findings = Array.isArray(latestCv.findings) ? latestCv.findings : [];
      const hadAutoFix = pass && criticVerdicts.some((c) => c.status === "FAIL");
      if (pass) {
        riskCards.push({
          tone: "ok",
          badge: "复核通过",
          title: hadAutoFix ? "双重复核通过（已自动修正问题）" : "双重复核检查通过",
          what: hadAutoFix
            ? "独立复核助手此前发现了局部偏差，已自动打回重算并通过最终核验。"
            : "独立复核助手已重新抽查本次关键数据与结论，未发现口径矛盾或计算错误。",
          impact: "当前输出的关键汇总数字可信度高，可直接用于内部汇报或进一步导出。",
          action: "你可以直接复制左侧汇总表格，或在下方一键导出离线报告分享给同事。",
          detail: "",
        });
      } else if (findings.length === 0) {
        riskCards.push({
          tone: latestCv.status === "FAIL" ? "err" : "warn",
          badge: latestCv.status === "FAIL" ? "复核存在分歧" : "复核提醒",
          title: "双重复核提示需留意",
          what: "独立复核助手建议你在对外使用前快速抽查关键数字与原表单元格。",
          impact: "未经确认直接引用可能带来数字口径偏差。",
          action: "点击左侧回答中的 [q_xx] 编号对照原表核验，或在左侧追问重新核算。",
          detail: "",
        });
      } else {
        findings.forEach((rawF, idx) => {
          const item = explainCriticFinding(rawF);
          riskCards.push({
            tone: latestCv.status === "FAIL" || item.sev === "high" ? "err" : "warn",
            badge: item.sevLabel,
            title: "复核提醒 #" + (idx + 1) + " · " + item.category,
            what: item.what,
            impact: latestCv.status === "FAIL"
              ? "如果未经核对直接对外引用，可能导致汇总数字或业务结论不准确。"
              : "核心汇总数字虽已核对，但出处或口径表述不准确容易在汇报时引起误解。",
            action: item.action,
            detail: item.detail,
          });
        });
      }
    }

    const seenKeys = new Set();
    for (const tid of tIds) {
      const tb = tables[tid];
      const allItems = [].concat(tb.gate_verdicts || [], tb.table_traps || []);
      allItems.forEach((g) => {
        if (g.severity === "PASS") return; // Only surface actionable risks/reminders
        const k = (tb.sheet || tid) + "|" + g.id + "|" + (g.message || "");
        if (seenKeys.has(k)) return;
        seenKeys.add(k);
        riskCards.push(explainRiskInPlainLanguage(g, tb.sheet || tid));
      });
    }
    for (const qid of qIds) {
      const q = queries[qid];
      (q.query_traps || []).forEach((tr) => {
        const k = qid + "|" + tr.id + "|" + (tr.message || "");
        if (seenKeys.has(k)) return;
        seenKeys.add(k);
        riskCards.push(explainRiskInPlainLanguage(tr, "[" + qid + "] 统计结果"));
      });
    }

    let auditHtml = '<div style="font-size:12px;font-weight:600;color:var(--ink);margin-bottom:8px;">' + esc(t("riskChecks")) + "</div>";
    if (riskCards.length === 0) {
      auditHtml +=
        '<div class="risk-card ok">' +
        '<div class="risk-head"><span class="risk-title">未发现明显数据风险</span><span class="risk-badge ok">状态良好</span></div>' +
        '<div class="risk-row"><span class="risk-label">检查结果：</span>当前已读取的数据区域未检测到公式报错、小计差额或隐藏行冲突，可放心用于汇总与导出。</div>' +
        "</div>";
    } else {
      auditHtml += riskCards
        .map(
          (rc) =>
            '<div class="risk-card ' + esc(rc.tone) + '">' +
            '<div class="risk-head"><span class="risk-title">' + esc(rc.title) + '</span><span class="risk-badge ' + esc(rc.tone) + '">' + esc(rc.badge) + "</span></div>" +
            '<div class="risk-row"><span class="risk-label">有什么风险：</span>' + esc(rc.what) + "</div>" +
            '<div class="risk-row"><span class="risk-label">可能造成什么问题：</span>' + esc(rc.impact) + "</div>" +
            '<div class="risk-row"><span class="risk-label">建议你做什么：</span>' + esc(rc.action) + "</div>" +
            (rc.detail ? '<div class="risk-detail">' + esc(rc.detail) + "</div>" : "") +
            "</div>",
        )
        .join("");
    }
    auditEl.innerHTML = auditHtml;

    const delivEl = document.getElementById("deliverables-content");
    const delivs = snap.deliverables || [];
    const quickExportBar =
      '<div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:10px;">' +
      '<button type="button" class="action-pill pressable" id="quick-export-html">' + esc(t("exportHtmlQuick")) + "</button>" +
      '<button type="button" class="action-pill pressable" id="quick-export-xlsx">' + esc(t("exportXlsxQuick")) + "</button>" +
      "</div>";

    if (delivs.length === 0) {
      delivEl.innerHTML =
        '<div style="font-size:12px;font-weight:600;color:var(--ink);margin-bottom:4px;">' + esc(t("exportedFiles")) + "</div>" +
        '<div style="font-size:12.5px;color:var(--muted);padding:6px 0;">' + esc(t("noDeliverables")) + "</div>" +
        quickExportBar;
    } else {
      delivEl.innerHTML =
        '<div style="font-size:12px;font-weight:600;color:var(--ink);margin-bottom:8px;">' + esc(t("exportedFiles")) + "</div>" +
        delivs
          .map((d) => {
            const isHtml = d.format === "html_report" || String(d.filename || "").endsWith(".html");
            return (
              '<div class="deliv-row">' +
              '<div><div style="font-size:13px;font-weight:550;">' + esc(d.filename) + '</div>' +
              '<div style="font-size:11.5px;color:var(--muted);">' + esc(d.degradedReason || (isHtml ? "离线交互报告" : "导出数据文件")) + "</div></div>" +
              '<div style="display:flex;gap:6px;">' +
              (isHtml ? '<button type="button" class="btn-ghost active pressable" data-preview-url="' + esc(d.previewUrl || d.url) + '">' + esc(t("previewHtml")) + "</button>" : "") +
              '<a class="btn-ghost pressable" href="' + esc(d.downloadUrl || d.url) + '" download style="text-decoration:none;border:1px solid var(--hairline-strong);">' + esc(t("download")) + "</a>" +
              "</div></div>"
            );
          })
          .join("") +
        quickExportBar;

      delivEl.querySelectorAll("[data-preview-url]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const wrap = document.getElementById("report-preview-wrap");
          wrap.innerHTML = '<iframe class="report-iframe" src="' + esc(btn.getAttribute("data-preview-url")) + '"></iframe>';
        });
      });
    }

    const qHtml = document.getElementById("quick-export-html");
    if (qHtml) qHtml.addEventListener("click", () => sendFollowUpPrompt(t("exportHtmlPrompt")));
    const qXlsx = document.getElementById("quick-export-xlsx");
    if (qXlsx) qXlsx.addEventListener("click", () => sendFollowUpPrompt(t("exportXlsxPrompt")));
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

    if (typeof activeSnapshot.maxTurns === "number" && activeSnapshot.maxTurns > 0) {
      currentMaxTurns = activeSnapshot.maxTurns;
    }
    document.getElementById("chat-title").textContent = activeSnapshot.title || activeSnapshot.workbookName || "SheetLens";
    document.getElementById("chat-file-pill").textContent = activeSnapshot.workbookName || "";
    document.getElementById("header-verify-btn").classList.toggle("active", Boolean(activeSnapshot.verify));
    document.getElementById("session-meta-foot").textContent =
      (activeSnapshot.workbookName ? activeSnapshot.workbookName + " · " : "") + t("readyMeta");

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

    function clearFallbackIfNeeded() {
      if (snapshotFallbackRendered) {
        snapshotFallbackRendered = false;
        chatStream.innerHTML = "";
        activeTurn = null;
      }
    }

    eventSource.addEventListener("user_message", (ev) => {
      clearFallbackIfNeeded();
      const d = JSON.parse(ev.data || "{}");
      if (d.text) appendUserBubble(d.text);
      setBusy(true);
    });

    eventSource.addEventListener("turn_start", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      if (typeof d.step === "number") currentStepNum = d.step;
      if (typeof d.maxTurns === "number") currentMaxTurns = d.maxTurns;
      updateBusyHint();
      if (activeTurn && activeTurn.stepCount > 0) {
        updateStepsHeader(activeTurn, "running");
      }
    });

    eventSource.addEventListener("plan_update", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      renderPlan(d);
    });

    eventSource.addEventListener("thinking_update", (ev) => {
      clearFallbackIfNeeded();
      const d = JSON.parse(ev.data || "{}");
      const turn = ensureTurnGroup();
      turn.thoughtWrap.style.display = "flex";

      const innerPinned = isNearBottom(turn.tBody, 36);
      if (typeof d.fullThinking === "string" && d.fullThinking.length > 0) {
        turn.thinkingCurrent = d.fullThinking;
      } else if (typeof d.delta === "string") {
        turn.thinkingCurrent += d.delta;
      }

      const parts = turn.thinkingSegments.concat(turn.thinkingCurrent ? [turn.thinkingCurrent] : []);
      turn.tBody.textContent = parts.join("\\n\\n───\\n\\n");
      if (innerPinned) turn.tBody.scrollTop = turn.tBody.scrollHeight;

      if (d.isDone) {
        if (turn.thinkingCurrent.trim()) {
          turn.thinkingSegments.push(turn.thinkingCurrent);
          turn.thinkingCurrent = "";
        }
        if (typeof d.durationMs === "number") turn.thinkingTotalMs += d.durationMs;
        turn.tDot.classList.remove("running");
        const sec = turn.thinkingTotalMs > 0 ? " (" + (turn.thinkingTotalMs / 1000).toFixed(1) + "s)" : "";
        const rounds = turn.thinkingSegments.length > 1 ? " · " + turn.thinkingSegments.length + (locale === "zh-CN" ? " 轮" : " rounds") : "";
        turn.tLabel.textContent = t("thinkingDone") + sec + rounds;
        if (!turn.userToggledThought) {
          setCollapsibleOpen(turn.thoughtWrap, turn.tToggle, turn.tAcc, turn.tHint, false, false);
        }
      } else {
        turn.tDot.classList.add("running");
        turn.tLabel.textContent = t("thinkingActive");
        if (!turn.userToggledThought && !turn.tToggle.classList.contains("open")) {
          setCollapsibleOpen(turn.thoughtWrap, turn.tToggle, turn.tAcc, turn.tHint, true, false);
        }
      }
      scrollToBottomIfPinned(false);
    });

    eventSource.addEventListener("message_update", (ev) => {
      clearFallbackIfNeeded();
      const d = JSON.parse(ev.data || "{}");
      const turn = ensureTurnGroup();
      const txt = typeof d.fullText === "string" && d.fullText.length > 0 ? d.fullText : (d.delta || "");
      if (txt) {
        if (!turn.userToggledThought && turn.tToggle.classList.contains("open")) {
          setCollapsibleOpen(turn.thoughtWrap, turn.tToggle, turn.tAcc, turn.tHint, false, false);
        }
        turn.rawAnswerText = txt;
        turn.answerEl.innerHTML = renderMarkdownWithCitations(txt);
        bindCitationClicks(turn.answerEl);
        scrollToBottomIfPinned(false);
      }
    });

    eventSource.addEventListener("tool_execution_start", (ev) => {
      clearFallbackIfNeeded();
      renderToolStepStart(JSON.parse(ev.data || "{}"));
    });

    eventSource.addEventListener("tool_execution_end", (ev) => {
      clearFallbackIfNeeded();
      renderToolStepEnd(JSON.parse(ev.data || "{}"));
      refreshSnapshot();
    });

    eventSource.addEventListener("critic_verdict", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      const v = d.verdict || {};
      const turn = ensureTurnGroup();
      renderCriticVerdictCard(turn, v);
      scrollToBottomIfPinned(false);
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
        scrollToBottomIfPinned(false);
      }
    });

    eventSource.addEventListener("turn_complete", (ev) => {
      clearFallbackIfNeeded();
      const d = JSON.parse(ev.data || "{}");
      finalizeTurnUi(d);
      setBusy(false);
      refreshSnapshot();
      refreshSessionsList();
    });

    eventSource.addEventListener("session_complete", (ev) => {
      clearFallbackIfNeeded();
      const d = JSON.parse(ev.data || "{}");
      finalizeTurnUi(d);
      setBusy(false);
      refreshSnapshot();
      refreshSessionsList();
    });

    eventSource.addEventListener("session_error", (ev) => {
      clearFallbackIfNeeded();
      const d = JSON.parse(ev.data || "{}");
      renderErrorBanner(d.error || "Session error");
      setBusy(false);
      refreshSnapshot();
    });
  }

  async function openSession(sessionId) {
    activeSessionId = sessionId;
    chatStream.innerHTML = "";
    activeTurn = null;
    autoScrollEnabled = true;
    currentStepNum = 0;
    snapshotFallbackRendered = false;
    highlightedRows = new Set();
    spotlightRows = new Set();
    showWorkspace();
    await refreshSnapshot();
    if (activeSnapshot && chatStream.children.length === 0 && (activeSnapshot.answerText || activeSnapshot.hitTurnCap || activeSnapshot.error)) {
      snapshotFallbackRendered = true;
      if (activeSnapshot.question) appendUserBubble(activeSnapshot.question);
      const turn = ensureTurnGroup();
      if (activeSnapshot.thinking && activeSnapshot.thinking.fullThinking) {
        turn.thoughtWrap.style.display = "flex";
        turn.tBody.textContent = activeSnapshot.thinking.fullThinking;
        turn.tDot.classList.remove("running");
        turn.tLabel.textContent = t("thinkingDone");
        setCollapsibleOpen(turn.thoughtWrap, turn.tToggle, turn.tAcc, turn.tHint, false, false);
      }
      if (activeSnapshot.answerText) {
        turn.rawAnswerText = activeSnapshot.answerText;
        turn.answerEl.innerHTML = renderMarkdownWithCitations(activeSnapshot.answerText);
        bindCitationClicks(turn.answerEl);
        renderAnswerActions(turn, activeSnapshot.deliverables);
      }
      if (activeSnapshot.hitTurnCap || activeSnapshot.stoppedReason === "max_turns") {
        renderTurnCapBanner(turn, activeSnapshot.turnsUsed, activeSnapshot.maxTurns);
      } else if (activeSnapshot.error) {
        renderErrorBanner(activeSnapshot.error);
      }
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
          const stText = s.status === "running" ? t("statusRunning") : t("statusDone");
          return (
            '<button type="button" class="session-item pressable' + active + '" data-sid="' + esc(s.sessionId) + '">' +
            '<span class="session-item-title">' + esc(s.title || s.workbookName || s.sessionId) + "</span>" +
            '<span class="session-item-meta">' + esc(s.workbookName || "") + " · " + esc(stText) + "</span>" +
            "</button>"
          );
        })
        .join("");
      list.querySelectorAll("[data-sid]").forEach((btn) => {
        btn.addEventListener("click", () => openSession(btn.getAttribute("data-sid")));
      });
    } catch (err) {
      console.warn("Session list refresh failed:", err);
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

  document.getElementById("toggle-sidebar-btn").addEventListener("click", () => {
    shell.classList.toggle("sidebar-hidden");
  });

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
