import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeContext } from "@earendil-works/pi-ai";
import { createWebServer, type WebServerInstance } from "../../src/web/server.js";
import { createScriptedStream } from "./fixtures/test-helpers.js";
import {
  REPORT_IFRAME_SANDBOX,
  parseVerifiedReportMessage,
  sanitizeHtmlForPrint,
} from "../../web/src/lib/report-security.js";
import {
  SsrfBlockedError,
  createSsrfSafeDispatcher,
  createSsrfSafeFetch,
  isBlockedIp,
  isPrivateBaseUrlAllowed,
  ssrfSafeFetch,
  validateAndResolveSafeUrl,
} from "../../src/runtime/ssrf-guard.js";
import {
  redactSecrets,
  resolveByokModelAndStream,
  resolveByokSessionModels,
  testProviderConnection,
} from "../../src/runtime/provider-resolver.js";

function startTestHttpServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number; url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const port = (server.address() as AddressInfo).port;
      resolve({
        server,
        port,
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

describe("Slice 1: Hardened SSRF Defense (src/runtime/ssrf-guard.ts)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("blocks all restricted IPv4, IPv6, and IPv6-mapped IPv4 addresses while allowing public IPs", () => {
    const blocked = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.100.100.200", // Alibaba Cloud metadata
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254", // AWS/GCP/Azure metadata
      "172.16.0.1",
      "172.31.255.254",
      "192.168.0.1",
      "192.168.1.42",
      "::",
      "::1",
      "0:0:0:0:0:0:0:1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "fe80::1%en0",
      "febf::abcd",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:7f00:0001",
      "::ffff:100.100.100.200",
      "::ffff:6464:64c8",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "::ffff:192.168.1.1",
    ];

    for (const ip of blocked) {
      expect(isBlockedIp(ip), `expected ${ip} to be blocked`).toBe(true);
    }

    const allowed = [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "100.63.255.255",
      "100.128.0.1",
      "172.15.255.255",
      "172.32.0.1",
      "192.167.1.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "::ffff:8.8.8.8",
      "::ffff:0808:0808",
    ];

    for (const ip of allowed) {
      expect(isBlockedIp(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it("enforces http/https schemes only and validates DNS resolutions (including mixed A/AAAA) unless SHEETLENS_ALLOW_PRIVATE_BASE_URL=true", async () => {
    expect(isPrivateBaseUrlAllowed({})).toBe(false);
    expect(isPrivateBaseUrlAllowed({ SHEETLENS_ALLOW_PRIVATE_BASE_URL: "false" })).toBe(false);
    expect(isPrivateBaseUrlAllowed({ SHEETLENS_ALLOW_PRIVATE_BASE_URL: "true" })).toBe(true);

    await expect(validateAndResolveSafeUrl("file:///etc/passwd")).rejects.toMatchObject({
      name: "SsrfBlockedError",
      code: "SSRF_SCHEME_BLOCKED",
    });
    await expect(validateAndResolveSafeUrl("ftp://api.openai.com/v1")).rejects.toMatchObject({
      code: "SSRF_SCHEME_BLOCKED",
    });
    await expect(validateAndResolveSafeUrl("http://127.0.0.1:8080/v1")).rejects.toMatchObject({
      code: "SSRF_IP_BLOCKED",
    });
    await expect(validateAndResolveSafeUrl("http://[::ffff:127.0.0.1]:8080/v1")).rejects.toMatchObject({
      code: "SSRF_IP_BLOCKED",
    });
    await expect(validateAndResolveSafeUrl("http://100.100.100.200/latest/meta-data")).rejects.toMatchObject({
      code: "SSRF_IP_BLOCKED",
    });

    // Mixed DNS record where one address is public and another is private MUST be blocked
    await expect(
      validateAndResolveSafeUrl("https://evil-dual.example.com/v1", {
        lookupFn: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "::ffff:127.0.0.1", family: 6 },
        ],
      }),
    ).rejects.toMatchObject({ code: "SSRF_IP_BLOCKED" });

    // Clean public resolution succeeds
    const ok = await validateAndResolveSafeUrl("https://api.example.com/v1", {
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect(ok.url.hostname).toBe("api.example.com");
    expect(ok.addresses[0].address).toBe("93.184.216.34");

    // Explicit opt-in override allows private IP
    const optedIn = await validateAndResolveSafeUrl("http://127.0.0.1:11434/v1", {
      allowPrivateBaseUrl: true,
    });
    expect(optedIn.url.hostname).toBe("127.0.0.1");
  });

  it("blocks private targets, DNS rebinding at connect-time, and HTTP 302 redirects to 127.0.0.1 at the transport layer", async () => {
    let secretHits = 0;
    const secretSrv = await startTestHttpServer((_req, res) => {
      secretHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("SECRET_METADATA");
    });
    cleanups.push(secretSrv.close);

    // 1. Direct private IP literal is blocked without touching the server
    await expect(ssrfSafeFetch(`${secretSrv.url}/secret`)).rejects.toBeInstanceOf(SsrfBlockedError);
    expect(secretHits).toBe(0);

    // 2. Hostname resolving to 127.0.0.1 at connect-time lookup is blocked before socket bind
    const { dispatcher, close } = createSsrfSafeDispatcher({
      lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    cleanups.push(close);

    const safeFetchWithLookup = createSsrfSafeFetch({
      dispatcher,
      lookupFn: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    await expect(safeFetchWithLookup(`http://rebind.example.test:${secretSrv.port}/secret`)).rejects.toMatchObject({
      code: "SSRF_IP_BLOCKED",
    });
    expect(secretHits).toBe(0);

    // 3. HTTP 302 redirect to 127.0.0.1 is blocked via redirect: "error" even when caller passes redirect: "follow"
    const redirectSrv = await startTestHttpServer((_req, res) => {
      res.writeHead(302, { Location: `${secretSrv.url}/secret` });
      res.end();
    });
    cleanups.push(redirectSrv.close);

    const allowedFetch = createSsrfSafeFetch({ allowPrivateBaseUrl: true });
    await expect(
      allowedFetch(`${redirectSrv.url}/hop`, { redirect: "follow" }),
    ).rejects.toMatchObject({
      code: "SSRF_REDIRECT_BLOCKED",
    });
    expect(secretHits).toBe(0);

    // 4. Direct localhost request succeeds when SHEETLENS_ALLOW_PRIVATE_BASE_URL=true (no redirect)
    const okRes = await allowedFetch(`${secretSrv.url}/ok`);
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe("SECRET_METADATA");
    expect(secretHits).toBe(1);
  });
});

describe("Slice 2: Decoupled BYOK Provider Resolver (src/runtime/provider-resolver.ts)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("constructs valid pi-ai Model objects for arbitrary custom modelIds across all 6 providers without touching process.env", () => {
    const envBefore = { ...process.env };
    const secretKey = "sk-test-never-leak-99887766";

    const openai = resolveByokModelAndStream({
      provider: "openai",
      modelId: "gpt-5.4-enterprise-preview",
      apiKey: secretKey,
    });
    expect(openai.model.id).toBe("gpt-5.4-enterprise-preview");
    expect(openai.model.baseUrl).toBe("https://api.openai.com/v1");
    expect(openai.model.reasoning).toBe(true);

    const anthropic = resolveByokModelAndStream({
      provider: "anthropic",
      modelId: "claude-sonnet-4-5-20250929",
      apiKey: secretKey,
    });
    expect(anthropic.model.api).toBe("anthropic-messages");
    expect(anthropic.model.baseUrl).toBe("https://api.anthropic.com");
    expect(anthropic.model.reasoning).toBe(true);
    expect(anthropic.model.thinkingLevelMap).toBeDefined();

    const deepseek = resolveByokModelAndStream({
      provider: "deepseek",
      modelId: "deepseek-reasoner",
      apiKey: secretKey,
    });
    expect(deepseek.model.api).toBe("openai-completions");
    expect(deepseek.model.reasoning).toBe(true);
    expect(deepseek.model.compat).toMatchObject({
      supportsStore: false,
      maxTokensField: "max_tokens",
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "deepseek",
    });

    const google = resolveByokModelAndStream({
      provider: "google",
      modelId: "gemini-2.5-pro-custom-exp",
      apiKey: secretKey,
    });
    expect(google.model.api).toBe("google-generative-ai");
    expect(google.model.reasoning).toBe(true);

    const openrouter = resolveByokModelAndStream({
      provider: "openrouter",
      modelId: "anthropic/claude-custom-v9",
      apiKey: secretKey,
    });
    expect(openrouter.model.api).toBe("openai-completions");
    expect(openrouter.model.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(openrouter.model.compat).toMatchObject({ thinkingFormat: "openrouter" });

    const bailian = resolveByokModelAndStream({
      provider: "custom",
      modelId: "qwen-max-latest-2026",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      apiKey: secretKey,
    });
    expect(bailian.model.api).toBe("openai-completions");
    expect(bailian.model.baseUrl).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1");
    expect(bailian.model.id).toBe("qwen-max-latest-2026");

    // Optional dedicated Report Designer model override
    const sessionModels = resolveByokSessionModels({
      provider: "deepseek",
      modelId: "deepseek-chat",
      apiKey: secretKey,
      reportModel: {
        provider: "anthropic",
        modelId: "claude-opus-4-2026",
        apiKey: "sk-ant-report-override-1122",
      },
    });
    expect(sessionModels.primary.model.id).toBe("deepseek-chat");
    expect(sessionModels.report.model.id).toBe("claude-opus-4-2026");
    expect(sessionModels.report.model.api).toBe("anthropic-messages");

    // process.env must remain 100% untouched
    expect(process.env).toEqual(envBefore);
    expect(redactSecrets(`Auth failed for ${secretKey} at endpoint`, [secretKey])).not.toContain(secretKey);
  });

  it("enforces SSRF defense on both testProviderConnection and pi-ai live completions, and streams with per-request apiKey when allowed", async () => {
    let hits = 0;
    let receivedAuth = "";
    const mockLlm = await startTestHttpServer((req, res) => {
      hits += 1;
      receivedAuth = String(req.headers.authorization ?? "");
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "custom-model-x" }] }));
        return;
      }
      if (req.url?.endsWith("/chat/completions")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk1 = {
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "custom-model-x",
          choices: [{ index: 0, delta: { role: "assistant", content: "Hello BYOK" }, finish_reason: null }],
        };
        const chunk2 = {
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "custom-model-x",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    cleanups.push(mockLlm.close);

    const apiKey = "sk-live-secret-key-xyz987";

    // 1. SSRF blocks testProviderConnection to private baseUrl by default
    const blockedTest = await testProviderConnection({
      provider: "custom",
      modelId: "custom-model-x",
      baseUrl: `${mockLlm.url}/v1`,
      apiKey,
    });
    expect(blockedTest.ok).toBe(false);
    expect(blockedTest.errorCode).toBe("SSRF_IP_BLOCKED");
    expect(JSON.stringify(blockedTest)).not.toContain(apiKey);
    expect(hits).toBe(0);

    // 2. SSRF blocks pi-ai live completion streamFn to private baseUrl by default
    const blockedResolved = resolveByokModelAndStream({
      provider: "custom",
      modelId: "custom-model-x",
      baseUrl: `${mockLlm.url}/v1`,
      apiKey,
    });
    const blockedStream = await blockedResolved.streamFn(
      blockedResolved.model,
      normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: Date.now() }] }),
      {},
    );
    const blockedFinal = await blockedStream.result();
    expect(blockedFinal.stopReason).toBe("error");
    expect(blockedFinal.errorMessage).toMatch(/restricted IP|SSRF/i);
    expect(blockedFinal.errorMessage ?? "").not.toContain(apiKey);
    expect(hits).toBe(0);

    // 3. With explicit allowPrivateBaseUrl: true, testProviderConnection and live pi-ai streaming succeed without touching process.env
    const envBefore = { ...process.env };
    const okTest = await testProviderConnection(
      {
        provider: "custom",
        modelId: "custom-model-x",
        baseUrl: `${mockLlm.url}/v1`,
        apiKey,
      },
      { ssrfOptions: { allowPrivateBaseUrl: true } },
    );
    expect(okTest.ok).toBe(true);
    expect(receivedAuth).toBe(`Bearer ${apiKey}`);
    expect(JSON.stringify(okTest)).not.toContain(apiKey);

    const allowedResolved = resolveByokModelAndStream(
      {
        provider: "custom",
        modelId: "custom-model-x",
        baseUrl: `${mockLlm.url}/v1`,
        apiKey,
      },
      { ssrfOptions: { allowPrivateBaseUrl: true } },
    );
    const liveStream = await allowedResolved.streamFn(
      allowedResolved.model,
      normalizeContext({ messages: [{ role: "user", content: "say hi", timestamp: Date.now() }] }),
      {},
    );
    const liveFinal = await liveStream.result();
    expect(liveFinal.stopReason).toBe("stop");
    const text = liveFinal.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("");
    expect(text).toContain("Hello BYOK");
    expect(process.env).toEqual(envBefore);
  });
});

function createUncachedFormulaXlsx(destPath: string): void {
  const pyCode = [
    "import openpyxl, sys",
    "wb = openpyxl.Workbook()",
    "ws = wb.active",
    "ws.title = 'Derived'",
    "ws['A1'] = 'Item'",
    "ws['B1'] = 'Amount'",
    "ws['A2'] = 'Alpha'",
    "ws['B2'] = 100",
    "ws['A3'] = 'Total'",
    "ws['B3'] = '=SUM(B2:B2)'",
    "wb.save(sys.argv[1])",
  ].join("\n");
  execFileSync(path.resolve(".venv/bin/python"), ["-c", pyCode, destPath], { stdio: "pipe" });
}

describe("Slice 3: Upgraded App-Server M2 Core Routes, Access Token, Upload Limits, Promote Guard & BYOK Chat", () => {
  const servers: WebServerInstance[] = [];
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("enforces SHEETLENS_ACCESS_TOKEN on /api/* except /api/health and reports LibreOffice/CJK/Playwright tiers on /api/health", async () => {
    const analyst = createScriptedStream([]);
    const srv = await createWebServer({
      port: 0,
      model: analyst.model,
      streamFn: analyst.streamFn,
      accessToken: "secret-team-token-42",
    });
    servers.push(srv);

    // /api/health MUST remain accessible without token
    const healthRes = await fetch(`${srv.baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, any>;
    expect(health.status).toBe("ok");
    expect(health.authRequired).toBe(true);
    expect(typeof health.libreoffice.available).toBe("boolean");
    expect(["recalculated_verified", "static_only_uncached"]).toContain(health.libreoffice.tier);
    expect(typeof health.cjkFonts.available).toBe("boolean");
    expect(typeof health.playwright.available).toBe("boolean");
    expect(health.tiers).toBeDefined();

    // /api/sessions blocked without token or with wrong token
    const noAuth = await fetch(`${srv.baseUrl}/api/sessions`);
    expect(noAuth.status).toBe(401);
    const badAuth = await fetch(`${srv.baseUrl}/api/sessions`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(badAuth.status).toBe(401);

    // Allowed via Authorization: Bearer <token>
    const bearerOk = await fetch(`${srv.baseUrl}/api/sessions`, {
      headers: { Authorization: "Bearer secret-team-token-42" },
    });
    expect(bearerOk.status).toBe(200);

    // Allowed via X-SheetLens-Token header
    const headerOk = await fetch(`${srv.baseUrl}/api/sessions`, {
      headers: { "X-SheetLens-Token": "secret-team-token-42" },
    });
    expect(headerOk.status).toBe(200);
  });

  it("protects POST /api/providers/test against SSRF (including 100.100.100.200, ::ffff:127.0.0.1, 302 redirect) and allows explicit opt-in with zero key leakage", async () => {
    let probeHits = 0;
    const mockProvider = await startTestHttpServer((req, res) => {
      probeHits += 1;
      if (req.url === "/redirect/models") {
        res.writeHead(302, { Location: `${mockProvider.url}/secret` });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen-max-custom" }] }));
    });
    cleanups.push(mockProvider.close);

    const analyst = createScriptedStream([]);
    const strictSrv = await createWebServer({
      port: 0,
      model: analyst.model,
      streamFn: analyst.streamFn,
      allowPrivateBaseUrl: false,
    });
    servers.push(strictSrv);

    const clientKey = "sk-client-never-leak-778899";

    for (const blockedUrl of [
      `${mockProvider.url}/v1`,
      "http://[::ffff:127.0.0.1]:9999/v1",
      "http://100.100.100.200/latest/meta-data",
      "http://169.254.169.254/latest/meta-data",
      "file:///etc/passwd",
    ]) {
      const r = await fetch(`${strictSrv.baseUrl}/api/providers/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: "custom",
          modelId: "qwen-max-custom",
          baseUrl: blockedUrl,
          apiKey: clientKey,
        }),
      });
      expect(r.status, `expected 403 for ${blockedUrl}`).toBe(403);
      const txt = await r.text();
      expect(txt).not.toContain(clientKey);
    }
    expect(probeHits).toBe(0);

    // Explicit opt-in allows localhost, but STILL blocks 302 redirect
    const optInSrv = await createWebServer({
      port: 0,
      model: analyst.model,
      streamFn: analyst.streamFn,
      allowPrivateBaseUrl: true,
    });
    servers.push(optInSrv);

    const redirectRes = await fetch(`${optInSrv.baseUrl}/api/providers/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "custom",
        modelId: "qwen-max-custom",
        baseUrl: `${mockProvider.url}/redirect`,
        apiKey: clientKey,
      }),
    });
    expect(redirectRes.status).toBe(403);
    const redirectBody = (await redirectRes.json()) as { errorCode: string };
    expect(redirectBody.errorCode).toBe("SSRF_REDIRECT_BLOCKED");

    const okRes = await fetch(`${optInSrv.baseUrl}/api/providers/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "custom",
        modelId: "qwen-max-custom",
        baseUrl: `${mockProvider.url}/v1`,
        apiKey: clientKey,
      }),
    });
    expect(okRes.status).toBe(200);
    const okText = await okRes.text();
    expect(okText).not.toContain(clientKey);
    expect(JSON.parse(okText)).toMatchObject({ ok: true, modelId: "qwen-max-custom" });
  });

  it("supports empty session creation, multi-file upload with size limit + rate guard, promote static_only_uncached guard, artifacts route, BYOK SSE chat with zero disk/env leakage, TTL cleanup, and static web/dist serving", async () => {
    const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-m2-web-"));
    tempDirs.push(sessionsDir);
    const fakeDistDir = fs.mkdtempSync(path.join(os.tmpdir(), "sheetlens-fake-dist-"));
    tempDirs.push(fakeDistDir);
    fs.mkdirSync(path.join(fakeDistDir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(fakeDistDir, "index.html"), "<!doctype html><div id='root'>SheetLens React Shell</div>");
    fs.writeFileSync(path.join(fakeDistDir, "assets", "app.js"), "console.log('sheetlens-v2');");

    const mockLlm = await startTestHttpServer((req, res) => {
      if (req.url?.endsWith("/chat/completions")) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk1 = {
          id: "cmpl-m2",
          object: "chat.completion.chunk",
          created: 1700000001,
          model: "custom-analyst-v2",
          choices: [{ index: 0, delta: { role: "assistant", content: "BYOK SSE stream verified." }, finish_reason: null }],
        };
        const chunk2 = {
          id: "cmpl-m2",
          object: "chat.completion.chunk",
          created: 1700000001,
          model: "custom-analyst-v2",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    cleanups.push(mockLlm.close);

    const analyst = createScriptedStream([]);
    const srv = await createWebServer({
      port: 0,
      sessionsDir,
      model: analyst.model,
      streamFn: analyst.streamFn,
      staticDir: fakeDistDir,
      maxUploadBytes: 256 * 1024, // 256 KB cap for fast deterministic test
      allowPrivateBaseUrl: true,
    });
    servers.push(srv);

    // 1. Static web/dist/ serving
    const rootRes = await fetch(`${srv.baseUrl}/`);
    expect(rootRes.status).toBe(200);
    expect(await rootRes.text()).toContain("SheetLens React Shell");
    const assetRes = await fetch(`${srv.baseUrl}/assets/app.js`);
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toContain("sheetlens-v2");

    // 2. Empty session creation
    const emptyCreate = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Q4 Multi-Workbook Audit" }),
    });
    expect(emptyCreate.status).toBe(201);
    const { sessionId } = (await emptyCreate.json()) as { sessionId: string; status: string };
    expect(sessionId).toBeTruthy();

    // 3. Upload size limit enforcement (>256 KB rejected with 413)
    const oversized = Buffer.alloc(300 * 1024, 0x41);
    const tooBigRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/workbooks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        filename: "huge.csv",
        contentBase64: oversized.toString("base64"),
      }),
    });
    expect(tooBigRes.status).toBe(413);

    // 4. Multi-file upload via POST /api/sessions/:id/workbooks
    const csv1 = Buffer.from("dept,rev\nEast,100\nSouth,200\n", "utf8");
    const csv2 = Buffer.from("dept,budget\nEast,95\nSouth,210\n", "utf8");
    const uploadRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/workbooks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        files: [
          { filename: "actuals.csv", contentBase64: csv1.toString("base64") },
          { filename: "budget.csv", contentBase64: csv2.toString("base64") },
        ],
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as { workbooks: Array<{ workbook_id: string; filename: string }> };
    expect(uploaded.workbooks.map((w) => w.workbook_id)).toEqual(["wb_01", "wb_02"]);

    // 5. Promote Derived Workbook guard for static_only_uncached + artifacts/* serving
    const sessionDir = path.join(sessionsDir, sessionId);
    const deliverablesDir = path.join(sessionDir, "deliverables");
    fs.mkdirSync(deliverablesDir, { recursive: true });
    const derivedPath = path.join(deliverablesDir, "derived_summary.xlsx");
    createUncachedFormulaXlsx(derivedPath);

    // GET /api/sessions/:id/artifacts/* serves the deliverable safely
    const artifactRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/artifacts/derived_summary.xlsx`);
    expect(artifactRes.status).toBe(200);
    const artifactBuf = Buffer.from(await artifactRes.arrayBuffer());
    expect(artifactBuf.subarray(0, 2).toString("utf8")).toBe("PK");

    // Promote without allow_uncached_formulas is blocked (409 soft_blocked)
    const blockedPromote = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/workbooks/promote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ artifact_path: "derived_summary.xlsx" }),
    });
    expect(blockedPromote.status).toBe(409);
    const blockedPromoteBody = (await blockedPromote.json()) as { status: string; recalc_status: string };
    expect(blockedPromoteBody.status).toBe("soft_blocked");
    expect(blockedPromoteBody.recalc_status).toBe("static_only_uncached");

    // Promote with explicit allow_uncached_formulas: true succeeds -> wb_03
    const okPromote = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/workbooks/promote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        artifact_path: "derived_summary.xlsx",
        allow_uncached_formulas: true,
      }),
    });
    expect(okPromote.status).toBe(201);
    const promotedBody = (await okPromote.json()) as { promoted: boolean; workbook: { workbook_id: string } };
    expect(promotedBody.promoted).toBe(true);
    expect(promotedBody.workbook.workbook_id).toBe("wb_03");

    // 6. POST /api/sessions/:id/chat with per-request BYOK SSE streaming & zero key leakage to env or disk
    const envBefore = { ...process.env };
    const chatApiKey = "sk-chat-secret-do-not-persist-554433";
    const chatRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({
        prompt: "Summarize uploaded CSVs",
        provider: "custom",
        modelId: "custom-analyst-v2",
        baseUrl: `${mockLlm.url}/v1`,
        apiKey: chatApiKey,
        reasoningEffort: "off",
        verifyPolicy: "smart",
        reportModel: {
          provider: "anthropic",
          modelId: "claude-sonnet-4-5-20250929",
          apiKey: "sk-ant-report-secret-111",
        },
      }),
    });
    expect(chatRes.status).toBe(200);
    expect(chatRes.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await chatRes.text();
    expect(sseText).toContain("BYOK SSE stream verified.");
    expect(sseText).not.toContain(chatApiKey);
    expect(process.env).toEqual(envBefore);

    // Verify NO file under sessionDir contains either client API key
    for (const file of ["meta.json", "ledger.json", "rollout.jsonl"]) {
      const p = path.join(sessionDir, file);
      if (fs.existsSync(p)) {
        const content = fs.readFileSync(p, "utf8");
        expect(content, `${file} must never contain client apiKey`).not.toContain(chatApiKey);
        expect(content, `${file} must never contain report apiKey`).not.toContain("sk-ant-report-secret-111");
      }
    }

    // 7. TTL cleanup removes expired idle session
    const cleaned = await srv.manager.cleanupExpiredSessions(Date.now() + 24 * 60 * 60 * 1000);
    expect(cleaned).toContain(sessionId);
  });

  it("enforces rate limiting (429), BYOK chat SSRF blocking (403), and artifacts path-traversal rejection (403)", async () => {
    const analyst = createScriptedStream([]);
    const srv = await createWebServer({
      port: 0,
      model: analyst.model,
      streamFn: analyst.streamFn,
      allowPrivateBaseUrl: false,
      rateLimitPerMinute: 3,
    });
    servers.push(srv);

    const created = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Security Check" }),
    });
    expect(created.status).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };

    // BYOK chat to private metadata IP is blocked with 403 before starting any turn
    const ssrfChat = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Test SSRF",
        provider: "custom",
        modelId: "x",
        baseUrl: "http://100.100.100.200/v1",
        apiKey: "sk-must-not-leak-ssrf-chat",
      }),
    });
    expect(ssrfChat.status).toBe(403);
    const ssrfText = await ssrfChat.text();
    expect(ssrfText).not.toContain("sk-must-not-leak-ssrf-chat");
    expect(JSON.parse(ssrfText).code).toBe("SSRF_IP_BLOCKED");

    // Artifacts path traversal rejected with 403
    const travRes = await fetch(`${srv.baseUrl}/api/sessions/${sessionId}/artifacts/..%2F..%2Fpackage.json`);
    expect(travRes.status).toBe(403);

    // Rate limit trips on 4th POST within 1 minute (limit=3; 2 POSTs used above + 1 more = 3, 4th -> 429)
    const thirdPost = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Third" }),
    });
    expect(thirdPost.status).toBe(201);

    const fourthPost = await fetch(`${srv.baseUrl}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Rate Limited" }),
    });
    expect(fourthPost.status).toBe(429);
  });
});

describe("Slice 4: Strict Report Iframe Sandbox, postMessage Whitelist & Script-Free Print Helper", () => {
  it("enforces sandbox='allow-scripts' (never allow-same-origin) and strict event.source + event.origin==='null' + whitelist validation", () => {
    expect(REPORT_IFRAME_SANDBOX).toBe("allow-scripts");
    expect(REPORT_IFRAME_SANDBOX).not.toContain("allow-same-origin");

    const fakeIframeWindow = { tag: "report-iframe" } as unknown as MessageEventSource;
    const otherWindow = { tag: "other-window" } as unknown as MessageEventSource;

    // Valid jump_query from exact iframe with opaque origin "null"
    expect(
      parseVerifiedReportMessage(
        { source: fakeIframeWindow, origin: "null", data: { type: "sheetlens:jump_query", queryId: "q_01" } },
        fakeIframeWindow,
      ),
    ).toEqual({ type: "sheetlens:jump_query", queryId: "q_01" });

    // Valid export_chart_png with PNG data URL
    expect(
      parseVerifiedReportMessage(
        {
          source: fakeIframeWindow,
          origin: "null",
          data: {
            type: "sheetlens:export_chart_png",
            dataUrl: "data:image/png;base64,iVBORw0KGgo=",
            filename: "revenue_chart.png",
          },
        },
        fakeIframeWindow,
      ),
    ).toEqual({
      type: "sheetlens:export_chart_png",
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      filename: "revenue_chart.png",
    });

    // Rejects wrong source
    expect(
      parseVerifiedReportMessage(
        { source: otherWindow, origin: "null", data: { type: "sheetlens:jump_query", queryId: "q_01" } },
        fakeIframeWindow,
      ),
    ).toBeNull();

    // Rejects non-"null" origin (e.g. parent origin or attacker origin)
    expect(
      parseVerifiedReportMessage(
        { source: fakeIframeWindow, origin: "http://127.0.0.1:3456", data: { type: "sheetlens:jump_query", queryId: "q_01" } },
        fakeIframeWindow,
      ),
    ).toBeNull();

    // Rejects malformed queryId
    expect(
      parseVerifiedReportMessage(
        { source: fakeIframeWindow, origin: "null", data: { type: "sheetlens:jump_query", queryId: "q_1; alert(1)" } },
        fakeIframeWindow,
      ),
    ).toBeNull();

    // Rejects non-PNG dataUrl (XSS vector)
    expect(
      parseVerifiedReportMessage(
        {
          source: fakeIframeWindow,
          origin: "null",
          data: { type: "sheetlens:export_chart_png", dataUrl: "data:text/html;base64,PHNjcmlwdD4=" },
        },
        fakeIframeWindow,
      ),
    ).toBeNull();

    // Rejects non-whitelisted message types
    expect(
      parseVerifiedReportMessage(
        { source: fakeIframeWindow, origin: "null", data: { type: "sheetlens:steal_key" } },
        fakeIframeWindow,
      ),
    ).toBeNull();
  });

  it("strips all <script> tags, on* handlers, dangerous embeds, and javascript: URLs in sanitizeHtmlForPrint while keeping SVG/tables/text", () => {
    const dirtyHtml = `<!doctype html>
<html>
<head><style>.kpi{font-weight:700}</style><script>localStorage.getItem("sheetlens_byok_key");</script></head>
<body onload="alert('xss')">
  <h1 onclick="fetch('https://evil.test')">2025 Q3 营收核查报告</h1>
  <div class="kpi" onerror='steal()' onmouseover=evil()>7,300 万元</div>
  <a href="javascript:alert(1)">bad link</a>
  <svg viewBox="0 0 100 50"><rect width="80" height="40" onclick="hack()" /></svg>
  <iframe src="https://evil.test"></iframe>
  <SCRIPT type="text/javascript">
    window.parent.postMessage({ type: "evil" }, "*");
  </SCRIPT>
</body>
</html>`;

    const clean = sanitizeHtmlForPrint(dirtyHtml);
    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toMatch(/\bon[a-z]+\s*=/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/<iframe/i);
    expect(clean).not.toContain("localStorage");
    expect(clean).toContain("2025 Q3 营收核查报告");
    expect(clean).toContain("7,300 万元");
    expect(clean).toContain('<svg viewBox="0 0 100 50">');
    expect(clean).toContain("<style>.kpi{font-weight:700}</style>");
  });

  it("verifies ReportPreviewPane uses strict REPORT_IFRAME_SANDBOX without allow-same-origin and built web/dist is served cleanly", async () => {
    const paneSource = fs.readFileSync(
      path.resolve("web/src/components/ReportPreviewPane.tsx"),
      "utf8",
    );
    expect(paneSource).toContain("sandbox={REPORT_IFRAME_SANDBOX}");
    expect(paneSource).not.toContain("allow-same-origin");
    expect(paneSource).toContain("parseVerifiedReportMessage");
    expect(paneSource).toContain("printReportHtmlSafely");

    const realDist = path.resolve("web/dist");
    if (fs.existsSync(path.join(realDist, "index.html"))) {
      const analyst = createScriptedStream([]);
      const srv = await createWebServer({
        port: 0,
        model: analyst.model,
        streamFn: analyst.streamFn,
        staticDir: realDist,
      });
      try {
        const res = await fetch(`${srv.baseUrl}/`);
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain("SheetLens v2");
        expect(html).not.toContain("http://");
        expect(html).not.toContain("https://");
      } finally {
        await srv.close();
      }
    }
  });

  it("isolates public BYOK sessions per anonymous X-SheetLens-Client-Id and blocks cross-client access with 403", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sl-client-iso-"));
    const analyst = createScriptedStream([]);
    const srv = await createWebServer({
      port: 0,
      sessionsDir: path.join(tmpDir, "sessions"),
      model: analyst.model,
      streamFn: analyst.streamFn,
      staticDir: null,
    });
    try {
      const clientA = "slc_visitor_alpha_12345";
      const clientB = "slc_visitor_beta_67890";

      const resA = await fetch(`${srv.baseUrl}/api/sessions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SheetLens-Client-Id": clientA,
        },
        body: JSON.stringify({ title: "Client A Secret Payroll" }),
      });
      expect(resA.status).toBe(201);
      const { sessionId: sidA } = (await resA.json()) as { sessionId: string };

      const resB = await fetch(`${srv.baseUrl}/api/sessions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SheetLens-Client-Id": clientB,
        },
        body: JSON.stringify({ title: "Client B Sales Ledger" }),
      });
      expect(resB.status).toBe(201);
      const { sessionId: sidB } = (await resB.json()) as { sessionId: string };

      // Each visitor ONLY sees their own sessions
      const listA = (await (
        await fetch(`${srv.baseUrl}/api/sessions`, { headers: { "X-SheetLens-Client-Id": clientA } })
      ).json()) as { sessions: Array<{ sessionId: string }> };
      expect(listA.sessions.map((s) => s.sessionId)).toEqual([sidA]);

      const listB = (await (
        await fetch(`${srv.baseUrl}/api/sessions`, { headers: { "X-SheetLens-Client-Id": clientB } })
      ).json()) as { sessions: Array<{ sessionId: string }> };
      expect(listB.sessions.map((s) => s.sessionId)).toEqual([sidB]);

      // Cross-client direct access is blocked with 403
      const hijackRes = await fetch(`${srv.baseUrl}/api/sessions/${sidA}`, {
        headers: { "X-SheetLens-Client-Id": clientB },
      });
      expect(hijackRes.status).toBe(403);

      // Owner access via header OR ?client_id= query param succeeds
      const ownHeaderRes = await fetch(`${srv.baseUrl}/api/sessions/${sidA}`, {
        headers: { "X-SheetLens-Client-Id": clientA },
      });
      expect(ownHeaderRes.status).toBe(200);

      const ownQueryRes = await fetch(
        `${srv.baseUrl}/api/sessions/${sidA}?client_id=${encodeURIComponent(clientA)}`,
      );
      expect(ownQueryRes.status).toBe(200);
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
