import { z } from "zod";
import {
  classifyHttpError,
  DEFAULT_MAX_COMPLETION_JSON_BYTES,
  DEFAULT_MAX_DISCOVERY_JSON_BYTES,
  DEFAULT_MAX_ERROR_BODY_BYTES,
  extractRateLimitSnapshot,
  normalizeFetchFailure,
  parseSseDataEvents,
  performSafeExternalJson,
  ProviderAdapterError,
  readBoundedResponseText,
  type AdapterAuthContext,
  type AdapterCompletionRequest,
  type AdapterCompletionResponse,
  type AdapterMessage,
  type AdapterProbeRequest,
  type AdapterStreamEvent,
  type CapabilityProbeReport,
  type DiscoveredModel,
  type ProviderAdapter,
} from "@nexus/provider-adapters";
import { safeExternalFetch } from "@nexus/security";
import type { CapabilityEvidenceDto, CapabilityName } from "@nexus/shared-types";

export const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

const GeminiModelListSchema = z.object({
  models: z
    .array(
      z
        .object({
          name: z.string().min(1),
          displayName: z.string().optional(),
          version: z.string().optional(),
          inputTokenLimit: z.number().int().positive().optional(),
          outputTokenLimit: z.number().int().positive().optional(),
          supportedGenerationMethods: z.array(z.string()).optional(),
        })
        .passthrough()
    )
    .default([]),
});

const GeminiPartSchema = z.object({
  text: z.string().optional(),
  functionCall: z
    .object({
      name: z.string(),
      args: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

const GeminiGenerateResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z.array(GeminiPartSchema).optional(),
          })
          .optional(),
        finishReason: z.string().optional(),
      })
    )
    .optional(),
  promptFeedback: z
    .object({
      blockReason: z.string().optional(),
    })
    .optional(),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().int().optional(),
      candidatesTokenCount: z.number().int().optional(),
      totalTokenCount: z.number().int().optional(),
    })
    .optional(),
});

export function normalizeGeminiModelName(rawName: string): string {
  return rawName.startsWith("models/") ? rawName.slice("models/".length) : rawName;
}

export function buildGeminiRequestBody(req: AdapterCompletionRequest): Record<string, unknown> {
  const systemTexts: string[] = [];
  const contents: Array<{ role: "user" | "model"; parts: Array<Record<string, unknown>> }> = [];

  for (const msg of req.messages) {
    if (msg.role === "system") {
      for (const p of msg.parts) {
        if (p.type === "text" && p.text.trim()) systemTexts.push(p.text);
      }
      continue;
    }
    const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";
    const parts = msg.parts.map((part) =>
      part.type === "text"
        ? { text: part.text }
        : {
            inlineData: {
              mimeType: part.mimeType,
              data: part.base64Data,
            },
          }
    );
    contents.push({ role, parts });
  }

  const generationConfig: Record<string, unknown> = {};
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
  if (req.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = req.maxOutputTokens;
  if (req.structuredOutputJsonSchema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseSchema = req.structuredOutputJsonSchema;
  }

  const body: Record<string, unknown> = { contents };
  if (systemTexts.length > 0) {
    body.systemInstruction = {
      parts: [{ text: systemTexts.join("\n\n") }],
    };
  }
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  return body;
}

/**
 * Native Google Gemini v1beta Adapter.
 * Uses x-goog-api-key header (never query-string ?key=) and safeExternalFetch SSRF protection.
 */
export class GeminiNativeAdapter implements ProviderAdapter {
  readonly providerKey = "gemini" as const;

  protected resolveBaseUrl(auth: AdapterAuthContext): string {
    return (auth.baseUrl ?? GEMINI_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  }

  protected buildHeaders(auth: AdapterAuthContext, jsonBody = false): Record<string, string> {
    if (!auth.apiKey) {
      throw new ProviderAdapterError({
        providerKey: "gemini",
        errorClass: "auth_error",
        httpStatus: 401,
        message: "Missing API key for Google Gemini.",
        retryablePreFirstToken: false,
      });
    }
    const customBase =
      typeof auth.baseUrl === "string" &&
      auth.baseUrl.trim().length > 0 &&
      auth.baseUrl.trim().replace(/\/+$/, "") !== GEMINI_DEFAULT_BASE_URL;
    const headers: Record<string, string> = {
      "x-goog-api-key": auth.apiKey,
      ...(jsonBody ? { "Content-Type": "application/json" } : {}),
      ...(auth.extraHeaders ?? {}),
    };
    if (customBase) {
      headers["Accept-Encoding"] = "identity";
    }
    return headers;
  }

  protected async fetchJson<T>(
    url: string,
    init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; signal?: AbortSignal },
    auth: AdapterAuthContext,
    limits?: { defaultMaxBytes?: number; hardCeilingBytes?: number }
  ): Promise<{ data: T; headers: Headers }> {
    return performSafeExternalJson<T>("gemini", url, init, auth, limits);
  }

  protected async openStreamResponse(
    url: string,
    init: { headers: Record<string, string>; body: string; signal?: AbortSignal },
    auth: AdapterAuthContext
  ): Promise<Response> {
    const response = await safeExternalFetch(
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
    return response as unknown as Response;
  }

  async discoverModels(auth: AdapterAuthContext, signal?: AbortSignal): Promise<DiscoveredModel[]> {
    const baseUrl = this.resolveBaseUrl(auth);
    const { data } = await this.fetchJson<unknown>(
      `${baseUrl}/models?pageSize=100`,
      { method: "GET", headers: this.buildHeaders(auth, false), signal },
      auth,
      {
        defaultMaxBytes: DEFAULT_MAX_DISCOVERY_JSON_BYTES,
        hardCeilingBytes: DEFAULT_MAX_DISCOVERY_JSON_BYTES,
      }
    );

    const parsed = GeminiModelListSchema.safeParse(data);
    if (!parsed.success) {
      throw new ProviderAdapterError({
        providerKey: "gemini",
        errorClass: "invalid_response",
        message: "Gemini /v1beta/models response did not match expected schema.",
        retryablePreFirstToken: false,
      });
    }

    const now = new Date().toISOString();
    return parsed.data.models
      .filter((m) =>
        (m.supportedGenerationMethods ?? []).some(
          (method) => method === "generateContent" || method === "streamGenerateContent"
        )
      )
      .map((m) => {
        const modelId = normalizeGeminiModelName(m.name);
        const methods = m.supportedGenerationMethods ?? [];
        const supportsStream = methods.includes("streamGenerateContent");
        const metadataCapabilities: CapabilityEvidenceDto[] = [
          {
            capability: "streaming",
            state: supportsStream ? "supported" : "unsupported",
            verificationMethod: "provider_api_metadata",
            evidenceSummary: `Gemini supportedGenerationMethods=${JSON.stringify(methods)}`,
            verifiedAt: now,
            measuredLatencyMs: null,
          },
        ];

        return {
          providerKey: "gemini",
          externalModelId: modelId,
          displayName: m.displayName ?? modelId,
          version: m.version ?? null,
          contextWindow: m.inputTokenLimit ?? null,
          pricingMetadata: m.outputTokenLimit ? { outputTokenLimit: m.outputTokenLimit } : null,
          metadataCapabilities,
        };
      });
  }

  async complete(
    req: AdapterCompletionRequest,
    auth: AdapterAuthContext
  ): Promise<AdapterCompletionResponse> {
    const started = Date.now();
    const baseUrl = this.resolveBaseUrl(auth);
    const modelId = encodeURIComponent(normalizeGeminiModelName(req.externalModelId));
    const { data, headers } = await this.fetchJson<unknown>(
      `${baseUrl}/models/${modelId}:generateContent`,
      {
        method: "POST",
        headers: this.buildHeaders(auth, true),
        body: JSON.stringify(buildGeminiRequestBody(req)),
        signal: req.abortSignal,
      },
      auth,
      {
        defaultMaxBytes: DEFAULT_MAX_COMPLETION_JSON_BYTES,
        hardCeilingBytes: DEFAULT_MAX_COMPLETION_JSON_BYTES,
      }
    );

    const parsed = GeminiGenerateResponseSchema.safeParse(data);
    if (!parsed.success) {
      throw new ProviderAdapterError({
        providerKey: "gemini",
        errorClass: "invalid_response",
        message: "Gemini generateContent response failed schema validation.",
        retryablePreFirstToken: false,
      });
    }

    if (parsed.data.promptFeedback?.blockReason && !parsed.data.candidates?.length) {
      throw new ProviderAdapterError({
        providerKey: "gemini",
        errorClass: "invalid_response",
        message: `Gemini blocked prompt: ${parsed.data.promptFeedback.blockReason}`,
        retryablePreFirstToken: false,
      });
    }

    const candidate = parsed.data.candidates?.[0];
    const text = (candidate?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("");

    return {
      providerKey: "gemini",
      externalModelId: normalizeGeminiModelName(req.externalModelId),
      content: text,
      finishReason: candidate?.finishReason ?? null,
      usage: {
        promptTokens: parsed.data.usageMetadata?.promptTokenCount ?? null,
        completionTokens: parsed.data.usageMetadata?.candidatesTokenCount ?? null,
        totalTokens: parsed.data.usageMetadata?.totalTokenCount ?? null,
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
    const modelId = encodeURIComponent(normalizeGeminiModelName(req.externalModelId));

    let response;
    try {
      response = await this.openStreamResponse(
        `${baseUrl}/models/${modelId}:streamGenerateContent?alt=sse`,
        {
          headers: this.buildHeaders(auth, true),
          body: JSON.stringify(buildGeminiRequestBody(req)),
          signal: req.abortSignal,
        },
        auth
      );
      if (!response.ok) {
        const text = await readBoundedResponseText(
          "gemini",
          response,
          DEFAULT_MAX_ERROR_BODY_BYTES,
          req.abortSignal
        ).catch(() => "");
        throw classifyHttpError("gemini", response.status, response.headers, text);
      }
    } catch (err) {
      await response?.body?.cancel().catch(() => undefined);
      throw normalizeFetchFailure("gemini", err, req.abortSignal);
    }

    const rateLimitSnapshot = extractRateLimitSnapshot(response.headers);
    let lastFinishReason: string | null = null;
    let toolIndex = 0;

    try {
      for await (const rawData of parseSseDataEvents(
        "gemini",
        response.body as unknown as ReadableStream<Uint8Array> | null,
        req.abortSignal,
        { maxEventBytes: auth.maxSseEventBytes }
      )) {
        let json: unknown;
        try {
          json = JSON.parse(rawData);
        } catch (err) {
          throw new ProviderAdapterError({
            providerKey: "gemini",
            errorClass: "invalid_response",
            message: "Gemini emitted malformed SSE JSON frame.",
            retryablePreFirstToken: false,
            cause: err,
          });
        }

        const chunk = GeminiGenerateResponseSchema.safeParse(json);
        if (!chunk.success) continue;

        const candidate = chunk.data.candidates?.[0];
        if (candidate?.content?.parts) {
          for (const part of candidate.content.parts) {
            if (part.text) {
              yield { type: "token", delta: part.text };
            }
            if (part.functionCall) {
              yield {
                type: "tool_call_delta",
                index: toolIndex++,
                name: part.functionCall.name,
                argumentsDelta: JSON.stringify(part.functionCall.args ?? {}),
              };
            }
          }
        }
        if (candidate?.finishReason) {
          lastFinishReason = candidate.finishReason;
        }
        if (chunk.data.usageMetadata) {
          yield {
            type: "usage",
            usage: {
              promptTokens: chunk.data.usageMetadata.promptTokenCount ?? null,
              completionTokens: chunk.data.usageMetadata.candidatesTokenCount ?? null,
              totalTokens: chunk.data.usageMetadata.totalTokenCount ?? null,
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
    const requested: CapabilityName[] = req.capabilitiesToProbe ?? ["streaming", "structured_output"];
    const evidence: CapabilityEvidenceDto[] = [];
    const modelId = normalizeGeminiModelName(req.externalModelId);

    if (requested.includes("streaming")) {
      const started = Date.now();
      try {
        let sawStream = false;
        for await (const ev of this.streamComplete(
          {
            externalModelId: modelId,
            messages: [{ role: "user", parts: [{ type: "text", text: "Reply ok" }] }],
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
            ? "Native Gemini streamGenerateContent SSE succeeded."
            : "Gemini SSE ended without content.",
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
      providerKey: "gemini",
      externalModelId: modelId,
      evidence,
    };
  }
}

export type { AdapterMessage };
