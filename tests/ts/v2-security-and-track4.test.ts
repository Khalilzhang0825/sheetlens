import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadTrack4Manifest } from "../../src/eval/track4-scorer.js";
import { runTrack4OfflineComparison } from "../../src/eval/track4-runner.js";
import {
  isBlockedIp,
  SsrfBlockedError,
  ssrfSafeFetch,
  validateAndResolveSafeUrl,
} from "../../src/runtime/ssrf-guard.js";
import {
  parseVerifiedReportMessage,
  REPORT_IFRAME_SANDBOX,
  sanitizeHtmlForPrint,
} from "../../web/src/lib/report-security.js";

describe("Ticket 10: Track 4 Multi-Workbook & Write-Transform Eval + Security Regression Suite", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("enforces hardened SSRF blocking (302 redirects, ::ffff:127.0.0.1, 100.100.100.200, 169.254.169.254) and strict sandbox/postMessage/Print-PDF XSS invariants", async () => {
    // 1. Direct private / metadata / IPv6-mapped IPv4 checks
    expect(isBlockedIp("127.0.0.1")).toBe(true);
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIp("100.100.100.200")).toBe(true); // Alibaba Cloud metadata
    expect(isBlockedIp("169.254.169.254")).toBe(true); // AWS/GCP metadata
    expect(isBlockedIp("fc00::1")).toBe(true);
    expect(isBlockedIp("fe80::1")).toBe(true);
    expect(isBlockedIp("8.8.8.8")).toBe(false);

    for (const url of [
      "http://127.0.0.1:8080/v1",
      "http://[::ffff:127.0.0.1]/v1",
      "http://100.100.100.200/latest/meta-data/",
      "http://169.254.169.254/latest/meta-data/",
      "file:///etc/passwd",
    ]) {
      await expect(
        validateAndResolveSafeUrl(url, { env: { SHEETLENS_ALLOW_PRIVATE_BASE_URL: "false" } }),
      ).rejects.toThrow(SsrfBlockedError);
    }

    // 2. HTTP 302 redirect to loopback/private IP is blocked even when private host opt-in is enabled
    const redirectServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: "http://127.0.0.1:1/secret" });
      res.end();
    });
    servers.push(redirectServer);
    await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", resolve));
    const addr = redirectServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    await expect(
      ssrfSafeFetch(`http://127.0.0.1:${port}/start`, undefined, {
        env: { SHEETLENS_ALLOW_PRIVATE_BASE_URL: "true" },
      }),
    ).rejects.toThrow(/redirect/i);

    // 3. Strict iframe sandbox invariant (allow-scripts ONLY, NEVER allow-same-origin)
    expect(REPORT_IFRAME_SANDBOX).toBe("allow-scripts");
    expect(REPORT_IFRAME_SANDBOX).not.toContain("allow-same-origin");

    const previewSrc = fs.readFileSync(
      path.join(process.cwd(), "web", "src", "components", "ReportPreviewPane.tsx"),
      "utf8",
    );
    expect(previewSrc).toContain("sandbox={REPORT_IFRAME_SANDBOX}");
    expect(previewSrc).not.toContain("allow-same-origin");

    // 4. Strict postMessage verification (origin === "null", event.source === iframeWin, strict whitelist)
    const fakeIframeWin = { marker: "iframe" } as unknown as Window;
    const otherWin = { marker: "other" } as unknown as Window;

    expect(
      parseVerifiedReportMessage(
        { origin: "null", source: fakeIframeWin, data: { type: "sheetlens:jump_query", queryId: "q_01" } } as MessageEvent,
        fakeIframeWin,
      ),
    ).toEqual({ type: "sheetlens:jump_query", queryId: "q_01" });

    // Reject wrong origin, wrong source, invalid queryId, and unknown message type
    expect(
      parseVerifiedReportMessage(
        { origin: "https://evil.example", source: fakeIframeWin, data: { type: "sheetlens:jump_query", queryId: "q_01" } } as MessageEvent,
        fakeIframeWin,
      ),
    ).toBeNull();
    expect(
      parseVerifiedReportMessage(
        { origin: "null", source: otherWin, data: { type: "sheetlens:jump_query", queryId: "q_01" } } as MessageEvent,
        fakeIframeWin,
      ),
    ).toBeNull();
    expect(
      parseVerifiedReportMessage(
        { origin: "null", source: fakeIframeWin, data: { type: "sheetlens:jump_query", queryId: "q_01;alert(1)" } } as MessageEvent,
        fakeIframeWin,
      ),
    ).toBeNull();

    // 5. Script-free Print PDF sanitization
    const xssHtml =
      '<html><body><script>localStorage.clear()</script><div onclick="alert(1)"><a href="javascript:alert(2)">ok</a></div></body></html>';
    const sanitized = sanitizeHtmlForPrint(xssHtml);
    expect(sanitized).not.toMatch(/<script\b/i);
    expect(sanitized).not.toMatch(/\sonclick\s*=/i);
    expect(sanitized).not.toMatch(/javascript:/i);
  });

  it("runs all 16 Track 4 tasks across 4 categories and proves SheetLens v2 beats bare run_python on all 4 hard metrics", async () => {
    const manifest = loadTrack4Manifest();
    expect(manifest.task_count).toBe(16);
    expect(manifest.categories).toEqual({
      multi_file_consolidation: 4,
      template_copy_augment: 4,
      complex_object_rebuild: 4,
      cross_workbook_reconciliation: 4,
    });

    const result = await runTrack4OfflineComparison();

    // SheetLens v2 achieves 100% on every hard metric across all 16 tasks
    expect(result.sheetlensV2Summary.taskCount).toBe(16);
    expect(result.sheetlensV2Summary.formulaEvalZeroErrorRate).toBe(1);
    expect(result.sheetlensV2Summary.targetCellExactnessRate).toBe(1);
    expect(result.sheetlensV2Summary.verifyXlsxLayoutHygienePassRate).toBe(1);
    expect(result.sheetlensV2Summary.sourceZeroMutationRate).toBe(1);
    expect(result.sheetlensV2Summary.complexObjectDisclosureRate).toBe(1);

    // Bare run_python exhibits real regressions caught by the 4 hard metrics
    expect(result.bareSummary.taskCount).toBe(16);
    expect(result.bareSummary.formulaEvalZeroErrorRate).toBeLessThan(1);
    expect(result.bareSummary.targetCellExactnessRate).toBeLessThan(0.5);
    expect(result.bareSummary.verifyXlsxLayoutHygienePassRate).toBeLessThan(1);
    expect(result.bareSummary.sourceZeroMutationRate).toBeLessThan(1);
    expect(result.bareSummary.complexObjectDisclosureRate).toBeLessThan(1);

    expect(result.markdown).toContain("Track 4");
    expect(result.markdown).toContain("SheetLens v2");
  }, 60_000);
});
