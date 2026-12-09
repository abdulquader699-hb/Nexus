import { desc, eq, ne, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  auditEvents,
  securityAuditEvents,
  withWorkspaceScope,
  workspacePlatformPolicies,
  workspaces,
  type NexusDatabase,
} from "@nexus/db";
import {
  listConfiguredPlatformProviders,
  loadWorkspacePlatformPolicySummary,
} from "@nexus/provider-gateway";
import { hashDeletedEntityId } from "@nexus/security";
import {
  AdminUpdateWorkspacePlatformPolicySchema,
  ApiErrorSchema,
  ProviderKeySchema,
  WorkspacePlatformOptOutSchema,
  WorkspacePlatformPolicyDtoSchema,
  type ProviderKey,
} from "@nexus/shared-types";
import { HttpError } from "./intelligence/context.js";
import { assertPlatformAdminAndAudit } from "./platform-admin.js";

function mapAdminPolicyRow(
  workspaceId: string,
  pol: typeof workspacePlatformPolicies.$inferSelect | undefined,
  usage: {
    dailyRequestsUsed: number;
    monthlyRequestsUsed: number;
    monthlyTokensUsed: number;
    monthlySpendUsd: number;
    userDailyRequestsUsed: number;
  }
) {
  const now = new Date();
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
    usageSummary: usage,
  };
}

export function registerPlatformPolicyRoutes(
  app: FastifyInstance,
  deps: {
    db: NexusDatabase;
    requireSession: (
      request: FastifyRequest
    ) => Promise<{ user: { id: string; name: string; email: string } }>;
    platformAdminAllowlist: ReadonlySet<string>;
    platformEnv: Record<string, string | undefined>;
  }
): void {
  const { db, requireSession, platformAdminAllowlist, platformEnv } = deps;
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    "/api/v1/workspaces/:workspaceId/platform-policy",
    {
      schema: {
        tags: ["Platform Administration"],
        summary: "Inspect D-024 platform-managed credential policy and quota usage for this workspace",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({
            policy: WorkspacePlatformPolicyDtoSchema,
            configuredProviders: z.array(ProviderKeySchema),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const policy = await loadWorkspacePlatformPolicySummary(db, {
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
      });
      return {
        policy,
        configuredProviders: listConfiguredPlatformProviders(platformEnv),
      };
    }
  );

  typed.patch(
    "/api/v1/workspaces/:workspaceId/platform-policy",
    {
      schema: {
        tags: ["Platform Administration"],
        summary:
          "Workspace admin opt-out control for D-024 platform credentials (cannot enable or raise platform limits)",
        params: z.object({ workspaceId: z.string().uuid() }),
        body: WorkspacePlatformOptOutSchema,
        response: {
          200: z.object({
            policy: WorkspacePlatformPolicyDtoSchema,
            configuredProviders: z.array(ProviderKeySchema),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "admin" },
        async ({ tx, workspaceId, userId }) => {
          await tx
            .insert(workspacePlatformPolicies)
            .values({
              workspaceId,
              workspaceOptOut: request.body.workspaceOptOut,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [workspacePlatformPolicies.workspaceId],
              set: {
                workspaceOptOut: request.body.workspaceOptOut,
                updatedAt: new Date(),
              },
            });

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "platform_policy.workspace_opt_out_updated",
            resourceType: "workspace_platform_policy",
            resourceId: workspaceId,
            metadata: {
              workspaceOptOut: request.body.workspaceOptOut,
            },
          });
        }
      );

      const policy = await loadWorkspacePlatformPolicySummary(db, {
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
      });
      return {
        policy,
        configuredProviders: listConfiguredPlatformProviders(platformEnv),
      };
    }
  );

  typed.get(
    "/api/v1/platform/admin/workspaces",
    {
      schema: {
        tags: ["Platform Administration"],
        summary: "List workspaces and D-024 platform credential allocations (platform_admin only)",
        response: {
          200: z.object({
            configuredProviders: z.array(ProviderKeySchema),
            items: z.array(
              z.object({
                workspaceId: z.string().uuid(),
                name: z.string(),
                slug: z.string(),
                lifecycleState: z.string(),
                createdAt: z.string(),
                policy: WorkspacePlatformPolicyDtoSchema,
              })
            ),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      await assertPlatformAdminAndAudit(db, {
        userId: sess.user.id,
        allowlist: platformAdminAllowlist,
        action: "platform_admin.workspaces_listed",
        resourceType: "workspace_platform_policy",
      });

      const items = await db.transaction(async (tx) => {
        const wsRows = await tx
          .select({
            id: workspaces.id,
            name: workspaces.name,
            slug: workspaces.slug,
            lifecycleState: workspaces.lifecycleState,
            createdAt: workspaces.createdAt,
          })
          .from(workspaces)
          .where(ne(workspaces.lifecycleState, "deleted"))
          .orderBy(desc(workspaces.createdAt))
          .limit(100);

        const now = new Date();
        const dayStart = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
        );
        const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

        const results: Array<{
          workspaceId: string;
          name: string;
          slug: string;
          lifecycleState: string;
          createdAt: string;
          policy: z.infer<typeof WorkspacePlatformPolicyDtoSchema>;
        }> = [];

        for (const ws of wsRows) {
          await tx.execute(sql`SELECT set_config('app.current_workspace_id', ${ws.id}, true)`);
          const [pol] = await tx
            .select()
            .from(workspacePlatformPolicies)
            .where(eq(workspacePlatformPolicies.workspaceId, ws.id))
            .limit(1);

          const statsRes = await tx.execute(sql`
            SELECT
              count(*) FILTER (WHERE created_at >= ${dayStart})::int AS daily_reqs,
              count(*) FILTER (WHERE created_at >= ${monthStart})::int AS monthly_reqs,
              COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)) FILTER (WHERE created_at >= ${monthStart}), 0)::bigint AS monthly_tokens,
              COALESCE(SUM(COALESCE(reported_cost_usd, 0)) FILTER (WHERE created_at >= ${monthStart}), 0)::numeric(12,6) AS monthly_spend
            FROM usage_events
            WHERE workspace_id = ${ws.id}::uuid
              AND credential_ownership = 'platform'
          `);
          const s = statsRes.rows[0] as
            | {
                daily_reqs?: number;
                monthly_reqs?: number;
                monthly_tokens?: string | number;
                monthly_spend?: string | number;
              }
            | undefined;

          results.push({
            workspaceId: ws.id,
            name: ws.name,
            slug: ws.slug,
            lifecycleState: ws.lifecycleState,
            createdAt: ws.createdAt.toISOString(),
            policy: mapAdminPolicyRow(ws.id, pol, {
              dailyRequestsUsed: Number(s?.daily_reqs ?? 0),
              monthlyRequestsUsed: Number(s?.monthly_reqs ?? 0),
              monthlyTokensUsed: Number(s?.monthly_tokens ?? 0),
              monthlySpendUsd: Number(s?.monthly_spend ?? 0),
              userDailyRequestsUsed: 0,
            }),
          });
        }

        return results;
      });

      return {
        configuredProviders: listConfiguredPlatformProviders(platformEnv),
        items,
      };
    }
  );

  typed.put(
    "/api/v1/platform/admin/workspaces/:workspaceId/platform-policy",
    {
      schema: {
        tags: ["Platform Administration"],
        summary:
          "Grant, configure, or suspend D-024 platform-managed credentials and budgets for a workspace (platform_admin only)",
        params: z.object({ workspaceId: z.string().uuid() }),
        body: AdminUpdateWorkspacePlatformPolicySchema,
        response: {
          200: z.object({ policy: WorkspacePlatformPolicyDtoSchema }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      await assertPlatformAdminAndAudit(db, {
        userId: sess.user.id,
        allowlist: platformAdminAllowlist,
        action: "platform_policy.admin_update_requested",
        resourceType: "workspace_platform_policy",
        resourceId: request.params.workspaceId,
      });

      const policy = await db.transaction(async (tx) => {
        const wsId = request.params.workspaceId;
        const [ws] = await tx
          .select({ id: workspaces.id, lifecycleState: workspaces.lifecycleState })
          .from(workspaces)
          .where(eq(workspaces.id, wsId))
          .limit(1);

        if (!ws || ws.lifecycleState === "purging" || ws.lifecycleState === "deleted") {
          throw new HttpError(404, "WORKSPACE_NOT_FOUND", "Workspace not found.");
        }

        await tx.execute(
          sql`SELECT set_config('app.current_workspace_id', ${wsId}, true), set_config('app.current_user_id', ${sess.user.id}, true), set_config('app.platform_admin_write', 'true', true)`
        );

        const [existing] = await tx
          .select()
          .from(workspacePlatformPolicies)
          .where(eq(workspacePlatformPolicies.workspaceId, wsId))
          .limit(1);

        const now = new Date();
        const nextSuspended = request.body.isSuspended ?? existing?.isSuspended ?? false;
        const nextSuspensionReason =
          request.body.suspensionReason !== undefined
            ? request.body.suspensionReason
            : nextSuspended
              ? (existing?.suspensionReason ?? "Suspended by platform administrator.")
              : null;
        const nextSuspendedAt = nextSuspended ? (existing?.suspendedAt ?? now) : null;

        const nextGrantedBy = request.body.allowPlatformCredentials
          ? sess.user.id
          : (existing?.grantedByUserId ?? null);
        const nextGrantedAt = request.body.allowPlatformCredentials
          ? (existing?.grantedAt ?? now)
          : null;

        const [saved] = await tx
          .insert(workspacePlatformPolicies)
          .values({
            workspaceId: wsId,
            allowPlatformCredentials: request.body.allowPlatformCredentials,
            isSuspended: nextSuspended,
            suspensionReason: nextSuspensionReason,
            suspendedAt: nextSuspendedAt,
            allowedProviderKeys:
              request.body.allowedProviderKeys !== undefined
                ? request.body.allowedProviderKeys
                : (existing?.allowedProviderKeys ?? null),
            allowedExternalModelIds:
              request.body.allowedExternalModelIds !== undefined
                ? request.body.allowedExternalModelIds
                : (existing?.allowedExternalModelIds ?? null),
            dailyRequestLimit:
              request.body.dailyRequestLimit ?? existing?.dailyRequestLimit ?? 50,
            monthlyRequestLimit:
              request.body.monthlyRequestLimit ?? existing?.monthlyRequestLimit ?? 1000,
            monthlyTokenLimit:
              request.body.monthlyTokenLimit !== undefined
                ? request.body.monthlyTokenLimit
                : (existing?.monthlyTokenLimit ?? null),
            monthlySpendCapUsd:
              request.body.monthlySpendCapUsd !== undefined
                ? request.body.monthlySpendCapUsd === null
                  ? null
                  : request.body.monthlySpendCapUsd.toFixed(6)
                : (existing?.monthlySpendCapUsd ?? null),
            perUserDailyRequestLimit:
              request.body.perUserDailyRequestLimit ??
              existing?.perUserDailyRequestLimit ??
              25,
            grantedByUserId: nextGrantedBy,
            grantedAt: nextGrantedAt,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [workspacePlatformPolicies.workspaceId],
            set: {
              allowPlatformCredentials: request.body.allowPlatformCredentials,
              isSuspended: nextSuspended,
              suspensionReason: nextSuspensionReason,
              suspendedAt: nextSuspendedAt,
              ...(request.body.allowedProviderKeys !== undefined
                ? { allowedProviderKeys: request.body.allowedProviderKeys }
                : {}),
              ...(request.body.allowedExternalModelIds !== undefined
                ? { allowedExternalModelIds: request.body.allowedExternalModelIds }
                : {}),
              ...(request.body.dailyRequestLimit !== undefined
                ? { dailyRequestLimit: request.body.dailyRequestLimit }
                : {}),
              ...(request.body.monthlyRequestLimit !== undefined
                ? { monthlyRequestLimit: request.body.monthlyRequestLimit }
                : {}),
              ...(request.body.monthlyTokenLimit !== undefined
                ? { monthlyTokenLimit: request.body.monthlyTokenLimit }
                : {}),
              ...(request.body.monthlySpendCapUsd !== undefined
                ? {
                    monthlySpendCapUsd:
                      request.body.monthlySpendCapUsd === null
                        ? null
                        : request.body.monthlySpendCapUsd.toFixed(6),
                  }
                : {}),
              ...(request.body.perUserDailyRequestLimit !== undefined
                ? { perUserDailyRequestLimit: request.body.perUserDailyRequestLimit }
                : {}),
              grantedByUserId: nextGrantedBy,
              grantedAt: nextGrantedAt,
              updatedAt: now,
            },
          })
          .returning();

        await tx.insert(auditEvents).values({
          workspaceId: wsId,
          userId: sess.user.id,
          action: "platform_policy.updated",
          resourceType: "workspace_platform_policy",
          resourceId: wsId,
          metadata: {
            allowPlatformCredentials: request.body.allowPlatformCredentials,
            isSuspended: nextSuspended,
            dailyRequestLimit: saved?.dailyRequestLimit ?? 50,
            monthlyRequestLimit: saved?.monthlyRequestLimit ?? 1000,
          },
        });

        await tx.insert(securityAuditEvents).values({
          workspaceId: wsId,
          actorUserId: sess.user.id,
          actorUserIdHash: hashDeletedEntityId("user", sess.user.id),
          action: "platform_policy.updated",
          resourceType: "workspace_platform_policy",
          resourceId: wsId,
          metadata: {
            allowPlatformCredentials: request.body.allowPlatformCredentials,
            isSuspended: nextSuspended,
          },
        });

        const dayStart = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
        );
        const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
        const statsRes = await tx.execute(sql`
          SELECT
            count(*) FILTER (WHERE created_at >= ${dayStart})::int AS daily_reqs,
            count(*) FILTER (WHERE created_at >= ${monthStart})::int AS monthly_reqs,
            COALESCE(SUM(COALESCE(prompt_tokens, 0) + COALESCE(completion_tokens, 0)) FILTER (WHERE created_at >= ${monthStart}), 0)::bigint AS monthly_tokens,
            COALESCE(SUM(COALESCE(reported_cost_usd, 0)) FILTER (WHERE created_at >= ${monthStart}), 0)::numeric(12,6) AS monthly_spend
          FROM usage_events
          WHERE workspace_id = ${wsId}::uuid
            AND credential_ownership = 'platform'
        `);
        const s = statsRes.rows[0] as
          | {
              daily_reqs?: number;
              monthly_reqs?: number;
              monthly_tokens?: string | number;
              monthly_spend?: string | number;
            }
          | undefined;

        return mapAdminPolicyRow(wsId, saved, {
          dailyRequestsUsed: Number(s?.daily_reqs ?? 0),
          monthlyRequestsUsed: Number(s?.monthly_reqs ?? 0),
          monthlyTokensUsed: Number(s?.monthly_tokens ?? 0),
          monthlySpendUsd: Number(s?.monthly_spend ?? 0),
          userDailyRequestsUsed: 0,
        });
      });

      return { policy };
    }
  );

  typed.post(
    "/api/v1/platform/admin/workspaces/:workspaceId/platform-policy/unsuspend",
    {
      schema: {
        tags: ["Platform Administration"],
        summary: "Lift automatic D-024 quota suspension on a workspace (platform_admin only)",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({ unsuspended: z.boolean() }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      await assertPlatformAdminAndAudit(db, {
        userId: sess.user.id,
        allowlist: platformAdminAllowlist,
        action: "platform_policy.unsuspend_requested",
        resourceType: "workspace_platform_policy",
        resourceId: request.params.workspaceId,
      });

      await db.transaction(async (tx) => {
        const wsId = request.params.workspaceId;
        await tx.execute(
          sql`SELECT set_config('app.current_workspace_id', ${wsId}, true), set_config('app.current_user_id', ${sess.user.id}, true), set_config('app.platform_admin_write', 'true', true)`
        );

        const [existing] = await tx
          .select({ workspaceId: workspacePlatformPolicies.workspaceId })
          .from(workspacePlatformPolicies)
          .where(eq(workspacePlatformPolicies.workspaceId, wsId))
          .limit(1);

        if (!existing) {
          throw new HttpError(404, "POLICY_NOT_FOUND", "Workspace platform policy not found.");
        }

        await tx
          .update(workspacePlatformPolicies)
          .set({
            isSuspended: false,
            suspensionReason: null,
            suspendedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(workspacePlatformPolicies.workspaceId, wsId));

        await tx.insert(auditEvents).values({
          workspaceId: wsId,
          userId: sess.user.id,
          action: "platform_policy.unsuspended",
          resourceType: "workspace_platform_policy",
          resourceId: wsId,
          metadata: {},
        });

        await tx.insert(securityAuditEvents).values({
          workspaceId: wsId,
          actorUserId: sess.user.id,
          actorUserIdHash: hashDeletedEntityId("user", sess.user.id),
          action: "platform_policy.unsuspended",
          resourceType: "workspace_platform_policy",
          resourceId: wsId,
          metadata: {},
        });
      });

      return { unsuspended: true };
    }
  );
}
