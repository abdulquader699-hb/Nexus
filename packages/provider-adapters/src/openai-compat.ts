import { z } from "zod";
import { safeExternalFetch } from "@nexus/security";
import type { CapabilityEvidenceDto, CapabilityName, ProviderKey } from "@nexus/shared-types";
import {
  classifyHttpError,
  DEFAULT_MAX_COMPLETION_JSON_BYTES,
  DEFAULT_MAX_DISCOVERY_JSON_BYTES,
  DEFAULT_MAX_ERROR_BODY_BYTES,
  extractRateLimitSnapshot,
  normalizeFetchFailure,
  parseSseDataEvents,
  performSafeExternalJson,
  readBoundedResponseText,
} from "./http.js";
import {
  ProviderAdapterError,
  type AdapterAuthContext,
  type AdapterCompletionRequest,
  type AdapterCompletionResponse,
  type AdapterMessage,
  type AdapterProbeRequest,
  type AdapterStreamEvent,
  type CapabilityProbeReport,
  type DiscoveredModel,
  type ProviderAdapter,
} from "./types.js";

const OpenAiModelsResponseSchema = z.object({
  data: z.array(
    z
      .object({
        id: z.string().min(1),
        created: z.number().optional(),
        owned_by: z.string().optional(),
        context_window: z.number().int().positive().optional(),
        context_length: z.number().int().positive().optional(),
        pricing: z.record(z.string(), z.unknown()).optional(),
      })
      .passthrough()
  ),
});

const OpenAiChatResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z
          .object({
            content: z.string().nullable().optional(),
          })
          .optional(),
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

const OpenAiStreamChunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullable().optional(),
            tool_calls: z
              .array(
                z.object({
                  index: z.number().int().optional(),
                  id: z.string().optional(),
                  function: z
                    .object({
                      name: z.string().optional(),
                      arguments: z.string().optional(),
                    })
                    .optional(),
                })
              )
              .optional(),
          })
          .optional(),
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

export function mapMessagesToOpenAi(messages: AdapterMessage[]) {
  return messages.map((m) => {
    if (m.parts.length === 1 && m.parts[0]?.type === "text") {
      return { role: m.role, content: m.parts[0].text };
    }
    return {
      role: m.role,
      content: m.parts.map((part) =>
        part.type === "text"
          ? { type: "text", text: part.text }
          : {
              type: "image_url",
              image_url: { url: `data:${part.mimeType};base64,${part.base64Data}` },
            }
      ),
    };
  });
}

export interface OpenAiCompatConfig {
  providerKey: ProviderKey;
  defaultBaseUrl?: string;
  requireApiKey?: boolean;
  includeStreamUsage?: boolean;
  discoveryMaxBytes?: number;
  parseModelExtras?: (
    raw: Record<string, unknown>
  ) => Partial<Pick<DiscoveredModel, "displayName" | "contextWindow" | "pricingMetadata" | "metadataCapabilities">>;
}

export class OpenAiCompatibleAdapter implements ProviderAdapter {
  readonly providerKey: ProviderKey;
  private readonly defaultBaseUrl?: string;
  private readonly requireApiKey: boolean;
  private readonly includeStreamUsage: boolean;
  private readonly discoveryMaxBytes: number;
  private readonly parseModelExtras?: OpenAiCompatConfig["parseModelExtras"];

  constructor(config: OpenAiCompatConfig) {
    this.providerKey = config.providerKey;
    this.defaultBaseUrl = config.defaultBaseUrl;
    this.requireApiKey = config.requireApiKey ?? true;
    this.includeStreamUsage = config.includeStreamUsage ?? true;
    this.discoveryMaxBytes = config.discoveryMaxBytes ?? DEFAULT_MAX_DISCOVERY_JSON_BYTES;
    this.parseModelExtras = config.parseModelExtras;
  }

  protected resolveBaseUrl(auth: AdapterAuthContext): string {
    const raw = (auth.baseUrl ?? this.defaultBaseUrl ?? "").trim().replace(/\/+$/, "");
    if (!raw) {
      throw new ProviderAdapterError({
        providerKey: this.providerKey,
        errorClass: "invalid_response",
        message: `Missing endpoint baseUrl for ${this.providerKey}.`,
        retryablePreFirstToken: false,
      });
    }
    return raw;
  }

  protected buildHeaders(auth: AdapterAuthContext, jsonBody = false): Record<string, string> {
    if (this.requireApiKey && !auth.apiKey) {
      throw new ProviderAdapterError({
        providerKey: this.providerKey,
        errorClass: "auth_error",
        httpStatus: 401,
        message: `Missing API key for ${this.providerKey}.`,
        retryablePreFirstToken: false,
      });
    }

    const useIdentityEncoding =
      this.providerKey === "openai_compat" ||
      (typeof auth.baseUrl === "string" &&
        auth.baseUrl.trim().length > 0 &&
        auth.baseUrl.trim().replace(/\/+$/, "") !== this.defaultBaseUrl);

    const headers: Record<string, string> = {
      ...(auth.apiKey ? { Authorization: `Bearer ${auth.apiKey}` } : {}),
      ...(jsonBody ? { "Content-Type": "application/json" } : {}),
      ...(auth.extraHeaders ?? {}),
    };
    if (useIdentityEncoding) {
      headers["Accept-Encoding"] = "identity";
    }
    return headers;
  }

  protected async fetchJson<T>(
    url: string,
    init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
    auth: AdapterAuthContext,
    limits?: { defaultMaxBytes?: number; hardCeilingBytes?: number }
  ): Promise<{ data: T; headers: Headers }> {
    return performSafeExternalJson<T>(this.providerKey, url, init, auth, limits);
  }

  protected async openStreamResponse(
    url: string,
    init: { headers: Record<string, string>; body: string; signal?: AbortSignal },
    auth: AdapterAuthContext
  ) {
    return safeExternalFetch(
      url,
      {
        method: "POST",
        headers: init.headers,
        body: init.body,
        signal: init.signal,
      },
      {
        connectTimeoutMs: auth.connectTimeoutMs,
        headersTimeoutMs: auth.headersTimeoutMs,
        bodyTimeoutMs: auth.bodyTimeoutMs,
        totalTimeoutMs: auth.totalTimeoutMs,
      }
    );
  }

  async discoverModels(auth: AdapterAuthContext, signal?: AbortSignal): Promise<DiscoveredModel[]> {
    const baseUrl = this.resolveBaseUrl(auth);
    const { data } = await this.fetchJson<unknown>(
      `${baseUrl}/models`,
      { method: "GET", headers: this.buildHeaders(auth, false), signal },
      auth,
      {
        defaultMaxBytes: this.discoveryMaxBytes,
        hardCeilingBytes: this.discoveryMaxBytes,
      }
    );

    const parsed = OpenAiModelsResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new ProviderAdapterError({
        providerKey: this.providerKey,
        errorClass: "invalid_response",
        message: `${this.providerKey} /models response did not match expected schema.`,
        retryablePreFirstToken: false,
      });
    }

    return parsed.data.data.map((m) => {
      const extras = this.parseModelExtras ? this.parseModelExtras(m) : {};
      return {
        providerKey: this.providerKey,
        externalModelId: m.id,
        displayName: extras.displayName ?? m.id,
        version: null,
        contextWindow: extras.contextWindow ?? m.context_window ?? m.context_length ?? null,
        pricingMetadata:
          extras.pricingMetadata !== undefined ? extras.pricingMetadata : (m.pricing ?? null),
        metadataCapabilities: extras.metadataCapabilities ?? [],
      };
    });
  }

  protected buildCompletionPayload(req: AdapterCompletionRequest, stream: boolean): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      model: req.externalModelId,
      messages: mapMessagesToOpenAi(req.messages),
      stream,
    };
    if (stream && this.includeStreamUsage) {
      payload.stream_options = { include_usage: true };
    }
    if (req.temperature !== undefined) payload.temperature = req.temperature;
    if (req.maxOutputTokens !== undefined) payload.max_tokens = req.maxOutputTokens;
    if (req.reasoningEffort !== undefined) payload.reasoning_effort = req.reasoningEffort;
    if (req.structuredOutputJsonSchema) {
      payload.response_format = {
        type: "json_schema",
        json_schema: {
          name: "nexus_structured_output",
          strict: true,
          schema: req.structuredOutputJsonSchema,
        },
      };
    }
    return payload;
  }

  async complete(
    req: AdapterCompletionRequest,
    auth: AdapterAuthContext
  ): Promise<AdapterCompletionResponse> {
    const started = Date.now();
    const baseUrl = this.resolveBaseUrl(auth);
    const { data, headers } = await this.fetchJson<unknown>(
      `${baseUrl}/chat/completions`,
      {
        method: "POST",
        headers: this.buildHeaders(auth, true),
        body: JSON.stringify(this.buildCompletionPayload(req, false)),
        signal: req.abortSignal,
      },
      auth,
      {
        defaultMaxBytes: DEFAULT_MAX_COMPLETION_JSON_BYTES,
        hardCeilingBytes: DEFAULT_MAX_COMPLETION_JSON_BYTES,
      }
    );

    const parsed = OpenAiChatResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new ProviderAdapterError({
        providerKey: this.providerKey,
        errorClass: "invalid_response",
        message: `${this.providerKey} completion response failed schema validation.`,
        retryablePreFirstToken: false,
      });
    }

    const choice = parsed.data.choices[0]!;
    return {
      providerKey: this.providerKey,
      externalModelId: parsed.data.model ?? req.externalModelId,
      content: choice.message?.content ?? "",
      finishReason: choice.finish_reason ?? null,
      usage: {
        promptTokens: parsed.data.usage?.prompt_tokens ?? null,
        completionTokens: parsed.data.usage?.completion_tokens ?? null,
        totalTokens: parsed.data.usage?.total_tokens ?? null,
      },
      latencyMs: Date.now() - started,
      rawRateLimitSnapshot: extractRateLimitSnapshot(headers),
    };
  }

  async *streamComplete(
    req: AdapterCompletionRequest,
    auth: AdapterAuthContext
  ): AsyncIterable<AdapterStreamEvent> {
    const started = Date.now();
    const baseUrl = this.resolveBaseUrl(auth);
    let response;
    try {
      response = await this.openStreamResponse(
        `${baseUrl}/chat/completions`,
        {
          headers: this.buildHeaders(auth, true),
          body: JSON.stringify(this.buildCompletionPayload(req, true)),
          signal: req.abortSignal,
        },
        auth
      );
      if (!response.ok) {
        const text = await readBoundedResponseText(
          this.providerKey,
          response,
          DEFAULT_MAX_ERROR_BODY_BYTES,
          req.abortSignal
        ).catch(() => "");
        throw classifyHttpError(this.providerKey, response.status, response.headers, text);
      }
    } catch (err) {
      await response?.body?.cancel().catch(() => undefined);
      throw normalizeFetchFailure(this.providerKey, err, req.abortSignal);
    }

    let lastFinishReason: string | null = null;
    const rateLimitSnapshot = extractRateLimitSnapshot(response.headers);

    try {
      for await (const rawData of parseSseDataEvents(
        this.providerKey,
        response.body as unknown as ReadableStream<Uint8Array> | null,
        req.abortSignal,
        { maxEventBytes: auth.maxSseEventBytes }
      )) {
        let json: unknown;
        try {
          json = JSON.parse(rawData);
        } catch (err) {
          throw new ProviderAdapterError({
            providerKey: this.providerKey,
            errorClass: "invalid_response",
            message: `${this.providerKey} emitted malformed SSE JSON frame.`,
            retryablePreFirstToken: false,
            cause: err,
          });
        }

        const chunk = OpenAiStreamChunkSchema.safeParse(json);
        if (!chunk.success) continue;

        const choice = chunk.data.choices?.[0];
        if (choice?.delta?.content) {
          yield { type: "token", delta: choice.delta.content };
        }
        if (choice?.delta?.tool_calls) {
          for (const tc of choice.delta.tool_calls) {
            yield {
              type: "tool_call_delta",
              index: tc.index ?? 0,
              id: tc.id,
              name: tc.function?.name,
              argumentsDelta: tc.function?.arguments,
            };
          }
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
      await response.body?.cancel().catch(() => undefined);
    }

    yield {
      type: "done",
      finishReason: lastFinishReason,
      latencyMs: Date.now() - started,
      rateLimitSnapshot,
    };
  }

  async probeCapabilities(
    req: AdapterProbeRequest,
    auth: AdapterAuthContext
  ): Promise<CapabilityProbeReport> {
    const requested: CapabilityName[] = req.capabilitiesToProbe ?? ["streaming"];
    const evidence: CapabilityEvidenceDto[] = [];
    const started = Date.now();

    if (requested.includes("streaming")) {
      try {
        let sawStream = false;
        for await (const ev of this.streamComplete(
          {
            externalModelId: req.externalModelId,
            messages: [{ role: "user", parts: [{ type: "text", text: "Reply with ok" }] }],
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
          evidenceSummary: sawStream
            ? "SSE stream completed cleanly."
            : "Stream ended without token or done frame.",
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
      providerKey: this.providerKey,
      externalModelId: req.externalModelId,
      evidence,
    };
  }
}
