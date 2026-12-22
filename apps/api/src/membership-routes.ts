import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  auditEvents,
  drainAttachmentPurgeQueue,
  humanApprovalRequests,
  removeWorkspaceMember,
  user,
  withWorkspaceScope,
  workspaceInvitations,
  workspaceMembers,
  workspaces,
  type NexusDatabase,
} from "@nexus/db";
import { hashDeletedEntityId, type AttachmentStorage } from "@nexus/security";
import {
  AcceptWorkspaceInvitationSchema,
  ApiErrorSchema,
  CreateWorkspaceInvitationSchema,
  UpdateWorkspaceMemberSchema,
  WorkspaceInvitationSummarySchema,
  WorkspaceMemberSummarySchema,
  type WorkspaceInvitationRole,
} from "@nexus/shared-types";
import { HttpError } from "./intelligence/context.js";

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function toInvitationDto(row: typeof workspaceInvitations.$inferSelect) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    email: row.email,
    role: row.role as WorkspaceInvitationRole,
    invitedByUserId: row.invitedByUserId,
    expiresAt: row.expiresAt.toISOString(),
    acceptedAt: row.acceptedAt ? row.acceptedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function registerMembershipRoutes(
  app: FastifyInstance,
  deps: {
    db: NexusDatabase;
    attachmentStorage: AttachmentStorage;
    onMemberRemoved?: (workspaceId: string, targetUserId: string) => void;
    onMemberRoleChanged?: (
      workspaceId: string,
      targetUserId: string,
      newRole: "admin" | "member" | "viewer"
    ) => void;
    requireSession: (
      request: FastifyRequest
    ) => Promise<{ user: { id: string; name: string; email: string } }>;
  }
): void {
  const { db, attachmentStorage, onMemberRemoved, onMemberRoleChanged, requireSession } = deps;
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    "/api/v1/workspaces/:workspaceId/members",
    {
      schema: {
        tags: ["Workspace Membership & Invitations"],
        summary: "List workspace members, roles, and platform-credential permissions",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(WorkspaceMemberSummarySchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const items = await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx, workspaceId }) => {
          const rows = await tx
            .select({
              id: workspaceMembers.id,
              workspaceId: workspaceMembers.workspaceId,
              userId: workspaceMembers.userId,
              name: user.name,
              email: user.email,
              role: workspaceMembers.role,
              canUsePlatformCredentials: workspaceMembers.canUsePlatformCredentials,
              createdAt: workspaceMembers.createdAt,
            })
            .from(workspaceMembers)
            .innerJoin(user, eq(workspaceMembers.userId, user.id))
            .where(eq(workspaceMembers.workspaceId, workspaceId))
            .orderBy(asc(workspaceMembers.createdAt));

          return rows.map((r) => ({
            id: r.id,
            workspaceId: r.workspaceId,
            userId: r.userId,
            name: r.name,
            email: r.email,
            role: r.role,
            canUsePlatformCredentials: r.canUsePlatformCredentials,
            createdAt: r.createdAt.toISOString(),
          }));
        }
      );

      return { items };
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/invitations",
    {
      schema: {
        tags: ["Workspace Membership & Invitations"],
        summary: "List workspace membership invitations (admin/owner only)",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(WorkspaceInvitationSummarySchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const items = await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "admin" },
        async ({ tx, workspaceId }) => {
          const rows = await tx
            .select()
            .from(workspaceInvitations)
            .where(eq(workspaceInvitations.workspaceId, workspaceId))
            .orderBy(desc(workspaceInvitations.createdAt));
          return rows.map(toInvitationDto);
        }
      );
      return { items };
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/invitations",
    {
      schema: {
        tags: ["Workspace Membership & Invitations"],
        summary: "Create a single-use hashed workspace membership invitation token",
        params: z.object({ workspaceId: z.string().uuid() }),
        body: CreateWorkspaceInvitationSchema,
        response: {
          201: z.object({
            invitation: WorkspaceInvitationSummarySchema,
            inviteToken: z.string(),
          }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await requireSession(request);
      const normalizedEmail = request.body.email.trim().toLowerCase();

      const created = await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "admin" },
        async ({ tx, workspaceId, role, userId }) => {
          if (request.body.role === "admin" && role !== "owner") {
            throw new HttpError(
              403,
              "INSUFFICIENT_ROLE",
              "Only a workspace owner may invite administrators."
            );
          }

          const existingMember = await tx
            .select({ id: workspaceMembers.id })
            .from(workspaceMembers)
            .innerJoin(user, eq(workspaceMembers.userId, user.id))
            .where(
              and(
                eq(workspaceMembers.workspaceId, workspaceId),
                sql`lower(${user.email}) = ${normalizedEmail}`
              )
            )
            .limit(1);
          if (existingMember.length > 0) {
            throw new HttpError(
              409,
              "ALREADY_A_MEMBER",
              "This user is already a member of the workspace."
            );
          }

          const now = new Date();
          // Supersede prior unaccepted/unrevoked invitations for the same email in this workspace
          await tx
            .update(workspaceInvitations)
            .set({ revokedAt: now })
            .where(
              and(
                eq(workspaceInvitations.workspaceId, workspaceId),
                sql`lower(${workspaceInvitations.email}) = ${normalizedEmail}`,
                isNull(workspaceInvitations.acceptedAt),
                isNull(workspaceInvitations.revokedAt)
              )
            );

          const rawToken = randomBytes(32).toString("base64url");
          const tokenHash = createHash("sha256").update(rawToken).digest("hex");
          const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);

          const [inserted] = await tx
            .insert(workspaceInvitations)
            .values({
              workspaceId,
              email: normalizedEmail,
              role: request.body.role,
              tokenHash,
              invitedByUserId: userId,
              expiresAt,
            })
            .returning();

          if (!inserted) {
            throw new Error("Failed to insert workspace invitation.");
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "member.invitation_created",
            resourceType: "workspace_invitation",
            resourceId: inserted.id,
            metadata: {
              invitedEmailHash: createHash("sha256")
                .update(`invite_email:${normalizedEmail}`)
                .digest("hex"),
              role: inserted.role,
              expiresAt: inserted.expiresAt.toISOString(),
            },
          });

          return {
            invitation: toInvitationDto(inserted),
            inviteToken: rawToken,
          };
        }
      );

      return reply.status(201).send(created);
    }
  );

  typed.delete(
    "/api/v1/workspaces/:workspaceId/invitations/:invitationId",
    {
      schema: {
        tags: ["Workspace Membership & Invitations"],
        summary: "Revoke a pending workspace membership invitation",
        params: z.object({
          workspaceId: z.string().uuid(),
          invitationId: z.string().uuid(),
        }),
        response: {
          200: z.object({ revoked: z.boolean() }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      return withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "admin" },
        async ({ tx, workspaceId, userId }) => {
          const [inv] = await tx
            .select()
            .from(workspaceInvitations)
            .where(
              and(
                eq(workspaceInvitations.workspaceId, workspaceId),
                eq(workspaceInvitations.id, request.params.invitationId)
              )
            )
            .for("update")
            .limit(1);

          if (!inv) {
            throw new HttpError(404, "INVITATION_NOT_FOUND", "Workspace invitation not found.");
          }
          if (inv.acceptedAt) {
            throw new HttpError(409, "INVITATION_ALREADY_ACCEPTED", "Invitation already accepted.");
          }
          if (inv.revokedAt) {
            throw new HttpError(409, "INVITATION_ALREADY_REVOKED", "Invitation already revoked.");
          }

          await tx
            .update(workspaceInvitations)
            .set({ revokedAt: new Date() })
            .where(
              and(
                eq(workspaceInvitations.workspaceId, workspaceId),
                eq(workspaceInvitations.id, inv.id)
              )
            );

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "member.invitation_revoked",
            resourceType: "workspace_invitation",
            resourceId: inv.id,
            metadata: {
              invitedEmailHash: createHash("sha256")
                .update(`invite_email:${inv.email.toLowerCase()}`)
                .digest("hex"),
            },
          });

          return { revoked: true };
        }
      );
    }
  );

  typed.post(
    "/api/v1/invitations/accept",
    {
      schema: {
        tags: ["Workspace Membership & Invitations"],
        summary: "Accept a single-use workspace membership invitation matching the signed-in user email",
        body: AcceptWorkspaceInvitationSchema,
        response: {
          200: z.object({
            accepted: z.boolean(),
            workspaceId: z.string().uuid(),
            workspaceName: z.string(),
            role: z.enum(["admin", "member", "viewer"]),
          }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
          410: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const userEmailNormalized = sess.user.email.trim().toLowerCase();
      const tokenHash = createHash("sha256").update(request.body.token).digest("hex");
      const now = new Date();

      try {
        return await db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT set_config('app.current_user_email', ${userEmailNormalized}, true), set_config('app.current_invite_token_hash', ${tokenHash}, true), set_config('app.current_user_id', ${sess.user.id}, true)`
          );

          const [inv] = await tx
            .select()
            .from(workspaceInvitations)
            .where(eq(workspaceInvitations.tokenHash, tokenHash))
            .for("update")
            .limit(1);

          if (!inv) {
            throw new HttpError(
              403,
              "INVITATION_INVALID_OR_EMAIL_MISMATCH",
              "Invitation token is invalid or does not match the signed-in account email."
            );
          }

          if (inv.email.trim().toLowerCase() !== userEmailNormalized) {
            throw new HttpError(
              403,
              "INVITATION_EMAIL_MISMATCH",
              "Invitation belongs to a different email address."
            );
          }

          await tx.execute(
            sql`SELECT set_config('app.current_workspace_id', ${inv.workspaceId}, true)`
          );

          const [ws] = await tx
            .select({
              id: workspaces.id,
              name: workspaces.name,
              lifecycleState: workspaces.lifecycleState,
            })
            .from(workspaces)
            .where(eq(workspaces.id, inv.workspaceId))
            .limit(1);

          if (!ws || ws.lifecycleState === "purging" || ws.lifecycleState === "deleted") {
            throw new HttpError(404, "WORKSPACE_NOT_FOUND", "Workspace no longer exists.");
          }
          if (ws.lifecycleState !== "active") {
            throw new HttpError(
              409,
              "WORKSPACE_DELETION_FROZEN",
              "Workspace is frozen pending deletion; invitations cannot be accepted."
            );
          }

          if (inv.revokedAt) {
            throw new HttpError(409, "INVITATION_REVOKED", "This invitation has been revoked.");
          }
          if (inv.acceptedAt) {
            throw new HttpError(
              409,
              "INVITATION_ALREADY_ACCEPTED",
              "This invitation has already been accepted."
            );
          }
          if (inv.expiresAt.getTime() <= now.getTime()) {
            throw new HttpError(410, "INVITATION_EXPIRED", "This invitation has expired.");
          }

          const [existing] = await tx
            .select({ id: workspaceMembers.id })
            .from(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.workspaceId, inv.workspaceId),
                eq(workspaceMembers.userId, sess.user.id)
              )
            )
            .limit(1);

          if (existing) {
            throw new HttpError(
              409,
              "ALREADY_A_MEMBER",
              "You are already a member of this workspace."
            );
          }

          await tx.insert(workspaceMembers).values({
            workspaceId: inv.workspaceId,
            userId: sess.user.id,
            role: inv.role,
            canUsePlatformCredentials: true,
          });

          await tx
            .update(workspaceInvitations)
            .set({
              acceptedAt: now,
              acceptedByUserId: sess.user.id,
            })
            .where(
              and(
                eq(workspaceInvitations.workspaceId, inv.workspaceId),
                eq(workspaceInvitations.id, inv.id)
              )
            );

          await tx.insert(auditEvents).values({
            workspaceId: inv.workspaceId,
            userId: sess.user.id,
            action: "member.invitation_accepted",
            resourceType: "workspace_invitation",
            resourceId: inv.id,
            metadata: {
              role: inv.role,
              acceptedUserIdHash: hashDeletedEntityId("user", sess.user.id),
            },
          });

          return {
            accepted: true,
            workspaceId: inv.workspaceId,
            workspaceName: ws.name,
            role: inv.role as WorkspaceInvitationRole,
          };
        });
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr?.code === "23505") {
          throw new HttpError(
            409,
            "INVITATION_ALREADY_ACCEPTED",
            "This invitation has already been accepted."
          );
        }
        throw err;
      }
    }
  );

  typed.patch(
    "/api/v1/workspaces/:workspaceId/members/:memberUserId",
    {
      schema: {
        tags: ["Workspace Membership & Invitations"],
        summary: "Update a workspace member role or per-user platform credential permission",
        params: z.object({
          workspaceId: z.string().uuid(),
          memberUserId: z.string().min(1),
        }),
        body: UpdateWorkspaceMemberSchema,
        response: {
          200: z.object({ member: WorkspaceMemberSummarySchema }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const updated = await withWorkspaceScope(
        db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "admin" },
        async ({ tx, workspaceId, role: actorRole, userId: actorUserId }) => {
          const [targetRow] = await tx
            .select({
              id: workspaceMembers.id,
              workspaceId: workspaceMembers.workspaceId,
              userId: workspaceMembers.userId,
              role: workspaceMembers.role,
              canUsePlatformCredentials: workspaceMembers.canUsePlatformCredentials,
              createdAt: workspaceMembers.createdAt,
              name: user.name,
              email: user.email,
            })
            .from(workspaceMembers)
            .innerJoin(user, eq(workspaceMembers.userId, user.id))
            .where(
              and(
                eq(workspaceMembers.workspaceId, workspaceId),
                eq(workspaceMembers.userId, request.params.memberUserId)
              )
            )
            .limit(1);

          if (!targetRow) {
            throw new HttpError(404, "MEMBER_NOT_FOUND", "Workspace member not found.");
          }

          if (targetRow.role === "owner" && actorRole !== "owner") {
            throw new HttpError(
              403,
              "INSUFFICIENT_ROLE",
              "Only the workspace owner may update owner permissions."
            );
          }
          if (
            targetRow.role === "admin" &&
            targetRow.userId !== actorUserId &&
            actorRole !== "owner"
          ) {
            throw new HttpError(
              403,
              "INSUFFICIENT_ROLE",
              "Only a workspace owner may modify another administrator."
            );
          }

          if (request.body.role !== undefined) {
            if (targetRow.role === "owner") {
              throw new HttpError(
                409,
                "OWNER_ROLE_IMMUTABLE",
                "Owner role cannot be changed directly; transfer workspace ownership instead."
              );
            }
            if (targetRow.userId === actorUserId) {
              throw new HttpError(
                409,
                "CANNOT_CHANGE_OWN_ROLE",
                "Administrators cannot modify their own workspace role."
              );
            }
            if ((targetRow.role === "admin" || request.body.role === "admin") && actorRole !== "owner") {
              throw new HttpError(
                403,
                "INSUFFICIENT_ROLE",
                "Only a workspace owner may assign or modify administrator roles."
              );
            }
          }

          const [saved] = await tx
            .update(workspaceMembers)
            .set({
              ...(request.body.role !== undefined ? { role: request.body.role } : {}),
              ...(request.body.canUsePlatformCredentials !== undefined
                ? { canUsePlatformCredentials: request.body.canUsePlatformCredentials }
                : {}),
            })
            .where(
              and(
                eq(workspaceMembers.workspaceId, workspaceId),
                eq(workspaceMembers.id, targetRow.id)
              )
            )
            .returning();

          if (!saved) {
            throw new Error("Failed to update workspace member.");
          }

          if (saved.role === "viewer" && targetRow.role !== "viewer") {
            await tx.execute(
              sql`SELECT set_config('app.current_user_id', ${targetRow.userId}, true)`
            );
            await tx
              .update(humanApprovalRequests)
              .set({
                status: "denied",
                decisionReason: "Workspace role demoted to viewer.",
                decidedAt: new Date(),
                claimToken: null,
                replayPayload: null,
                replayPayloadEnc: null,
                replayEncryptionVersion: null,
                replayKeyVersion: null,
              })
              .where(
                and(
                  eq(humanApprovalRequests.workspaceId, workspaceId),
                  eq(humanApprovalRequests.userId, targetRow.userId),
                  inArray(humanApprovalRequests.status, ["pending", "approved"])
                )
              );
            await tx.execute(
              sql`SELECT set_config('app.current_user_id', ${actorUserId}, true)`
            );
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId: actorUserId,
            action: "member.updated",
            resourceType: "workspace_member",
            resourceId: targetRow.id,
            metadata: {
              targetUserIdHash: hashDeletedEntityId("user", targetRow.userId),
              previousRole: targetRow.role,
              newRole: saved.role,
              canUsePlatformCredentials: saved.canUsePlatformCredentials,
            },
          });

          return {
            id: saved.id,
            workspaceId: saved.workspaceId,
            userId: saved.userId,
            name: targetRow.name,
            email: targetRow.email,
            role: saved.role,
            canUsePlatformCredentials: saved.canUsePlatformCredentials,
            createdAt: saved.createdAt.toISOString(),
          };
        }
      );

      if (updated.role === "viewer" || updated.role === "member" || updated.role === "admin") {
        onMemberRoleChanged?.(request.params.workspaceId, updated.userId, updated.role);
      }

      return { member: updated };
    }
  );

  typed.delete(
    "/api/v1/workspaces/:workspaceId/members/:memberUserId",
    {
      schema: {
        tags: ["Workspace Membership & Invitations"],
        summary:
          "Remove a member from a workspace and purge their workspace-scoped personal credentials and private conversations",
        params: z.object({
          workspaceId: z.string().uuid(),
          memberUserId: z.string().min(1),
        }),
        response: {
          200: z.object({
            removed: z.boolean(),
            blobsEnqueued: z.number().int(),
            personalCredentialsRemoved: z.number().int(),
            privateConversationsRemoved: z.number().int(),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const result = await removeWorkspaceMember(db, {
        workspaceId: request.params.workspaceId,
        actorUserId: sess.user.id,
        targetUserId: request.params.memberUserId,
      });
      if (result.blobsEnqueued > 0) {
        await drainAttachmentPurgeQueue(db, attachmentStorage, { batchSize: 50 }).catch(
          () => undefined
        );
      }
      onMemberRemoved?.(request.params.workspaceId, request.params.memberUserId);
      return result;
    }
  );
}
