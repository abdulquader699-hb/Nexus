import { z } from "zod";
import {
  classifyHttpError,
  DEFAULT_MAX_COMPLETION_JSON_BYTES,
  DEFAULT_MAX_DISCOVERY_JSON_BYTES,
  DEFAULT_MAX_ERROR_BODY_BYTES,
  extractRateLimitSnapshot,
  mapMessagesToOpenAi,
  normalizeFetchFailure,
  parseSseDataEvents,
  ProviderAdapterError,
  readBoundedResponseText,
  resolveBoundedByteLimit,
  type AdapterAuthContext,
  type AdapterCompletionRequest,
  type AdapterCompletionResponse,
  type AdapterProbeRequest,
  type AdapterStreamEvent,
  type CapabilityProbeReport,
  type DiscoveredModel,
  type ProviderAdapter,
} from "@nexus/provider-adapters";
import {
  assertNoRedirectStatus,
  loadOllamaIsolationConfig,
  validateIsolatedOllamaUrl,
  type OllamaIsolationConfig,
} from "@nexus/security";
import type { CapabilityEvidenceDto, CapabilityName } from "@nexus/shared-types";

const OllamaTagsSchema = z.object({
  models: z
    .array(
      z.object({
        name: z.string().min(1),
        model: z.string().optional(),
        size: z.number().optional(),
        digest: z.string().optional(),
        details: z
          .object({
            parameter_size: z.string().optional(),
            quantization_level: z.string().optional(),
            family: z.string().optional(),
          })
          .optional(),
      })
    )
    .default([]),
});

const OllamaPsSchema = z.object({
  models: z
    .array(
      z.object({
        name: z.string().min(1),
        size: z.number().optional(),
        size_vram: z.number().optional(),
        expires_at: z.string().optional(),
      })
    )
    .default([]),
});

const OllamaOpenAiChatSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullable().optional() }).optional(),
        finish_reason: z.string().nullable().optional(),
      })
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().optional(),
      completion_tokens: z.number().int().optional(),
      total_tokens: z.number().int().optional(),
    })
    .optional(),
});

const OllamaOpenAiStreamChunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z.object({ content: z.string().nullable().optional() }).optional(),
        finish_reason: z.string().nullable().optional(),
      })
    )
    .optional(),
  usage: z
    .object({
      prompt_tokens: z.number().int().optional(),
      completion_tokens: z.number().int().optional(),
      total_tokens: z.number().int().optional(),
    })
    .nullable()
    .optional(),
});

export interface OllamaLoadedModelStatus {
  name: string;
  sizeBytes: number | null;
  sizeVramBytes: number | null;
  expiresAt: string | null;
}

/**
 * Isolated Local Ollama Adapter.
 * Strictly gated by NEXUS_ENABLE_LOCAL_OLLAMA=true and OLLAMA_BASE_URL via Stage 1 validateIsolatedOllamaUrl.
 */
export class OllamaLocalAdapter implements ProviderAdapter {
  readonly providerKey = "ollama" as const;
  private readonly isolationConfigProvider: () => OllamaIsolationConfig;

  constructor(configProvider: () => OllamaIsolationConfig = () => loadOllamaIsolationConfig()) {
    this.isolationConfigProvider = configProvider;
  }

  protected async isolatedFetch(
    auth: AdapterAuthContext,
    path: string,
    init: { method: "GET" | "POST"; body?: string; signal?: AbortSignal }
  ): Promise<Response> {
    try {
      const config = this.isolationConfigProvider();
      const targetBase = (auth.baseUrl ?? config.configuredBaseUrl).trim().replace(/\/+$/, "");
      const validatedUrl = validateIsolatedOllamaUrl(`${targetBase}${path}`, config);

      const totalTimeoutMs = auth.totalTimeoutMs ?? 120_000;
      const timeoutSignal = AbortSignal.timeout(totalTimeoutMs);
      const signal = init.signal
        ? AbortSignal.any([init.signal, timeoutSignal])
        : timeoutSignal;

      const response = await fetch(validatedUrl, {
        method: init.method,
        headers: {
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...(auth.extraHeaders ?? {}),
          "Accept-Encoding": "identity",
        },
        body: init.body,
        redirect: "manual",
        signal,
      });

      assertNoRedirectStatus(response.status);
      return response;
    } catch (err) {
      throw normalizeFetchFailure("ollama", err, init.signal);
    }
  }

  async discoverModels(auth: AdapterAuthContext, signal?: AbortSignal): Promise<DiscoveredModel[]> {
    const res = await this.isolatedFetch(auth, "/api/tags", { method: "GET", signal });
    const cap = res.ok
      ? resolveBoundedByteLimit(
          auth.maxResponseBytes,
          DEFAULT_MAX_DISCOVERY_JSON_BYTES,
          DEFAULT_MAX_DISCOVERY_JSON_BYTES
        )
      : DEFAULT_MAX_ERROR_BODY_BYTES;
    const text = await readBoundedResponseText("ollama", res, cap, signal);
    if (!res.ok) {
      throw classifyHttpError("ollama", res.status, res.headers, text);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (parseErr) {
      throw new ProviderAdapterError({
        providerKey: "ollama",
        errorClass: "invalid_response",
        httpStatus: res.status,
        message: "Ollama /api/tags returned non-JSON response.",
        retryablePreFirstToken: false,
        cause: parseErr,
      });
    }

    const parsed = OllamaTagsSchema.safeParse(json);
    if (!parsed.success) {
      throw new ProviderAdapterError({
        providerKey: "ollama",
        errorClass: "invalid_response",
        message: "Ollama /api/tags response failed schema validation.",
        retryablePreFirstToken: false,
      });
    }

    return parsed.data.models.map((m) => ({
      providerKey: "ollama",
      externalModelId: m.name,
      displayName: m.name,
      version: m.digest ?? null,
      contextWindow: null, // /api/tags does not guarantee runtime num_ctx
      pricingMetadata: m.details ? { ...m.details, sizeBytes: m.size ?? null } : null,
      metadataCapabilities: [],
    }));
  }

  async listLoadedModels(
    auth: AdapterAuthContext,
    signal?: AbortSignal
  ): Promise<OllamaLoadedModelStatus[]> {
    const res = await this.isolatedFetch(auth, "/api/ps", { method: "GET", signal });
    const cap = res.ok
      ? resolveBoundedByteLimit(
          auth.maxResponseBytes,
          DEFAULT_MAX_DISCOVERY_JSON_BYTES,
          DEFAULT_MAX_DISCOVERY_JSON_BYTES
        )
      : DEFAULT_MAX_ERROR_BODY_BYTES;
    const text = await readBoundedResponseText("ollama", res, cap, signal);
    if (!res.ok) {
      throw classifyHttpError("ollama", res.status, res.headers, text);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (parseErr) {
      throw new ProviderAdapterError({
        providerKey: "ollama",
        errorClass: "invalid_response",
        httpStatus: res.status,
        message: "Ollama /api/ps returned non-JSON response.",
        retryablePreFirstToken: false,
        cause: parseErr,
      });
    }

    const parsed = OllamaPsSchema.safeParse(json);
    if (!parsed.success) {
      throw new ProviderAdapterError({
        providerKey: "ollama",
        errorClass: "invalid_response",
        message: "Ollama /api/ps response failed schema validation.",
        retryablePreFirstToken: false,
      });
    }

    return parsed.data.models.map((m) => ({
      name: m.name,
      sizeBytes: m.size ?? null,
      sizeVramBytes: m.size_vram ?? null,
      expiresAt: m.expires_at ?? null,
    }));
  }

  async complete(
    req: AdapterCompletionRequest,
    auth: AdapterAuthContext
  ): Promise<AdapterCompletionResponse> {
    const started = Date.now();
    const res = await this.isolatedFetch(auth, "/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: req.externalModelId,
        messages: mapMessagesToOpenAi(req.messages),
        stream: false,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.maxOutputTokens !== undefined ? { max_tokens: req.maxOutputTokens } : {}),
      }),
      signal: req.abortSignal,
    });

    const cap = res.ok
      ? resolveBoundedByteLimit(
          auth.maxResponseBytes,
          DEFAULT_MAX_COMPLETION_JSON_BYTES,
          DEFAULT_MAX_COMPLETION_JSON_BYTES
        )
      : DEFAULT_MAX_ERROR_BODY_BYTES;
    const text = await readBoundedResponseText("ollama", res, cap, req.abortSignal);
    if (!res.ok) {
      throw classifyHttpError("ollama", res.status, res.headers, text);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (parseErr) {
      throw new ProviderAdapterError({
        providerKey: "ollama",
        errorClass: "invalid_response",
        httpStatus: res.status,
        message: "Ollama /v1/chat/completions returned non-JSON response.",
        retryablePreFirstToken: false,
        cause: parseErr,
      });
    }

    const parsed = OllamaOpenAiChatSchema.safeParse(json);
    if (!parsed.success) {
      throw new ProviderAdapterError({
        providerKey: "ollama",
        errorClass: "invalid_response",
        message: "Ollama /v1/chat/completions response failed schema validation.",
        retryablePreFirstToken: false,
      });
    }

    const choice = parsed.data.choices[0]!;
    return {
      providerKey: "ollama",
      externalModelId: parsed.data.model ?? req.externalModelId,
      content: choice.message?.content ?? "",
      finishReason: choice.finish_reason ?? null,
      usage: {
        promptTokens: parsed.data.usage?.prompt_tokens ?? null,
        completionTokens: parsed.data.usage?.completion_tokens ?? null,
        totalTokens: parsed.data.usage?.total_tokens ?? null,
      },
      latencyMs: Date.now() - started,
      rawRateLimitSnapshot: extractRateLimitSnapshot(res.headers),
    };
  }

  async *streamComplete(
    req: AdapterCompletionRequest,
    auth: AdapterAuthContext
  ): AsyncIterable<AdapterStreamEvent> {
    const started = Date.now();
    const res = await this.isolatedFetch(auth, "/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: req.externalModelId,
        messages: mapMessagesToOpenAi(req.messages),
        stream: true,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.maxOutputTokens !== undefined ? { max_tokens: req.maxOutputTokens } : {}),
      }),
      signal: req.abortSignal,
    });

    if (!res.ok) {
      const text = await readBoundedResponseText(
        "ollama",
        res,
        DEFAULT_MAX_ERROR_BODY_BYTES,
        req.abortSignal
      ).catch(() => "");
      throw classifyHttpError("ollama", res.status, res.headers, text);
    }

    let lastFinishReason: string | null = null;
    try {
      for await (const rawData of parseSseDataEvents("ollama", res.body, req.abortSignal, {
        maxEventBytes: auth.maxSseEventBytes,
      })) {
        let json: unknown;
        try {
          json = JSON.parse(rawData);
        } catch (err) {
          throw new ProviderAdapterError({
            providerKey: "ollama",
            errorClass: "invalid_response",
            message: "Ollama emitted malformed SSE JSON frame.",
            retryablePreFirstToken: false,
            cause: err,
          });
        }
        const chunk = OllamaOpenAiStreamChunkSchema.safeParse(json);
        if (!chunk.success) continue;
        const choice = chunk.data.choices?.[0];
        if (choice?.delta?.content) {
          yield { type: "token", delta: choice.delta.content };
        }
        if (choice?.finish_reason) {
          lastFinishReason = choice.finish_reason;
        }
        if (chunk.data.usage) {
          yield {
            type: "usage",
            usage: {
              promptTokens: chunk.data.usage.prompt_tokens ?? null,
              completionTokens: chunk.data.usage.completion_tokens ?? null,
              totalTokens: chunk.data.usage.total_tokens ?? null,
            },
          };
        }
      }
    } finally {
      await res.body?.cancel().catch(() => undefined);
    }

    yield {
      type: "done",
      finishReason: lastFinishReason,
      latencyMs: Date.now() - started,
      rateLimitSnapshot: {},
    };
  }

  async probeCapabilities(
    req: AdapterProbeRequest,
    auth: AdapterAuthContext
  ): Promise<CapabilityProbeReport> {
    const requested: CapabilityName[] = req.capabilitiesToProbe ?? ["streaming"];
    const evidence: CapabilityEvidenceDto[] = [];
    if (requested.includes("streaming")) {
      const started = Date.now();
      try {
        let sawStream = false;
        for await (const ev of this.streamComplete(
          {
            externalModelId: req.externalModelId,
            messages: [{ role: "user", parts: [{ type: "text", text: "ok" }] }],
            maxOutputTokens: 4,
            abortSignal: req.abortSignal,
          },
          auth
        )) {
          if (ev.type === "token" || ev.type === "done") sawStream = true;
        }
        evidence.push({
          capability: "streaming",
          state: sawStream ? "supported" : "unknown",
          verificationMethod: "live_probe",
          evidenceSummary: sawStream ? "Ollama SSE stream succeeded." : "Empty stream.",
          verifiedAt: new Date().toISOString(),
          measuredLatencyMs: Date.now() - started,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        evidence.push({
          capability: "streaming",
          state: "unsupported",
          verificationMethod: "live_probe",
          evidenceSummary: `Streaming probe failed: ${msg.slice(0, 180)}`,
          verifiedAt: new Date().toISOString(),
          measuredLatencyMs: Date.now() - started,
        });
      }
    }
    for (const cap of requested) {
      if (cap === "streaming") continue;
      evidence.push({
        capability: cap,
        state: "unknown",
        verificationMethod: "unverified",
        evidenceSummary: `Capability "${cap}" has not been probed yet.`,
        verifiedAt: null,
        measuredLatencyMs: null,
      });
    }
    return {
      providerKey: "ollama",
      externalModelId: req.externalModelId,
      evidence,
    };
  }
}
