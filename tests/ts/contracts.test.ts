import { execFileSync } from "node:child_process";
import path from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  PRIMITIVE_TOOLS,
  TOOL_CONTRACT_SCHEMAS,
} from "../../src/contracts.js";

function collectAllKeys(node: unknown): Set<string> {
  const keys = new Set<string>();
  if (Array.isArray(node)) {
    for (const item of node) {
      for (const k of collectAllKeys(item)) keys.add(k);
    }
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      keys.add(k);
      for (const childKey of collectAllKeys(v)) keys.add(childKey);
    }
  }
  return keys;
}

describe("Frozen contracts & schema parity with Ticket 01", () => {
  it("matches Python contracts.py 7 primitive tool names and keeps runtime-only fields out of LLM parameter schemas", () => {
    const repoRoot = process.cwd();
    const pyBin = path.join(repoRoot, ".venv", "bin", "python");
    const raw = execFileSync(pyBin, ["-m", "sheetlens_engine.contracts"], {
      cwd: repoRoot,
      env: { ...process.env, PYTHONPATH: path.join(repoRoot, "python") },
      encoding: "utf8",
    });
    const pySchemas = JSON.parse(raw) as {
      protocol: Record<string, unknown>;
      tools: Record<string, { internal: boolean; runtime_only: boolean; parameters: unknown; data: unknown }>;
    };

    const pyPrimitives = Object.entries(pySchemas.tools)
      .filter(([, v]) => !v.internal)
      .map(([k]) => k);

    expect(pyPrimitives).toEqual([...PRIMITIVE_TOOLS]);
    expect(Object.keys(TOOL_CONTRACT_SCHEMAS)).toEqual([...PRIMITIVE_TOOLS]);

    for (const toolName of PRIMITIVE_TOOLS) {
      const tsParamKeys = collectAllKeys(TOOL_CONTRACT_SCHEMAS[toolName].parameters);
      const pyParamKeys = collectAllKeys(pySchemas.tools[toolName].parameters);
      expect(tsParamKeys.has("allowed_tables"), toolName).toBe(false);
      expect(tsParamKeys.has("audit_ledger_snapshot"), toolName).toBe(false);
      expect(pyParamKeys.has("allowed_tables"), toolName).toBe(false);
      expect(pyParamKeys.has("audit_ledger_snapshot"), toolName).toBe(false);
    }

    const runtimeKeys = collectAllKeys(pySchemas.protocol.runtime);
    expect(runtimeKeys.has("allowed_tables")).toBe(true);
    expect(runtimeKeys.has("audit_ledger_snapshot")).toBe(true);
  });

  it("validates valid and invalid arguments using @earendil-works/pi-ai validateToolArguments", () => {
    const normTool = {
      name: "normalize_region",
      description: "normalize",
      parameters: TOOL_CONTRACT_SCHEMAS.normalize_region.parameters,
    };

    const valid = validateToolArguments(normTool, {
      type: "toolCall",
      id: "tc_1",
      name: "normalize_region",
      arguments: {
        sheet: "Sales",
        region_id: "Sales!R1",
        table_name: "sales_2024",
        override_gates: [{ gate_id: "G2_SUMMARY_RECONCILIATION", reason: "Verified via peek_region" }],
      },
    });
    expect(valid.table_name).toBe("sales_2024");

    // Invalid table_name (starts with digit)
    expect(() =>
      validateToolArguments(normTool, {
        type: "toolCall",
        id: "tc_2",
        name: "normalize_region",
        arguments: { sheet: "Sales", region_id: "R1", table_name: "1bad" },
      }),
    ).toThrow();

    // Invalid override reason (< 5 chars)
    expect(() =>
      validateToolArguments(normTool, {
        type: "toolCall",
        id: "tc_3",
        name: "normalize_region",
        arguments: {
          sheet: "Sales",
          region_id: "R1",
          table_name: "good_name",
          override_gates: [{ gate_id: "G1_STRUCTURE", reason: "ok" }],
        },
      }),
    ).toThrow();

    // transform_workbook argument validation
    const transformTool = {
      name: "transform_workbook",
      description: "transform",
      parameters: TOOL_CONTRACT_SCHEMAS.transform_workbook.parameters,
    };
    const validTransform = validateToolArguments(transformTool, {
      type: "toolCall",
      id: "tc_4",
      name: "transform_workbook",
      arguments: {
        output_filename: "derived.xlsx",
        write_mode: "copy_augment",
        base_workbook_id: "wb_01",
        python_script: "import openpyxl\n",
        description: "Add subtotal formulas",
      },
    });
    expect(validTransform.write_mode).toBe("copy_augment");

    expect(() =>
      validateToolArguments(transformTool, {
        type: "toolCall",
        id: "tc_5",
        name: "transform_workbook",
        arguments: {
          output_filename: "derived.xlsx",
          write_mode: "overwrite_source",
          python_script: "pass",
          description: "invalid write mode",
        },
      }),
    ).toThrow();
  });
});
