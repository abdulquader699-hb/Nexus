import type {
  AdapterMessage,
  AdapterTokenUsage,
  ProviderErrorClass,
  RateLimitScope,
  TestAdapterFixture,
} from "@nexus/provider-adapters";
import type {
  BillingClassification,
  CapabilityEvidenceDto,
  CapabilityName,
  DataRetentionPolicy,
  GlobalModelCatalogDto,
  ModelAvailability,
  ProviderKey,
  RouterMode,
  TaskCategory,
} from "@nexus/shared-types";

export interface RoutingPreferences {
  preferProviderKey?: ProviderKey;
  /** Configurable Nemotron preference (never hardcoded as universally best). */
  preferNemotron?: boolean;
  nemotronPattern?: string;
  requireCommercialUseAllowed?: boolean;
}

export interface GatewayRetryPolicy {
  maxAttemptsPerCandidate: number;
  maxFailoverCandidates: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  jitterRatio: number;
  maxInlineRetryWaitSeconds: number;
  defaultCooldownSeconds: number;
  totalDeadlineMs: number;
}

export const DEFAULT_MAX_STREAM_TEXT_BYTES = 1 * 1024 * 1024;
export const HARD_MAX_STREAM_TEXT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_STREAM_TOOL_ARGS_BYTES = 512 * 1024;
export const HARD_MAX_STREAM_TOOL_ARGS_BYTES = 1 * 1024 * 1024;

export const DEFAULT_GATEWAY_RETRY_POLICY: GatewayRetryPolicy = {
  maxAttemptsPerCandidate: 2,
  maxFailoverCandidates: 3,
  baseBackoffMs: 150,
  maxBackoffMs: 2500,
  jitterRatio: 0.25,
  maxInlineRetryWaitSeconds: 2,
  defaultCooldownSeconds: 30,
  totalDeadlineMs: 90_000,
};

export interface GatewayErrorInfo {
  code: string;
  message: string;
  providerKey: ProviderKey | null;
  errorClass:
    | ProviderErrorClass
    | "no_eligible_model"
    | "policy_denied"
    | "validation_error"
    | "idempotency_conflict"
    | "idempotency_in_progress"
    | "idempotency_failed"
    | "persistence_error";
  httpStatus: number | null;
  retryAfterSeconds: number | null;
  rateLimitScope: RateLimitScope;
  attemptsCount: number;
}

export class GatewayError extends Error {
  readonly code: string;
  readonly providerKey: ProviderKey | null;
  readonly errorClass: GatewayErrorInfo["errorClass"];
  readonly httpStatus: number | null;
  readonly retryAfterSeconds: number | null;
  readonly rateLimitScope: RateLimitScope;
  readonly attempts: GatewayAttemptSummary[];

  constructor(params: {
    code: string;
    message: string;
    providerKey?: ProviderKey | null;
    errorClass: GatewayErrorInfo["errorClass"];
    httpStatus?: number | null;
    retryAfterSeconds?: number | null;
    rateLimitScope?: RateLimitScope;
    attempts?: GatewayAttemptSummary[];
    cause?: unknown;
  }) {
    super(params.message, params.cause ? { cause: params.cause } : undefined);
    this.name = "GatewayError";
    this.code = params.code;
    this.providerKey = params.providerKey ?? null;
    this.errorClass = params.errorClass;
    this.httpStatus = params.httpStatus ?? null;
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
    this.rateLimitScope = params.rateLimitScope ?? "unknown";
    this.attempts = params.attempts ?? [];
  }

  toInfo(): GatewayErrorInfo {
    return {
      code: this.code,
      message: this.message,
      providerKey: this.providerKey,
      errorClass: this.errorClass,
      httpStatus: this.httpStatus,
      retryAfterSeconds: this.retryAfterSeconds,
      rateLimitScope: this.rateLimitScope,
      attemptsCount: this.attempts.length,
    };
  }
}

export class GatewayIdempotencyConflictError extends Error {
  readonly statusCode = 409;
  readonly code = "IDEMPOTENCY_CONFLICT";

  constructor(message: string) {
    super(message);
    this.name = "GatewayIdempotencyConflictError";
  }
}

export class GatewayIdempotencyInProgressError extends Error {
  readonly statusCode = 202;
  readonly code = "IDEMPOTENCY_IN_PROGRESS";
  readonly recordId: string;
  readonly clientRequestId: string;

  constructor(params: { message: string; recordId: string; clientRequestId: string }) {
    super(params.message);
    this.name = "GatewayIdempotencyInProgressError";
    this.recordId = params.recordId;
    this.clientRequestId = params.clientRequestId;
  }
}

export class GatewayIdempotencyFailedError extends Error {
  readonly statusCode = 409;
  readonly code = "IDEMPOTENCY_PREVIOUSLY_FAILED";
  readonly recordId: string;
  readonly clientRequestId: string;
  readonly previousStatus: "failed" | "interrupted" | "cancelled";

  constructor(params: {
    message: string;
    recordId: string;
    clientRequestId: string;
    previousStatus: "failed" | "interrupted" | "cancelled";
  }) {
    super(params.message);
    this.name = "GatewayIdempotencyFailedError";
    this.recordId = params.recordId;
    this.clientRequestId = params.clientRequestId;
    this.previousStatus = params.previousStatus;
  }
}

export interface IdempotencyPolicy {
  waitForInProgressMs: number;
  pollIntervalMs: number;
  staleInProgressMs: number;
  allowFailedKeyRecovery: boolean;
}

export const DEFAULT_IDEMPOTENCY_POLICY: IdempotencyPolicy = {
  waitForInProgressMs: 2_000,
  pollIntervalMs: 25,
  staleInProgressMs: 120_000,
  allowFailedKeyRecovery: false,
};

export type CredentialOwnership = "workspace" | "personal" | "platform";

export interface GatewayCandidateModel {
  workspaceModelId: string;
  workspaceId: string;
  credentialId: string;
  credentialOwnership?: CredentialOwnership;
  credentialNickname: string;
  credentialIsEnabled: boolean;
  credentialBaseUrl: string | null;
  credentialPriority: number;
  providerKey: ProviderKey;
  externalModelId: string;
  displayName: string;
  availabilityState: ModelAvailability;
  contextWindow: number | null;
  pricingMetadata: Record<string, unknown> | null;
  billingClassification: BillingClassification;
  dataRetentionPolicy: DataRetentionPolicy;
  capabilities: CapabilityEvidenceDto[];
  globalCatalog: GlobalModelCatalogDto | null;
}

export interface GatewayInertToolCall {
  index: number;
  id?: string;
  name?: string;
  argumentsText: string;
}

export interface GatewayRouteSelection {
  routerMode: RouterMode;
  taskCategory: TaskCategory;
  selectedModelId: string | null;
  platformCatalogModelId?: string | null;
  credentialId: string | null;
  credentialOwnership?: CredentialOwnership;
  providerKey: ProviderKey;
  externalModelId: string;
  routeReason: string;
  requiredCapabilities: CapabilityName[];
  preferenceApplied: string | null;
  candidatesEvaluated: number;
  candidatesExcluded: number;
  fallbackOrderModelIds: string[];
}

export interface GatewayAttemptSummary {
  attemptIndex: number;
  workspaceModelId: string;
  credentialId: string;
  providerKey: ProviderKey;
  externalModelId: string;
  outcome: "succeeded" | "failed" | "cancelled";
  errorClass?: ProviderErrorClass;
  httpStatus?: number | null;
  retryAfterSeconds?: number | null;
  rateLimitScope?: RateLimitScope;
  latencyMs: number;
  firstTokenEmitted: boolean;
}

export type UsageSource = "provider_reported" | "estimated" | "not_reported";
export type CostStatus = "known" | "unknown";

export interface GatewayNormalizedUsage extends AdapterTokenUsage {
  usageSource: UsageSource;
  costStatus: CostStatus;
  estimatedCostUsd: string | null;
  pricingEvidence: string | null;
}

export interface GatewayPersistOnCompleteInput {
  requestId: string;
  providerKey: ProviderKey;
  externalModelId: string;
  workspaceModelId: string;
  content: string;
  usage: GatewayNormalizedUsage;
  latencyMs: number;
  routeSelection: GatewayRouteSelection;
  /** Inert tool calls emitted by provider; Phase 2 never executes tools. */
  toolCalls?: GatewayInertToolCall[];
}

export interface GatewayPersistOnCompleteResult {
  userMessageId?: string;
  assistantMessageId?: string;
}

export interface GatewayExecutionRequest {
  requestId?: string;
  workspaceId: string;
  userId: string;
  conversationId?: string;
  projectId?: string;
  clientRequestId?: string;
  payloadHash?: string;
  selectedModelId?: string;
  platformCatalogModelId?: string;
  platformEnv?: Record<string, string | undefined>;
  routerMode?: RouterMode;
  taskCategory?: TaskCategory;
  messages: AdapterMessage[];
  requiredCapabilities?: CapabilityName[];
  preferences?: RoutingPreferences;
  temperature?: number;
  maxOutputTokens?: number;
  reasoningEffort?: "low" | "medium" | "high";
  structuredOutputJsonSchema?: Record<string, unknown>;
  reserveSlot?: boolean;
  leaseTtlSeconds?: number;
  leaseRenewIntervalMs?: number;
  /** Optional ceiling on accumulated streamed assistant text bytes (clamped to HARD_MAX_STREAM_TEXT_BYTES). */
  maxStreamTextBytes?: number;
  /** Optional ceiling on accumulated inert tool-call argument bytes (clamped to HARD_MAX_STREAM_TOOL_ARGS_BYTES). */
  maxStreamToolArgsBytes?: number;
  retryPolicy?: Partial<GatewayRetryPolicy>;
  idempotencyPolicy?: Partial<IdempotencyPolicy>;
  abortSignal?: AbortSignal;
  /** Optional hook run after provider completion and BEFORE idempotency status transitions to 'completed'. */
  onBeforeFinalizeCompleted?: (
    input: GatewayPersistOnCompleteInput
  ) => Promise<GatewayPersistOnCompleteResult | void>;
  /** Test-only fixture selector invoked for providerKey === "test_adapter". */
  testFixtureResolver?: (candidate: GatewayCandidateModel) => TestAdapterFixture | undefined;
}

export interface GatewayCompletionResult {
  requestId: string;
  providerKey: ProviderKey;
  externalModelId: string;
  credentialId: string | null;
  workspaceModelId: string | null;
  content: string;
  finishReason: string | null;
  usage: GatewayNormalizedUsage;
  latencyMs: number;
  routeSelection: GatewayRouteSelection;
  attempts: GatewayAttemptSummary[];
  idempotencyReused?: boolean;
  persistedUserMessageId?: string | null;
  persistedAssistantMessageId?: string | null;
  /** Inert tool calls emitted during execution; never executed in Phase 2. */
  toolCalls?: GatewayInertToolCall[];
}

export type GatewayStreamEvent =
  | {
      type: "stream_start";
      requestId: string;
      providerKey: ProviderKey;
      externalModelId: string;
      workspaceModelId: string | null;
      credentialId: string | null;
      routeSelection: GatewayRouteSelection;
      slotId: string | null;
    }
  | { type: "text_delta"; requestId: string; delta: string }
  | {
      /** Inert tool-call delta; Phase 2 does not execute tools. */
      type: "tool_call_delta";
      requestId: string;
      index: number;
      id?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | { type: "usage"; requestId: string; usage: GatewayNormalizedUsage }
  | {
      type: "provider_done";
      requestId: string;
      finishReason: string | null;
      latencyMs: number;
    }
  | { type: "error"; requestId: string; error: GatewayErrorInfo }
  | { type: "cancelled"; requestId: string; reason: string }
  | {
      type: "stream_end";
      requestId: string;
      terminalStatus: "completed" | "failed" | "cancelled" | "interrupted";
      attempts: GatewayAttemptSummary[];
    };
