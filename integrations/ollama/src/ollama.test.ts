import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OllamaLocalAdapter } from "./index.js";

describe("OllamaLocalAdapter contract & isolation boundary", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/api/tags" && req.method === "GET") {
        expect(req.headers["accept-encoding"]).toBe("identity");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              {
                name: "qwen2.5-coder:7b",
                size: 4683087332,
                digest: "sha256:abc",
                details: { parameter_size: "7.6B", quantization_level: "Q4_K_M" },
              },
            ],
          })
        );
        return;
      }
      if (req.url === "/oversized/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [], pad: "A".repeat(4096) }));
        return;
      }
      if (req.url === "/malformed/api/ps") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{broken-json");
        return;
      }
      if (req.url === "/malformed/v1/chat/completions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("not-json-at-all");
        return;
      }
      if (req.url === "/errbody/v1/chat/completions") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("E".repeat(80 * 1024));
        return;
      }
      if (req.url === "/hugesse/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: {"choices":[{"delta":{"content":"${"Z".repeat(2048)}"}}]}\n\n`);
        return;
      }
      if (req.url === "/api/ps" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [{ name: "qwen2.5-coder:7b", size: 5100000000, size_vram: 4800000000 }],
          })
        );
        return;
      }
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"Local "}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("blocks Ollama calls when NEXUS_ENABLE_LOCAL_OLLAMA is false", async () => {
    const adapter = new OllamaLocalAdapter(() => ({
      enabled: false,
      configuredBaseUrl: baseUrl,
      allowDockerHost: false,
    }));

    await expect(adapter.discoverModels({})).rejects.toMatchObject({
      errorClass: "ssrf_blocked",
    });
  });

  it("discovers /api/tags, reads /api/ps VRAM telemetry, and streams /v1/chat/completions when enabled", async () => {
    const adapter = new OllamaLocalAdapter(() => ({
      enabled: true,
      configuredBaseUrl: baseUrl,
      allowDockerHost: false,
    }));

    const models = await adapter.discoverModels({});
    expect(models).toHaveLength(1);
    expect(models[0]!.externalModelId).toBe("qwen2.5-coder:7b");
    expect(models[0]!.contextWindow).toBeNull();

    const loaded = await adapter.listLoadedModels({});
    expect(loaded[0]!.sizeVramBytes).toBe(4800000000);

    const tokens: string[] = [];
    for await (const ev of adapter.streamComplete(
      {
        externalModelId: "qwen2.5-coder:7b",
        messages: [{ role: "user", parts: [{ type: "text", text: "ping" }] }],
      },
      {}
    )) {
      if (ev.type === "token") tokens.push(ev.delta);
    }
    expect(tokens.join("")).toBe("Local OK");
  });

  it("P0-05 P1: rejects oversized Ollama bodies, normalizes malformed JSON as invalid_response, and aborts oversized SSE frames", async () => {
    const adapter = new OllamaLocalAdapter(() => ({
      enabled: true,
      configuredBaseUrl: baseUrl,
      allowDockerHost: false,
    }));

    await expect(
      adapter.discoverModels({ baseUrl: `${baseUrl}/oversized`, maxResponseBytes: 1024 })
    ).rejects.toMatchObject({ errorClass: "invalid_response" });

    await expect(
      adapter.listLoadedModels({ baseUrl: `${baseUrl}/malformed` })
    ).rejects.toMatchObject({ errorClass: "invalid_response" });

    await expect(
      adapter.complete(
        {
          externalModelId: "qwen2.5-coder:7b",
          messages: [{ role: "user", parts: [{ type: "text", text: "ping" }] }],
        },
        { baseUrl: `${baseUrl}/malformed` }
      )
    ).rejects.toMatchObject({ errorClass: "invalid_response" });

    await expect(
      (async () => {
        for await (const _ev of adapter.streamComplete(
          {
            externalModelId: "qwen2.5-coder:7b",
            messages: [{ role: "user", parts: [{ type: "text", text: "ping" }] }],
          },
          { baseUrl: `${baseUrl}/errbody` }
        )) {
          // noop
        }
      })()
    ).rejects.toMatchObject({ errorClass: "provider_outage", httpStatus: 500 });

    await expect(
      (async () => {
        for await (const _ev of adapter.streamComplete(
          {
            externalModelId: "qwen2.5-coder:7b",
            messages: [{ role: "user", parts: [{ type: "text", text: "ping" }] }],
          },
          { baseUrl: `${baseUrl}/hugesse`, maxSseEventBytes: 512 }
        )) {
          // noop
        }
      })()
    ).rejects.toMatchObject({ errorClass: "invalid_response" });
  });
});
