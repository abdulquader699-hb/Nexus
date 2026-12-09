import type {
  CapabilityEvidenceDto,
  CapabilityName,
  ProviderKey,
} from "@nexus/shared-types";

export type ProviderErrorClass =
  | "rate_limit"
  | "quota_exhausted"
  | "auth_error"
  | "invalid_model"
  | "retired_endpoint"
  | "provider_outage"
  | "timeout"
  | "network_error"
  | "ssrf_blocked"
  | "cancelled"
  | "invalid_response";

export type RateLimitScope = "credential" | "model" | "unknown";

export class ProviderAdapterError extends Error {
  readonly providerKey: ProviderKey;
  readonly errorClass: ProviderErrorClass;
  readonly httpStatus: number | null;
  readonly retryAfterSeconds: number | null;
  readonly rateLimitScope: RateLimitScope;
  readonly retryablePreFirstToken: boolean;
  readonly rateLimitSnapshot: Record<string, string | number | null>;

  constructor(params: {
    providerKey: ProviderKey;
    errorClass: ProviderErrorClass;
    message: string;
    httpStatus?: number | null;
    retryAfterSeconds?: number | null;
    rateLimitScope?: RateLimitScope;
    retryablePreFirstToken?: boolean;
    rateLimitSnapshot?: Record<string, string | number | null>;
    cause?: unknown;
  }) {
    super(params.message, params.cause ? { cause: params.cause } : undefined);
    this.name = "ProviderAdapterError";
    this.providerKey = params.providerKey;
    this.errorClass = params.errorClass;
    this.httpStatus = params.httpStatus ?? null;
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
    this.rateLimitScope = params.rateLimitScope ?? "unknown";
    this.retryablePreFirstToken =
      params.retryablePreFirstToken ??
      (params.errorClass === "rate_limit" ||
        params.errorClass === "provider_outage" ||
        params.errorClass === "timeout" ||
        params.errorClass === "network_error");
    this.rateLimitSnapshot = params.rateLimitSnapshot ?? {};
  }
}

export type TestAdapterScenario =
  | "success"
  | "rate_limit_429"
  | "quota_exhausted"
  | "provider_5xx"
  | "auth_error"
  | "invalid_model"
  | "timeout"
  | "mid_stream_failure"
  | "client_cancel";

export interface TestAdapterFixture {
  scenario?: TestAdapterScenario;
  models?: DiscoveredModel[];
  responseText?: string;
  streamChunks?: string[];
  retryAfterSeconds?: number;
  rateLimitScope?: RateLimitScope;
  delayMs?: number;
}

export interface AdapterAuthContext {
  apiKey?: string;
  baseUrl?: string;
  extraHeaders?: Record<string, string>;
  connectTimeoutMs?: number;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  totalTimeoutMs?: number;
  /** Optional cap on non-streaming HTTP response bytes (clamped to endpoint security ceiling). */
  maxResponseBytes?: number;
  /** Optional cap on individual SSE event frame bytes (clamped to 1 MiB ceiling). */
  maxSseEventBytes?: number;
  /** Used strictly by providerKey === "test_adapter" in automated tests. */
  testFixture?: TestAdapterFixture;
}

export interface AdapterMessagePartText {
  type: "text";
  text: string;
}

export interface AdapterMessagePartImage {
  type: "image_base64";
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  base64Data: string;
}

export type AdapterMessagePart = AdapterMessagePartText | AdapterMessagePartImage;

export interface AdapterMessage {
  role: "system" | "user" | "assistant";
  parts: AdapterMessagePart[];
}

export interface AdapterCompletionRequest {
  externalModelId: string;
  messages: AdapterMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  reasoningEffort?: "low" | "medium" | "high";
  structuredOutputJsonSchema?: Record<string, unknown>;
  abortSignal?: AbortSignal;
}

export interface AdapterTokenUsage {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
}

export interface AdapterCompletionResponse {
  providerKey: ProviderKey;
  externalModelId: string;
  content: string;
  finishReason: string | null;
  usage: AdapterTokenUsage;
  latencyMs: number;
  rawRateLimitSnapshot: Record<string, string | number | null>;
}

export type AdapterStreamEvent =
  | { type: "token"; delta: string }
  | {
      /** Normalized inert tool-call delta; Phase 2 never executes tools. */
      type: "tool_call_delta";
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { type: "usage"; usage: AdapterTokenUsage }
  | {
      type: "done";
      finishReason: string | null;
      latencyMs: number;
      rateLimitSnapshot: Record<string, string | number | null>;
    };

export interface DiscoveredModel {
  providerKey: ProviderKey;
  externalModelId: string;
  displayName: string;
  version: string | null;
  contextWindow: number | null;
  pricingMetadata: Record<string, unknown> | null;
  /** Only capabilities backed by explicit API metadata; unverified remain omitted / unknown. */
  metadataCapabilities: CapabilityEvidenceDto[];
}

export interface AdapterProbeRequest {
  externalModelId: string;
  capabilitiesToProbe?: CapabilityName[];
  abortSignal?: AbortSignal;
}

export interface CapabilityProbeReport {
  providerKey: ProviderKey;
  externalModelId: string;
  evidence: CapabilityEvidenceDto[];
}

export interface ProviderAdapter {
  readonly providerKey: ProviderKey;
  discoverModels(auth: AdapterAuthContext, signal?: AbortSignal): Promise<DiscoveredModel[]>;
  complete(req: AdapterCompletionRequest, auth: AdapterAuthContext): Promise<AdapterCompletionResponse>;
  streamComplete(
    req: AdapterCompletionRequest,
    auth: AdapterAuthContext
  ): AsyncIterable<AdapterStreamEvent>;
  probeCapabilities(
    req: AdapterProbeRequest,
    auth: AdapterAuthContext
  ): Promise<CapabilityProbeReport>;
}
