import { randomUUID } from "node:crypto";
import {
  assertStreamSlotCapacity,
  releaseStreamSlot,
  renewStreamSlot,
  reserveStreamSlot,
  type NexusDatabase,
} from "@nexus/db";
import { ProviderAdapterError, type AdapterTokenUsage } from "@nexus/provider-adapters";
import { CredentialCipher, loadMasterKeyRingFromEnv } from "@nexus/security";
import type { CapabilityName, RouterMode, TaskCategory } from "@nexus/shared-types";
import { createDefaultAdapterRegistry, type AdapterRegistry } from "./adapter-registry.js";
import {
  assertOwnedConversation,
  attachStreamSlotToIdempotency,
  computeGatewayPayloadHash,
  extractReusedUsage,
  finalizeIdempotentExecution,
  resolveOrAwaitIdempotency,
} from "./idempotency.js";
import {
  decideRetryOrFailover,
  recordCredentialErrorAndCooldown,
  recordCredentialSuccess,
  sleepWithAbort,
} from "./retry-cooldown.js";
import {
  checkAndEnforcePlatformQuotaBeforeDispatch,
  resolvePlatformApiKeyForProvider,
} from "./platform-policy.js";
import {
  deriveRequiredCapabilities,
  loadRoutingWorkspaceState,
  selectRoutingCandidates,
  type WorkspacePolicyConfig,
} from "./routing.js";
import { resolveDecryptedCredentialForCall, sanitizeGatewayErrorMessage } from "./secrets.js";
import {
  DEFAULT_GATEWAY_RETRY_POLICY,
  DEFAULT_MAX_STREAM_TEXT_BYTES,
  DEFAULT_MAX_STREAM_TOOL_ARGS_BYTES,
  GatewayError,
  HARD_MAX_STREAM_TEXT_BYTES,
  HARD_MAX_STREAM_TOOL_ARGS_BYTES,
  type GatewayAttemptSummary,
  type GatewayCandidateModel,
  type GatewayCompletionResult,
  type GatewayExecutionRequest,
  type GatewayInertToolCall,
  type GatewayRetryPolicy,
  type GatewayRouteSelection,
  type GatewayStreamEvent,
  type RoutingPreferences,
} from "./types.js";
import {
  extractVerifiedPricingRates,
  normalizeUsageAndCost,
  recordUsageEvent,
} from "./usage-cost.js";

export interface ProviderGatewayOptions {
  db: NexusDatabase;
  cipher?: CredentialCipher | null;
  adapters?: AdapterRegistry;
  retryPolicy?: Partial<GatewayRetryPolicy>;
  ollamaEnabledOverride?: boolean;
  rng?: () => number;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export class ProviderGateway {
  private readonly db: NexusDatabase;
  private readonly explicitCipher: CredentialCipher | null | undefined;
  private cachedEnvCipher: CredentialCipher | null | undefined;
  private readonly adapters: AdapterRegistry;
  private readonly defaultPolicy: GatewayRetryPolicy;
  private readonly ollamaEnabledOverride?: boolean;
  private readonly rng: () => number;
  private readonly now: () => Date;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: ProviderGatewayOptions) {
    this.db = options.db;
    this.explicitCipher = options.cipher;
    this.adapters = options.adapters ?? createDefaultAdapterRegistry();
    this.defaultPolicy = {
      ...DEFAULT_GATEWAY_RETRY_POLICY,
      ...(options.retryPolicy ?? {}),
    };
    this.ollamaEnabledOverride = options.ollamaEnabledOverride;
    this.rng = options.rng ?? Math.random;
    this.now = options.now ?? (() => new Date());
    this.sleepFn = options.sleep ?? sleepWithAbort;
  }

  private getCipher(): CredentialCipher | null {
    if (this.explicitCipher !== undefined) {
      return this.explicitCipher;
    }
    if (this.cachedEnvCipher !== undefined) {
      return this.cachedEnvCipher;
    }
    try {
      this.cachedEnvCipher = new CredentialCipher(loadMasterKeyRingFromEnv());
    } catch {
      this.cachedEnvCipher = null;
    }
    return this.cachedEnvCipher;
  }

  private mergeRetryPolicy(override?: Partial<GatewayRetryPolicy>): GatewayRetryPolicy {
    return {
      ...this.defaultPolicy,
      ...(override ?? {}),
    };
  }

  private effectiveMaxOutputTokens(
    requested: number | undefined,
    policy: WorkspacePolicyConfig
  ): number | undefined {
    if (policy.maxOutputTokensCap === null) return requested;
    if (requested === undefined) return policy.maxOutputTokensCap;
    return Math.min(requested, policy.maxOutputTokensCap);
  }

  private buildPayloadHash(req: GatewayExecutionRequest): string {
    if (req.payloadHash) return req.payloadHash;
    return computeGatewayPayloadHash({
      conversationId: req.conversationId ?? "no-conversation",
      selectedModelId: req.selectedModelId,
      routerMode: req.routerMode,
      taskCategory: req.taskCategory,
      messages: req.messages,
      temperature: req.temperature,
      maxOutputTokens: req.maxOutputTokens,
      reasoningEffort: req.reasoningEffort,
      structuredOutputJsonSchema: req.structuredOutputJsonSchema,
    });
  }

  private normalizeUnknownError(
    candidate: GatewayCandidateModel,
    err: unknown,
    abortSignal?: AbortSignal,
    timeoutSignal?: AbortSignal,
    secretFragments: ReadonlyArray<string | undefined | null> = [],
    leaseSignal?: AbortSignal
  ): ProviderAdapterError {
    if (leaseSignal?.aborted) {
      return new ProviderAdapterError({
        providerKey: candidate.providerKey,
        errorClass: "timeout",
        httpStatus: 409,
        retryablePreFirstToken: false,
        message: "Execution slot lease expired or was reclaimed.",
        cause: new GatewayError({
          code: "STREAM_LEASE_LOST",
          errorClass: "timeout",
          httpStatus: 409,
          providerKey: candidate.providerKey,
          message: "Execution slot lease expired or was reclaimed.",
          cause: err,
        }),
      });
    }
    if (timeoutSignal?.aborted && !abortSignal?.aborted) {
      return new ProviderAdapterError({
        providerKey: candidate.providerKey,
        errorClass: "timeout",
        httpStatus: 504,
        retryablePreFirstToken: false,
        message: "Gateway request total deadline timed out.",
        cause: err,
      });
    }
    if (err instanceof GatewayError) {
      const adapterSafeClass =
        err.errorClass === "auth_error" ||
        err.errorClass === "quota_exhausted" ||
        err.errorClass === "rate_limit" ||
        err.errorClass === "timeout" ||
        err.errorClass === "network_error" ||
        err.errorClass === "provider_outage" ||
        err.errorClass === "invalid_response" ||
        err.errorClass === "cancelled"
          ? err.errorClass
          : "invalid_model";
      return new ProviderAdapterError({
        providerKey: candidate.providerKey,
        errorClass: adapterSafeClass,
        httpStatus: err.httpStatus,
        retryablePreFirstToken: false,
        message: sanitizeGatewayErrorMessage(err.message, secretFragments),
        cause: err,
      });
    }
    if (err instanceof ProviderAdapterError) {
      return new ProviderAdapterError({
        providerKey: err.providerKey,
        errorClass: err.errorClass,
        httpStatus: err.httpStatus,
        retryAfterSeconds: err.retryAfterSeconds,
        rateLimitScope: err.rateLimitScope,
        retryablePreFirstToken: err.retryablePreFirstToken,
        rateLimitSnapshot: err.rateLimitSnapshot,
        message: sanitizeGatewayErrorMessage(err.message, secretFragments),
        cause: err.cause,
      });
    }
    if (abortSignal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      return new ProviderAdapterError({
        providerKey: candidate.providerKey,
        errorClass: "cancelled",
        retryablePreFirstToken: false,
        message: "Request cancelled.",
        cause: err,
      });
    }
    const rawMsg = err instanceof Error ? err.message : "Unknown gateway provider failure.";
    return new ProviderAdapterError({
      providerKey: candidate.providerKey,
      errorClass: "network_error",
      retryablePreFirstToken: true,
      message: sanitizeGatewayErrorMessage(rawMsg, secretFragments),
      cause: err,
    });
  }

  private buildGatewayError(
    normErr: ProviderAdapterError | null,
    attempts: GatewayAttemptSummary[],
    fallbackMessage: string
  ): GatewayError {
    if (!normErr) {
      return new GatewayError({
        code: "ALL_PROVIDERS_FAILED",
        errorClass: "provider_outage",
        httpStatus: 502,
        attempts,
        message: fallbackMessage,
      });
    }
    const preservedGateway = normErr.cause instanceof GatewayError ? normErr.cause : null;
    return new GatewayError({
      code: preservedGateway?.code ?? `PROVIDER_${normErr.errorClass.toUpperCase()}`,
      errorClass: preservedGateway?.errorClass ?? normErr.errorClass,
      httpStatus: normErr.httpStatus,
      providerKey: normErr.providerKey,
      retryAfterSeconds: normErr.retryAfterSeconds,
      rateLimitScope: normErr.rateLimitScope,
      attempts,
      message: normErr.message,
      cause: normErr,
    });
  }

  /**
   * Resolves eligible workspace models and explains why a route was chosen
   * without decrypting secrets or executing an upstream provider call.
   */
  async resolveRoute(params: {
    workspaceId: string;
    userId: string;
    streaming?: boolean;
    selectedModelId?: string;
    platformCatalogModelId?: string;
    platformEnv?: Record<string, string | undefined>;
    routerMode?: RouterMode;
    taskCategory?: TaskCategory;
    messages?: GatewayExecutionRequest["messages"];
    requiredCapabilities?: CapabilityName[];
    reasoningEffort?: "low" | "medium" | "high";
    structuredOutputJsonSchema?: Record<string, unknown>;
    preferences?: RoutingPreferences;
  }): Promise<{
    policy: WorkspacePolicyConfig;
    orderedCandidates: GatewayCandidateModel[];
    selection: GatewayRouteSelection;
  }> {
    const taskCategory: TaskCategory = params.taskCategory ?? "general";
    const state = await loadRoutingWorkspaceState(this.db, {
      workspaceId: params.workspaceId,
      userId: params.userId,
      taskCategory,
      platformEnv: params.platformEnv,
      now: this.now(),
    });
    const effectiveMode =
      (params.selectedModelId || params.platformCatalogModelId) && !params.routerMode
        ? "manual"
        : params.routerMode ?? state.routePreference?.routerMode ?? "auto";
    const requiredCapabilities = deriveRequiredCapabilities({
      streaming: params.streaming ?? false,
      routerMode: effectiveMode,
      taskCategory,
      messages: params.messages ?? [],
      structuredOutputJsonSchema: params.structuredOutputJsonSchema,
      reasoningEffort: params.reasoningEffort,
      explicitRequired: params.requiredCapabilities,
    });

    const { orderedCandidates, selection } = selectRoutingCandidates({
      state,
      routerMode: params.routerMode,
      taskCategory,
      selectedModelId: params.selectedModelId,
      platformCatalogModelId: params.platformCatalogModelId,
      requiredCapabilities,
      preferences: params.preferences,
      ollamaEnabled: this.ollamaEnabledOverride,
      now: this.now(),
    });

    return { policy: state.policy, orderedCandidates, selection };
  }

  private async resolveCandidateExecutionCredentials(
    req: GatewayExecutionRequest,
    candidate: GatewayCandidateModel,
    routeReason: string
  ): Promise<{ apiKey: string | undefined; baseUrl: string | null; platformReservationId?: string }> {
    if (candidate.credentialOwnership === "platform") {
      const platformKey = resolvePlatformApiKeyForProvider(
        candidate.providerKey,
        req.platformEnv ?? process.env
      );
      if (!platformKey) {
        throw new GatewayError({
          code: "PLATFORM_KEY_UNCONFIGURED",
          errorClass: "auth_error",
          httpStatus: 503,
          providerKey: candidate.providerKey,
          message: "Platform-managed API key is unavailable on server.",
        });
      }
      const { reservationId } = await checkAndEnforcePlatformQuotaBeforeDispatch(this.db, {
        workspaceId: req.workspaceId,
        userId: req.userId,
        projectId: req.projectId,
        providerKey: candidate.providerKey,
        externalModelId: candidate.externalModelId,
        hasVerifiedPricing: extractVerifiedPricingRates(candidate.pricingMetadata) !== null,
        routeReason,
        now: this.now(),
      });
      return { apiKey: platformKey, baseUrl: null, platformReservationId: reservationId };
    }
    return resolveDecryptedCredentialForCall(this.db, this.getCipher(), {
      workspaceId: req.workspaceId,
      userId: req.userId,
      credentialId: candidate.credentialId,
      expectedProviderKey: candidate.providerKey,
    });
  }

  private startSlotLeaseManager(params: {
    workspaceId: string;
    userId: string;
    slotId: string;
    leaseTtlSeconds?: number;
    leaseRenewIntervalMs?: number;
  }): { signal: AbortSignal; stop: () => void } {
    const leaseAc = new AbortController();
    const intervalMs = params.leaseRenewIntervalMs ?? 15_000;
    let stopped = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    if (intervalMs > 0) {
      timer = setInterval(() => {
        if (stopped || leaseAc.signal.aborted) return;
        void renewStreamSlot(this.db, {
          workspaceId: params.workspaceId,
          userId: params.userId,
          slotId: params.slotId,
          leaseTtlSeconds: params.leaseTtlSeconds,
        })
          .then((renewed) => {
            if (!stopped && !renewed && !leaseAc.signal.aborted) {
              leaseAc.abort(new Error("Execution slot lease lost"));
            }
          })
          .catch(() => {
            if (!stopped && !leaseAc.signal.aborted) {
              leaseAc.abort(new Error("Execution slot lease renewal failed"));
            }
          });
      }, intervalMs);
    }

    return {
      signal: leaseAc.signal,
      stop: () => {
        stopped = true;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      },
    };
  }

  private buildCombinedAbortSignal(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
    const active = signals.filter((s): s is AbortSignal => Boolean(s));
    if (active.length === 0) return undefined;
    if (active.length === 1) return active[0];
    return AbortSignal.any(active);
  }

  async complete(req: GatewayExecutionRequest): Promise<GatewayCompletionResult> {
    const requestId = req.requestId ?? randomUUID();
    const policy = this.mergeRetryPolicy(req.retryPolicy);
    const deadlineAt = this.now().getTime() + policy.totalDeadlineMs;

    if (req.abortSignal?.aborted) {
      throw new GatewayError({
        code: "REQUEST_CANCELLED",
        errorClass: "cancelled",
        httpStatus: 499,
        message: "Request was cancelled before execution.",
      });
    }

    // 1. Validate conversation ownership & idempotency if conversation context is provided
    let idempotencyActive = false;
    let idempotencyRecordId: string | null = null;
    if (req.conversationId && req.clientRequestId) {
      const idemp = await resolveOrAwaitIdempotency(this.db, {
        workspaceId: req.workspaceId,
        userId: req.userId,
        conversationId: req.conversationId,
        clientRequestId: req.clientRequestId,
        payloadHash: this.buildPayloadHash(req),
        policy: req.idempotencyPolicy,
        abortSignal: req.abortSignal,
        now: this.now,
      });
      if (idemp.kind === "reused") {
        const reusedUsage = extractReusedUsage(idemp.assistantMessage?.tokenUsage ?? null);
        const providerKey = reusedUsage.providerKey ?? "test_adapter";
        const normalizedUsage = normalizeUsageAndCost(
          {
            promptTokens: reusedUsage.promptTokens,
            completionTokens: reusedUsage.completionTokens,
            totalTokens: reusedUsage.totalTokens,
          },
          null
        );
        const resolvedModelId =
          idemp.assistantMessage?.resolvedWorkspaceModelId ?? req.selectedModelId ?? null;
        const resolvedCredId = idemp.assistantMessage?.resolvedCredentialId ?? null;
        return {
          requestId,
          providerKey,
          externalModelId: idemp.assistantMessage?.modelUsed ?? "cached",
          credentialId: resolvedCredId,
          workspaceModelId: resolvedModelId,
          content: idemp.assistantMessage?.content ?? "",
          finishReason: idemp.status,
          usage: normalizedUsage,
          latencyMs: idemp.assistantMessage?.latencyMs ?? 0,
          routeSelection: {
            routerMode: req.routerMode ?? "auto",
            taskCategory: req.taskCategory ?? "general",
            selectedModelId: resolvedModelId,
            credentialId: resolvedCredId,
            providerKey,
            externalModelId: idemp.assistantMessage?.modelUsed ?? "cached",
            routeReason: idemp.assistantMessage?.routeReason ?? "idempotency_cache_hit",
            requiredCapabilities: [],
            preferenceApplied: "idempotency_reused",
            candidatesEvaluated: 0,
            candidatesExcluded: 0,
            fallbackOrderModelIds: [],
          },
          attempts: [],
          idempotencyReused: true,
          persistedAssistantMessageId: idemp.assistantMessage?.id ?? null,
          toolCalls: idemp.assistantMessage?.inertToolCalls,
        };
      }
      idempotencyActive = true;
      idempotencyRecordId = idemp.recordId;
    } else if (req.conversationId) {
      await assertOwnedConversation(this.db, {
        workspaceId: req.workspaceId,
        userId: req.userId,
        conversationId: req.conversationId,
      });
    }

    // 2. Enforce stream-slot concurrency & lease renewal
    if (req.reserveSlot && !req.conversationId) {
      throw new GatewayError({
        code: "CONVERSATION_REQUIRED_FOR_SLOT",
        errorClass: "validation_error",
        httpStatus: 400,
        message: "conversationId is required when reserveSlot is requested.",
      });
    }

    let slotId: string | null = null;
    if (req.reserveSlot && req.conversationId) {
      const slot = await reserveStreamSlot(this.db, {
        workspaceId: req.workspaceId,
        userId: req.userId,
        conversationId: req.conversationId,
        leaseTtlSeconds: req.leaseTtlSeconds,
      });
      slotId = slot.slotId;
      if (idempotencyActive && idempotencyRecordId) {
        await attachStreamSlotToIdempotency(this.db, {
          workspaceId: req.workspaceId,
          userId: req.userId,
          recordId: idempotencyRecordId,
          streamSlotId: slotId,
        });
      }
    } else if (!req.conversationId) {
      await assertStreamSlotCapacity(this.db, {
        workspaceId: req.workspaceId,
        userId: req.userId,
      });
    }

    const leaseManager = slotId
      ? this.startSlotLeaseManager({
          workspaceId: req.workspaceId,
          userId: req.userId,
          slotId,
          leaseTtlSeconds: req.leaseTtlSeconds,
          leaseRenewIntervalMs: req.leaseRenewIntervalMs,
        })
      : null;

    const attempts: GatewayAttemptSummary[] = [];
    try {
      const { policy: wsPolicy, orderedCandidates, selection } = await this.resolveRoute({
        workspaceId: req.workspaceId,
        userId: req.userId,
        streaming: false,
        selectedModelId: req.selectedModelId,
        platformCatalogModelId: req.platformCatalogModelId,
        platformEnv: req.platformEnv,
        routerMode: req.routerMode,
        taskCategory: req.taskCategory,
        messages: req.messages,
        requiredCapabilities: req.requiredCapabilities,
        reasoningEffort: req.reasoningEffort,
        structuredOutputJsonSchema: req.structuredOutputJsonSchema,
        preferences: req.preferences,
      });

      const allowFailover = selection.routerMode !== "manual";
      const candidatePool = orderedCandidates.slice(
        0,
        allowFailover ? 1 + policy.maxFailoverCandidates : 1
      );
      const maxOutputTokens = this.effectiveMaxOutputTokens(req.maxOutputTokens, wsPolicy);
      let lastError: ProviderAdapterError | null = null;

      for (let candIdx = 0; candIdx < candidatePool.length; candIdx++) {
        const candidate = candidatePool[candIdx]!;
        const adapter = this.adapters.get(candidate.providerKey);

        for (let attempt = 1; attempt <= policy.maxAttemptsPerCandidate; attempt++) {
          const remainingMs = deadlineAt - this.now().getTime();
          if (remainingMs <= 0) {
            lastError = new ProviderAdapterError({
              providerKey: candidate.providerKey,
              errorClass: "timeout",
              retryablePreFirstToken: false,
              message: "Gateway request total deadline exceeded.",
            });
            break;
          }

          const startedMs = this.now().getTime();
          let decryptedSecret: string | undefined;
          let platformReservationId: string | undefined;
          let upstreamDispatched = false;
          let timeoutSignal: AbortSignal | undefined;
          let upstreamResult: {
            response: Awaited<ReturnType<ReturnType<AdapterRegistry["get"]>["complete"]>>;
            latencyMs: number;
          } | null = null;

          try {
            const cred = await this.resolveCandidateExecutionCredentials(
              req,
              candidate,
              selection.routeReason
            );
            decryptedSecret = cred.apiKey;
            platformReservationId = cred.platformReservationId;

            timeoutSignal = AbortSignal.timeout(remainingMs);
            const combinedSignal = this.buildCombinedAbortSignal([
              req.abortSignal,
              timeoutSignal,
              leaseManager?.signal,
            ]);

            upstreamDispatched = true;
            const response = await adapter.complete(
              {
                externalModelId: candidate.externalModelId,
                messages: req.messages,
                temperature: req.temperature,
                maxOutputTokens,
                reasoningEffort: req.reasoningEffort,
                structuredOutputJsonSchema: req.structuredOutputJsonSchema,
                abortSignal: combinedSignal,
              },
              {
                apiKey: cred.apiKey,
                baseUrl: cred.baseUrl ?? undefined,
                totalTimeoutMs: remainingMs,
                testFixture:
                  candidate.providerKey === "test_adapter" && req.testFixtureResolver
                    ? req.testFixtureResolver(candidate)
                    : undefined,
              }
            );
            // Release local reference promptly once call finishes
            decryptedSecret = undefined;
            if (leaseManager?.signal.aborted) {
              throw new Error("Execution slot lease lost");
            }
            upstreamResult = {
              response,
              latencyMs: Math.max(0, this.now().getTime() - startedMs),
            };
          } catch (rawErr) {
            const secretFragments = [decryptedSecret];
            decryptedSecret = undefined;
            const normErr = this.normalizeUnknownError(
              candidate,
              rawErr,
              req.abortSignal,
              timeoutSignal,
              secretFragments,
              leaseManager?.signal
            );
            lastError = normErr;
            const latencyMs = Math.max(0, this.now().getTime() - startedMs);

            attempts.push({
              attemptIndex: attempts.length + 1,
              workspaceModelId: candidate.workspaceModelId,
              credentialId: candidate.credentialId,
              providerKey: candidate.providerKey,
              externalModelId: candidate.externalModelId,
              outcome: normErr.errorClass === "cancelled" ? "cancelled" : "failed",
              errorClass: normErr.errorClass,
              httpStatus: normErr.httpStatus,
              retryAfterSeconds: normErr.retryAfterSeconds,
              rateLimitScope: normErr.rateLimitScope,
              latencyMs,
              firstTokenEmitted: false,
            });

            if (normErr.errorClass !== "cancelled" && !leaseManager?.signal.aborted) {
              if (candidate.credentialOwnership !== "platform") {
                await recordCredentialErrorAndCooldown(this.db, {
                  workspaceId: req.workspaceId,
                  userId: req.userId,
                  credentialId: candidate.credentialId,
                  providerKey: candidate.providerKey,
                  externalModelId: candidate.externalModelId,
                  err: normErr,
                  defaultCooldownSeconds: policy.defaultCooldownSeconds,
                  secretFragments,
                  now: this.now(),
                });
              }

              if (upstreamDispatched || platformReservationId) {
                await recordUsageEvent(this.db, {
                  existingUsageEventId: platformReservationId,
                  workspaceId: req.workspaceId,
                  userId: req.userId,
                  projectId: req.projectId,
                  credentialId: candidate.credentialId,
                  credentialOwnership: candidate.credentialOwnership ?? "workspace",
                  workspaceModelId: candidate.workspaceModelId,
                  providerKey: candidate.providerKey,
                  externalModelId: candidate.externalModelId,
                  status: "failed",
                  httpStatus: normErr.httpStatus,
                  latencyMs,
                  usage: normalizeUsageAndCost(null, candidate.pricingMetadata, "not_reported"),
                  routeReason: `${selection.routeReason}; error=${normErr.errorClass}`,
                });
              }
            } else if (platformReservationId) {
              await recordUsageEvent(this.db, {
                existingUsageEventId: platformReservationId,
                workspaceId: req.workspaceId,
                userId: req.userId,
                projectId: req.projectId,
                credentialId: candidate.credentialId,
                credentialOwnership: candidate.credentialOwnership ?? "workspace",
                workspaceModelId: candidate.workspaceModelId,
                providerKey: candidate.providerKey,
                externalModelId: candidate.externalModelId,
                status: normErr.errorClass === "cancelled" ? "cancelled" : "interrupted",
                httpStatus: normErr.httpStatus,
                latencyMs,
                usage: normalizeUsageAndCost(null, candidate.pricingMetadata, "not_reported"),
                routeReason: `${selection.routeReason}; ${normErr.errorClass}`,
              }).catch(() => undefined);
            }

            if (leaseManager?.signal.aborted) {
              if (idempotencyActive && req.conversationId && req.clientRequestId) {
                await finalizeIdempotentExecution(this.db, {
                  workspaceId: req.workspaceId,
                  userId: req.userId,
                  conversationId: req.conversationId,
                  clientRequestId: req.clientRequestId,
                  status: "interrupted",
                });
                idempotencyActive = false;
              }
              throw this.buildGatewayError(normErr, attempts, "Execution slot lease lost.");
            }

            const decision = decideRetryOrFailover({
              err: normErr,
              firstTokenEmitted: false,
              attemptForCandidate: attempt,
              allowFailover,
              hasNextCandidate: candIdx < candidatePool.length - 1,
              remainingDeadlineMs: deadlineAt - this.now().getTime(),
              policy,
              rng: this.rng,
            });

            if (decision.action === "retry_same") {
              try {
                await this.sleepFn(decision.delayMs, req.abortSignal);
                continue;
              } catch (sleepErr) {
                const cancelErr = this.normalizeUnknownError(
                  candidate,
                  sleepErr,
                  req.abortSignal,
                  undefined,
                  secretFragments,
                  leaseManager?.signal
                );
                if (idempotencyActive && req.conversationId && req.clientRequestId) {
                  await finalizeIdempotentExecution(this.db, {
                    workspaceId: req.workspaceId,
                    userId: req.userId,
                    conversationId: req.conversationId,
                    clientRequestId: req.clientRequestId,
                    status: "cancelled",
                  });
                  idempotencyActive = false;
                }
                throw new GatewayError({
                  code: "PROVIDER_CANCELLED",
                  errorClass: "cancelled",
                  httpStatus: 499,
                  providerKey: candidate.providerKey,
                  attempts,
                  message: cancelErr.message,
                  cause: cancelErr,
                });
              }
            }
            if (decision.action === "failover_next") {
              break;
            }

            if (idempotencyActive && req.conversationId && req.clientRequestId) {
              await finalizeIdempotentExecution(this.db, {
                workspaceId: req.workspaceId,
                userId: req.userId,
                conversationId: req.conversationId,
                clientRequestId: req.clientRequestId,
                status: normErr.errorClass === "cancelled" ? "cancelled" : "failed",
              });
              idempotencyActive = false;
            }

            throw this.buildGatewayError(
              normErr,
              attempts,
              "Provider failed before completing response."
            );
          }

          // P0-08: Post-completion persistence runs strictly outside the provider retry/cooldown catch
          const { response, latencyMs } = upstreamResult;
          attempts.push({
            attemptIndex: attempts.length + 1,
            workspaceModelId: candidate.workspaceModelId,
            credentialId: candidate.credentialId,
            providerKey: candidate.providerKey,
            externalModelId: candidate.externalModelId,
            outcome: "succeeded",
            latencyMs,
            firstTokenEmitted: true,
          });

          const usage = normalizeUsageAndCost(response.usage, candidate.pricingMetadata);
          const isPlatComplete = candidate.credentialOwnership === "platform";
          const effectiveSelection: GatewayRouteSelection = {
            ...selection,
            selectedModelId: isPlatComplete ? null : candidate.workspaceModelId,
            platformCatalogModelId: isPlatComplete ? (candidate.globalCatalog?.id ?? null) : null,
            credentialId: isPlatComplete ? null : candidate.credentialId,
            credentialOwnership: candidate.credentialOwnership ?? "workspace",
            providerKey: candidate.providerKey,
            externalModelId: candidate.externalModelId,
            routeReason:
              candIdx === 0
                ? selection.routeReason
                : `${selection.routeReason}; failover(${candIdx})=${candidate.providerKey}:${candidate.externalModelId}`,
          };

          try {
            if (!isPlatComplete) {
              await recordCredentialSuccess(this.db, {
                workspaceId: req.workspaceId,
                userId: req.userId,
                credentialId: candidate.credentialId,
                rateLimitSnapshot: response.rawRateLimitSnapshot,
              });
            }

            await recordUsageEvent(this.db, {
              existingUsageEventId: platformReservationId,
              workspaceId: req.workspaceId,
              userId: req.userId,
              projectId: req.projectId,
              credentialId: candidate.credentialId,
              credentialOwnership: candidate.credentialOwnership ?? "workspace",
              workspaceModelId: candidate.workspaceModelId,
              providerKey: candidate.providerKey,
              externalModelId: candidate.externalModelId,
              status: "completed",
              httpStatus: 200,
              latencyMs,
              usage,
              routeReason: effectiveSelection.routeReason,
            });

            let persistedLinks: { userMessageId?: string; assistantMessageId?: string } = {};
            if (req.onBeforeFinalizeCompleted) {
              const hookRes = await req.onBeforeFinalizeCompleted({
                requestId,
                providerKey: candidate.providerKey,
                externalModelId: candidate.externalModelId,
                workspaceModelId: candidate.workspaceModelId,
                content: response.content,
                usage,
                latencyMs,
                routeSelection: effectiveSelection,
              });
              if (hookRes) {
                persistedLinks = hookRes;
              }
            }

            if (idempotencyActive && req.conversationId && req.clientRequestId) {
              await finalizeIdempotentExecution(this.db, {
                workspaceId: req.workspaceId,
                userId: req.userId,
                conversationId: req.conversationId,
                clientRequestId: req.clientRequestId,
                status: "completed",
                userMessageId: persistedLinks.userMessageId,
                assistantMessageId: persistedLinks.assistantMessageId,
              });
              idempotencyActive = false;
            }

            return {
              requestId,
              providerKey: candidate.providerKey,
              externalModelId: candidate.externalModelId,
              credentialId: isPlatComplete ? null : candidate.credentialId,
              workspaceModelId: isPlatComplete ? null : candidate.workspaceModelId,
              content: response.content,
              finishReason: response.finishReason,
              usage,
              latencyMs,
              routeSelection: effectiveSelection,
              attempts,
              persistedUserMessageId: persistedLinks.userMessageId ?? null,
              persistedAssistantMessageId: persistedLinks.assistantMessageId ?? null,
            };
          } catch (persistErr) {
            if (idempotencyActive && req.conversationId && req.clientRequestId) {
              await finalizeIdempotentExecution(this.db, {
                workspaceId: req.workspaceId,
                userId: req.userId,
                conversationId: req.conversationId,
                clientRequestId: req.clientRequestId,
                status: "failed",
              }).catch(() => undefined);
              idempotencyActive = false;
            }
            throw new GatewayError({
              code: "PERSISTENCE_ERROR",
              errorClass: "persistence_error",
              httpStatus: 500,
              providerKey: candidate.providerKey,
              attempts,
              message:
                persistErr instanceof Error
                  ? `Provider completed, but persisting conversation state failed: ${persistErr.message}`
                  : "Provider completed, but persisting conversation state failed.",
              cause: persistErr,
            });
          }
        }
      }

      if (idempotencyActive && req.conversationId && req.clientRequestId) {
        await finalizeIdempotentExecution(this.db, {
          workspaceId: req.workspaceId,
          userId: req.userId,
          conversationId: req.conversationId,
          clientRequestId: req.clientRequestId,
          status: "failed",
        });
      }

      throw this.buildGatewayError(
        lastError,
        attempts,
        "All eligible providers failed before completing response."
      );
    } catch (err) {
      if (idempotencyActive && req.conversationId && req.clientRequestId) {
        await finalizeIdempotentExecution(this.db, {
          workspaceId: req.workspaceId,
          userId: req.userId,
          conversationId: req.conversationId,
          clientRequestId: req.clientRequestId,
          status: "failed",
        }).catch(() => undefined);
      }
      throw err;
    } finally {
      if (leaseManager) {
        leaseManager.stop();
      }
      if (slotId) {
        await releaseStreamSlot(this.db, {
          workspaceId: req.workspaceId,
          userId: req.userId,
          slotId,
        }).catch(() => undefined);
      }
    }
  }

  async *stream(req: GatewayExecutionRequest): AsyncIterable<GatewayStreamEvent> {
    const requestId = req.requestId ?? randomUUID();
    const policy = this.mergeRetryPolicy(req.retryPolicy);
    const deadlineAt = this.now().getTime() + policy.totalDeadlineMs;
    const attempts: GatewayAttemptSummary[] = [];

    if (req.abortSignal?.aborted) {
      yield { type: "cancelled", requestId, reason: "Cancelled prior to stream execution." };
      yield { type: "stream_end", requestId, terminalStatus: "cancelled", attempts };
      return;
    }

    let idempotencyActive = false;
    let idempotencyRecordId: string | null = null;
    if (req.conversationId && req.clientRequestId) {
      const idemp = await resolveOrAwaitIdempotency(this.db, {
        workspaceId: req.workspaceId,
        userId: req.userId,
        conversationId: req.conversationId,
        clientRequestId: req.clientRequestId,
        payloadHash: this.buildPayloadHash(req),
        policy: req.idempotencyPolicy,
        abortSignal: req.abortSignal,
        now: this.now,
      });
      if (idemp.kind === "reused") {
        const reusedUsage = extractReusedUsage(idemp.assistantMessage?.tokenUsage ?? null);
        const providerKey = reusedUsage.providerKey ?? "test_adapter";
        const modelId =
          idemp.assistantMessage?.resolvedWorkspaceModelId ?? req.selectedModelId ?? null;
        const resolvedCredId = idemp.assistantMessage?.resolvedCredentialId ?? null;
        const routeSelection: GatewayRouteSelection = {
          routerMode: req.routerMode ?? "auto",
          taskCategory: req.taskCategory ?? "general",
          selectedModelId: modelId,
          credentialId: resolvedCredId,
          providerKey,
          externalModelId: idemp.assistantMessage?.modelUsed ?? "cached",
          routeReason: idemp.assistantMessage?.routeReason ?? "idempotency_cache_hit",
          requiredCapabilities: ["streaming"],
          preferenceApplied: "idempotency_reused",
          candidatesEvaluated: 0,
          candidatesExcluded: 0,
          fallbackOrderModelIds: [],
        };
        yield {
          type: "stream_start",
          requestId,
          providerKey,
          externalModelId: routeSelection.externalModelId,
          workspaceModelId: modelId,
          credentialId: resolvedCredId,
          routeSelection,
          slotId: null,
        };
        for (const tc of idemp.assistantMessage?.inertToolCalls ?? []) {
          yield {
            type: "tool_call_delta",
            requestId,
            index: tc.index,
            ...(tc.id ? { id: tc.id } : {}),
            ...(tc.name ? { name: tc.name } : {}),
            ...(tc.argumentsText ? { argumentsDelta: tc.argumentsText } : {}),
          };
        }
        if (idemp.assistantMessage?.content) {
          yield { type: "text_delta", requestId, delta: idemp.assistantMessage.content };
        }
        yield {
          type: "provider_done",
          requestId,
          finishReason: idemp.status,
          latencyMs: idemp.assistantMessage?.latencyMs ?? 0,
        };
        yield { type: "stream_end", requestId, terminalStatus: "completed", attempts };
        return;
      }
      idempotencyActive = true;
      idempotencyRecordId = idemp.recordId;
    } else if (req.conversationId) {
      await assertOwnedConversation(this.db, {
        workspaceId: req.workspaceId,
        userId: req.userId,
        conversationId: req.conversationId,
      });
    }

    if (req.reserveSlot === true && !req.conversationId) {
      throw new GatewayError({
        code: "CONVERSATION_REQUIRED_FOR_SLOT",
        errorClass: "validation_error",
        httpStatus: 400,
        message: "conversationId is required when reserveSlot is requested.",
      });
    }

    let slotId: string | null = null;
    if ((req.reserveSlot ?? Boolean(req.conversationId)) && req.conversationId) {
      const reserved = await reserveStreamSlot(this.db, {
        workspaceId: req.workspaceId,
        userId: req.userId,
        conversationId: req.conversationId,
        leaseTtlSeconds: req.leaseTtlSeconds,
      });
      slotId = reserved.slotId;
      if (idempotencyActive && idempotencyRecordId) {
        await attachStreamSlotToIdempotency(this.db, {
          workspaceId: req.workspaceId,
          userId: req.userId,
          recordId: idempotencyRecordId,
          streamSlotId: slotId,
        });
      }
    } else if (!req.conversationId) {
      await assertStreamSlotCapacity(this.db, {
        workspaceId: req.workspaceId,
        userId: req.userId,
      });
    }

    const leaseManager = slotId
      ? this.startSlotLeaseManager({
          workspaceId: req.workspaceId,
          userId: req.userId,
          slotId,
          leaseTtlSeconds: req.leaseTtlSeconds,
          leaseRenewIntervalMs: req.leaseRenewIntervalMs,
        })
      : null;

    let terminalRecorded = false;
    let activeCandidateForCleanup: GatewayCandidateModel | null = null;
    let activeRouteReasonForCleanup = "stream_cancelled";
    let activePlatformReservationIdForCleanup: string | undefined = undefined;

    try {
      let resolved: Awaited<ReturnType<ProviderGateway["resolveRoute"]>>;
      try {
        resolved = await this.resolveRoute({
          workspaceId: req.workspaceId,
          userId: req.userId,
          streaming: true,
          selectedModelId: req.selectedModelId,
          platformCatalogModelId: req.platformCatalogModelId,
          platformEnv: req.platformEnv,
          routerMode: req.routerMode,
          taskCategory: req.taskCategory,
          messages: req.messages,
          requiredCapabilities: req.requiredCapabilities,
          reasoningEffort: req.reasoningEffort,
          structuredOutputJsonSchema: req.structuredOutputJsonSchema,
          preferences: req.preferences,
        });
      } catch (err) {
        const gwErr =
          err instanceof GatewayError
            ? err
            : new GatewayError({
                code: "ROUTE_RESOLUTION_FAILED",
                errorClass: "no_eligible_model",
                httpStatus: 400,
                message: err instanceof Error ? err.message : "Failed to resolve route.",
              });
        terminalRecorded = true;
        if (idempotencyActive && req.conversationId && req.clientRequestId) {
          await finalizeIdempotentExecution(this.db, {
            workspaceId: req.workspaceId,
            userId: req.userId,
            conversationId: req.conversationId,
            clientRequestId: req.clientRequestId,
            status: "failed",
          });
        }
        yield { type: "error", requestId, error: gwErr.toInfo() };
        yield { type: "stream_end", requestId, terminalStatus: "failed", attempts };
        return;
      }

      const { policy: wsPolicy, orderedCandidates, selection } = resolved;
      const allowFailover = selection.routerMode !== "manual";
      const candidatePool = orderedCandidates.slice(
        0,
        allowFailover ? 1 + policy.maxFailoverCandidates : 1
      );
      const maxOutputTokens = this.effectiveMaxOutputTokens(req.maxOutputTokens, wsPolicy);

      let lastError: ProviderAdapterError | null = null;

      for (let candIdx = 0; candIdx < candidatePool.length; candIdx++) {
        const candidate = candidatePool[candIdx]!;
        activeCandidateForCleanup = candidate;
        const isPlatStream = candidate.credentialOwnership === "platform";
        const effectiveSelection: GatewayRouteSelection = {
          ...selection,
          selectedModelId: isPlatStream ? null : candidate.workspaceModelId,
          platformCatalogModelId: isPlatStream ? (candidate.globalCatalog?.id ?? null) : null,
          credentialId: isPlatStream ? null : candidate.credentialId,
          credentialOwnership: candidate.credentialOwnership ?? "workspace",
          providerKey: candidate.providerKey,
          externalModelId: candidate.externalModelId,
          routeReason:
            candIdx === 0
              ? selection.routeReason
              : `${selection.routeReason}; failover(${candIdx})=${candidate.providerKey}:${candidate.externalModelId}`,
        };
        activeRouteReasonForCleanup = effectiveSelection.routeReason;
        const adapter = this.adapters.get(candidate.providerKey);

        for (let attempt = 1; attempt <= policy.maxAttemptsPerCandidate; attempt++) {
          const remainingMs = deadlineAt - this.now().getTime();
          if (remainingMs <= 0) {
            lastError = new ProviderAdapterError({
              providerKey: candidate.providerKey,
              errorClass: "timeout",
              retryablePreFirstToken: false,
              message: "Gateway stream total deadline exceeded.",
            });
            break;
          }

          const startedMs = this.now().getTime();
          let firstTokenEmitted = false;
          let streamStartEmitted = false;
          let providerDoneEmitted = false;
          let accumulatedText = "";
          const toolCallsByIndex = new Map<number, GatewayInertToolCall>();
          let lastUsage: AdapterTokenUsage | null = null;
          let rateLimitSnapshot: Record<string, string | number | null> = {};
          let decryptedSecret: string | undefined;
          let timeoutSignal: AbortSignal | undefined;
          let upstreamStreamCompleted = false;
          let upstreamDispatched = false;
          let platformReservationId: string | undefined;
          let upstreamLatencyMs = 0;

          try {
            const cred = await this.resolveCandidateExecutionCredentials(
              req,
              candidate,
              effectiveSelection.routeReason
            );
            decryptedSecret = cred.apiKey;
            platformReservationId = cred.platformReservationId;
            activePlatformReservationIdForCleanup = platformReservationId;

            timeoutSignal = AbortSignal.timeout(remainingMs);
            const streamLimitController = new AbortController();
            const combinedSignal = this.buildCombinedAbortSignal([
              req.abortSignal,
              timeoutSignal,
              leaseManager?.signal,
              streamLimitController.signal,
            ]);

            const maxStreamTextBytes =
              typeof req.maxStreamTextBytes === "number" &&
              Number.isFinite(req.maxStreamTextBytes) &&
              req.maxStreamTextBytes > 0
                ? Math.min(Math.floor(req.maxStreamTextBytes), HARD_MAX_STREAM_TEXT_BYTES)
                : DEFAULT_MAX_STREAM_TEXT_BYTES;
            const maxStreamToolArgsBytes =
              typeof req.maxStreamToolArgsBytes === "number" &&
              Number.isFinite(req.maxStreamToolArgsBytes) &&
              req.maxStreamToolArgsBytes > 0
                ? Math.min(Math.floor(req.maxStreamToolArgsBytes), HARD_MAX_STREAM_TOOL_ARGS_BYTES)
                : DEFAULT_MAX_STREAM_TOOL_ARGS_BYTES;
            let accumulatedTextBytes = 0;
            let accumulatedToolArgsBytes = 0;

            upstreamDispatched = true;
            const stream = adapter.streamComplete(
              {
                externalModelId: candidate.externalModelId,
                messages: req.messages,
                temperature: req.temperature,
                maxOutputTokens,
                reasoningEffort: req.reasoningEffort,
                structuredOutputJsonSchema: req.structuredOutputJsonSchema,
                abortSignal: combinedSignal,
              },
              {
                apiKey: cred.apiKey,
                baseUrl: cred.baseUrl ?? undefined,
                totalTimeoutMs: remainingMs,
                testFixture:
                  candidate.providerKey === "test_adapter" && req.testFixtureResolver
                    ? req.testFixtureResolver(candidate)
                    : undefined,
              }
            );
            decryptedSecret = undefined;

            const ensureStreamStart = (): GatewayStreamEvent | null => {
              if (streamStartEmitted) return null;
              streamStartEmitted = true;
              return {
                type: "stream_start",
                requestId,
                providerKey: candidate.providerKey,
                externalModelId: candidate.externalModelId,
                workspaceModelId: isPlatStream ? null : candidate.workspaceModelId,
                credentialId: isPlatStream ? null : candidate.credentialId,
                routeSelection: effectiveSelection,
                slotId,
              };
            };

            for await (const ev of stream) {
              if (leaseManager?.signal.aborted) {
                throw new Error("Execution slot lease lost");
              }
              if (ev.type === "token") {
                if (ev.delta.length === 0) continue;
                const deltaBytes = Buffer.byteLength(ev.delta, "utf8");
                if (accumulatedTextBytes + deltaBytes > maxStreamTextBytes) {
                  streamLimitController.abort(new Error("Streamed text output exceeded ceiling."));
                  throw new ProviderAdapterError({
                    providerKey: candidate.providerKey,
                    errorClass: "invalid_response",
                    retryablePreFirstToken: false,
                    message: `${candidate.providerKey} streamed text exceeded maximum ${maxStreamTextBytes} bytes.`,
                  });
                }
                const startEv = ensureStreamStart();
                if (startEv) yield startEv;
                firstTokenEmitted = true;
                accumulatedTextBytes += deltaBytes;
                accumulatedText += ev.delta;
                yield { type: "text_delta", requestId, delta: ev.delta };
              } else if (ev.type === "tool_call_delta") {
                const argDelta = ev.argumentsDelta ?? "";
                const argBytes = Buffer.byteLength(argDelta, "utf8");
                if (accumulatedToolArgsBytes + argBytes > maxStreamToolArgsBytes) {
                  streamLimitController.abort(
                    new Error("Streamed tool-call arguments exceeded ceiling.")
                  );
                  throw new ProviderAdapterError({
                    providerKey: candidate.providerKey,
                    errorClass: "invalid_response",
                    retryablePreFirstToken: false,
                    message: `${candidate.providerKey} streamed tool-call arguments exceeded maximum ${maxStreamToolArgsBytes} bytes.`,
                  });
                }
                const startEv = ensureStreamStart();
                if (startEv) yield startEv;
                firstTokenEmitted = true;
                accumulatedToolArgsBytes += argBytes;
                const prevTool = toolCallsByIndex.get(ev.index) ?? {
                  index: ev.index,
                  argumentsText: "",
                };
                if (ev.id) prevTool.id = ev.id;
                if (ev.name) prevTool.name = ev.name;
                if (ev.argumentsDelta) prevTool.argumentsText += ev.argumentsDelta;
                toolCallsByIndex.set(ev.index, prevTool);
                yield {
                  type: "tool_call_delta",
                  requestId,
                  index: ev.index,
                  id: ev.id,
                  name: ev.name,
                  argumentsDelta: ev.argumentsDelta,
                };
              } else if (ev.type === "usage") {
                lastUsage = ev.usage;
                const normalized = normalizeUsageAndCost(ev.usage, candidate.pricingMetadata);
                yield { type: "usage", requestId, usage: normalized };
              } else if (ev.type === "done") {
                // Guard against duplicate terminal events from upstream adapters
                if (providerDoneEmitted) {
                  continue;
                }
                if (!firstTokenEmitted) {
                  throw new ProviderAdapterError({
                    providerKey: candidate.providerKey,
                    errorClass: "invalid_response",
                    retryablePreFirstToken: true,
                    message: "Provider returned an empty stream with no content.",
                  });
                }
                providerDoneEmitted = true;
                rateLimitSnapshot = ev.rateLimitSnapshot;
                yield {
                  type: "provider_done",
                  requestId,
                  finishReason: ev.finishReason,
                  latencyMs: ev.latencyMs,
                };
                break;
              }
            }

            if (leaseManager?.signal.aborted) {
              throw new Error("Execution slot lease lost");
            }

            if (!providerDoneEmitted) {
              if (!firstTokenEmitted) {
                throw new ProviderAdapterError({
                  providerKey: candidate.providerKey,
                  errorClass: "invalid_response",
                  retryablePreFirstToken: true,
                  message: "Provider closed stream cleanly without any tokens (empty stream).",
                });
              }
              throw new ProviderAdapterError({
                providerKey: candidate.providerKey,
                errorClass: "network_error",
                retryablePreFirstToken: false,
                message: "Provider disconnected mid-stream before terminal done event.",
              });
            }

            upstreamLatencyMs = Math.max(0, this.now().getTime() - startedMs);
            upstreamStreamCompleted = true;
          } catch (rawErr) {
            const secretFragments = [decryptedSecret];
            decryptedSecret = undefined;
            const normErr = this.normalizeUnknownError(
              candidate,
              rawErr,
              req.abortSignal,
              timeoutSignal,
              secretFragments,
              leaseManager?.signal
            );
            lastError = normErr;
            const latencyMs = Math.max(0, this.now().getTime() - startedMs);

            attempts.push({
              attemptIndex: attempts.length + 1,
              workspaceModelId: candidate.workspaceModelId,
              credentialId: candidate.credentialId,
              providerKey: candidate.providerKey,
              externalModelId: candidate.externalModelId,
              outcome: normErr.errorClass === "cancelled" ? "cancelled" : "failed",
              errorClass: normErr.errorClass,
              httpStatus: normErr.httpStatus,
              retryAfterSeconds: normErr.retryAfterSeconds,
              rateLimitScope: normErr.rateLimitScope,
              latencyMs,
              firstTokenEmitted,
            });

            if (normErr.errorClass !== "cancelled" && !leaseManager?.signal.aborted && !isPlatStream) {
              await recordCredentialErrorAndCooldown(this.db, {
                workspaceId: req.workspaceId,
                userId: req.userId,
                credentialId: candidate.credentialId,
                providerKey: candidate.providerKey,
                externalModelId: candidate.externalModelId,
                err: normErr,
                defaultCooldownSeconds: policy.defaultCooldownSeconds,
                secretFragments,
                now: this.now(),
              });
            }

            if (normErr.errorClass === "cancelled") {
              const cancelStatus = firstTokenEmitted ? "interrupted" : "cancelled";
              if (upstreamDispatched || platformReservationId) {
                await recordUsageEvent(this.db, {
                  existingUsageEventId: platformReservationId,
                  workspaceId: req.workspaceId,
                  userId: req.userId,
                  projectId: req.projectId,
                  credentialId: candidate.credentialId,
                  credentialOwnership: candidate.credentialOwnership ?? "workspace",
                  workspaceModelId: candidate.workspaceModelId,
                  providerKey: candidate.providerKey,
                  externalModelId: candidate.externalModelId,
                  status: cancelStatus,
                  httpStatus: normErr.httpStatus,
                  latencyMs,
                  usage: normalizeUsageAndCost(lastUsage, candidate.pricingMetadata),
                  routeReason: `${effectiveSelection.routeReason}; cancelled`,
                });
              }
              activePlatformReservationIdForCleanup = undefined;

              if (idempotencyActive && req.conversationId && req.clientRequestId) {
                await finalizeIdempotentExecution(this.db, {
                  workspaceId: req.workspaceId,
                  userId: req.userId,
                  conversationId: req.conversationId,
                  clientRequestId: req.clientRequestId,
                  status: cancelStatus,
                });
                idempotencyActive = false;
              }

              terminalRecorded = true;
              yield { type: "cancelled", requestId, reason: normErr.message };
              yield { type: "stream_end", requestId, terminalStatus: "cancelled", attempts };
              return;
            }

            if (!leaseManager?.signal.aborted) {
              const decision = decideRetryOrFailover({
                err: normErr,
                firstTokenEmitted,
                attemptForCandidate: attempt,
                allowFailover,
                hasNextCandidate: candIdx < candidatePool.length - 1,
                remainingDeadlineMs: deadlineAt - this.now().getTime(),
                policy,
                rng: this.rng,
              });

              if (decision.action === "retry_same") {
                if (upstreamDispatched || platformReservationId) {
                  await recordUsageEvent(this.db, {
                    existingUsageEventId: platformReservationId,
                    workspaceId: req.workspaceId,
                    userId: req.userId,
                    projectId: req.projectId,
                    credentialId: candidate.credentialId,
                    credentialOwnership: candidate.credentialOwnership ?? "workspace",
                    workspaceModelId: candidate.workspaceModelId,
                    providerKey: candidate.providerKey,
                    externalModelId: candidate.externalModelId,
                    status: "failed",
                    httpStatus: normErr.httpStatus,
                    latencyMs,
                    usage: normalizeUsageAndCost(null, candidate.pricingMetadata, "not_reported"),
                    routeReason: `${effectiveSelection.routeReason}; retry_same=${normErr.errorClass}`,
                  });
                }
                activePlatformReservationIdForCleanup = undefined;
                try {
                  await this.sleepFn(decision.delayMs, req.abortSignal);
                  continue;
                } catch (sleepErr) {
                  const cancelErr = this.normalizeUnknownError(
                    candidate,
                    sleepErr,
                    req.abortSignal,
                    undefined,
                    secretFragments,
                    leaseManager?.signal
                  );
                  if (idempotencyActive && req.conversationId && req.clientRequestId) {
                    await finalizeIdempotentExecution(this.db, {
                      workspaceId: req.workspaceId,
                      userId: req.userId,
                      conversationId: req.conversationId,
                      clientRequestId: req.clientRequestId,
                      status: "cancelled",
                    });
                    idempotencyActive = false;
                  }
                  terminalRecorded = true;
                  yield { type: "cancelled", requestId, reason: cancelErr.message };
                  yield { type: "stream_end", requestId, terminalStatus: "cancelled", attempts };
                  return;
                }
              }

              if (decision.action === "failover_next") {
                if (upstreamDispatched || platformReservationId) {
                  await recordUsageEvent(this.db, {
                    existingUsageEventId: platformReservationId,
                    workspaceId: req.workspaceId,
                    userId: req.userId,
                    projectId: req.projectId,
                    credentialId: candidate.credentialId,
                    credentialOwnership: candidate.credentialOwnership ?? "workspace",
                    workspaceModelId: candidate.workspaceModelId,
                    providerKey: candidate.providerKey,
                    externalModelId: candidate.externalModelId,
                    status: "failed",
                    httpStatus: normErr.httpStatus,
                    latencyMs,
                    usage: normalizeUsageAndCost(null, candidate.pricingMetadata, "not_reported"),
                    routeReason: `${effectiveSelection.routeReason}; failover_pre_token=${normErr.errorClass}`,
                  });
                }
                activePlatformReservationIdForCleanup = undefined;
                break;
              }
            }

            const termStatus = firstTokenEmitted ? "interrupted" : "failed";
            if (upstreamDispatched || platformReservationId) {
              await recordUsageEvent(this.db, {
                existingUsageEventId: platformReservationId,
                workspaceId: req.workspaceId,
                userId: req.userId,
                projectId: req.projectId,
                credentialId: candidate.credentialId,
                credentialOwnership: candidate.credentialOwnership ?? "workspace",
                workspaceModelId: candidate.workspaceModelId,
                providerKey: candidate.providerKey,
                externalModelId: candidate.externalModelId,
                status: termStatus,
                httpStatus: normErr.httpStatus,
                latencyMs,
                usage: normalizeUsageAndCost(lastUsage, candidate.pricingMetadata),
                routeReason: `${effectiveSelection.routeReason}; ${termStatus}=${normErr.errorClass}`,
              });
            }
            activePlatformReservationIdForCleanup = undefined;

            if (idempotencyActive && req.conversationId && req.clientRequestId) {
              await finalizeIdempotentExecution(this.db, {
                workspaceId: req.workspaceId,
                userId: req.userId,
                conversationId: req.conversationId,
                clientRequestId: req.clientRequestId,
                status: termStatus,
              });
              idempotencyActive = false;
            }

            const gwErr = this.buildGatewayError(
              normErr,
              attempts,
              leaseManager?.signal.aborted
                ? "Execution slot lease lost during stream."
                : "Provider stream failed."
            );
            terminalRecorded = true;
            yield { type: "error", requestId, error: gwErr.toInfo() };
            yield { type: "stream_end", requestId, terminalStatus: termStatus, attempts };
            return;
          }

          if (upstreamStreamCompleted) {
            // P0-08: Post-completion persistence runs strictly outside the upstream retry/cooldown catch
            attempts.push({
              attemptIndex: attempts.length + 1,
              workspaceModelId: candidate.workspaceModelId,
              credentialId: candidate.credentialId,
              providerKey: candidate.providerKey,
              externalModelId: candidate.externalModelId,
              outcome: "succeeded",
              latencyMs: upstreamLatencyMs,
              firstTokenEmitted: true,
            });

            const finalUsage = normalizeUsageAndCost(lastUsage, candidate.pricingMetadata);
            const collectedToolCalls = Array.from(toolCallsByIndex.values()).sort(
              (a, b) => a.index - b.index
            );

            try {
              if (!isPlatStream) {
                await recordCredentialSuccess(this.db, {
                  workspaceId: req.workspaceId,
                  userId: req.userId,
                  credentialId: candidate.credentialId,
                  rateLimitSnapshot,
                });
              }

              await recordUsageEvent(this.db, {
                existingUsageEventId: platformReservationId,
                workspaceId: req.workspaceId,
                userId: req.userId,
                projectId: req.projectId,
                credentialId: candidate.credentialId,
                credentialOwnership: candidate.credentialOwnership ?? "workspace",
                workspaceModelId: candidate.workspaceModelId,
                providerKey: candidate.providerKey,
                externalModelId: candidate.externalModelId,
                status: "completed",
                httpStatus: 200,
                latencyMs: upstreamLatencyMs,
                usage: finalUsage,
                routeReason: effectiveSelection.routeReason,
              });
              activePlatformReservationIdForCleanup = undefined;

              let persistedLinks: { userMessageId?: string; assistantMessageId?: string } = {};
              if (req.onBeforeFinalizeCompleted) {
                const hookRes = await req.onBeforeFinalizeCompleted({
                  requestId,
                  providerKey: candidate.providerKey,
                  externalModelId: candidate.externalModelId,
                  workspaceModelId: candidate.workspaceModelId,
                  content: accumulatedText,
                  usage: finalUsage,
                  latencyMs: upstreamLatencyMs,
                  routeSelection: effectiveSelection,
                  toolCalls: collectedToolCalls,
                });
                if (hookRes) {
                  persistedLinks = hookRes;
                }
              }

              if (idempotencyActive && req.conversationId && req.clientRequestId) {
                await finalizeIdempotentExecution(this.db, {
                  workspaceId: req.workspaceId,
                  userId: req.userId,
                  conversationId: req.conversationId,
                  clientRequestId: req.clientRequestId,
                  status: "completed",
                  userMessageId: persistedLinks.userMessageId,
                  assistantMessageId: persistedLinks.assistantMessageId,
                });
                idempotencyActive = false;
              }

              terminalRecorded = true;
              yield { type: "stream_end", requestId, terminalStatus: "completed", attempts };
              return;
            } catch (persistErr) {
              if (idempotencyActive && req.conversationId && req.clientRequestId) {
                await finalizeIdempotentExecution(this.db, {
                  workspaceId: req.workspaceId,
                  userId: req.userId,
                  conversationId: req.conversationId,
                  clientRequestId: req.clientRequestId,
                  status: "failed",
                }).catch(() => undefined);
                idempotencyActive = false;
              }
              const gwErr = new GatewayError({
                code: "PERSISTENCE_ERROR",
                errorClass: "persistence_error",
                httpStatus: 500,
                providerKey: candidate.providerKey,
                attempts,
                message:
                  persistErr instanceof Error
                    ? `Provider completed, but persisting conversation state failed: ${persistErr.message}`
                    : "Provider completed, but persisting conversation state failed.",
                cause: persistErr,
              });
              terminalRecorded = true;
              yield { type: "error", requestId, error: gwErr.toInfo() };
              yield { type: "stream_end", requestId, terminalStatus: "failed", attempts };
              return;
            }
          }
        }
      }

      // All candidates exhausted before emitting any user-visible token
      const gwErr = this.buildGatewayError(
        lastError,
        attempts,
        "All eligible providers failed before streaming started."
      );

      if (idempotencyActive && req.conversationId && req.clientRequestId) {
        await finalizeIdempotentExecution(this.db, {
          workspaceId: req.workspaceId,
          userId: req.userId,
          conversationId: req.conversationId,
          clientRequestId: req.clientRequestId,
          status: "failed",
        });
      }

      terminalRecorded = true;
      yield { type: "error", requestId, error: gwErr.toInfo() };
      yield { type: "stream_end", requestId, terminalStatus: "failed", attempts };
    } finally {
      if (leaseManager) {
        leaseManager.stop();
      }

      // Always record terminal cleanup if caller broke early out of the async iterator
      if (!terminalRecorded) {
        if (activeCandidateForCleanup) {
          await recordUsageEvent(this.db, {
            existingUsageEventId: activePlatformReservationIdForCleanup,
            workspaceId: req.workspaceId,
            userId: req.userId,
            projectId: req.projectId,
            credentialId: activeCandidateForCleanup.credentialId,
            credentialOwnership: activeCandidateForCleanup.credentialOwnership ?? "workspace",
            workspaceModelId: activeCandidateForCleanup.workspaceModelId,
            providerKey: activeCandidateForCleanup.providerKey,
            externalModelId: activeCandidateForCleanup.externalModelId,
            status: "cancelled",
            httpStatus: null,
            latencyMs: 0,
            usage: normalizeUsageAndCost(null, activeCandidateForCleanup.pricingMetadata, "not_reported"),
            routeReason: `${activeRouteReasonForCleanup}; consumer_closed`,
          }).catch(() => undefined);
          activePlatformReservationIdForCleanup = undefined;
        }

        if (idempotencyActive && req.conversationId && req.clientRequestId) {
          await finalizeIdempotentExecution(this.db, {
            workspaceId: req.workspaceId,
            userId: req.userId,
            conversationId: req.conversationId,
            clientRequestId: req.clientRequestId,
            status: "cancelled",
          }).catch(() => undefined);
        }
      }

      if (slotId) {
        await releaseStreamSlot(this.db, {
          workspaceId: req.workspaceId,
          userId: req.userId,
          slotId,
        }).catch(() => undefined);
      }
    }
  }
}
