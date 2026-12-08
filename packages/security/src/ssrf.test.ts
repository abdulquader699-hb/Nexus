import http from "node:http";
import { fetch as undiciFetch } from "undici";
import { describe, expect, it } from "vitest";
import {
  assertNoRedirectStatus,
  createPinnedSsrfDispatcher,
  isBlockedIpAddress,
  safeExternalFetch,
  SsrfValidationError,
  validateExternalEndpointUrl,
  validateIsolatedOllamaUrl,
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
      "::",
      "::1",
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

    // Public IPs must remain permitted
    expect(isBlockedIpAddress("1.1.1.1").blocked).toBe(false);
    expect(isBlockedIpAddress("2606:4700:4700::1111").blocked).toBe(false);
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
});
