import { describe, expect, it } from "vitest";
import type { AdapterAuthContext } from "@nexus/provider-adapters";
import { buildGeminiRequestBody, GeminiNativeAdapter, normalizeGeminiModelName } from "./index.js";

class MockGeminiNativeAdapter extends GeminiNativeAdapter {
  public seenUrls: string[] = [];
  public seenHeaders: Array<Record<string, string>> = [];

  constructor(
    private readonly mockJsonHandler: (url: string) => unknown,
    private readonly mockSseChunks: string[] = []
  ) {
    super();
  }

  protected override async fetchJson<T>(
    url: string,
    init: { method: "GET" | "POST"; headers: Record<string, string> },
    _auth: AdapterAuthContext
  ): Promise<{ data: T; headers: Headers }> {
    this.seenUrls.push(url);
    this.seenHeaders.push(init.headers);
    return { data: this.mockJsonHandler(url) as T, headers: new Headers() };
  }

  protected override async openStreamResponse(
    url: string,
    init: { headers: Record<string, string>; body: string; signal?: AbortSignal },
    _auth: AdapterAuthContext
  ) {
    this.seenUrls.push(url);
    this.seenHeaders.push(init.headers);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const chunk of this.mockSseChunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }) as unknown as Awaited<ReturnType<GeminiNativeAdapter["openStreamResponse"]>>;
  }
}

describe("GeminiNativeAdapter v1beta contract & SSRF boundary", () => {
  it("normalizes Gemini model discovery via x-goog-api-key header (never query param)", async () => {
    const adapter = new MockGeminiNativeAdapter(() => ({
      models: [
        {
          name: "models/gemini-2.5-flash",
          displayName: "Gemini 2.5 Flash",
          version: "001",
          inputTokenLimit: 1048576,
          outputTokenLimit: 65536,
          supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
        },
        {
          name: "models/text-embedding-004",
          supportedGenerationMethods: ["embedContent"],
        },
      ],
    }));

    const models = await adapter.discoverModels({ apiKey: "AIzaMockTestKey" });
    expect(adapter.seenUrls[0]).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=100");
    expect(adapter.seenUrls[0]).not.toContain("AIzaMockTestKey");
    expect(adapter.seenHeaders[0]?.["x-goog-api-key"]).toBe("AIzaMockTestKey");

    // Filters out embedding-only model, normalizes ID, and attaches metadata streaming evidence
    expect(models).toHaveLength(1);
    expect(models[0]!.externalModelId).toBe("gemini-2.5-flash");
    expect(models[0]!.contextWindow).toBe(1048576);
    expect(models[0]!.metadataCapabilities[0]?.capability).toBe("streaming");
    expect(models[0]!.metadataCapabilities[0]?.state).toBe("supported");
    expect(models[0]!.metadataCapabilities[0]?.verificationMethod).toBe("provider_api_metadata");
  });

  it("maps native Gemini systemInstruction, inlineData, and parses streamGenerateContent SSE", async () => {
    const payload = buildGeminiRequestBody({
      externalModelId: "gemini-2.5-flash",
      messages: [
        { role: "system", parts: [{ type: "text", text: "Be concise." }] },
        {
          role: "user",
          parts: [
            { type: "text", text: "Inspect image" },
            { type: "image_base64", mimeType: "image/png", base64Data: "AAAA" },
          ],
        },
      ],
      temperature: 0.2,
    });
    expect(payload.systemInstruction).toBeDefined();
    expect(normalizeGeminiModelName("models/gemini-2.5-flash")).toBe("gemini-2.5-flash");

    const sse = [
      'data: {"candidates":[{"content":{"parts":[{"text":"Gemini "}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"noop","args":{"x":1}}}]}},{"content":{"parts":[]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"native."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":3,"totalTokenCount":8}}\n\n',
    ];
    const adapter = new MockGeminiNativeAdapter(() => ({}), sse);

    const events = [];
    for await (const ev of adapter.streamComplete(
      {
        externalModelId: "gemini-2.5-flash",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hello" }] }],
      },
      { apiKey: "AIzaMockTestKey" }
    )) {
      events.push(ev);
    }

    expect(adapter.seenUrls[0]).toContain(":streamGenerateContent?alt=sse");
    expect(events.filter((e) => e.type === "token").map((e) => e.delta).join("")).toBe(
      "Gemini native."
    );
    expect(events.some((e) => e.type === "tool_call_delta" && e.name === "noop")).toBe(true);
    expect(events.some((e) => e.type === "usage" && e.usage.totalTokens === 8)).toBe(true);
  });

  it("blocks private/SSRF baseUrl override", async () => {
    const realGemini = new GeminiNativeAdapter();
    await expect(
      realGemini.discoverModels({ apiKey: "AIzaMock", baseUrl: "https://169.254.169.254/v1beta" })
    ).rejects.toMatchObject({ errorClass: "ssrf_blocked" });
  });
});
