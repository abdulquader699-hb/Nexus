import { and, eq } from "drizzle-orm";
import {
  providerCooldowns,
  providerCredentials,
  withWorkspaceScope,
  type NexusDatabase,
} from "@nexus/db";
import { ProviderAdapterError, type ProviderErrorClass, type RateLimitScope } from "@nexus/provider-adapters";
import type { ProviderKey } from "@nexus/shared-types";
import { sanitizeGatewayErrorMessage } from "./secrets.js";
import type { GatewayRetryPolicy } from "./types.js";

export type RetryDecisionAction = "retry_same" | "failover_next" | "abort";

export interface RetryDecision {
  action: RetryDecisionAction;
  delayMs: number;
  reason: string;
}

export function resolveCooldownScopeKey(params: {
  errorClass: ProviderErrorClass;
  rateLimitScope: RateLimitScope;
  providerKey: ProviderKey;
  externalModelId: string;
  rateLimitSnapshot?: Record<string, string | number | null>;
}): string {
  if (params.errorClass === "quota_exhausted" || params.rateLimitScope === "credential") {
    return "credential";
  }
  const snapScope = params.rateLimitSnapshot?.["x-ratelimit-scope"];
  if (typeof snapScope === "string" && snapScope.toLowerCase() === "provider") {
    return `provider:${params.providerKey}`;
  }
  if (params.rateLimitScope === "model") {
    return `model:${params.externalModelId}`;
  }
  // Conservative default when provider does not report explicit scope
  return `model:${params.externalModelId}`;
}

export function computeBackoffDelayMs(
  retryNumberZeroBased: number,
  policy: GatewayRetryPolicy,
  rng: () => number = Math.random
): number {
  const exp = policy.baseBackoffMs * Math.pow(2, retryNumberZeroBased);
  const capped = Math.min(policy.maxBackoffMs, exp);
  const jitterRange = capped * policy.jitterRatio;
  const jitter = (rng() * 2 - 1) * jitterRange;
  return Math.max(0, Math.round(capped + jitter));
}

export function decideRetryOrFailover(params: {
  err: ProviderAdapterError;
  firstTokenEmitted: boolean;
  attemptForCandidate: number;
  allowFailover: boolean;
  hasNextCandidate: boolean;
  remainingDeadlineMs: number;
  policy: GatewayRetryPolicy;
  rng?: () => number;
}): RetryDecision {
  const { err } = params;

  // Critical safety invariants:
  // 1. Client cancellation always terminates immediately.
  if (err.errorClass === "cancelled") {
    return { action: "abort", delayMs: 0, reason: "cancelled_by_client" };
  }

  // 2. NEVER retry or silently switch providers after first user-visible token reached user.
  if (params.firstTokenEmitted) {
    return {
      action: "abort",
      delayMs: 0,
      reason: "post_first_token_no_retry_or_failover",
    };
  }

  const canFailover = params.allowFailover && params.hasNextCandidate;

  // Permanent per-credential/model failures: NEVER retry same target.
  if (
    err.errorClass === "auth_error" ||
    err.errorClass === "invalid_model" ||
    err.errorClass === "retired_endpoint" ||
    err.errorClass === "quota_exhausted" ||
    err.errorClass === "ssrf_blocked"
  ) {
    if (canFailover) {
      return {
        action: "failover_next",
        delayMs: 0,
        reason: `non_retryable_${err.errorClass}_failover`,
      };
    }
    return {
      action: "abort",
      delayMs: 0,
      reason: `non_retryable_${err.errorClass}`,
    };
  }

  // Rate limit (429): respect Retry-After and prefer immediate failover to healthy provider if available.
  if (err.errorClass === "rate_limit") {
    if (canFailover) {
      return {
        action: "failover_next",
        delayMs: 0,
        reason: "rate_limit_failover_before_wait",
      };
    }
    const retryWaitMs =
      err.retryAfterSeconds !== null ? err.retryAfterSeconds * 1000 : computeBackoffDelayMs(0, params.policy, params.rng);
    if (
      params.attemptForCandidate < params.policy.maxAttemptsPerCandidate &&
      retryWaitMs <= params.policy.maxInlineRetryWaitSeconds * 1000 &&
      retryWaitMs < params.remainingDeadlineMs
    ) {
      return {
        action: "retry_same",
        delayMs: retryWaitMs,
        reason: "rate_limit_short_retry_after",
      };
    }
    return {
      action: "abort",
      delayMs: 0,
      reason: "rate_limit_cooldown_exceeds_inline_budget",
    };
  }

  // Transient pre-first-token failures: 5xx provider_outage, timeout, network_error, invalid_response (e.g. empty stream)
  if (
    err.errorClass === "provider_outage" ||
    err.errorClass === "timeout" ||
    err.errorClass === "network_error" ||
    (err.errorClass === "invalid_response" && err.retryablePreFirstToken)
  ) {
    if (params.attemptForCandidate < params.policy.maxAttemptsPerCandidate) {
      const backoffMs = computeBackoffDelayMs(
        params.attemptForCandidate - 1,
        params.policy,
        params.rng
      );
      if (backoffMs < params.remainingDeadlineMs) {
        return {
          action: "retry_same",
          delayMs: backoffMs,
          reason: `transient_${err.errorClass}_retry`,
        };
      }
    }
    if (canFailover) {
      return {
        action: "failover_next",
        delayMs: 0,
        reason: `transient_${err.errorClass}_exhausted_failover`,
      };
    }
    return {
      action: "abort",
      delayMs: 0,
      reason: `transient_${err.errorClass}_exhausted`,
    };
  }

  if (canFailover) {
    return { action: "failover_next", delayMs: 0, reason: "fallback_after_error" };
  }
  return { action: "abort", delayMs: 0, reason: "terminal_error" };
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      throw new ProviderAdapterError({
        providerKey: "test_adapter",
        errorClass: "cancelled",
        message: "Cancelled before backoff sleep.",
        retryablePreFirstToken: false,
      });
    }
    return;
  }
  await new Promise<void>((resolve, reject) => {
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
          message: "Cancelled during retry backoff.",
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

export async function recordCredentialSuccess(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    credentialId: string;
    rateLimitSnapshot?: Record<string, string | number | null>;
  }
): Promise<void> {
  await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId }) => {
      await tx
        .update(providerCredentials)
        .set({
          lastSuccessAt: new Date(),
          lastErrorCode: null,
          lastErrorMessage: null,
          ...(params.rateLimitSnapshot && Object.keys(params.rateLimitSnapshot).length > 0
            ? { rateLimitSnapshot: params.rateLimitSnapshot }
            : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(providerCredentials.workspaceId, workspaceId),
            eq(providerCredentials.id, params.credentialId)
          )
        );
    }
  );
}

export async function recordCredentialErrorAndCooldown(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    credentialId: string;
    providerKey: ProviderKey;
    externalModelId: string;
    err: ProviderAdapterError;
    defaultCooldownSeconds: number;
    secretFragments?: ReadonlyArray<string | undefined | null>;
    now?: Date;
  }
): Promise<void> {
  const now = params.now ?? new Date();
  const safeMsg = sanitizeGatewayErrorMessage(params.err.message, params.secretFragments);

  await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId }) => {
      await tx
        .update(providerCredentials)
        .set({
          lastErrorCode: params.err.errorClass,
          lastErrorMessage: safeMsg,
          ...(Object.keys(params.err.rateLimitSnapshot).length > 0
            ? { rateLimitSnapshot: params.err.rateLimitSnapshot }
            : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(providerCredentials.workspaceId, workspaceId),
            eq(providerCredentials.id, params.credentialId)
          )
        );

      if (params.err.errorClass === "rate_limit" || params.err.errorClass === "quota_exhausted") {
        const cooldownSeconds = Math.max(
          1,
          Math.min(3600, params.err.retryAfterSeconds ?? params.defaultCooldownSeconds)
        );
        const cooldownUntil = new Date(now.getTime() + cooldownSeconds * 1000);
        const scopeKey = resolveCooldownScopeKey({
          errorClass: params.err.errorClass,
          rateLimitScope: params.err.rateLimitScope,
          providerKey: params.providerKey,
          externalModelId: params.externalModelId,
          rateLimitSnapshot: params.err.rateLimitSnapshot,
        });

        await tx
          .insert(providerCooldowns)
          .values({
            workspaceId,
            credentialId: params.credentialId,
            scopeKey,
            reasonCode: params.err.errorClass,
            cooldownUntil,
            retryAfterSeconds: params.err.retryAfterSeconds ?? cooldownSeconds,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [
              providerCooldowns.workspaceId,
              providerCooldowns.credentialId,
              providerCooldowns.scopeKey,
            ],
            set: {
              reasonCode: params.err.errorClass,
              cooldownUntil,
              retryAfterSeconds: params.err.retryAfterSeconds ?? cooldownSeconds,
              updatedAt: now,
            },
          });
      }
    }
  );
}
