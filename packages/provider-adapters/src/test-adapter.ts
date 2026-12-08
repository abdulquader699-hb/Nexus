import {
  ProviderAdapterError,
  type AdapterAuthContext,
  type AdapterCompletionRequest,
  type AdapterCompletionResponse,
  type AdapterProbeRequest,
  type AdapterStreamEvent,
  type CapabilityProbeReport,
  type DiscoveredModel,
  type ProviderAdapter,
} from "./types.js";

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(
        new ProviderAdapterError({
          providerKey: "test_adapter",
          errorClass: "cancelled",
          message: "Test adapter aborted.",
          retryablePreFirstToken: false,
        })
      );
    }
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new ProviderAdapterError({
          providerKey: "test_adapter",
          errorClass: "cancelled",
          message: "Test adapter aborted by client.",
          retryablePreFirstToken: false,
        })
      );
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function throwScenarioFailure(auth: AdapterAuthContext): never {
  const fixture = auth.testFixture ?? {};
  const scenario = fixture.scenario ?? "success";

  switch (scenario) {
    case "rate_limit_429":
      throw new ProviderAdapterError({
        providerKey: "test_adapter",
        errorClass: "rate_limit",
        httpStatus: 429,
        retryAfterSeconds: fixture.retryAfterSeconds ?? 30,
        rateLimitScope: fixture.rateLimitScope ?? "model",
        message: "Deterministic test 429 rate limit.",
        retryablePreFirstToken: true,
        rateLimitSnapshot: { "retry-after": String(fixture.retryAfterSeconds ?? 30) },
      });
    case "quota_exhausted":
      throw new ProviderAdapterError({
        providerKey: "test_adapter",
        errorClass: "quota_exhausted",
        httpStatus: 429,
        retryAfterSeconds: fixture.retryAfterSeconds ?? 300,
        rateLimitScope: "credential",
        message: "Deterministic test quota exhausted.",
        retryablePreFirstToken: true,
      });
    case "provider_5xx":
      throw new ProviderAdapterError({
        providerKey: "test_adapter",
        errorClass: "provider_outage",
        httpStatus: 503,
        message: "Deterministic test 503 outage.",
        retryablePreFirstToken: true,
      });
    case "auth_error":
      throw new ProviderAdapterError({
        providerKey: "test_adapter",
        errorClass: "auth_error",
        httpStatus: 401,
        message: "Deterministic test 401 authentication failure.",
        retryablePreFirstToken: false,
      });
    case "invalid_model":
      throw new ProviderAdapterError({
        providerKey: "test_adapter",
        errorClass: "invalid_model",
        httpStatus: 404,
        message: "Deterministic test 404 invalid model.",
        retryablePreFirstToken: false,
      });
    case "timeout":
      throw new ProviderAdapterError({
        providerKey: "test_adapter",
        errorClass: "timeout",
        message: "Deterministic test connection timeout.",
        retryablePreFirstToken: true,
      });
    case "client_cancel":
      throw new ProviderAdapterError({
        providerKey: "test_adapter",
        errorClass: "cancelled",
        message: "Deterministic test client cancellation.",
        retryablePreFirstToken: false,
      });
    default:
      throw new ProviderAdapterError({
        providerKey: "test_adapter",
        errorClass: "invalid_response",
        message: `Unexpected failure state for scenario ${scenario}`,
        retryablePreFirstToken: false,
      });
  }
}

export class DeterministicTestAdapter implements ProviderAdapter {
  readonly providerKey = "test_adapter" as const;

  async discoverModels(auth: AdapterAuthContext, signal?: AbortSignal): Promise<DiscoveredModel[]> {
    const fixture = auth.testFixture ?? {};
    await delayWithAbort(fixture.delayMs ?? 0, signal);
    if (fixture.scenario && fixture.scenario !== "success") {
      throwScenarioFailure(auth);
    }

    return (
      fixture.models ?? [
        {
          providerKey: "test_adapter",
          externalModelId: "test/deterministic-chat-v1",
          displayName: "Test Adapter Chat v1",
          version: "1.0.0",
          contextWindow: 8192,
          pricingMetadata: null,
          metadataCapabilities: [
            {
              capability: "streaming",
              state: "supported",
              verificationMethod: "provider_api_metadata",
              evidenceSummary: "Test fixture declares SSE streaming support.",
              verifiedAt: new Date().toISOString(),
              measuredLatencyMs: 1,
            },
          ],
        },
      ]
    );
  }

  async complete(
    req: AdapterCompletionRequest,
    auth: AdapterAuthContext
  ): Promise<AdapterCompletionResponse> {
    const started = Date.now();
    const fixture = auth.testFixture ?? {};
    await delayWithAbort(fixture.delayMs ?? 0, req.abortSignal);

    const scenario = fixture.scenario ?? "success";
    if (scenario !== "success") {
      throwScenarioFailure(auth);
    }

    const content = fixture.responseText ?? `Deterministic response for ${req.externalModelId}`;
    return {
      providerKey: "test_adapter",
      externalModelId: req.externalModelId,
      content,
      finishReason: "stop",
      usage: {
        promptTokens: 12,
        completionTokens: content.split(/\s+/).length,
        totalTokens: 12 + content.split(/\s+/).length,
      },
      latencyMs: Date.now() - started,
      rawRateLimitSnapshot: {},
    };
  }

  async *streamComplete(
    req: AdapterCompletionRequest,
    auth: AdapterAuthContext
  ): AsyncIterable<AdapterStreamEvent> {
    const started = Date.now();
    const fixture = auth.testFixture ?? {};
    const scenario = fixture.scenario ?? "success";

    await delayWithAbort(fixture.delayMs ?? 0, req.abortSignal);

    if (scenario !== "success" && scenario !== "mid_stream_failure") {
      throwScenarioFailure(auth);
    }

    const chunks = fixture.streamChunks ?? ["Hello ", "from ", "test ", "adapter."];
    for (let i = 0; i < chunks.length; i++) {
      await delayWithAbort(fixture.delayMs ?? 0, req.abortSignal);
      yield { type: "token", delta: chunks[i]! };
      if (scenario === "mid_stream_failure" && i === 0) {
        throw new ProviderAdapterError({
          providerKey: "test_adapter",
          errorClass: "provider_outage",
          httpStatus: 500,
          message: "Deterministic mid-stream failure after first token.",
          retryablePreFirstToken: false,
        });
      }
    }

    yield {
      type: "usage",
      usage: { promptTokens: 10, completionTokens: chunks.length, totalTokens: 10 + chunks.length },
    };
    yield {
      type: "done",
      finishReason: "stop",
      latencyMs: Date.now() - started,
      rateLimitSnapshot: {},
    };
  }

  async probeCapabilities(
    req: AdapterProbeRequest,
    auth: AdapterAuthContext
  ): Promise<CapabilityProbeReport> {
    await delayWithAbort(auth.testFixture?.delayMs ?? 0, req.abortSignal);
    const now = new Date().toISOString();
    const caps = req.capabilitiesToProbe ?? ["streaming", "tools", "vision", "structured_output"];
    return {
      providerKey: "test_adapter",
      externalModelId: req.externalModelId,
      evidence: caps.map((capability) => ({
        capability,
        state: capability === "streaming" ? "supported" : "unknown",
        verificationMethod: capability === "streaming" ? "live_probe" : "unverified",
        evidenceSummary:
          capability === "streaming"
            ? "Deterministic test stream yielded tokens cleanly."
            : "Not probed in test fixture.",
        verifiedAt: capability === "streaming" ? now : null,
        measuredLatencyMs: capability === "streaming" ? 1 : null,
      })),
    };
  }
}
