import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { createWebServer, type WebServerInstance } from "../../src/web/server.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";
import type { RecipeSchemaDriftReport, TableRecipe } from "../../src/runtime/recipe.js";
import {
  PLAYBOOK_SCENARIOS,
  applyPlaybookScenarioScaffold,
  buildAtMentionCandidates,
  detectActiveAtMention,
  insertAtMentionToken,
} from "../../web/src/lib/workbench-state.js";

function findPythonExe(): string {
  const venvPy = path.resolve(process.cwd(), ".venv/bin/python");
  if (fs.existsSync(venvPy)) return venvPy;
  return "python3";
}

function makeWorkbookViaPython(outPath: string, script: string): Buffer {
  execFileSync(findPythonExe(), ["-c", script, outPath], { stdio: "pipe" });
  return fs.readFileSync(outPath);
}

describe("Ticket 09 — Table Recipe Export/Apply Web API", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("exports a portable TableRecipe and applies it to a new periodic workbook with deterministic schema-drift detection", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-t09-recipe-"));
    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const analyst = createScriptedStream([]);
    const server: WebServerInstance = await createWebServer({
      port: 0,
      host: "127.0.0.1",
      sessionsDir: path.join(tmpDir, "sessions"),
      model: analyst.model,
      streamFn: analyst.streamFn,
      staticDir: null,
    });
    cleanups.push(() => server.close());

    const q1Buf = makeWorkbookViaPython(
      path.join(tmpDir, "monthly_q1.xlsx"),
      `
import sys, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Sales"
ws.append(["OrderID", "Region", "Revenue_Amt", "Cost"])
ws.append(["O-1", "East", 1200, 700])
ws.append(["O-2", "West", 1800, 900])
wb.save(sys.argv[1])
`,
    );

    // Session 1: Create session, normalize table, attach 5-token design plan, export recipe
    const createRes1 = await fetch(`${server.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Q1 Monthly Sales",
        files: [{ filename: "monthly_q1.xlsx", contentBase64: q1Buf.toString("base64") }],
      }),
    });
    expect(createRes1.status).toBe(201);
    const { sessionId: sid1 } = (await createRes1.json()) as { sessionId: string };

    const session1 = server.manager.getSession(sid1)!;
    await session1.runtime.supervisor.ensureStarted();
    const normParams = {
      workbook_id: "wb_01",
      sheet: "Sales",
      data_range: "A1:D3",
      table_name: "sales_clean",
      header_rows: [1],
      summary_row_strategy: "auto",
    };
    const normEnv = await session1.runtime.supervisor.call("normalize_region", normParams);
    expect(normEnv.status).toBe("ok");
    session1.runtime.ledger.recordToolResult("normalize_region", normParams, normEnv, "tc-norm-1");
    session1.runtime.ledger.lastReportDesignPlan = {
      palette: "warm-stone-editorial",
      typography: "Inter + tabular-nums",
      layout_rhythm: "executive-kpis-then-charts",
      chart_grammar: "horizontal-bar + zero-baseline",
      tone_and_style: "boardroom-concise",
    };
    session1.runtime.preloadPlaybook("dirty-table-audit");

    const exportRes = await fetch(`${server.baseUrl}/api/sessions/${encodeURIComponent(sid1)}/recipe/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Monthly Sales Pack",
        description: "Standard monthly sales caliber and layout",
      }),
    });
    expect(exportRes.status).toBe(200);
    const exported = (await exportRes.json()) as {
      ok: boolean;
      filename: string;
      recipe: TableRecipe;
    };
    expect(exported.ok).toBe(true);
    expect(exported.filename).toMatch(/\.recipe\.json$/);
    expect(exported.recipe.version).toBe("1");
    expect(exported.recipe.name).toBe("Monthly Sales Pack");
    expect(exported.recipe.description).toBe("Standard monthly sales caliber and layout");
    expect(exported.recipe.structural_overrides).toHaveLength(1);
    expect(exported.recipe.structural_overrides[0]?.table_name).toBe("sales_clean");
    expect(exported.recipe.reportDesignPlan?.palette).toBe("warm-stone-editorial");
    expect(exported.recipe.playbooks).toContain("dirty-table-audit");

    // Session 2: New periodic workbook where Revenue_Amt -> Revenue_Amount (renamed), Cost removed, Margin added
    const q2Buf = makeWorkbookViaPython(
      path.join(tmpDir, "monthly_q2.xlsx"),
      `
import sys, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Sales"
ws.append(["OrderID", "Region", "Revenue_Amount", "Margin_Pct"])
ws.append(["O-10", "East", 2400, 0.42])
ws.append(["O-11", "South", 1900, 0.39])
wb.save(sys.argv[1])
`,
    );

    const createRes2 = await fetch(`${server.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Q2 Monthly Sales",
        files: [{ filename: "monthly_q2.xlsx", contentBase64: q2Buf.toString("base64") }],
      }),
    });
    expect(createRes2.status).toBe(201);
    const { sessionId: sid2 } = (await createRes2.json()) as { sessionId: string };

    // Apply recipe via raw JSON string payload
    const applyRes = await fetch(`${server.baseUrl}/api/sessions/${encodeURIComponent(sid2)}/recipe/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipe: JSON.stringify(exported.recipe) }),
    });
    expect(applyRes.status).toBe(200);
    const applied = (await applyRes.json()) as {
      ok: boolean;
      applied: boolean;
      recipe: TableRecipe;
      drift: RecipeSchemaDriftReport;
      preloadedPlaybooks: string[];
    };
    expect(applied.ok).toBe(true);
    expect(applied.applied).toBe(true);
    expect(applied.recipe.name).toBe("Monthly Sales Pack");
    expect(applied.preloadedPlaybooks).toContain("dirty-table-audit");
    expect(applied.drift.has_drift).toBe(true);
    expect(applied.drift.severity).toBe("breaking");
    expect(applied.drift.suspected_renamed_columns.some((r) => r.from.toLowerCase().includes("revenue") && r.to.toLowerCase().includes("revenue"))).toBe(true);
    expect(applied.drift.removed_columns.some((c) => c.column.toLowerCase() === "cost")).toBe(true);
    expect(applied.drift.added_columns.some((c) => c.column.toLowerCase().includes("margin"))).toBe(true);

    // Snapshot reflects active recipe + drift report
    const snapRes = await fetch(`${server.baseUrl}/api/sessions/${encodeURIComponent(sid2)}`);
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as {
      activeRecipe?: TableRecipe | null;
      recipeDrift?: RecipeSchemaDriftReport | null;
    };
    expect(snap.activeRecipe?.name).toBe("Monthly Sales Pack");
    expect(snap.recipeDrift?.has_drift).toBe(true);

    // Invalid recipe returns HTTP 400
    const badRes = await fetch(`${server.baseUrl}/api/sessions/${encodeURIComponent(sid2)}/recipe/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ recipe: "{not-valid-json" }),
    });
    expect(badRes.status).toBe(400);
  });
});

describe("Ticket 09 — One-Click Deliverable Bundle (bundle.zip)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("packages Derived Workbook(s), active offline HTML report, AUDIT_AND_RECONCILIATION_SUMMARY.md, and recipe.json while skipping symlinks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-t09-bundle-"));
    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const analyst = createScriptedStream([]);
    const server: WebServerInstance = await createWebServer({
      port: 0,
      host: "127.0.0.1",
      sessionsDir: path.join(tmpDir, "sessions"),
      model: analyst.model,
      streamFn: analyst.streamFn,
      staticDir: null,
    });
    cleanups.push(() => server.close());

    const srcBuf = makeWorkbookViaPython(
      path.join(tmpDir, "source_sales.xlsx"),
      `
import sys, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Orders"
ws.append(["OrderID", "Amount"])
ws.append(["ORD-1", 500])
ws.append(["ORD-2", 750])
wb.save(sys.argv[1])
`,
    );

    const createRes = await fetch(`${server.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Q1 Deliverable Pack",
        files: [{ filename: "source_sales.xlsx", contentBase64: srcBuf.toString("base64") }],
      }),
    });
    expect(createRes.status).toBe(201);
    const { sessionId } = (await createRes.json()) as { sessionId: string };
    const session = server.manager.getSession(sessionId)!;

    // Normalize table and run query so audit summary & recipe.json have real ledger evidence
    await session.runtime.supervisor.ensureStarted();
    const normParams = {
      workbook_id: "wb_01",
      sheet: "Orders",
      data_range: "A1:B3",
      table_name: "orders_clean",
      header_rows: [1],
    };
    const normEnv = await session.runtime.supervisor.call("normalize_region", normParams);
    expect(normEnv.status).toBe("ok");
    session.runtime.ledger.recordToolResult("normalize_region", normParams, normEnv, "tc-n1");

    const qParams = { sql: "SELECT COUNT(*) AS n, SUM(amount) AS total_amount FROM orders_clean" };
    const qEnv = await session.runtime.supervisor.call("query_canonical", qParams, {
      allowed_tables: ["orders_clean"],
    });
    expect(qEnv.status).toBe("ok");
    session.runtime.ledger.recordToolResult("query_canonical", qParams, qEnv, "tc-q1");

    session.runtime.ledger.recordCriticVerdict({
      status: "PASS",
      attempt: 1,
      findings: [],
    });

    // Place a verified Derived Workbook (CJK filename), a .diff.json sidecar with 4-bucket reconciliation,
    // an active offline Evidence Report HTML, and a malicious symlink outside deliverables/
    const deliverablesDir = path.join(session.sessionDir, "deliverables");
    fs.mkdirSync(deliverablesDir, { recursive: true });

    const derivedName = "季度汇总_Q1.xlsx";
    const derivedPath = path.join(deliverablesDir, derivedName);
    const derivedBuf = makeWorkbookViaPython(
      derivedPath,
      `
import sys, openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Summary"
ws["A1"] = "总金额"
ws["B1"] = "=SUM(500,750)"
wb.save(sys.argv[1])
`,
    );

    fs.writeFileSync(
      `${derivedPath}.diff.json`,
      JSON.stringify(
        {
          status: "ok",
          base_workbook_id: "wb_01",
          added_sheets: ["Summary"],
          modified_sheets: [],
          formula_cells_count: 1,
          summary: "Added Summary sheet with 1 live formula cell.",
          reconciliation_summary: {
            left_table: "orders_clean",
            right_table: "bank_clean",
            left_key: "orderid",
            right_key: "orderid",
            left_value: "amount",
            right_value: "settled",
            left_total: 1250,
            right_total: 1200,
            raw_difference: 50,
            matched_exact_count: 1,
            left_only: { count: 1, total_amount: 50, truncated: false, samples: [] },
            right_only: { count: 0, total_amount: 0, truncated: false, samples: [] },
            value_delta: { count: 0, net_delta: 0, abs_delta: 0, truncated: false, samples: [] },
            suspected_key_collision: { count: 0, net_delta: 0, abs_delta: 0, truncated: false, samples: [] },
            bridge: {
              left_total: 1250,
              right_total: 1200,
              raw_difference: 50,
              explained_difference: 50,
              residual: 0,
              closed: true,
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // Record v1 and v2 reports so v2 is active
    session.runtime.reportVersions.saveNewVersion({
      html: "<!doctype html><html><body><h1>Draft v1</h1></body></html>",
      prompt: "initial draft",
      gateVerdict: "PASS",
      title: "Q1 Report v1",
      queryIds: ["q_01"],
    });
    session.runtime.reportVersions.saveNewVersion({
      html: '<!doctype html><html><body><h1>Final Q1 Executive Report</h1><span data-query-ref="q_01" data-raw-value="1250">1,250</span></body></html>',
      prompt: "polish final",
      gateVerdict: "PASS",
      title: "Q1 Report v2",
      queryIds: ["q_01"],
    });

    // Malicious symlink pointing outside deliverables dir — MUST be skipped
    const secretFile = path.join(tmpDir, "host_secret.txt");
    fs.writeFileSync(secretFile, "TOP_SECRET_DO_NOT_BUNDLE", "utf8");
    fs.symlinkSync(secretFile, path.join(deliverablesDir, "evil_leak.xlsx"));

    const res = await fetch(`${server.baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/bundle.zip`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toContain(`sheetlens-bundle-${sessionId}.zip`);

    const zipBytes = Buffer.from(await res.arrayBuffer());
    expect(zipBytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);

    const zipPath = path.join(tmpDir, "downloaded.zip");
    fs.writeFileSync(zipPath, zipBytes);

    // Inspect ZIP integrity & contents with Python stdlib zipfile
    const inspectedRaw = execFileSync(
      findPythonExe(),
      [
        "-c",
        `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    bad = zf.testzip()
    names = zf.namelist()
    summary = zf.read("AUDIT_AND_RECONCILIATION_SUMMARY.md").decode("utf-8") if "AUDIT_AND_RECONCILIATION_SUMMARY.md" in names else ""
    recipe_raw = zf.read("recipe.json").decode("utf-8") if "recipe.json" in names else ""
    xlsx_len = len(zf.read("季度汇总_Q1.xlsx")) if "季度汇总_Q1.xlsx" in names else -1
    html_names = [n for n in names if n.endswith(".html")]
    html_text = zf.read(html_names[0]).decode("utf-8") if html_names else ""
    print(json.dumps({
        "bad": bad,
        "names": names,
        "summary": summary,
        "recipe_raw": recipe_raw,
        "xlsx_len": xlsx_len,
        "html_names": html_names,
        "html_text": html_text,
    }))
`,
        zipPath,
      ],
      { encoding: "utf8" },
    );
    const inspected = JSON.parse(inspectedRaw) as {
      bad: string | null;
      names: string[];
      summary: string;
      recipe_raw: string;
      xlsx_len: number;
      html_names: string[];
      html_text: string;
    };

    expect(inspected.bad).toBeNull();
    expect(inspected.names).toContain(derivedName);
    expect(inspected.xlsx_len).toBe(derivedBuf.length);
    expect(inspected.names).not.toContain("evil_leak.xlsx");
    expect(inspected.html_names).toHaveLength(1);
    expect(inspected.html_text).toContain("Final Q1 Executive Report");
    expect(inspected.summary).toContain("source_sales.xlsx");
    expect(inspected.summary).toContain("q_01");
    expect(inspected.summary).toContain("PASS");
    expect(inspected.summary).toContain("Added Summary sheet with 1 live formula cell.");
    expect(inspected.summary).toContain("Bridge Closed: Yes");
    expect(inspected.recipe_raw).toContain('"version": "1"');

    // Unknown session returns 404
    const missingRes = await fetch(`${server.baseUrl}/api/sessions/does-not-exist/bundle.zip`);
    expect(missingRes.status).toBe(404);
  });
});

describe("Ticket 09 — Lightweight @ Picker & 5 Playbook Scenario Chips", () => {
  const workbooks = [
    { workbook_id: "wb_01", filename: "q1_sales.xlsx", sheet_names: ["Sales", "Summary"] },
    { workbook_id: "wb_02", filename: "bank_ledger.csv", sheet_names: ["bank_ledger"] },
  ];

  it("builds and filters @workbook and @sheet tokens without manual A1 range syntax", () => {
    const all = buildAtMentionCandidates(workbooks, "");
    expect(all.map((c) => c.token)).toEqual([
      "@wb_01(q1_sales.xlsx)",
      "@wb_01:Sales",
      "@wb_01:Summary",
      "@wb_02(bank_ledger.csv)",
      "@wb_02:bank_ledger",
    ]);
    expect(all.every((c) => !c.token.includes("!"))).toBe(true);

    const filteredBySheet = buildAtMentionCandidates(workbooks, "sum");
    expect(filteredBySheet.map((c) => c.token)).toEqual(["@wb_01:Summary"]);

    const filteredByFile = buildAtMentionCandidates(workbooks, "bank");
    expect(filteredByFile.map((c) => c.token)).toEqual([
      "@wb_02(bank_ledger.csv)",
      "@wb_02:bank_ledger",
    ]);
  });

  it("detects active @ mentions at cursor and inserts selected tokens cleanly", () => {
    // Email address should NOT trigger @ picker
    expect(detectActiveAtMention("contact alice@corp.com please", 20)).toBeNull();

    const sample = "请对账 @wb_01 和 @sal";
    const active = detectActiveAtMention(sample, sample.length);
    expect(active).toEqual({ start: 13, end: 17, query: "sal" });

    const inserted = insertAtMentionToken(sample, sample.length, "@wb_01:Sales");
    expect(inserted.nextText).toBe("请对账 @wb_01 和 @wb_01:Sales ");
    expect(inserted.nextCursor).toBe(inserted.nextText.length);
  });

  it("exposes the 5 built-in Playbook scenario chips and scaffolds clear user intent", () => {
    expect(PLAYBOOK_SCENARIOS.map((s) => s.id)).toEqual([
      "dirty-table-audit",
      "multi-table-consolidate",
      "reconciliation-check",
      "excel-craft-builder",
      "executive-report-design",
    ]);
    expect(PLAYBOOK_SCENARIOS.map((s) => s.zhLabel)).toEqual([
      "体检脏表",
      "多表合并",
      "交叉对账",
      "生成成品表",
      "定制分析报告",
    ]);

    const scaffoldedZh = applyPlaybookScenarioScaffold("", "reconciliation-check", "zh");
    expect(scaffoldedZh).toContain("对账");

    const switchedScaffold = applyPlaybookScenarioScaffold(scaffoldedZh, "executive-report-design", "zh");
    expect(switchedScaffold).toContain("报告");
    expect(switchedScaffold).not.toBe(scaffoldedZh);

    // Custom user-typed text must be preserved untouched
    const preserved = applyPlaybookScenarioScaffold("请按华东大区核对Q1净毛利", "dirty-table-audit", "zh");
    expect(preserved).toBe("请按华东大区核对Q1净毛利");
  });
});

describe("Ticket 09 — Single-Container CJK-Font Dockerfile, Compose & Smoke Script", () => {
  const repoRoot = process.cwd();

  it("verifies Dockerfile invariants (Node 22, Python 3.12 uv, libreoffice-calc, fonts-noto-cjk, fc-cache, web:build, healthcheck, non-root)", () => {
    const dockerfilePath = path.join(repoRoot, "Dockerfile");
    expect(fs.existsSync(dockerfilePath)).toBe(true);
    const content = fs.readFileSync(dockerfilePath, "utf8");

    expect(content).toMatch(/FROM\s+node:22/i);
    expect(content).toMatch(/libreoffice-calc/);
    expect(content).toMatch(/--no-install-recommends/);
    expect(content).toMatch(/fonts-noto-cjk/);
    expect(content).toMatch(/fontconfig/);
    expect(content).toMatch(/fc-cache\s+-fv/);
    expect(content).toMatch(/soffice\s+--version/);
    expect(content).toMatch(/fc-list\s+:lang=zh/);
    expect(content).toMatch(/\buv\b/);
    expect(content).toMatch(/3\.12/);
    expect(content).toMatch(/web:build|npm\s+run\s+build/);
    expect(content).toMatch(/EXPOSE\s+3000/);
    expect(content).toMatch(/HEALTHCHECK[\s\S]*\/api\/health/);
    expect(content).toMatch(/HOME=\/tmp/);
    expect(content).toMatch(/^USER\s+(?!root\b)\S+/m);
  });

  it("verifies docker-compose.yml named volume and security/runtime env documentation", () => {
    const composePath = path.join(repoRoot, "docker-compose.yml");
    expect(fs.existsSync(composePath)).toBe(true);
    const content = fs.readFileSync(composePath, "utf8");

    expect(content).toMatch(/volumes:/);
    expect(content).toMatch(/\/data\/sessions/);
    expect(content).toContain("SHEETLENS_ACCESS_TOKEN");
    expect(content).toContain("SHEETLENS_MAX_UPLOAD_MB");
    expect(content).toContain("SHEETLENS_PLAYBOOKS_DIR");
    expect(content).toMatch(/SHEETLENS_ALLOW_PRIVATE_BASE_URL.*false/i);
  });

  it("verifies .dockerignore excludes heavy local directories and scratch files", () => {
    const ignorePath = path.join(repoRoot, ".dockerignore");
    expect(fs.existsSync(ignorePath)).toBe(true);
    const content = fs.readFileSync(ignorePath, "utf8");

    for (const pattern of ["node_modules", ".venv", "web/node_modules", ".git", ".scratch", "eval/results"]) {
      expect(content).toContain(pattern);
    }
  });

  it("verifies scripts/docker-smoke-cjk.sh is executable, valid bash, checks /api/health and Chinese .xlsx LibreOffice recalc", () => {
    const scriptPath = path.join(repoRoot, "scripts", "docker-smoke-cjk.sh");
    expect(fs.existsSync(scriptPath)).toBe(true);
    const stat = fs.statSync(scriptPath);
    expect((stat.mode & 0o111) !== 0).toBe(true);

    // Valid bash syntax
    execFileSync("bash", ["-n", scriptPath], { stdio: "pipe" });

    const content = fs.readFileSync(scriptPath, "utf8");
    expect(content).toContain("/api/health");
    expect(content).toContain("recalculated_verified");
    expect(content).toContain("soffice");
    expect(content).toMatch(/[\u4e00-\u9fa5]/); // Exercises Chinese spreadsheet text
  });
});
