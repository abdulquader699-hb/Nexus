import { and, eq, sql } from "drizzle-orm";
import {
  auditEvents,
  securityAuditEvents,
  usageEvents,
  withWorkspaceScope,
  workspaceMembers,
  workspacePlatformPolicies,
  type NexusDatabase,
} from "@nexus/db";
import { hashDeletedEntityId } from "@nexus/security";
import type { ProviderKey, WorkspacePlatformPolicyDto } from "@nexus/shared-types";
import { GatewayError } from "./types.js";

export const PLATFORM_ENV_VAR_BY_PROVIDER: Partial<Record<ProviderKey, string>> = {
  nvidia: "NEXUS_PLATFORM_NVIDIA_API_KEY",
  gemini: "NEXUS_PLATFORM_GEMINI_API_KEY",
  groq: "NEXUS_PLATFORM_GROQ_API_KEY",
  openrouter: "NEXUS_PLATFORM_OPENROUTER_API_KEY",
};

export const SUPPORTED_PLATFORM_PROVIDER_KEYS: readonly ProviderKey[] = [
  "nvidia",
  "gemini",
  "groq",
  "openrouter",
];

function derivePlatformQuotaLockKeys(workspaceId: string): [number, number] {
  let h1 = 0x504c4154 | 0; // "PLAT"
  let h2 = 0x51554f54 | 0; // "QUOT"
  for (let i = 0; i < workspaceId.length; i++) {
    const ch = workspaceId.charCodeAt(i);
    h1 = (Math.imul(h1, 31) + ch) | 0;
    h2 = (Math.imul(h2, 131) + ch) | 0;
  }
  return [h1, h2];
}

export function resolvePlatformApiKeyForProvider(
  providerKey: ProviderKey,
  env: Record<string, string | undefined> = process.env
): string | null {
  const envVar = PLATFORM_ENV_VAR_BY_PROVIDER[providerKey];
  if (!envVar) return null;
  const raw = env[envVar]?.trim();
  return raw && raw.length > 0 ? raw : null;
}

export function listConfiguredPlatformProviders(
  env: Record<string, string | undefined> = process.env
): ProviderKey[] {
  return SUPPORTED_PLATFORM_PROVIDER_KEYS.filter(
    (key) => resolvePlatformApiKeyForProvider(key, env) !== null
  );
}

export async function loadWorkspacePlatformPolicySummary(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    now?: Date;
  }
): Promise<WorkspacePlatformPolicyDto> {
  const now = params.now ?? new Date();
  return withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "viewer" },
    async ({ tx, workspaceId, userId }) => {
      const [pol] = await tx
        .select()
        .from(workspacePlatformPolicies)
        .where(eq(workspacePlatformPolicies.workspaceId, workspaceId))
        .limit(1);

      const dayStart = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
      );
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const staleReservationCutoff = new Date(now.getTime() - 5 * 60_000);

      const statsRes = await tx.execute(sql`
        SELECT
          count(*) FILTER (WHERE created_at >= ${dayStart} AND (status <> 'reserved' OR created_at >= ${staleReservationCutoff}))::int AS daily_reqs,
          count(*) FILTER (WHERE created_at >= ${dayStart} AND user_id = ${userId} AND (status <> 'reserved' OR created_at >= ${staleReservationCutoff}))::int AS user_daily_reqs,
          count(*) FILTER (WHERE created_at >= ${monthStart} AND (status <> 'reserved' OR created_at >= ${staleReservationCutoff}))::int AS monthly_reqs,
          COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)) FILTER (WHERE created_at >= ${monthStart}), 0)::bigint AS monthly_tokens,
          COALESCE(SUM(COALESCE(reported_cost_usd, 0)) FILTER (WHERE created_at >= ${monthStart}), 0)::numeric(12,6) AS monthly_spend
        FROM usage_events
        WHERE workspace_id = ${workspaceId}::uuid
          AND credential_ownership = 'platform'
      `);
      const s = statsRes.rows[0] as
        | {
            daily_reqs?: number;
            user_daily_reqs?: number;
            monthly_reqs?: number;
            monthly_tokens?: string | number;
            monthly_spend?: string | number;
          }
        | undefined;

      return {
        workspaceId,
        allowPlatformCredentials: pol?.allowPlatformCredentials ?? false,
        workspaceOptOut: pol?.workspaceOptOut ?? false,
        isSuspended: pol?.isSuspended ?? false,
        suspensionReason: pol?.suspensionReason ?? null,
        suspendedAt: pol?.suspendedAt ? pol.suspendedAt.toISOString() : null,
        allowedProviderKeys: (pol?.allowedProviderKeys as ProviderKey[] | null) ?? null,
        allowedExternalModelIds: pol?.allowedExternalModelIds ?? null,
        dailyRequestLimit: pol?.dailyRequestLimit ?? 50,
        monthlyRequestLimit: pol?.monthlyRequestLimit ?? 1000,
        monthlyTokenLimit: pol?.monthlyTokenLimit ?? null,
        monthlySpendCapUsd:
          pol?.monthlySpendCapUsd !== null && pol?.monthlySpendCapUsd !== undefined
            ? Number(pol.monthlySpendCapUsd)
            : null,
        perUserDailyRequestLimit: pol?.perUserDailyRequestLimit ?? 25,
        grantedByUserId: pol?.grantedByUserId ?? null,
        grantedAt: pol?.grantedAt ? pol.grantedAt.toISOString() : null,
        updatedAt: (pol?.updatedAt ?? now).toISOString(),
        usageSummary: {
          dailyRequestsUsed: Number(s?.daily_reqs ?? 0),
          monthlyRequestsUsed: Number(s?.monthly_reqs ?? 0),
          monthlyTokensUsed: Number(s?.monthly_tokens ?? 0),
          monthlySpendUsd: Number(s?.monthly_spend ?? 0),
          userDailyRequestsUsed: Number(s?.user_daily_reqs ?? 0),
        },
      };
    }
  );
}

/**
 * D-024 fail-closed quota, allowlist, and auto-suspension enforcement executed inside
 * a serialized advisory-locked transaction immediately before upstream provider dispatch.
 * Commits automatic suspension prior to throwing 429 so breaches stick permanently until reset.
 */
export async function checkAndEnforcePlatformQuotaBeforeDispatch(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    projectId?: string;
    providerKey: ProviderKey;
    externalModelId: string;
    hasVerifiedPricing: boolean;
    routeReason?: string;
    now?: Date;
  }
): Promise<{ reservationId: string }> {
  const now = params.now ?? new Date();
  const [lockNs, lockKey] = derivePlatformQuotaLockKeys(params.workspaceId);

  const checkResult = await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, userId }) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockNs}::int4, ${lockKey}::int4)`);

      // Expire stale platform reservations left behind by crashed processes before counting active quota
      const staleReservationCutoff = new Date(now.getTime() - 5 * 60_000);
      await tx.execute(sql`
        UPDATE usage_events
        SET status = 'interrupted'
        WHERE workspace_id = ${workspaceId}::uuid
          AND credential_ownership = 'platform'
          AND status = 'reserved'
          AND created_at < ${staleReservationCutoff}
      `);

      const [pol] = await tx
        .select()
        .from(workspacePlatformPolicies)
        .where(eq(workspacePlatformPolicies.workspaceId, workspaceId))
        .limit(1);

      if (!pol || !pol.allowPlatformCredentials) {
        return {
          allowed: false as const,
          httpStatus: 403,
          code: "PLATFORM_CREDENTIALS_DISABLED",
          errorClass: "policy_denied" as const,
          message: "Platform-managed credentials are disabled for this workspace (D-024).",
        };
      }
      if (pol.workspaceOptOut) {
        return {
          allowed: false as const,
          httpStatus: 403,
          code: "PLATFORM_CREDENTIALS_OPTED_OUT",
          errorClass: "policy_denied" as const,
          message: "Workspace administrators have opted out of platform-managed credentials.",
        };
      }
      if (pol.isSuspended) {
        return {
          allowed: false as const,
          httpStatus: 429,
          code: "PLATFORM_POLICY_SUSPENDED",
          errorClass: "quota_exhausted" as const,
          message:
            pol.suspensionReason ??
            "Platform-managed credential access is suspended due to budget/quota limits.",
        };
      }

      const [memberRow] = await tx
        .select({ canUse: workspaceMembers.canUsePlatformCredentials })
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, workspaceId),
            eq(workspaceMembers.userId, userId)
          )
        )
        .limit(1);

      if (!memberRow?.canUse) {
        return {
          allowed: false as const,
          httpStatus: 403,
          code: "MEMBER_PLATFORM_ACCESS_DENIED",
          errorClass: "policy_denied" as const,
          message: "Workspace policy disables platform-managed credentials for this member.",
        };
      }

      if (
        pol.allowedProviderKeys &&
        !pol.allowedProviderKeys.includes(params.providerKey)
      ) {
        return {
          allowed: false as const,
          httpStatus: 403,
          code: "PLATFORM_PROVIDER_NOT_ALLOWED",
          errorClass: "policy_denied" as const,
          message: `Provider '${params.providerKey}' is not in this workspace's platform allowlist.`,
        };
      }
      if (
        pol.allowedExternalModelIds &&
        !pol.allowedExternalModelIds.includes(params.externalModelId)
      ) {
        return {
          allowed: false as const,
          httpStatus: 403,
          code: "PLATFORM_MODEL_NOT_ALLOWED",
          errorClass: "policy_denied" as const,
          message: `Model '${params.externalModelId}' is not in this workspace's platform allowlist.`,
        };
      }

      if (pol.monthlySpendCapUsd !== null && !params.hasVerifiedPricing) {
        return {
          allowed: false as const,
          httpStatus: 403,
          code: "PLATFORM_SPEND_CAP_REQUIRES_VERIFIED_PRICING",
          errorClass: "policy_denied" as const,
          message:
            "Workspace platform spend cap is configured, but this model lacks verified pricing metadata (unknown cost cannot bypass spend limits).",
        };
      }

      const dayStart = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
      );
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

      const statsRes = await tx.execute(sql`
        SELECT
          count(*) FILTER (WHERE created_at >= ${dayStart})::int AS daily_reqs,
          count(*) FILTER (WHERE created_at >= ${dayStart} AND user_id = ${userId})::int AS user_daily_reqs,
          count(*) FILTER (WHERE created_at >= ${monthStart})::int AS monthly_reqs,
          COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)) FILTER (WHERE created_at >= ${monthStart}), 0)::bigint AS monthly_tokens,
          COALESCE(SUM(COALESCE(reported_cost_usd, 0)) FILTER (WHERE created_at >= ${monthStart}), 0)::numeric(12,6) AS monthly_spend
        FROM usage_events
        WHERE workspace_id = ${workspaceId}::uuid
          AND credential_ownership = 'platform'
      `);
      const s = statsRes.rows[0] as
        | {
            daily_reqs?: number;
            user_daily_reqs?: number;
            monthly_reqs?: number;
            monthly_tokens?: string | number;
            monthly_spend?: string | number;
          }
        | undefined;

      const dailyReqs = Number(s?.daily_reqs ?? 0);
      const userDailyReqs = Number(s?.user_daily_reqs ?? 0);
      const monthlyReqs = Number(s?.monthly_reqs ?? 0);
      const monthlyTokens = Number(s?.monthly_tokens ?? 0);
      const monthlySpend = Number(s?.monthly_spend ?? 0);

      let breachReason: string | null = null;
      if (dailyReqs >= pol.dailyRequestLimit) {
        breachReason = `Workspace daily platform request limit reached (${dailyReqs}/${pol.dailyRequestLimit}).`;
      } else if (monthlyReqs >= pol.monthlyRequestLimit) {
        breachReason = `Workspace monthly platform request limit reached (${monthlyReqs}/${pol.monthlyRequestLimit}).`;
      } else if (pol.monthlyTokenLimit !== null && monthlyTokens >= pol.monthlyTokenLimit) {
        breachReason = `Workspace monthly platform token limit reached (${monthlyTokens}/${pol.monthlyTokenLimit}).`;
      } else if (
        pol.monthlySpendCapUsd !== null &&
        monthlySpend >= Number(pol.monthlySpendCapUsd)
      ) {
        breachReason = `Workspace monthly platform spend cap reached ($${monthlySpend.toFixed(4)}/$${Number(pol.monthlySpendCapUsd).toFixed(4)}).`;
      }

      if (breachReason) {
        await tx.execute(sql`SELECT set_config('app.platform_quota_suspend', 'true', true)`);
        await tx
          .update(workspacePlatformPolicies)
          .set({
            isSuspended: true,
            suspensionReason: breachReason,
            suspendedAt: now,
            updatedAt: now,
          })
          .where(eq(workspacePlatformPolicies.workspaceId, workspaceId));

        await tx.insert(auditEvents).values({
          workspaceId,
          userId,
          action: "platform_policy.suspended",
          resourceType: "workspace_platform_policy",
          resourceId: workspaceId,
          metadata: {
            reason: breachReason,
            dailyReqs,
            monthlyReqs,
            monthlyTokens,
            monthlySpend,
          },
        });

        await tx.insert(securityAuditEvents).values({
          workspaceId,
          actorUserId: userId,
          actorUserIdHash: hashDeletedEntityId("user", userId),
          action: "platform_policy.suspended",
          resourceType: "workspace_platform_policy",
          resourceId: workspaceId,
          metadata: {
            reason: breachReason,
          },
        });

        // Commit transaction cleanly BEFORE throwing 429 outside
        return {
          allowed: false as const,
          httpStatus: 429,
          code: "PLATFORM_QUOTA_EXCEEDED",
          errorClass: "quota_exhausted" as const,
          message: breachReason,
        };
      }

      if (userDailyReqs >= pol.perUserDailyRequestLimit) {
        return {
          allowed: false as const,
          httpStatus: 429,
          code: "PLATFORM_USER_DAILY_LIMIT_EXCEEDED",
          errorClass: "rate_limit" as const,
          message: `Per-user daily platform request limit reached (${userDailyReqs}/${pol.perUserDailyRequestLimit}).`,
        };
      }

      const [reserved] = await tx
        .insert(usageEvents)
        .values({
          workspaceId,
          userId,
          projectId: params.projectId ?? null,
          credentialId: null,
          workspaceModelId: null,
          credentialOwnership: "platform",
          providerKey: params.providerKey,
          externalModelId: params.externalModelId,
          status: "reserved",
          httpStatus: null,
          latencyMs: 0,
          routeReason: (params.routeReason ?? "platform_reserved").slice(0, 500),
          createdAt: now,
        })
        .returning({ id: usageEvents.id });

      if (!reserved) {
        throw new Error("Failed to reserve platform quota slot.");
      }

      return { allowed: true as const, reservationId: reserved.id };
    }
  );

  if (!checkResult.allowed) {
    throw new GatewayError({
      code: checkResult.code,
      errorClass: checkResult.errorClass,
      httpStatus: checkResult.httpStatus,
      providerKey: params.providerKey,
      message: checkResult.message,
    });
  }

  return { reservationId: checkResult.reservationId };
}
