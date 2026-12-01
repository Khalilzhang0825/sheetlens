import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { EvalAutoClarificationHandler } from "../../src/runtime/clarification.js";
import type { SheetLensRuntimeEvent } from "../../src/runtime/events.js";
import {
  BUILTIN_PLAYBOOK_NAMES,
  discoverPlaybooks,
  LOAD_PLAYBOOK_TOOL_NAME,
  parsePlaybookMarkdown,
} from "../../src/runtime/playbooks.js";
import { SheetLensRuntime } from "../../src/runtime/sheetlens-runtime.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Domain Playbooks Loader & Five Built-In Skills (Ticket 02)", () => {
  it("parses Markdown + YAML frontmatter cleanly and validates required fields", () => {
    const raw = `---
name: custom-audit
description: "Audit quarterly ledger variance"
triggers:
  - "variance"
  - "ledger audit"
version: "2.1.0"
---

# Custom Audit Playbook

Always inspect headers before normalizing.
`;
    const doc = parsePlaybookMarkdown(raw, "/tmp/custom-audit.md", "custom");
    expect(doc.meta).toEqual({
      name: "custom-audit",
      description: "Audit quarterly ledger variance",
      triggers: ["variance", "ledger audit"],
      version: "2.1.0",
      source: "custom",
      path: "/tmp/custom-audit.md",
    });
    expect(doc.body).toContain("# Custom Audit Playbook");
    expect(doc.body).not.toContain("version: \"2.1.0\"");

    expect(() => parsePlaybookMarkdown("# No frontmatter here", "/tmp/bad.md", "custom")).toThrow(
      /frontmatter/i,
    );
  });

  it("discovers all 5 built-in spreadsheet playbooks with required SheetLens invariants", () => {
    const registry = discoverPlaybooks();
    const catalog = registry.listCatalog();
    const names = catalog.map((c) => c.name);

    for (const expected of BUILTIN_PLAYBOOK_NAMES) {
      expect(names).toContain(expected);
      const doc = registry.get(expected);
      expect(doc).toBeDefined();
      expect(doc!.meta.description.length).toBeGreaterThan(10);
      expect(doc!.meta.triggers.length).toBeGreaterThan(0);
      expect(doc!.meta.version.length).toBeGreaterThan(0);
      expect(doc!.body.length).toBeGreaterThan(200);
    }

    // Verify specific domain requirements from Ticket 02
    const excelCraft = registry.get("excel-craft-builder")!.body;
    expect(excelCraft).toMatch(/Copy-and-Augment/i);
    expect(excelCraft).toMatch(/Clean Rebuild/i);
    expect(excelCraft).toContain("has_complex_objects");
    expect(excelCraft).toContain("smooth");

    const recon = registry.get("reconciliation-check")!.body;
    expect(recon).toMatch(/分母|口径/);
    expect(recon).toMatch(/左表独有|left-only/i);
    expect(recon).toMatch(/右表独有|right-only/i);
    expect(recon).toMatch(/数值差异|value delta/i);
    expect(recon).toMatch(/键格式|key.*collision/i);

    const reportDesign = registry.get("executive-report-design")!.body;
    expect(reportDesign).toMatch(/Outline-First/i);
    expect(reportDesign).toContain("data-query-ref");
    expect(reportDesign).toContain("data-raw-value");
    expect(reportDesign).toMatch(/Design Plan/i);
  });

  it("supports custom enterprise playbook override and extension via SHEETLENS_PLAYBOOKS_DIR", () => {
    const customDir = makeTempDir("sheetlens-playbooks-");
    try {
      fs.writeFileSync(
        path.join(customDir, "dirty-table-audit.md"),
        `---
name: dirty-table-audit
description: "Enterprise custom dirty table audit override"
triggers: ["enterprise audit", "脏表"]
version: "2.0.0-ent"
---

# Enterprise Override Body
CUSTOM_ENTERPRISE_MARKER_ALPHA
`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(customDir, "tax-filing-check.md"),
        `---
name: tax-filing-check
description: "Verify VAT invoice reconciliation before monthly tax filing"
triggers: ["VAT", "税务申报"]
version: "1.0.0"
---

# VAT Tax Filing Check
CUSTOM_TAX_BODY_BETA
`,
        "utf8",
      );

      const registry = discoverPlaybooks({
        env: { ...process.env, SHEETLENS_PLAYBOOKS_DIR: customDir },
      });

      const overridden = registry.get("dirty-table-audit");
      expect(overridden?.meta.source).toBe("custom");
      expect(overridden?.meta.version).toBe("2.0.0-ent");
      expect(overridden?.body).toContain("CUSTOM_ENTERPRISE_MARKER_ALPHA");

      const added = registry.get("tax-filing-check");
      expect(added?.meta.source).toBe("custom");
      expect(added?.body).toContain("CUSTOM_TAX_BODY_BETA");

      // Other built-ins remain intact
      expect(registry.get("reconciliation-check")?.meta.source).toBe("builtin");
    } finally {
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });

  it("keeps base system prompt compact & prefix-stable while loading full playbooks on demand via load_playbook and preloadPlaybooks", async () => {
    const sessionDir1 = makeTempDir("sheetlens-pb-s1-");
    const sessionDir2 = makeTempDir("sheetlens-pb-s2-");
    try {
      const events: SheetLensRuntimeEvent[] = [];

      const scripted1 = createScriptedStream([
        fauxAssistantMessage(
          [fauxToolCall(LOAD_PLAYBOOK_TOOL_NAME, { name: "reconciliation-check" }, { id: "tc_pb_1" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage(
          [fauxToolCall(LOAD_PLAYBOOK_TOOL_NAME, { name: "non-existent-playbook" }, { id: "tc_pb_bad" })],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("Loaded reconciliation playbook cleanly."),
      ]);

      const scripted2 = createScriptedStream([
        fauxAssistantMessage("Preloaded playbook ready."),
      ]);

      const runtime1 = new SheetLensRuntime({
        sessionDir: sessionDir1,
        mode: "interactive",
        model: scripted1.model,
        streamFn: scripted1.streamFn,
        clarificationHandler: new EvalAutoClarificationHandler(),
        onRuntimeEvent: (e) => {
          events.push(e);
        },
      });

      const runtime2 = new SheetLensRuntime({
        sessionDir: sessionDir2,
        mode: "interactive",
        model: scripted2.model,
        streamFn: scripted2.streamFn,
        clarificationHandler: new EvalAutoClarificationHandler(),
        preloadPlaybooks: ["excel-craft-builder"],
      });

      // Prompt-prefix stability: system prompts are identical even when runtime2 preloads a playbook,
      // and neither embeds full playbook bodies.
      expect(runtime1.agent.state.systemPrompt).toBe(runtime2.agent.state.systemPrompt);
      expect(runtime1.agent.state.systemPrompt).toContain("reconciliation-check");
      expect(runtime1.agent.state.systemPrompt).toContain("dirty-table-audit");
      expect(runtime1.agent.state.systemPrompt).toContain(LOAD_PLAYBOOK_TOOL_NAME);
      expect(runtime1.agent.state.systemPrompt).not.toContain("smooth = False");
      expect(runtime1.agent.state.systemPrompt).not.toContain("data-raw-value");

      try {
        const res1 = await runtime1.run("帮我核对两张表为什么对不上");
        expect(res1.stoppedReason).toBe("completed");
        expect(runtime1.getLoadedPlaybooks()).toEqual(["reconciliation-check"]);

        // Check tool result messages for valid and invalid load_playbook calls
        const toolResults = res1.messages.filter((m) => m.role === "toolResult");
        const okRes = toolResults.find((m) => m.toolCallId === "tc_pb_1");
        const errRes = toolResults.find((m) => m.toolCallId === "tc_pb_bad");
        expect(okRes?.isError).toBe(false);
        const okText = okRes?.content.map((c) => ("text" in c ? c.text : "")).join("\n") ?? "";
        expect(okText).toContain("reconciliation-check");
        expect(okText).toMatch(/left-only|左表独有/i);

        expect(errRes?.isError).toBe(true);
        const errText = errRes?.content.map((c) => ("text" in c ? c.text : "")).join("\n") ?? "";
        expect(errText).toContain("dirty-table-audit");

        expect(
          events.some(
            (e) =>
              e.type === "playbook_loaded" &&
              e.name === "reconciliation-check" &&
              e.trigger === "tool",
          ),
        ).toBe(true);

        // Runtime2 preloads excel-craft-builder into context messages without mutating systemPrompt
        const res2 = await runtime2.run("按模板生成财务表");
        expect(res2.stoppedReason).toBe("completed");
        expect(runtime2.getLoadedPlaybooks()).toEqual(["excel-craft-builder"]);
        const hasPreloadedBody = res2.messages.some(
          (m) =>
            m.role === "user" &&
            typeof m.content === "string" &&
            m.content.includes("Copy-and-Augment") &&
            m.content.includes("excel-craft-builder"),
        );
        expect(hasPreloadedBody).toBe(true);
      } finally {
        await runtime1.close();
        await runtime2.close();
      }
    } finally {
      fs.rmSync(sessionDir1, { recursive: true, force: true });
      fs.rmSync(sessionDir2, { recursive: true, force: true });
    }
  });
});
