import dns from "node:dns";
import net from "node:net";
import {
  Agent,
  buildConnector,
  fetch as undiciFetch,
  Response as UndiciResponse,
  type RequestInit,
  type Response,
} from "undici";

export class SsrfValidationError extends Error {
  readonly code: string;

  constructor(message: string, code = "SSRF_BLOCKED") {
    super(message);
    this.name = "SsrfValidationError";
    this.code = code;
  }
}

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<DnsLookupAddress[]>;

const defaultDnsLookup: DnsLookupFn = async (hostname, options) => {
  return dns.promises.lookup(hostname, options);
};

function parseIpv4Bytes(ip: string): [number, number, number, number] | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function isBlockedIpv4Bytes([a, b, c]: [number, number, number, number]): string | null {
  if (a === 0) return "unspecified 0.0.0.0/8";
  if (a === 10) return "private RFC1918 10.0.0.0/8";
  if (a === 100 && b >= 64 && b <= 127) return "CGNAT 100.64.0.0/10";
  if (a === 127) return "loopback 127.0.0.0/8";
  if (a === 169 && b === 254) return "link-local/metadata 169.254.0.0/16";
  if (a === 172 && b >= 16 && b <= 31) return "private RFC1918 172.16.0.0/12";
  if (a === 192 && b === 0 && c === 0) return "IETF protocol 192.0.0.0/24";
  if (a === 192 && b === 0 && c === 2) return "documentation TEST-NET-1 192.0.2.0/24";
  if (a === 192 && b === 88 && c === 99) return "6to4 relay 192.88.99.0/24";
  if (a === 192 && b === 168) return "private RFC1918 192.168.0.0/16";
  if (a === 198 && (b === 18 || b === 19)) return "benchmarking 198.18.0.0/15";
  if (a === 198 && b === 51 && c === 100) return "documentation TEST-NET-2 198.51.100.0/24";
  if (a === 203 && b === 0 && c === 113) return "documentation TEST-NET-3 203.0.113.0/24";
  if (a >= 224 && a <= 239) return "multicast 224.0.0.0/4";
  if (a >= 240) return "reserved/broadcast 240.0.0.0/4";
  return null;
}

function parseIpv6Hextets(ip: string): number[] | null {
  const lower = ip.toLowerCase();
  if (!net.isIPv6(lower)) return null;

  // Handle trailing IPv4 embedded suffix e.g. ::ffff:127.0.0.1
  const lastColon = lower.lastIndexOf(":");
  const tail = lower.slice(lastColon + 1);
  let expandedIp = lower;
  if (tail.includes(".")) {
    const v4 = parseIpv4Bytes(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    expandedIp = `${lower.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = expandedIp.split("::");
  if (doubleColonParts.length > 2) return null;

  const left = doubleColonParts[0] ? doubleColonParts[0].split(":").filter(Boolean) : [];
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1]
      ? doubleColonParts[1].split(":").filter(Boolean)
      : [];

  const missing = 8 - (left.length + right.length);
  if (doubleColonParts.length === 1 && missing !== 0) return null;
  if (doubleColonParts.length === 2 && missing < 0) return null;

  const groups = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => "0"),
    ...right,
  ];
  if (groups.length !== 8) return null;

  const hextets = groups.map((g) => Number.parseInt(g, 16));
  if (hextets.some((h) => Number.isNaN(h) || h < 0 || h > 0xffff)) return null;
  return hextets;
}

export function isBlockedIpAddress(rawIp: string): { blocked: boolean; reason?: string } {
  const ip = rawIp.trim();
  if (!ip) return { blocked: true, reason: "empty IP address" };
  if (ip.includes("%")) {
    return { blocked: true, reason: "IPv6 zone identifiers are not permitted" };
  }

  const v4 = parseIpv4Bytes(ip);
  if (v4) {
    const reason = isBlockedIpv4Bytes(v4);
    return reason ? { blocked: true, reason } : { blocked: false };
  }

  const hextets = parseIpv6Hextets(ip);
  if (!hextets) {
    return { blocked: true, reason: "invalid IP address" };
  }

  // Unspecified ::/128
  if (hextets.every((h) => h === 0)) {
    return { blocked: true, reason: "unspecified IPv6 ::/128" };
  }
  // Loopback ::1/128
  if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) {
    return { blocked: true, reason: "loopback IPv6 ::1/128" };
  }
  // IPv4-mapped IPv6 ::ffff:0:0/96 or IPv4-compatible ::0:0/96
  const isV4Mapped =
    hextets.slice(0, 5).every((h) => h === 0) &&
    (hextets[5] === 0xffff || hextets[5] === 0x0000);
  if (isV4Mapped) {
    const hi = hextets[6]!;
    const lo = hextets[7]!;
    const mappedBytes: [number, number, number, number] = [
      (hi >> 8) & 0xff,
      hi & 0xff,
      (lo >> 8) & 0xff,
      lo & 0xff,
    ];
    const reason = isBlockedIpv4Bytes(mappedBytes);
    if (reason) {
      return { blocked: true, reason: `IPv4-mapped IPv6 (${reason})` };
    }
  }

  const first = hextets[0]!;
  // Unique Local fc00::/7
  if ((first & 0xfe00) === 0xfc00) {
    return { blocked: true, reason: "IPv6 ULA fc00::/7" };
  }
  // Link-local fe80::/10
  if ((first & 0xffc0) === 0xfe80) {
    return { blocked: true, reason: "IPv6 link-local fe80::/10" };
  }
  // Deprecated site-local fec0::/10
  if ((first & 0xffc0) === 0xfec0) {
    return { blocked: true, reason: "IPv6 site-local fec0::/10" };
  }
  // Multicast ff00::/8
  if ((first & 0xff00) === 0xff00) {
    return { blocked: true, reason: "IPv6 multicast ff00::/8" };
  }
  // Discard-only prefix 0100::/64 (RFC 6666)
  if (first === 0x0100 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0) {
    return { blocked: true, reason: "IPv6 discard-only 0100::/64" };
  }
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (first === 0x0064 && hextets[1] === 0xff9b) {
    return { blocked: true, reason: "IPv6 NAT64 64:ff9b::/32" };
  }
  // Teredo tunneling 2001::/32 (RFC 4380)
  if (first === 0x2001 && hextets[1] === 0x0000) {
    return { blocked: true, reason: "IPv6 Teredo 2001::/32" };
  }
  // IPv6 benchmarking 2001:2::/48 (RFC 5180)
  if (first === 0x2001 && hextets[1] === 0x0002 && hextets[2] === 0x0000) {
    return { blocked: true, reason: "IPv6 benchmarking 2001:2::/48" };
  }
  // IPv6 documentation 2001:db8::/32 (RFC 3849)
  if (first === 0x2001 && hextets[1] === 0x0db8) {
    return { blocked: true, reason: "IPv6 documentation 2001:db8::/32" };
  }
  // 6to4 tunneling 2002::/16 (RFC 3056 / deprecated RFC 7526)
  if (first === 0x2002) {
    return { blocked: true, reason: "IPv6 6to4 2002::/16" };
  }

  return { blocked: false };
}

export interface ValidatedExternalEndpoint {
  url: URL;
  hostname: string;
  pinnedIp: string;
  family: 4 | 6;
}

export async function validateExternalEndpointUrl(
  rawUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup
): Promise<ValidatedExternalEndpoint> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfValidationError("Invalid provider endpoint URL.", "INVALID_URL");
  }

  if (parsed.protocol !== "https:") {
    throw new SsrfValidationError(
      "External provider endpoints must use HTTPS.",
      "HTTPS_REQUIRED"
    );
  }

  if (parsed.username || parsed.password) {
    throw new SsrfValidationError(
      "Embedded credentials in provider URLs are not permitted.",
      "EMBEDDED_URL_CREDENTIALS"
    );
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname) {
    throw new SsrfValidationError("Missing endpoint hostname.", "INVALID_URL");
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "host.docker.internal") {
    throw new SsrfValidationError(
      "Localhost and internal hostnames are not permitted for external endpoints.",
      "SSRF_BLOCKED"
    );
  }

  const literalFamily = net.isIP(hostname);
  if (literalFamily === 4 || literalFamily === 6) {
    const check = isBlockedIpAddress(hostname);
    if (check.blocked) {
      throw new SsrfValidationError(`Blocked IP destination: ${check.reason}`, "SSRF_BLOCKED");
    }
    return { url: parsed, hostname, pinnedIp: hostname, family: literalFamily };
  }

  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new SsrfValidationError(`DNS resolution returned no records for ${hostname}.`, "DNS_FAILED");
  }

  for (const record of records) {
    const check = isBlockedIpAddress(record.address);
    if (check.blocked) {
      throw new SsrfValidationError(
        `Resolved IP ${record.address} for ${hostname} is blocked: ${check.reason}`,
        "SSRF_BLOCKED"
      );
    }
  }

  const primary = records[0]!;
  const family: 4 | 6 = net.isIPv6(primary.address) ? 6 : 4;
  return {
    url: parsed,
    hostname,
    pinnedIp: primary.address,
    family,
  };
}

export interface OllamaIsolationConfig {
  enabled: boolean;
  configuredBaseUrl: string;
  allowDockerHost: boolean;
}

export function loadOllamaIsolationConfig(
  env: Record<string, string | undefined> = process.env
): OllamaIsolationConfig {
  return {
    enabled: env.NEXUS_ENABLE_LOCAL_OLLAMA === "true",
    configuredBaseUrl: env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434",
    allowDockerHost: env.OLLAMA_ALLOW_DOCKER_HOST === "true",
  };
}

/**
 * Isolated Ollama URL validation. Never shared with generic openai_compat endpoints.
 */
export function validateIsolatedOllamaUrl(
  rawUrl: string,
  config: OllamaIsolationConfig
): URL {
  if (!config.enabled) {
    throw new SsrfValidationError(
      "Local Ollama access is disabled (NEXUS_ENABLE_LOCAL_OLLAMA is not true).",
      "OLLAMA_DISABLED"
    );
  }

  const configured = new URL(config.configuredBaseUrl);
  const candidate = new URL(rawUrl);

  if (candidate.origin !== configured.origin) {
    throw new SsrfValidationError(
      "Ollama requests must target the configured OLLAMA_BASE_URL origin.",
      "OLLAMA_ORIGIN_MISMATCH"
    );
  }

  const host = candidate.hostname.toLowerCase();
  const allowedHosts = new Set(["127.0.0.1", "localhost", "::1"]);
  if (config.allowDockerHost) {
    allowedHosts.add("host.docker.internal");
  }

  if (!allowedHosts.has(host)) {
    throw new SsrfValidationError(
      `Host "${host}" is not permitted for isolated local Ollama access.`,
      "OLLAMA_HOST_BLOCKED"
    );
  }

  if (candidate.protocol !== "http:" && candidate.protocol !== "https:") {
    throw new SsrfValidationError("Unsupported Ollama protocol.", "INVALID_URL");
  }

  return candidate;
}

export interface DispatcherLike {
  close(): Promise<void>;
}

export interface SafeFetchOptions {
  connectTimeoutMs?: number;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  totalTimeoutMs?: number;
  dnsLookup?: DnsLookupFn;
  createDispatcher?: (params: {
    pinnedIp: string;
    expectedHostname: string;
    connectTimeoutMs: number;
    headersTimeoutMs: number;
    bodyTimeoutMs: number;
  }) => DispatcherLike;
  fetchImpl?: typeof undiciFetch;
}

export function createPinnedSsrfDispatcher(params: {
  pinnedIp: string;
  expectedHostname: string;
  connectTimeoutMs: number;
  headersTimeoutMs: number;
  bodyTimeoutMs: number;
}): Agent {
  const baseConnector = buildConnector({
    timeout: params.connectTimeoutMs,
    rejectUnauthorized: true,
    servername: params.expectedHostname,
  });

  return new Agent({
    headersTimeout: params.headersTimeoutMs,
    bodyTimeout: params.bodyTimeoutMs,
    connectTimeout: params.connectTimeoutMs,
    connect: (opts, cb) => {
      const reqHost = opts.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      if (reqHost !== params.expectedHostname) {
        cb(
          new SsrfValidationError(
            `Hostname mismatch during pinned connection: ${reqHost}`,
            "SSRF_HOSTNAME_MISMATCH"
          ),
          null
        );
        return;
      }
      baseConnector(
        {
          ...opts,
          hostname: params.pinnedIp,
          servername: params.expectedHostname,
        },
        cb
      );
    },
  });
}

export function assertNoRedirectStatus(status: number): void {
  if (status >= 300 && status < 400) {
    throw new SsrfValidationError(
      `Redirects are disabled for external provider endpoints (received HTTP ${status}).`,
      "REDIRECT_BLOCKED"
    );
  }
}

function wrapResponseWithDispatcherCleanup(
  response: Response,
  closeDispatcher: () => Promise<void>
): Response {
  const originalBody = response.body;
  if (!originalBody) {
    void closeDispatcher();
    return response;
  }

  const reader = originalBody.getReader();
  const wrappedStream = new globalThis.ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          await closeDispatcher();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        controller.error(err);
        await closeDispatcher();
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        await closeDispatcher();
      }
    },
  });

  return new UndiciResponse(
    wrappedStream as unknown as ConstructorParameters<typeof UndiciResponse>[0],
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }
  );
}

/**
 * Executes an external request using SSRF DNS pinning and guarantees the Undici dispatcher
 * is closed when the handler completes, errors, or cancels.
 */
export async function withSafeExternalFetch<T>(
  rawUrl: string,
  init: Omit<RequestInit, "dispatcher" | "redirect">,
  options: SafeFetchOptions,
  handler: (response: Response) => Promise<T>
): Promise<T> {
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  const headersTimeoutMs = options.headersTimeoutMs ?? 15_000;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? 30_000;
  const totalTimeoutMs = options.totalTimeoutMs ?? 120_000;

  const validated = await validateExternalEndpointUrl(rawUrl, options.dnsLookup);
  const dispatcherFactory = options.createDispatcher ?? createPinnedSsrfDispatcher;
  const fetchFn = options.fetchImpl ?? undiciFetch;

  const dispatcher = dispatcherFactory({
    pinnedIp: validated.pinnedIp,
    expectedHostname: validated.hostname,
    connectTimeoutMs,
    headersTimeoutMs,
    bodyTimeoutMs,
  });

  let closed = false;
  const closeDispatcher = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await dispatcher.close().catch(() => undefined);
  };

  const timeoutSignal = AbortSignal.timeout(totalTimeoutMs);
  const combinedSignal = init.signal
    ? AbortSignal.any([init.signal as globalThis.AbortSignal, timeoutSignal])
    : timeoutSignal;

  try {
    const response = await fetchFn(validated.url, {
      ...init,
      redirect: "manual",
      dispatcher: dispatcher as Agent,
      signal: combinedSignal,
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      assertNoRedirectStatus(response.status);
    }

    return await handler(response);
  } finally {
    await closeDispatcher();
  }
}

export async function safeExternalFetch(
  rawUrl: string,
  init: Omit<RequestInit, "dispatcher" | "redirect"> = {},
  options: SafeFetchOptions = {}
): Promise<Response> {
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  const headersTimeoutMs = options.headersTimeoutMs ?? 15_000;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? 30_000;
  const totalTimeoutMs = options.totalTimeoutMs ?? 120_000;

  const validated = await validateExternalEndpointUrl(rawUrl, options.dnsLookup);
  const dispatcherFactory = options.createDispatcher ?? createPinnedSsrfDispatcher;
  const fetchFn = options.fetchImpl ?? undiciFetch;

  const dispatcher = dispatcherFactory({
    pinnedIp: validated.pinnedIp,
    expectedHostname: validated.hostname,
    connectTimeoutMs,
    headersTimeoutMs,
    bodyTimeoutMs,
  });

  let closed = false;
  const closeDispatcher = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await dispatcher.close().catch(() => undefined);
  };

  const timeoutSignal = AbortSignal.timeout(totalTimeoutMs);
  const combinedSignal = init.signal
    ? AbortSignal.any([init.signal as globalThis.AbortSignal, timeoutSignal])
    : timeoutSignal;

  try {
    const response = await fetchFn(validated.url, {
      ...init,
      redirect: "manual",
      dispatcher: dispatcher as Agent,
      signal: combinedSignal,
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      assertNoRedirectStatus(response.status);
    }

    return wrapResponseWithDispatcherCleanup(response, closeDispatcher);
  } catch (err) {
    await closeDispatcher();
    throw err;
  }
}
