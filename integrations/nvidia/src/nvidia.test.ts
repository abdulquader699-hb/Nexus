import { describe, expect, it } from "vitest";
import type { AdapterAuthContext } from "@nexus/provider-adapters";
import { NvidiaNimAdapter } from "./index.js";

class MockNvidiaNimAdapter extends NvidiaNimAdapter {
  constructor(
    private readonly mockJsonHandler: (url: string, headers: Record<string, string>) => unknown,
    private readonly mockSseChunks: string[] = []
  ) {
    super();
  }

  protected override async fetchJson<T>(
    url: string,
    init: { method: "GET" | "POST"; headers?: Record<string, string> },
    _auth: AdapterAuthContext
  ): Promise<{ data: T; headers: Headers }> {
    const data = this.mockJsonHandler(url, init.headers ?? {}) as T;
    return { data, headers: new Headers({ "x-ratelimit-remaining-requests": "39" }) };
  }

  protected override async openStreamResponse(
    _url: string,
    _init: { headers: Record<string, string>; body: string; signal?: AbortSignal },
    _auth: AdapterAuthContext
  ) {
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
      headers: { "content-type": "text/event-stream", "x-ratelimit-remaining-requests": "38" },
    }) as unknown as Awaited<ReturnType<NvidiaNimAdapter["openStreamResponse"]>>;
  }
}

describe("NvidiaNimAdapter contract & SSRF boundary", () => {
  it("normalizes /v1/models without inventing missing contextWindow or capabilities", async () => {
    const adapter = new MockNvidiaNimAdapter((url, headers) => {
      expect(url).toBe("https://integrate.api.nvidia.com/v1/models");
      expect(headers.Authorization).toBe("Bearer nvapi-mock");
      return {
        data: [{ id: "nvidia/llama-3.3-nemotron-super-49b-v1", owned_by: "nvidia" }],
      };
    });

    const models = await adapter.discoverModels({ apiKey: "nvapi-mock" });
    expect(models).toHaveLength(1);
    expect(models[0]!.externalModelId).toBe("nvidia/llama-3.3-nemotron-super-49b-v1");
    expect(models[0]!.contextWindow).toBeNull();
    expect(models[0]!.metadataCapabilities).toEqual([]);
  });

  it("streams SSE tokens, emits inert tool_call_delta without executing, and records usage", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Nemotron "}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"noop","arguments":"{}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"ready."},"finish_reason":"stop"}],"usage":{"prompt_tokens":9,"completion_tokens":2,"total_tokens":11}}\n\n',
      "data: [DONE]\n\n",
    ];
    const adapter = new MockNvidiaNimAdapter(() => ({}), sse);

    const events = [];
    for await (const ev of adapter.streamComplete(
      {
        externalModelId: "nvidia/llama-3.3-nemotron-super-49b-v1",
        messages: [{ role: "user", parts: [{ type: "text", text: "Hello" }] }],
      },
      { apiKey: "nvapi-mock" }
    )) {
      events.push(ev);
    }

    expect(events.filter((e) => e.type === "token").map((e) => e.delta).join("")).toBe(
      "Nemotron ready."
    );
    expect(events.some((e) => e.type === "tool_call_delta")).toBe(true);
    expect(events.some((e) => e.type === "usage" && e.usage.totalTokens === 11)).toBe(true);
    expect(events[events.length - 1]?.type).toBe("done");
  });

  it("rejects private SSRF baseUrl override through Stage 1 safeExternalFetch", async () => {
    const realAdapter = new NvidiaNimAdapter();
    await expect(
      realAdapter.discoverModels({ apiKey: "nvapi-mock", baseUrl: "https://10.0.0.5/v1" })
    ).rejects.toMatchObject({ errorClass: "ssrf_blocked" });
  });
});
