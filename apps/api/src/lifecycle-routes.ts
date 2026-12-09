import { verifyPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type { Pool } from "pg";
import { z } from "zod";
import {
  account,
  cancelWorkspaceDeletion,
  deleteUserAccount,
  requestWorkspaceDeletion,
  runIntelligenceGarbageCollection,
  transferWorkspaceOwnership,
  withWorkspaceScope,
  workspaces,
  type NexusDatabase,
} from "@nexus/db";
import type { AttachmentStorage, FileDeletionLedger } from "@nexus/security";
import { ApiErrorSchema, WorkspaceLifecycleStateSchema } from "@nexus/shared-types";
import { HttpError } from "./intelligence/context.js";

const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function registerLifecycleRoutes(
  app: FastifyInstance,
  deps: {
    db: NexusDatabase;
    pool: Pool;
    requireSession: (request: FastifyRequest) => Promise<{ user: { id: string } }>;
    deletionLedger: FileDeletionLedger;
    attachmentStorage: AttachmentStorage;
  }
): void {
  const { db, pool, requireSession, deletionLedger, attachmentStorage } = deps;

  // Global write freeze for workspaces in deletion_requested / grace_period / purging / deleted state
  app.addHook("preHandler", async (request) => {
    if (READ_ONLY_METHODS.has(request.method.toUpperCase())) return;
    const params = request.params as { workspaceId?: string } | undefined;
    const wsId = params?.workspaceId;
    if (!wsId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(wsId)) {
      return;
    }

    const cleanPath = request.url.split("?")[0] ?? "";
    if (cleanPath.endsWith("/deletion/cancel")) {
      return;
    }

    const [ws] = await db
      .select({ lifecycleState: workspaces.lifecycleState })
      .from(workspaces)
      .where(eq(workspaces.id, wsId))
      .limit(1);

    if (!ws || ws.lifecycleState === "purging" || ws.lifecycleState === "deleted") {
      throw new HttpError(404, "WORKSPACE_NOT_FOUND", "Workspace not found.");
    }

    if (ws.lifecycleState !== "active") {
      throw new HttpError(
        409,
        "WORKSPACE_DELETION_FROZEN",
        "Workspace is frozen pending scheduled deletion; cancel deletion before modifying resources."
      );
    }
  });

  const typed = app.withTypeProvider<ZodTypeProvider>();

  const WorkspaceLifecycleResponseSchema = z.object({
    workspaceId: z.string().uuid(),
    lifecycleState: WorkspaceLifecycleStateSchema,
    deletionRequestedAt: z.string().nullable(),
    graceExpiresAt: z.string().nullable(),
    deletionRequestedByUserId: z.string().nullable(),
  });

  typed.get(
    "/api/v1/workspaces/:workspaceId/deletion",
    {
      schema: {
        tags: ["Lifecycle & Retention"],
        summary: "Inspect workspace deletion lifecycle & grace-period status",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: WorkspaceLifecycleResponseSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      return withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx, workspaceId }) => {
          const [ws] = await tx
            .select({
              id: workspaces.id,
              lifecycleState: workspaces.lifecycleState,
              deletionRequestedAt: workspaces.deletionRequestedAt,
              graceExpiresAt: workspaces.graceExpiresAt,
              deletionRequestedByUserId: workspaces.deletionRequestedByUserId,
            })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId))
            .limit(1);
          if (!ws) throw new HttpError(404, "WORKSPACE_NOT_FOUND", "Workspace not found.");
          return {
            workspaceId: ws.id,
            lifecycleState: ws.lifecycleState,
            deletionRequestedAt: ws.deletionRequestedAt ? ws.deletionRequestedAt.toISOString() : null,
            graceExpiresAt: ws.graceExpiresAt ? ws.graceExpiresAt.toISOString() : null,
            deletionRequestedByUserId: ws.deletionRequestedByUserId,
          };
        }
      );
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/ownership-transfer",
    {
      schema: {
        tags: ["Lifecycle & Retention"],
        summary: "Transfer workspace owner role to another workspace member",
        params: z.object({ workspaceId: z.string().uuid() }),
        body: z.object({
          targetUserId: z.string().min(1),
          demoteCurrentOwner: z.boolean().optional(),
        }),
        response: {
          200: z.object({
            workspaceId: z.string().uuid(),
            previousOwnerUserId: z.string(),
            newOwnerUserId: z.string(),
          }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      return transferWorkspaceOwnership(db, {
        workspaceId: request.params.workspaceId,
        currentOwnerUserId: sess.user.id,
        targetUserId: request.body.targetUserId,
        demoteCurrentOwner: request.body.demoteCurrentOwner,
      });
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/deletion",
    {
      schema: {
        tags: ["Lifecycle & Retention"],
        summary: "Request workspace deletion (enters 14-day recovery grace period & freezes writes)",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: WorkspaceLifecycleResponseSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const status = await requestWorkspaceDeletion(db, {
        workspaceId: request.params.workspaceId,
        actorUserId: sess.user.id,
      });
      return {
        workspaceId: status.workspaceId,
        lifecycleState: status.lifecycleState,
        deletionRequestedAt: status.deletionRequestedAt
          ? status.deletionRequestedAt.toISOString()
          : null,
        graceExpiresAt: status.graceExpiresAt ? status.graceExpiresAt.toISOString() : null,
        deletionRequestedByUserId: status.deletionRequestedByUserId,
      };
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/deletion/cancel",
    {
      schema: {
        tags: ["Lifecycle & Retention"],
        summary: "Cancel pending workspace deletion during the 14-day recovery grace window",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: WorkspaceLifecycleResponseSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const status = await cancelWorkspaceDeletion(db, {
        workspaceId: request.params.workspaceId,
        actorUserId: sess.user.id,
      });
      return {
        workspaceId: status.workspaceId,
        lifecycleState: status.lifecycleState,
        deletionRequestedAt: null,
        graceExpiresAt: null,
        deletionRequestedByUserId: null,
      };
    }
  );

  const AccountDeleteBodySchema = z.object({
    password: z.string().min(1, "Current password is required to delete your account."),
  });

  const AccountDeleteResponseSchema = z.object({
    deleted: z.boolean(),
    blobsEnqueued: z.number().int(),
    personalCredentialsRemoved: z.number().int(),
  });

  const handleAccountDeletion = async (
    request: FastifyRequest<{ Body: z.infer<typeof AccountDeleteBodySchema> }>,
    reply: FastifyReply
  ) => {
    const sess = await requireSession(request);
    const [credAcc] = await db
      .select({ password: account.password })
      .from(account)
      .where(and(eq(account.userId, sess.user.id), eq(account.providerId, "credential")))
      .limit(1);

    if (!credAcc?.password) {
      throw new HttpError(
        401,
        "REAUTH_REQUIRED",
        "Password re-authentication is unavailable for this account."
      );
    }

    const validPassword = await verifyPassword({
      hash: credAcc.password,
      password: request.body.password,
    });
    if (!validPassword) {
      throw new HttpError(401, "INVALID_PASSWORD", "Current password verification failed.");
    }

    const result = await deleteUserAccount(db, {
      userId: sess.user.id,
      deletionLedger,
    });

    // Best-effort immediate blob cleanup; any transient failures remain in attachment_purge_queue for db:gc retry
    await runIntelligenceGarbageCollection(pool, db, attachmentStorage, {
      deletionLedger,
      batchSize: 50,
    }).catch(() => undefined);

    reply.header(
      "set-cookie",
      "better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"
    );

    return result;
  };

  typed.delete(
    "/api/v1/me",
    {
      schema: {
        tags: ["Lifecycle & Retention"],
        summary: "Delete current user account (re-auth + sole-owner check + D-025 hybrid cleanup)",
        body: AccountDeleteBodySchema,
        response: {
          200: AccountDeleteResponseSchema,
          401: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    handleAccountDeletion
  );

  typed.post(
    "/api/v1/me/delete",
    {
      schema: {
        tags: ["Lifecycle & Retention"],
        summary: "Delete current user account (POST alias with re-authentication)",
        body: AccountDeleteBodySchema,
        response: {
          200: AccountDeleteResponseSchema,
          401: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    handleAccountDeletion
  );
}
