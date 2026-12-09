import http from "node:http";
import { fetch as undiciFetch, Response as UndiciResponse } from "undici";
import { describe, expect, it } from "vitest";
import {
  assertNoRedirectStatus,
  createPinnedSsrfDispatcher,
  isBlockedIpAddress,
  safeExternalFetch,
  SsrfValidationError,
  validateExternalEndpointUrl,
  validateIsolatedOllamaUrl,
  withSafeExternalFetch,
} from "./ssrf.js";

describe("SSRF validation, IPv4/IPv6/mapped blocking, DNS rebinding, redirects & Ollama isolation", () => {
  it("blocks private, loopback, link-local/metadata, multicast, reserved, and IPv4-mapped IPv6 addresses", () => {
    const blocked = [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.5.4",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "240.0.0.1",
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.1",
      "::",
      "::1",
      "0100::1",
      "2001::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "2001:2::1",
      "2001:db8::1",
      "2002:7f00:1::1",
      "2002:a9fe:a9fe::1",
      "fe80::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "::ffff:a9fe:a9fe",
      "fe80::1%eth0",
    ];
    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip).blocked, `expected ${ip} to be blocked`).toBe(true);
    }

    // Public IPs (including public 2001:: addresses outside Teredo/bench/doc) must remain permitted
    expect(isBlockedIpAddress("1.1.1.1").blocked).toBe(false);
    expect(isBlockedIpAddress("2606:4700:4700::1111").blocked).toBe(false);
    expect(isBlockedIpAddress("2001:4860:4860::8888").blocked).toBe(false);
  });

  it("enforces HTTPS, blocks embedded credentials, and rejects DNS returning any private IP", async () => {
    await expect(validateExternalEndpointUrl("http://integrate.api.nvidia.com/v1")).rejects.toThrow(
      SsrfValidationError
    );
    await expect(
      validateExternalEndpointUrl("https://user:pass@integrate.api.nvidia.com/v1")
    ).rejects.toThrow(SsrfValidationError);
    await expect(validateExternalEndpointUrl("https://localhost/v1")).rejects.toThrow(
      SsrfValidationError
    );
    await expect(validateExternalEndpointUrl("https://host.docker.internal/v1")).rejects.toThrow(
      SsrfValidationError
    );

    // DNS rebinding / mixed A+AAAA check: if second record is private, whole host is rejected
    await expect(
      validateExternalEndpointUrl("https://api.example.com/v1", async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ])
    ).rejects.toThrow(/blocked/i);
  });

  it("pins validated IP in undici dispatcher so second DNS resolution / rebinding cannot happen", async () => {
    let lookupCalls = 0;
    const validated = await validateExternalEndpointUrl("https://api.example.com/v1", async () => {
      lookupCalls += 1;
      if (lookupCalls === 1) return [{ address: "93.184.216.34", family: 4 }];
      // Simulated DNS rebinding on any hypothetical second lookup would return 127.0.0.1
      return [{ address: "127.0.0.1", family: 4 }];
    });

    expect(lookupCalls).toBe(1);
    expect(validated.pinnedIp).toBe("93.184.216.34");

    const dispatcher = createPinnedSsrfDispatcher({
      pinnedIp: validated.pinnedIp,
      expectedHostname: validated.hostname,
      connectTimeoutMs: 1000,
      headersTimeoutMs: 1000,
      bodyTimeoutMs: 1000,
    });

    // Dispatcher rejects hostname mismatch (e.g. if redirected/rebound to another host)
    await expect(
      undiciFetch("https://other.example.com/v1", { dispatcher, redirect: "manual" })
    ).rejects.toThrow();
    await dispatcher.close();
  });

  it("rejects HTTP 3xx redirects without following them", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };

    try {
      // safeExternalFetch blocks loopback/HTTP before connecting
      await expect(
        safeExternalFetch(`http://127.0.0.1:${addr.port}/v1/models`)
      ).rejects.toThrow(SsrfValidationError);

      // Manual redirect check explicitly rejects 302 without following Location
      const rawRes = await undiciFetch(`http://127.0.0.1:${addr.port}/v1/models`, {
        redirect: "manual",
      });
      expect(() => assertNoRedirectStatus(rawRes.status)).toThrow(SsrfValidationError);
      await rawRes.body?.cancel();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("isolates local Ollama configuration strictly from generic custom endpoints", () => {
    expect(() =>
      validateIsolatedOllamaUrl("http://127.0.0.1:11434/api/tags", {
        enabled: false,
        configuredBaseUrl: "http://127.0.0.1:11434",
        allowDockerHost: false,
      })
    ).toThrow(/disabled/i);

    const ok = validateIsolatedOllamaUrl("http://127.0.0.1:11434/api/tags", {
      enabled: true,
      configuredBaseUrl: "http://127.0.0.1:11434",
      allowDockerHost: false,
    });
    expect(ok.pathname).toBe("/api/tags");

    // Docker host blocked unless explicitly enabled
    expect(() =>
      validateIsolatedOllamaUrl("http://host.docker.internal:11434/api/tags", {
        enabled: true,
        configuredBaseUrl: "http://host.docker.internal:11434",
        allowDockerHost: false,
      })
    ).toThrow(/not permitted/i);

    // Explicit Docker host exception works ONLY for Ollama helper
    const dockerOk = validateIsolatedOllamaUrl("http://host.docker.internal:11434/api/tags", {
      enabled: true,
      configuredBaseUrl: "http://host.docker.internal:11434",
      allowDockerHost: true,
    });
    expect(dockerOk.hostname).toBe("host.docker.internal");
  });

  it("P0-04: closes Undici dispatcher deterministically across OK reads, handler errors, stream EOF, stream cancel, and redirects", async () => {
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
    let closeCount = 0;
    const createDispatcher = () => ({
      close: async () => {
        closeCount += 1;
      },
    });

    // 1. withSafeExternalFetch 200 OK closes dispatcher
    const bodyText = await withSafeExternalFetch(
      "https://api.example.com/ok",
      { method: "GET" },
      {
        dnsLookup: publicDns,
        createDispatcher,
        fetchImpl: (async () =>
          new UndiciResponse(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof undiciFetch,
      },
      async (res) => res.text()
    );
    expect(bodyText).toContain("ok");
    expect(closeCount).toBe(1);

    // 2. withSafeExternalFetch throwing inside handler still closes dispatcher
    await expect(
      withSafeExternalFetch(
        "https://api.example.com/err",
        { method: "GET" },
        {
          dnsLookup: publicDns,
          createDispatcher,
          fetchImpl: (async () => new UndiciResponse("boom", { status: 500 })) as unknown as typeof undiciFetch,
        },
        async () => {
          throw new Error("handler failed");
        }
      )
    ).rejects.toThrow("handler failed");
    expect(closeCount).toBe(2);

    // 3. safeExternalFetch stream consumed to EOF closes dispatcher
    const streamRes = await safeExternalFetch(
      "https://api.example.com/stream-eof",
      { method: "GET" },
      {
        dnsLookup: publicDns,
        createDispatcher,
        fetchImpl: (async () => new UndiciResponse("hello-sse", { status: 200 })) as unknown as typeof undiciFetch,
      }
    );
    expect(await streamRes.text()).toBe("hello-sse");
    expect(closeCount).toBe(3);

    // 4. safeExternalFetch stream cancelled early closes dispatcher
    const slowStream = new globalThis.ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("chunk1"));
      },
    });
    const cancelRes = await safeExternalFetch(
      "https://api.example.com/stream-cancel",
      { method: "GET" },
      {
        dnsLookup: publicDns,
        createDispatcher,
        fetchImpl: (async () =>
          new UndiciResponse(slowStream as unknown as ConstructorParameters<typeof UndiciResponse>[0], {
            status: 200,
          })) as unknown as typeof undiciFetch,
      }
    );
    await cancelRes.body?.cancel();
    expect(closeCount).toBe(4);

    // 5. Redirect 302 rejected closes dispatcher
    await expect(
      safeExternalFetch(
        "https://api.example.com/redir",
        { method: "GET" },
        {
          dnsLookup: publicDns,
          createDispatcher,
          fetchImpl: (async () =>
            new UndiciResponse(null, { status: 302, headers: { Location: "https://127.0.0.1" } })) as unknown as typeof undiciFetch,
        }
      )
    ).rejects.toThrow(SsrfValidationError);
    expect(closeCount).toBe(5);
  });
});
