import http from "node:http";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  classifyHttpError,
  DEFAULT_MAX_COMPLETION_JSON_BYTES,
  DEFAULT_MAX_DISCOVERY_JSON_BYTES,
  DEFAULT_MAX_ERROR_BODY_BYTES,
  DEFAULT_MAX_SSE_EVENT_BYTES,
  DeterministicTestAdapter,
  GenericOpenAiCompatAdapter,
  GroqAdapter,
  OPENROUTER_MAX_DISCOVERY_JSON_BYTES,
  OpenRouterAdapter,
  normalizeOpenRouterPricing,
  parseRetryAfterSeconds,
  parseSseDataEvents,
  ProviderAdapterError,
  readBoundedResponseText,
  resolveBoundedByteLimit,
} from "./index.js";

describe("DeterministicTestAdapter & error normalization", () => {
  const adapter = new DeterministicTestAdapter();

  it("supports discovery, completion, streaming, and capability probes", async () => {
    const models = await adapter.discoverModels({});
    expect(models.length).toBeGreaterThanOrEqual(1);

    const comp = await adapter.complete(
      {
        externalModelId: models[0]!.externalModelId,
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
      },
      { testFixture: { scenario: "success", responseText: "Exact test output" } }
    );
    expect(comp.content).toBe("Exact test output");

    const tokens: string[] = [];
    for await (const ev of adapter.streamComplete(
      {
        externalModelId: models[0]!.externalModelId,
        messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
      },
      { testFixture: { scenario: "success", streamChunks: ["A", "B", "C"] } }
    )) {
      if (ev.type === "token") tokens.push(ev.delta);
    }
    expect(tokens.join("")).toBe("ABC");

    const probe = await adapter.probeCapabilities(
      { externalModelId: models[0]!.externalModelId },
      {}
    );
    expect(probe.evidence.find((e) => e.capability === "streaming")?.state).toBe("supported");
    expect(probe.evidence.find((e) => e.capability === "vision")?.state).toBe("unknown");
  });

  it("produces normalized errors for 429, 5xx, auth, invalid_model, timeout, mid-stream & cancel", async () => {
    await expect(
      adapter.complete(
        { externalModelId: "m", messages: [] },
        { testFixture: { scenario: "rate_limit_429", retryAfterSeconds: 42 } }
      )
    ).rejects.toMatchObject({ errorClass: "rate_limit", httpStatus: 429, retryAfterSeconds: 42 });

    await expect(
      adapter.complete({ externalModelId: "m", messages: [] }, { testFixture: { scenario: "provider_5xx" } })
    ).rejects.toMatchObject({ errorClass: "provider_outage", httpStatus: 503 });

    await expect(
      adapter.complete({ externalModelId: "m", messages: [] }, { testFixture: { scenario: "auth_error" } })
    ).rejects.toMatchObject({ errorClass: "auth_error", httpStatus: 401, retryablePreFirstToken: false });

    await expect(
      adapter.complete({ externalModelId: "m", messages: [] }, { testFixture: { scenario: "invalid_model" } })
    ).rejects.toMatchObject({ errorClass: "invalid_model", httpStatus: 404 });

    await expect(
      adapter.complete({ externalModelId: "m", messages: [] }, { testFixture: { scenario: "timeout" } })
    ).rejects.toMatchObject({ errorClass: "timeout", retryablePreFirstToken: true });

    // Mid-stream failure emits first token then throws non-pre-first-token-retryable error
    const received: string[] = [];
    let midErr: unknown;
    try {
      for await (const ev of adapter.streamComplete(
        { externalModelId: "m", messages: [] },
        { testFixture: { scenario: "mid_stream_failure", streamChunks: ["first-", "second"] } }
      )) {
        if (ev.type === "token") received.push(ev.delta);
      }
    } catch (err) {
      midErr = err;
    }
    expect(received).toEqual(["first-"]);
    expect(midErr).toBeInstanceOf(ProviderAdapterError);
    expect((midErr as ProviderAdapterError).retryablePreFirstToken).toBe(false);

    // AbortSignal cancellation stops delayed execution cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await expect(
      adapter.complete(
        { externalModelId: "m", messages: [], abortSignal: ac.signal },
        { testFixture: { scenario: "success", delayMs: 200 } }
      )
    ).rejects.toMatchObject({ errorClass: "cancelled" });
  });

  it("parses Retry-After and classifies HTTP errors while redacting leaked key prefixes", () => {
    const h = new Headers({ "retry-after": "15" });
    expect(parseRetryAfterSeconds(h)).toBe(15);

    const err = classifyHttpError("groq", 429, h, "Rate limit for key sk-secret123456 on model");
    expect(err.errorClass).toBe("rate_limit");
    expect(err.retryAfterSeconds).toBe(15);
    expect(err.message).not.toContain("sk-secret123456");

    const quota = classifyHttpError("nvidia", 429, new Headers(), "Free trial credit exhausted");
    expect(quota.errorClass).toBe("quota_exhausted");
  });

  it("enforces SSRF protection across Groq, OpenRouter, and generic OpenAI-compatible adapters", async () => {
    const generic = new GenericOpenAiCompatAdapter();
    const groq = new GroqAdapter();
    const openrouter = new OpenRouterAdapter();

    await expect(
      generic.discoverModels({ baseUrl: "http://127.0.0.1:11434/v1" })
    ).rejects.toMatchObject({ errorClass: "ssrf_blocked" });

    await expect(
      generic.discoverModels({ baseUrl: "https://host.docker.internal:11434/v1" })
    ).rejects.toMatchObject({ errorClass: "ssrf_blocked" });

    await expect(
      groq.discoverModels({ apiKey: "gsk_test", baseUrl: "https://169.254.169.254/v1" })
    ).rejects.toMatchObject({ errorClass: "ssrf_blocked" });

    await expect(
      openrouter.discoverModels({ apiKey: "or_test", baseUrl: "https://[::ffff:127.0.0.1]/v1" })
    ).rejects.toMatchObject({ errorClass: "ssrf_blocked" });
  });

  it("P0-05: aborts oversized provider JSON responses via Content-Length and streaming byte cap", async () => {
    let cancelledHeader = false;
    const headerRes = {
      status: 200,
      headers: new Headers({ "content-length": "5000" }),
      body: new ReadableStream<Uint8Array>({
        cancel() {
          cancelledHeader = true;
        },
      }),
    };
    await expect(readBoundedResponseText("openai_compat", headerRes, 1024)).rejects.toMatchObject({
      errorClass: "invalid_response",
    });
    expect(cancelledHeader).toBe(true);

    let cancelledStream = false;
    let pullCount = 0;
    const chunkStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        controller.enqueue(new Uint8Array(600));
        if (pullCount > 10) controller.close();
      },
      cancel() {
        cancelledStream = true;
      },
    });
    await expect(
      readBoundedResponseText(
        "gemini",
        { status: 200, headers: new Headers(), body: chunkStream },
        1024
      )
    ).rejects.toMatchObject({ errorClass: "invalid_response" });
    expect(cancelledStream).toBe(true);
    expect(pullCount).toBeLessThan(4);
  });

  it("P0-05 P1: enforces split default ceilings (2 MiB completion / 4 MiB discovery / 10 MiB OpenRouter / 64 KiB error), gzip decompressed size, identity encoding on custom URLs, and bounded SSE frames", async () => {
    expect(DEFAULT_MAX_COMPLETION_JSON_BYTES).toBe(2 * 1024 * 1024);
    expect(DEFAULT_MAX_DISCOVERY_JSON_BYTES).toBe(4 * 1024 * 1024);
    expect(OPENROUTER_MAX_DISCOVERY_JSON_BYTES).toBe(10 * 1024 * 1024);
    expect(DEFAULT_MAX_ERROR_BODY_BYTES).toBe(64 * 1024);
    expect(DEFAULT_MAX_SSE_EVENT_BYTES).toBe(512 * 1024);

    // Arbitrary workspace/auth overrides cannot exceed hard security ceilings
    expect(resolveBoundedByteLimit(500 * 1024 * 1024, DEFAULT_MAX_COMPLETION_JSON_BYTES)).toBe(
      DEFAULT_MAX_COMPLETION_JSON_BYTES
    );
    expect(resolveBoundedByteLimit(1024, DEFAULT_MAX_COMPLETION_JSON_BYTES)).toBe(1024);

    // Custom OpenAI-compatible & overridden endpoints force Accept-Encoding: identity even if extraHeaders tries gzip
    const generic = new GenericOpenAiCompatAdapter() as unknown as {
      buildHeaders: (
        auth: { apiKey?: string; baseUrl?: string; extraHeaders?: Record<string, string> },
        jsonBody?: boolean
      ) => Record<string, string>;
    };
    const customHeaders = generic.buildHeaders(
      {
        apiKey: "k_test",
        baseUrl: "https://custom.example.com/v1",
        extraHeaders: { "Accept-Encoding": "gzip, br" },
      },
      true
    );
    expect(customHeaders["Accept-Encoding"]).toBe("identity");

    // Verify OpenRouter retains 10 MiB discovery cap while Groq stays at 4 MiB
    const capturedCaps: Array<{ url: string; ceiling?: number }> = [];
    class SpyOpenRouter extends OpenRouterAdapter {
      protected override async fetchJson<T>(
        url: string,
        _init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
        _auth: Record<string, unknown>,
        limits?: { defaultMaxBytes?: number; hardCeilingBytes?: number }
      ): Promise<{ data: T; headers: Headers }> {
        capturedCaps.push({ url, ceiling: limits?.hardCeilingBytes });
        return { data: { data: [] } as T, headers: new Headers() };
      }
    }
    class SpyGroq extends GroqAdapter {
      protected override async fetchJson<T>(
        url: string,
        _init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
        _auth: Record<string, unknown>,
        limits?: { defaultMaxBytes?: number; hardCeilingBytes?: number }
      ): Promise<{ data: T; headers: Headers }> {
        capturedCaps.push({ url, ceiling: limits?.hardCeilingBytes });
        return {
          data: { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] } as T,
          headers: new Headers(),
        };
      }
    }
    await new SpyOpenRouter().discoverModels({ apiKey: "or_key" });
    await new SpyGroq().complete(
      { externalModelId: "llama", messages: [{ role: "user", parts: [{ type: "text", text: "hi" }] }] },
      { apiKey: "gq_key" }
    );
    expect(capturedCaps).toEqual([
      { url: "https://openrouter.ai/api/v1/models", ceiling: OPENROUTER_MAX_DISCOVERY_JSON_BYTES },
      { url: "https://api.groq.com/openai/v1/chat/completions", ceiling: DEFAULT_MAX_COMPLETION_JSON_BYTES },
    ]);

    // Real gzip HTTP server: small compressed wire bytes (< 200B), huge decompressed payload (> 2 KiB cap)
    const repeated = JSON.stringify({ payload: "A".repeat(8192) });
    const gz = gzipSync(Buffer.from(repeated, "utf8"));
    expect(gz.byteLength).toBeLessThan(300);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(gz.byteLength),
      });
      res.end(gz);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const gzRes = await fetch(`http://127.0.0.1:${addr.port}/`);
      await expect(
        readBoundedResponseText("groq", gzRes, 2048)
      ).rejects.toMatchObject({ errorClass: "invalid_response" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Oversized SSE frame aborts cleanly BEFORE EventSourceParserStream buffers entire frame
    let cancelledSse = false;
    const hugeLine = `data: {"delta":"${"X".repeat(2048)}"}\n\n`;
    const enc = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode(hugeLine));
      },
      cancel() {
        cancelledSse = true;
      },
    });
    const iter = parseSseDataEvents("openai_compat", sseBody, undefined, { maxEventBytes: 512 });
    const iterator = iter[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toMatchObject({ errorClass: "invalid_response" });
    expect(cancelledSse).toBe(true);
  });

  it("normalizes OpenRouter per-token USD strings to verified per-million USD rates without inventing free tiers", () => {
    expect(
      normalizeOpenRouterPricing({ prompt: "0.0000015", completion: "0.000006" })
    ).toEqual({
      promptPerMillionUsd: 1.5,
      completionPerMillionUsd: 6,
      currency: "USD",
      pricingSource: "openrouter_models_api",
    });

    expect(normalizeOpenRouterPricing({ prompt: "0", completion: "0" })).toEqual({
      verifiedFree: true,
      promptPerMillionUsd: 0,
      completionPerMillionUsd: 0,
      currency: "USD",
      pricingSource: "openrouter_models_api",
    });

    expect(normalizeOpenRouterPricing({ prompt: "-1", completion: "-1" })).toBeNull();
    expect(normalizeOpenRouterPricing({ prompt: "0.000001" })).toBeNull();
    expect(normalizeOpenRouterPricing(null)).toBeNull();
  });
});
