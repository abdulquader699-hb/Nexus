import { describe, expect, it } from "vitest";
import {
  classifyHttpError,
  DeterministicTestAdapter,
  GenericOpenAiCompatAdapter,
  GroqAdapter,
  OpenRouterAdapter,
  parseRetryAfterSeconds,
  ProviderAdapterError,
  readBoundedResponseText,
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
});
