import { EventSourceParserStream } from "eventsource-parser/stream";
import { SsrfValidationError, withSafeExternalFetch } from "@nexus/security";
import type { ProviderKey } from "@nexus/shared-types";
import { ProviderAdapterError, type AdapterAuthContext } from "./types.js";

export const DEFAULT_MAX_PROVIDER_JSON_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_ERROR_BODY_BYTES = 64 * 1024;

function parseDurationToken(raw: string): number | null {
  const trimmed = raw.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.ceil(Number.parseFloat(trimmed));
  }
  const match = /^(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/i.exec(trimmed);
  if (match && (match[1] || match[2])) {
    const mins = match[1] ? Number.parseInt(match[1], 10) * 60 : 0;
    const secs = match[2] ? Number.parseFloat(match[2]) : 0;
    return Math.ceil(mins + secs);
  }
  return null;
}

export function extractRateLimitSnapshot(
  headers: Headers
): Record<string, string | number | null> {
  const snapshot: Record<string, string | number | null> = {};
  const keys = [
    "retry-after",
    "x-ratelimit-limit-requests",
    "x-ratelimit-remaining-requests",
    "x-ratelimit-reset-requests",
    "x-ratelimit-limit-tokens",
    "x-ratelimit-remaining-tokens",
    "x-ratelimit-reset-tokens",
  ];
  for (const key of keys) {
    const val = headers.get(key);
    if (val !== null) {
      snapshot[key] = val;
    }
  }
  return snapshot;
}

export function parseRetryAfterSeconds(headers: Headers): number | null {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const numeric = parseDurationToken(retryAfter);
    if (numeric !== null) return Math.max(0, numeric);
    const targetMs = Date.parse(retryAfter);
    if (!Number.isNaN(targetMs)) {
      return Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
    }
  }

  for (const headerName of ["x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
    const val = headers.get(headerName);
    if (val) {
      const parsed = parseDurationToken(val);
      if (parsed !== null) return Math.max(0, parsed);
    }
  }

  return null;
}

function sanitizeErrorBody(bodyText: string): string {
  return bodyText
    .replace(/(bearer\s+|sk-|nvapi-|AIza)[A-Za-z0-9_\-.]+/gi, "[REDACTED]")
    .slice(0, 400);
}

export function classifyHttpError(
  providerKey: ProviderKey,
  status: number,
  headers: Headers,
  bodyText: string
): ProviderAdapterError {
  const snapshot = extractRateLimitSnapshot(headers);
  const retryAfterSeconds = parseRetryAfterSeconds(headers);
  const safeBody = sanitizeErrorBody(bodyText);
  const lower = safeBody.toLowerCase();

  if (status === 401 || status === 403) {
    return new ProviderAdapterError({
      providerKey,
      errorClass: "auth_error",
      httpStatus: status,
      message: `Authentication/permission rejected by ${providerKey} (${status}).`,
      retryablePreFirstToken: false,
      rateLimitSnapshot: snapshot,
    });
  }

  if (status === 404) {
    return new ProviderAdapterError({
      providerKey,
      errorClass: "invalid_model",
      httpStatus: status,
      message: `Model or endpoint not found on ${providerKey} (404): ${safeBody}`,
      retryablePreFirstToken: false,
      rateLimitSnapshot: snapshot,
    });
  }

  if (status === 410) {
    return new ProviderAdapterError({
      providerKey,
      errorClass: "retired_endpoint",
      httpStatus: status,
      message: `Endpoint or model retired on ${providerKey} (410).`,
      retryablePreFirstToken: false,
      rateLimitSnapshot: snapshot,
    });
  }

  if (status === 402 || (status === 429 && /(quota|billing|credit|insufficient|trial)/i.test(lower))) {
    return new ProviderAdapterError({
      providerKey,
      errorClass: "quota_exhausted",
      httpStatus: status,
      retryAfterSeconds,
      rateLimitScope: "credential",
      message: `${providerKey} trial/billing quota exhausted (${status}): ${safeBody}`,
      retryablePreFirstToken: true,
      rateLimitSnapshot: snapshot,
    });
  }

  if (status === 429) {
    const scope = lower.includes("model") && !lower.includes("account") ? "model" : "credential";
    return new ProviderAdapterError({
      providerKey,
      errorClass: "rate_limit",
      httpStatus: status,
      retryAfterSeconds,
      rateLimitScope: scope,
      message: `${providerKey} rate limit exceeded (429).`,
      retryablePreFirstToken: true,
      rateLimitSnapshot: snapshot,
    });
  }

  if (status >= 500) {
    return new ProviderAdapterError({
      providerKey,
      errorClass: "provider_outage",
      httpStatus: status,
      retryAfterSeconds,
      message: `${providerKey} upstream outage (${status}).`,
      retryablePreFirstToken: true,
      rateLimitSnapshot: snapshot,
    });
  }

  return new ProviderAdapterError({
    providerKey,
    errorClass: "invalid_response",
    httpStatus: status,
    message: `${providerKey} returned HTTP ${status}: ${safeBody}`,
    retryablePreFirstToken: false,
    rateLimitSnapshot: snapshot,
  });
}

export function normalizeFetchFailure(
  providerKey: ProviderKey,
  err: unknown,
  externalAbortSignal?: AbortSignal
): ProviderAdapterError {
  if (err instanceof ProviderAdapterError) return err;

  if (err instanceof SsrfValidationError) {
    return new ProviderAdapterError({
      providerKey,
      errorClass: "ssrf_blocked",
      message: err.message,
      retryablePreFirstToken: false,
      cause: err,
    });
  }

  if (externalAbortSignal?.aborted) {
    return new ProviderAdapterError({
      providerKey,
      errorClass: "cancelled",
      message: `Request to ${providerKey} was cancelled by client.`,
      retryablePreFirstToken: false,
      cause: err,
    });
  }

  const name = err instanceof Error ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err);
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /timeout|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/i.test(msg)
  ) {
    return new ProviderAdapterError({
      providerKey,
      errorClass: "timeout",
      message: `Request to ${providerKey} timed out: ${msg}`,
      retryablePreFirstToken: true,
      cause: err,
    });
  }

  return new ProviderAdapterError({
    providerKey,
    errorClass: "network_error",
    message: `Network error calling ${providerKey}: ${msg}`,
    retryablePreFirstToken: true,
    cause: err,
  });
}

export async function readBoundedResponseText(
  providerKey: ProviderKey,
  res: {
    status: number;
    headers: Headers;
    body: ReadableStream<Uint8Array> | unknown | null;
  },
  maxBytes: number,
  signal?: AbortSignal
): Promise<string> {
  const declaredLen = res.headers.get("content-length");
  if (declaredLen !== null && /^\d+$/.test(declaredLen.trim())) {
    const parsedLen = Number.parseInt(declaredLen.trim(), 10);
    if (parsedLen > maxBytes) {
      await (res.body as ReadableStream<Uint8Array> | null)?.cancel().catch(() => undefined);
      throw new ProviderAdapterError({
        providerKey,
        errorClass: "invalid_response",
        httpStatus: res.status,
        message: `${providerKey} response Content-Length (${parsedLen} bytes) exceeded max ${maxBytes} bytes.`,
        retryablePreFirstToken: false,
      });
    }
  }

  const stream = res.body as ReadableStream<Uint8Array> | null;
  if (!stream) return "";

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new ProviderAdapterError({
          providerKey,
          errorClass: "cancelled",
          httpStatus: res.status,
          message: `Reading response from ${providerKey} was cancelled.`,
          retryablePreFirstToken: false,
        });
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ProviderAdapterError({
          providerKey,
          errorClass: "invalid_response",
          httpStatus: res.status,
          message: `${providerKey} response body exceeded max ${maxBytes} bytes.`,
          retryablePreFirstToken: false,
        });
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8");
  } finally {
    reader.releaseLock();
  }
}

export async function performSafeExternalJson<T>(
  providerKey: ProviderKey,
  url: string,
  init: {
    method: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
  auth: AdapterAuthContext
): Promise<{ data: T; headers: Headers }> {
  const maxBytes = auth.maxResponseBytes ?? DEFAULT_MAX_PROVIDER_JSON_BYTES;
  try {
    return await withSafeExternalFetch(
      url,
      {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: init.signal,
      },
      {
        connectTimeoutMs: auth.connectTimeoutMs,
        headersTimeoutMs: auth.headersTimeoutMs,
        bodyTimeoutMs: auth.bodyTimeoutMs,
        totalTimeoutMs: auth.totalTimeoutMs,
      },
      async (res) => {
        const text = await readBoundedResponseText(
          providerKey,
          res,
          res.ok ? maxBytes : Math.min(maxBytes, DEFAULT_MAX_ERROR_BODY_BYTES),
          init.signal
        );
        if (!res.ok) {
          throw classifyHttpError(providerKey, res.status, res.headers, text);
        }

        try {
          return { data: JSON.parse(text) as T, headers: res.headers };
        } catch (parseErr) {
          throw new ProviderAdapterError({
            providerKey,
            errorClass: "invalid_response",
            httpStatus: res.status,
            message: `${providerKey} returned non-JSON response.`,
            retryablePreFirstToken: false,
            cause: parseErr,
          });
        }
      }
    );
  } catch (err) {
    throw normalizeFetchFailure(providerKey, err, init.signal);
  }
}

export async function* parseSseDataEvents(
  providerKey: ProviderKey,
  body: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal
): AsyncIterable<string> {
  if (!body) {
    throw new ProviderAdapterError({
      providerKey,
      errorClass: "invalid_response",
      message: `${providerKey} SSE response contained an empty body.`,
      retryablePreFirstToken: false,
    });
  }

  const textStream = body.pipeThrough(new TextDecoderStream());
  const eventStream = textStream.pipeThrough(new EventSourceParserStream());
  const reader = eventStream.getReader();

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new ProviderAdapterError({
          providerKey,
          errorClass: "cancelled",
          message: `SSE stream for ${providerKey} cancelled.`,
          retryablePreFirstToken: false,
        });
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (value.data === "[DONE]") break;
      yield value.data;
    }
  } catch (err) {
    throw normalizeFetchFailure(providerKey, err, signal);
  } finally {
    reader.releaseLock();
  }
}
