/**
 * Security primitives for strictly isolated Report Preview iframes,
 * parent `postMessage` verification, and script-free Print PDF export.
 *
 * Pure TypeScript (no required DOM runtime globals at import time) so
 * both the React workbench and Node/Vitest security suites test the
 * exact same implementation.
 */

/**
 * STRICT iframe sandbox attribute: allows report interactivity & chart export
 * inside an opaque `"null"` origin, NEVER `allow-same-origin` so untrusted report
 * scripts cannot read parent BYOK `sessionStorage`/`localStorage` or call `/api/*`.
 */
export const REPORT_IFRAME_SANDBOX = "allow-scripts" as const;

export const ALLOWED_REPORT_MESSAGE_TYPES = [
  "sheetlens:jump_query",
  "sheetlens:export_chart_png",
] as const;

export const QUERY_ID_PATTERN = /^q_\d+$/;

export type VerifiedReportMessage =
  | {
      type: "sheetlens:jump_query";
      queryId: string;
    }
  | {
      type: "sheetlens:export_chart_png";
      dataUrl: string;
      filename: string;
    };

export interface PostMessageEventLike {
  source: unknown;
  origin: string;
  data: unknown;
}

function sanitizePngFilename(raw: unknown): string {
  const base = typeof raw === "string" ? raw.trim() : "";
  const cleaned = base.replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]/g, "_").replace(/^\.+/, "");
  if (!cleaned) return "sheetlens-chart.png";
  return cleaned.toLowerCase().endsWith(".png") ? cleaned : `${cleaned}.png`;
}

/**
 * Verifies an incoming `window.addEventListener("message", ...)` event from the
 * sandboxed Report Preview iframe:
 * 1. `event.source === expectedIframeWindow` (and non-null)
 * 2. `event.origin === "null"` (enforcing opaque sandboxed origin, never parent origin)
 * 3. Payload matches the strict whitelist (`sheetlens:jump_query` with `/^q_\d+$/`,
 *    or `sheetlens:export_chart_png` with `data:image/png;base64,` prefix).
 */
export function parseVerifiedReportMessage(
  event: PostMessageEventLike,
  expectedIframeWindow: unknown,
): VerifiedReportMessage | null {
  if (!expectedIframeWindow || event.source !== expectedIframeWindow) {
    return null;
  }
  if (event.origin !== "null") {
    return null;
  }
  if (!event.data || typeof event.data !== "object") {
    return null;
  }

  const payload = event.data as Record<string, unknown>;
  const type = payload.type;

  if (type === "sheetlens:jump_query") {
    const queryId =
      typeof payload.queryId === "string"
        ? payload.queryId
        : typeof payload.query_id === "string"
          ? payload.query_id
          : "";
    if (!QUERY_ID_PATTERN.test(queryId)) {
      return null;
    }
    return {
      type: "sheetlens:jump_query",
      queryId,
    };
  }

  if (type === "sheetlens:export_chart_png") {
    const dataUrl =
      typeof payload.dataUrl === "string"
        ? payload.dataUrl
        : typeof payload.data_url === "string"
          ? payload.data_url
          : "";
    if (!dataUrl.startsWith("data:image/png;base64,")) {
      return null;
    }
    const b64Payload = dataUrl.slice("data:image/png;base64,".length);
    if (!b64Payload || !/^[A-Za-z0-9+/=\s]+$/.test(b64Payload)) {
      return null;
    }
    return {
      type: "sheetlens:export_chart_png",
      dataUrl,
      filename: sanitizePngFilename(payload.filename),
    };
  }

  return null;
}

/**
 * Strips all `<script>` blocks (including unclosed/malformed tags), embedded active
 * elements (`<iframe>`, `<object>`, `<embed>`, `<base>`), inline `on*` event handler
 * attributes, and `javascript:`/`vbscript:` URLs so the report HTML can be printed
 * safely from a script-free print document without ever exposing parent origin storage.
 */
export function sanitizeHtmlForPrint(rawHtml: string): string {
  let clean = rawHtml;

  // 1. Remove paired <script>...</script> tags (case-insensitive, multiline)
  clean = clean.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
  // 2. Remove any dangling/unclosed <script ...> tag through EOF
  clean = clean.replace(/<script\b[^>]*>[\s\S]*$/gi, "");
  // 3. Remove active embed/frame/base elements
  clean = clean.replace(/<(iframe|object|embed|applet|base)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  clean = clean.replace(/<(iframe|object|embed|applet|base)\b[^>]*\/?>/gi, "");

  // 4. Strip inline event handler attributes (on*= with double quotes, single quotes, or unquoted)
  // Run iteratively to defeat nested obfuscation attempts.
  let prev = "";
  while (prev !== clean) {
    prev = clean;
    clean = clean.replace(/\s+on[a-z][a-z0-9_-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/gi, "");
  }

  // 5. Neutralize javascript:/vbscript:/data:text/html URLs in href/src/xlink:href/formaction
  clean = clean.replace(
    /(\b(?:href|src|xlink:href|action|formaction)\s*=\s*["'])\s*(?:javascript|vbscript|data\s*:\s*text\/html):[^"']*(["'])/gi,
    "$1#$2",
  );
  clean = clean.replace(
    /(\b(?:href|src|xlink:href|action|formaction)\s*=\s*)(?:javascript|vbscript):[^\s>]+/gi,
    "$1#",
  );

  return clean;
}

/**
 * Prints an Evidence Report cleanly in the browser using a script-free hidden iframe
 * populated exclusively with `sanitizeHtmlForPrint(rawHtml)`.
 */
export function printReportHtmlSafely(rawHtml: string): void {
  const safeHtml = sanitizeHtmlForPrint(rawHtml);
  const g = globalThis as unknown as {
    document?: {
      createElement: (tag: string) => any;
      body: { appendChild: (n: any) => void; removeChild: (n: any) => void };
    };
  };
  if (!g.document) return;

  const printFrame = g.document.createElement("iframe");
  printFrame.style.position = "fixed";
  printFrame.style.right = "0";
  printFrame.style.bottom = "0";
  printFrame.style.width = "0";
  printFrame.style.height = "0";
  printFrame.style.border = "0";
  printFrame.setAttribute("sandbox", "allow-modals");
  printFrame.srcdoc = safeHtml;
  printFrame.onload = () => {
    try {
      printFrame.contentWindow?.focus?.();
      printFrame.contentWindow?.print?.();
    } finally {
      setTimeout(() => {
        if (printFrame.parentNode) {
          printFrame.parentNode.removeChild(printFrame);
        }
      }, 1500);
    }
  };
  g.document.body.appendChild(printFrame);
}
