import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OllamaLocalAdapter } from "./index.js";

describe("OllamaLocalAdapter contract & isolation boundary", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/api/tags" && req.method === "GET") {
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
});
