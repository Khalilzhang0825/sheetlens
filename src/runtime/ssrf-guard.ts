import dns from "node:dns";
import net from "node:net";

export type SsrfErrorCode =
  | "SSRF_INVALID_URL"
  | "SSRF_SCHEME_BLOCKED"
  | "SSRF_IP_BLOCKED"
  | "SSRF_REDIRECT_BLOCKED"
  | "SSRF_DNS_ERROR";

export class SsrfBlockedError extends Error {
  readonly code: SsrfErrorCode;
  readonly target?: string;

  constructor(message: string, code: SsrfErrorCode, target?: string) {
    super(message);
    this.name = "SsrfBlockedError";
    this.code = code;
    this.target = target;
  }
}

export type LookupAllFn = (
  hostname: string,
  options: { all: true; family?: number; hints?: number },
) => Promise<dns.LookupAddress[]>;

export interface SsrfGuardOptions {
  allowPrivateBaseUrl?: boolean;
  env?: Record<string, string | undefined>;
  lookupFn?: LookupAllFn;
  dispatcher?: unknown;
}

export interface SsrfSafeDispatcherHandle {
  dispatcher: unknown;
  close: () => Promise<void>;
}

const UNDICI_GLOBAL_DISPATCHER_SYMBOL = Symbol.for("undici.globalDispatcher.1");

const ALLOWED_SCHEMES = new Set(["http:", "https:"]);

interface Ipv4Cidr {
  network: number;
  mask: number;
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    value = (value * 256) + num;
  }
  return value >>> 0;
}

function makeIpv4Cidr(baseIp: string, prefixLen: number): Ipv4Cidr {
  const base = ipv4ToUint32(baseIp);
  if (base === null) {
    throw new Error(`Invalid CIDR base IP: ${baseIp}`);
  }
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return { network: (base & mask) >>> 0, mask };
}

const BLOCKED_IPV4_CIDRS: readonly Ipv4Cidr[] = [
  makeIpv4Cidr("0.0.0.0", 8), // "This network"
  makeIpv4Cidr("10.0.0.0", 8), // RFC 1918 private
  makeIpv4Cidr("100.64.0.0", 10), // CGNAT + Alibaba Cloud metadata (100.100.100.200)
  makeIpv4Cidr("127.0.0.0", 8), // Loopback
  makeIpv4Cidr("169.254.0.0", 16), // Link-local + AWS/GCP/Azure IMDS (169.254.169.254)
  makeIpv4Cidr("172.16.0.0", 12), // RFC 1918 private
  makeIpv4Cidr("192.168.0.0", 16), // RFC 1918 private
  makeIpv4Cidr("224.0.0.0", 4), // Multicast
  makeIpv4Cidr("240.0.0.0", 4), // Reserved / broadcast
];

function isBlockedIpv4Uint32(addr: number): boolean {
  for (const cidr of BLOCKED_IPV4_CIDRS) {
    if (((addr & cidr.mask) >>> 0) === cidr.network) {
      return true;
    }
  }
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  let cleaned = raw.trim().toLowerCase();
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
    cleaned = cleaned.slice(1, -1);
  }
  const zoneIdx = cleaned.indexOf("%");
  if (zoneIdx !== -1) {
    cleaned = cleaned.slice(0, zoneIdx);
  }
  if (!cleaned) return null;

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = cleaned.lastIndexOf(":");
  if (lastColon !== -1 && cleaned.slice(lastColon + 1).includes(".")) {
    const ipv4Part = cleaned.slice(lastColon + 1);
    const ipv4Num = ipv4ToUint32(ipv4Part);
    if (ipv4Num === null) return null;
    const hi = ((ipv4Num >>> 16) & 0xffff).toString(16);
    const lo = (ipv4Num & 0xffff).toString(16);
    cleaned = `${cleaned.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = cleaned.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (seg: string): number[] | null => {
    if (!seg) return [];
    const tokens = seg.split(":");
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0]);
    if (!groups || groups.length !== 8) return null;
    return groups;
  }

  const left = parseSegmentList(doubleColonParts[0]);
  const right = parseSegmentList(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function stripIpBracketsAndZone(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    s = s.slice(1, -1);
  }
  const zoneIdx = s.indexOf("%");
  if (zoneIdx !== -1) {
    s = s.slice(0, zoneIdx);
  }
  return s;
}

/**
 * Returns true if the given IPv4 or IPv6 address falls within any restricted/private/loopback/
 * link-local/metadata/multicast range (including IPv6-mapped IPv4 `::ffff:0:0/96`), or if the
 * address cannot be parsed cleanly (fail-closed).
 */
export function isBlockedIp(rawIp: string): boolean {
  const cleaned = stripIpBracketsAndZone(rawIp);
  if (!cleaned) return true;

  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    const v4 = ipv4ToUint32(cleaned);
    return v4 === null ? true : isBlockedIpv4Uint32(v4);
  }

  if (ipVersion === 6) {
    const groups = parseIpv6Groups(cleaned);
    if (!groups) return true;

    const isAllZeroPrefix5 =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0;

    // ::/128 (unspecified) and ::1/128 (loopback)
    if (isAllZeroPrefix5 && groups[5] === 0 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
      return true;
    }

    // IPv6-mapped IPv4 (::ffff:0:0/96) — unwrap and check IPv4 CIDRs
    if (isAllZeroPrefix5 && groups[5] === 0xffff) {
      const v4 = (((groups[6] << 16) >>> 0) | groups[7]) >>> 0;
      return isBlockedIpv4Uint32(v4);
    }

    // Deprecated IPv4-compatible IPv6 (::/96)
    if (isAllZeroPrefix5 && groups[5] === 0) {
      const v4 = (((groups[6] << 16) >>> 0) | groups[7]) >>> 0;
      return isBlockedIpv4Uint32(v4);
    }

    // NAT64 well-known prefix (64:ff9b::/96)
    if (
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0
    ) {
      const v4 = (((groups[6] << 16) >>> 0) | groups[7]) >>> 0;
      return isBlockedIpv4Uint32(v4);
    }

    // fc00::/7 (Unique Local Addresses: fc00:: - fdff::)
    if ((groups[0] & 0xfe00) === 0xfc00) {
      return true;
    }

    // fe80::/10 (Link-Local Unicast: fe80:: - febf::)
    if ((groups[0] & 0xffc0) === 0xfe80) {
      return true;
    }

    // ff00::/8 (Multicast)
    if ((groups[0] & 0xff00) === 0xff00) {
      return true;
    }

    return false;
  }

  // Unparseable / non-IP string -> fail closed
  return true;
}

export function isPrivateBaseUrlAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return String(env.SHEETLENS_ALLOW_PRIVATE_BASE_URL ?? "").trim().toLowerCase() === "true";
}

function resolveAllowPrivate(options?: SsrfGuardOptions): boolean {
  if (typeof options?.allowPrivateBaseUrl === "boolean") {
    return options.allowPrivateBaseUrl;
  }
  return isPrivateBaseUrlAllowed(options?.env ?? process.env);
}

function parseAndValidateScheme(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(`Invalid URL: '${rawUrl}'`, "SSRF_INVALID_URL", rawUrl);
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new SsrfBlockedError(
      `Blocked URL scheme '${parsed.protocol}'. Only http: and https: are allowed.`,
      "SSRF_SCHEME_BLOCKED",
      rawUrl,
    );
  }
  if (!parsed.hostname) {
    throw new SsrfBlockedError(`URL missing hostname: '${rawUrl}'`, "SSRF_INVALID_URL", rawUrl);
  }
  return parsed;
}

async function defaultLookupAll(
  hostname: string,
  options: { all: true; family?: number; hints?: number },
): Promise<dns.LookupAddress[]> {
  return dns.promises.lookup(hostname, {
    all: true,
    ...(options.family ? { family: options.family } : {}),
    ...(options.hints !== undefined ? { hints: options.hints } : {}),
  });
}

function assertAddressesSafe(
  hostname: string,
  addresses: dns.LookupAddress[],
  allowPrivate: boolean,
): void {
  if (addresses.length === 0) {
    throw new SsrfBlockedError(
      `DNS lookup for '${hostname}' returned no addresses`,
      "SSRF_DNS_ERROR",
      hostname,
    );
  }
  if (allowPrivate) {
    return;
  }
  for (const entry of addresses) {
    if (isBlockedIp(entry.address)) {
      throw new SsrfBlockedError(
        `Blocked outbound connection to restricted IP '${entry.address}' (resolved from '${hostname}'). Set SHEETLENS_ALLOW_PRIVATE_BASE_URL=true to explicitly allow private endpoints.`,
        "SSRF_IP_BLOCKED",
        hostname,
      );
    }
  }
}

/**
 * Validates URL scheme (`http:` / `https:`) and resolves DNS (`dns.lookup(host, { all: true })`),
 * blocking any restricted IPv4/IPv6/IPv6-mapped-IPv4 address unless `allowPrivateBaseUrl` is enabled.
 */
export async function validateAndResolveSafeUrl(
  rawUrl: string,
  options?: SsrfGuardOptions,
): Promise<{ url: URL; addresses: dns.LookupAddress[] }> {
  const url = parseAndValidateScheme(rawUrl);
  const allowPrivate = resolveAllowPrivate(options);
  const host = stripIpBracketsAndZone(url.hostname);
  const ipVer = net.isIP(host);

  if (ipVer === 4 || ipVer === 6) {
    const addr: dns.LookupAddress = { address: host, family: ipVer };
    assertAddressesSafe(host, [addr], allowPrivate);
    return { url, addresses: [addr] };
  }

  const lookupFn = options?.lookupFn ?? defaultLookupAll;
  let addresses: dns.LookupAddress[];
  try {
    addresses = await lookupFn(host, { all: true });
  } catch (err) {
    if (err instanceof SsrfBlockedError) throw err;
    throw new SsrfBlockedError(
      `DNS resolution failed for '${host}': ${err instanceof Error ? err.message : String(err)}`,
      "SSRF_DNS_ERROR",
      host,
    );
  }

  assertAddressesSafe(host, addresses, allowPrivate);
  return { url, addresses };
}

type UndiciAgentConstructor = new (options?: {
  connect?: {
    lookup?: (
      hostname: string,
      options: { family?: number; hints?: number; all?: boolean },
      callback: (
        err: NodeJS.ErrnoException | null,
        address: string | dns.LookupAddress[],
        family?: number,
      ) => void,
    ) => void;
  };
}) => { close?: () => Promise<void>; destroy?: () => Promise<void> };

function getNodeBuiltinUndiciAgentCtor(): UndiciAgentConstructor {
  const g = globalThis as Record<PropertyKey, unknown>;
  let current = g[UNDICI_GLOBAL_DISPATCHER_SYMBOL] as { constructor?: unknown } | undefined;
  if (!current) {
    // Node 22+/24 lazily registers global undici dispatcher on first fetch() invocation.
    // Trigger initialization with an already-aborted signal so zero network I/O occurs.
    const ac = new AbortController();
    ac.abort();
    void globalThis.fetch("http://127.0.0.1:1", { signal: ac.signal }).catch(() => {
      // expected immediate AbortError
    });
    current = g[UNDICI_GLOBAL_DISPATCHER_SYMBOL] as { constructor?: unknown } | undefined;
  }
  const Ctor = current?.constructor;
  if (typeof Ctor !== "function") {
    throw new Error("Node built-in undici Agent dispatcher is unavailable in this runtime");
  }
  return Ctor as UndiciAgentConstructor;
}

/**
 * Builds an undici `Agent` with a single connect-time `connect.lookup` hook that validates every
 * resolved A/AAAA address (unwrapping `::ffff:0:0/96`) before socket binding, preventing DNS
 * rebinding TOCTOU while preserving HTTP `Host` and TLS SNI.
 */
export function createSsrfSafeDispatcher(
  options?: SsrfGuardOptions,
): SsrfSafeDispatcherHandle {
  const allowPrivate = resolveAllowPrivate(options);
  const lookupFn = options?.lookupFn ?? defaultLookupAll;
  const UndiciAgent = getNodeBuiltinUndiciAgentCtor();

  const agent = new UndiciAgent({
    connect: {
      lookup(hostname, lookupOpts, callback) {
        const cleanedHost = stripIpBracketsAndZone(hostname);
        const ipVer = net.isIP(cleanedHost);

        if (ipVer === 4 || ipVer === 6) {
          if (!allowPrivate && isBlockedIp(cleanedHost)) {
            callback(
              new SsrfBlockedError(
                `Blocked outbound connection to restricted IP '${cleanedHost}'. Set SHEETLENS_ALLOW_PRIVATE_BASE_URL=true to explicitly allow private endpoints.`,
                "SSRF_IP_BLOCKED",
                cleanedHost,
              ) as unknown as NodeJS.ErrnoException,
              "",
            );
            return;
          }
          if (lookupOpts?.all) {
            callback(null, [{ address: cleanedHost, family: ipVer }]);
          } else {
            callback(null, cleanedHost, ipVer);
          }
          return;
        }

        lookupFn(cleanedHost, {
          all: true,
          ...(lookupOpts?.family ? { family: lookupOpts.family } : {}),
          ...(lookupOpts?.hints !== undefined ? { hints: lookupOpts.hints } : {}),
        })
          .then((addresses) => {
            try {
              assertAddressesSafe(cleanedHost, addresses, allowPrivate);
            } catch (err) {
              callback(err as NodeJS.ErrnoException, "");
              return;
            }
            if (lookupOpts?.all) {
              callback(null, addresses);
            } else {
              callback(null, addresses[0].address, addresses[0].family);
            }
          })
          .catch((err) => {
            const wrapped =
              err instanceof SsrfBlockedError
                ? err
                : new SsrfBlockedError(
                    `DNS resolution failed for '${cleanedHost}': ${err instanceof Error ? err.message : String(err)}`,
                    "SSRF_DNS_ERROR",
                    cleanedHost,
                  );
            callback(wrapped as unknown as NodeJS.ErrnoException, "");
          });
      },
    },
  });

  return {
    dispatcher: agent,
    close: async () => {
      if (typeof agent.close === "function") {
        await agent.close();
      } else if (typeof agent.destroy === "function") {
        await agent.destroy();
      }
    },
  };
}

let sharedStrictDispatcher: SsrfSafeDispatcherHandle | null = null;
let sharedAllowPrivateDispatcher: SsrfSafeDispatcherHandle | null = null;

function getSharedDispatcher(allowPrivate: boolean): unknown {
  if (allowPrivate) {
    if (!sharedAllowPrivateDispatcher) {
      sharedAllowPrivateDispatcher = createSsrfSafeDispatcher({ allowPrivateBaseUrl: true });
    }
    return sharedAllowPrivateDispatcher.dispatcher;
  }
  if (!sharedStrictDispatcher) {
    sharedStrictDispatcher = createSsrfSafeDispatcher({ allowPrivateBaseUrl: false });
  }
  return sharedStrictDispatcher.dispatcher;
}

function extractUrlString(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function unwrapFetchError(err: unknown, targetUrl: string): unknown {
  if (err instanceof SsrfBlockedError) {
    return err;
  }
  if (err && typeof err === "object") {
    const maybeCause = (err as { cause?: unknown }).cause;
    if (maybeCause instanceof SsrfBlockedError) {
      return maybeCause;
    }
    const causeMsg =
      maybeCause instanceof Error ? maybeCause.message : typeof maybeCause === "string" ? maybeCause : "";
    const msg = err instanceof Error ? err.message : "";
    if (/redirect/i.test(causeMsg) || /redirect/i.test(msg)) {
      return new SsrfBlockedError(
        `Blocked HTTP redirect from '${targetUrl}' (redirects are disabled for SSRF protection).`,
        "SSRF_REDIRECT_BLOCKED",
        targetUrl,
      );
    }
  }
  return err;
}

/**
 * Executes an SSRF-hardened `fetch`:
 * - Enforces `http:` / `https:` schemes only
 * - Rejects restricted IP literals immediately
 * - Uses an undici `Agent` with connect-time `lookup` validation (preventing DNS rebinding TOCTOU)
 * - Always enforces `redirect: "error"` (cannot be overridden by callers/SDKs)
 */
export async function ssrfSafeFetch(
  input: string | URL | Request,
  init?: RequestInit,
  options?: SsrfGuardOptions,
): Promise<Response> {
  const urlStr = extractUrlString(input);
  const parsed = parseAndValidateScheme(urlStr);
  const allowPrivate = resolveAllowPrivate(options);
  const host = stripIpBracketsAndZone(parsed.hostname);
  const ipVer = net.isIP(host);

  if ((ipVer === 4 || ipVer === 6) && !allowPrivate && isBlockedIp(host)) {
    throw new SsrfBlockedError(
      `Blocked outbound connection to restricted IP '${host}'. Set SHEETLENS_ALLOW_PRIVATE_BASE_URL=true to explicitly allow private endpoints.`,
      "SSRF_IP_BLOCKED",
      urlStr,
    );
  }

  let ephemeralHandle: SsrfSafeDispatcherHandle | null = null;
  let dispatcher = options?.dispatcher;
  if (!dispatcher) {
    if (options?.lookupFn) {
      ephemeralHandle = createSsrfSafeDispatcher({
        allowPrivateBaseUrl: allowPrivate,
        lookupFn: options.lookupFn,
      });
      dispatcher = ephemeralHandle.dispatcher;
    } else {
      dispatcher = getSharedDispatcher(allowPrivate);
    }
  }

  try {
    const fetchInit: RequestInit & { dispatcher?: unknown } = {
      ...(init ?? {}),
      redirect: "error",
      dispatcher,
    };
    const response = await globalThis.fetch(input, fetchInit);
    // Belt-and-suspenders guard in case a custom dispatcher/mock ever returns a 3xx without throwing
    if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
      throw new SsrfBlockedError(
        `Blocked HTTP ${response.status} redirect from '${urlStr}' (SSRF protection).`,
        "SSRF_REDIRECT_BLOCKED",
        urlStr,
      );
    }
    return response;
  } catch (err) {
    throw unwrapFetchError(err, urlStr);
  } finally {
    if (ephemeralHandle) {
      await ephemeralHandle.close().catch(() => {
        // ignore cleanup error
      });
    }
  }
}

/**
 * Creates a `typeof globalThis.fetch`-compatible function bound to the given SSRF guard options,
 * suitable for passing directly into `@earendil-works/pi-ai` `options.fetch` and `/api/providers/test`.
 */
export function createSsrfSafeFetch(options?: SsrfGuardOptions): typeof globalThis.fetch {
  const bound = ((input: string | URL | Request, init?: RequestInit) =>
    ssrfSafeFetch(input, init, options)) as typeof globalThis.fetch;
  return bound;
}
