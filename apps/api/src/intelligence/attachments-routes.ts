import { randomUUID } from "node:crypto";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { and, desc, eq, gt, isNull, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  attachmentPurgeQueue,
  auditEvents,
  conversations,
  messageAttachments,
  withWorkspaceScope,
} from "@nexus/db";
import { ATTACHMENT_LIMITS, validateAttachmentBytes } from "@nexus/security";
import { ApiErrorSchema } from "@nexus/shared-types";
import { HttpError, type IntelligenceContext } from "./context.js";

const AttachmentDtoSchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  conversationId: z.string().uuid(),
  messageId: z.string().uuid().nullable(),
  filename: z.string(),
  mimeType: z.string(),
  byteSize: z.number().int(),
  sha256: z.string(),
  createdAt: z.string(),
});

function toAttachmentDto(row: typeof messageAttachments.$inferSelect) {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    conversationId: row.conversationId,
    messageId: row.messageId,
    filename: row.filename,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    sha256: row.sha256,
    createdAt: row.createdAt.toISOString(),
  };
}

function sanitizeSafeDownloadFilename(raw: string): string {
  const base = path.basename(raw).replace(/[^A-Za-z0-9._-]/g, "_");
  return base || "attachment.bin";
}

function decodeStrictBase64(raw: string): Buffer {
  const normalized = raw.replace(/\s+/g, "");
  if (normalized.length === 0 || normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new HttpError(400, "INVALID_BASE64", "Attachment contentBase64 is malformed.");
  }
  // Rough upper bound before full allocation (5 MB binary -> ~6.99 MB base64)
  if (normalized.length > Math.ceil((ATTACHMENT_LIMITS.maxBytesPerFile * 4) / 3) + 16) {
    throw new HttpError(
      400,
      "ATTACHMENT_TOO_LARGE",
      `Attachment exceeds maximum size of ${ATTACHMENT_LIMITS.maxBytesPerFile} bytes.`
    );
  }
  return Buffer.from(normalized, "base64");
}

function activeConversationFilter(now: Date) {
  return and(
    isNull(conversations.terminatedAt),
    or(
      eq(conversations.isTemporary, false),
      isNull(conversations.temporaryExpiresAt),
      gt(conversations.temporaryExpiresAt, now)
    )
  );
}

export function registerAttachmentRoutes(
  app: FastifyInstance,
  ctx: IntelligenceContext
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId/attachments",
    {
      bodyLimit: 8 * 1024 * 1024,
      schema: {
        tags: ["Intelligence - Attachments"],
        summary: "Upload a validated attachment scoped to an owned private conversation",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
        }),
        body: z.object({
          filename: z.string().trim().min(1).max(255),
          mimeType: z.string().trim().min(3).max(120),
          contentBase64: z.string().min(4),
        }),
        response: {
          201: z.object({ attachment: AttachmentDtoSchema }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await ctx.requireSession(request);
      const safeBasename = path.basename(request.body.filename);
      const bytes = decodeStrictBase64(request.body.contentBase64);
      const validatedMime = validateAttachmentBytes({
        filename: safeBasename,
        mimeType: request.body.mimeType,
        bytes,
      });

      // Verify active private conversation ownership before touching AttachmentStorage
      const now = new Date();
      await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          const [conv] = await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(
              and(
                eq(conversations.workspaceId, workspaceId),
                eq(conversations.createdByUserId, userId),
                eq(conversations.id, request.params.conversationId),
                activeConversationFilter(now)
              )
            )
            .limit(1);
          if (!conv) {
            throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Private conversation not found.");
          }
        }
      );

      const attachmentId = randomUUID();
      const safeExt = path.extname(safeBasename).toLowerCase().replace(/[^a-z0-9.]/g, "");
      const storageKey = `${request.params.workspaceId}/${request.params.conversationId}/${attachmentId}${safeExt}`;
      const stored = await ctx.attachmentStorage.put({
        storageKey,
        bytes,
        mimeType: validatedMime,
      });

      try {
        const created = await withWorkspaceScope(
          ctx.db,
          { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
          async ({ tx, workspaceId, userId }) => {
            const [inserted] = await tx
              .insert(messageAttachments)
              .values({
                id: attachmentId,
                workspaceId,
                conversationId: request.params.conversationId,
                messageId: null,
                uploadedByUserId: userId,
                filename: safeBasename,
                mimeType: validatedMime,
                byteSize: stored.byteSize,
                sha256: stored.sha256,
                storageKey: stored.storageKey,
              })
              .returning();

            if (!inserted) {
              throw new Error("Attachment metadata insert failed.");
            }

            await tx.insert(auditEvents).values({
              workspaceId,
              userId,
              action: "attachment.uploaded",
              resourceType: "message_attachment",
              resourceId: inserted.id,
              metadata: {
                conversationId: request.params.conversationId,
                mimeType: inserted.mimeType,
                byteSize: inserted.byteSize,
              },
            });

            return toAttachmentDto(inserted);
          }
        );

        return reply.status(201).send({ attachment: created });
      } catch (err) {
        // Orphan cleanup if DB write fails
        await ctx.attachmentStorage.delete(stored.storageKey).catch(() => undefined);
        throw err;
      }
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId/attachments",
    {
      schema: {
        tags: ["Intelligence - Attachments"],
        summary: "List attachments in an owned private conversation",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
        }),
        response: {
          200: z.object({ items: z.array(AttachmentDtoSchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const now = new Date();
      const items = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          const [conv] = await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(
              and(
                eq(conversations.workspaceId, workspaceId),
                eq(conversations.createdByUserId, userId),
                eq(conversations.id, request.params.conversationId),
                activeConversationFilter(now)
              )
            )
            .limit(1);
          if (!conv) {
            throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Private conversation not found.");
          }

          const rows = await tx
            .select()
            .from(messageAttachments)
            .where(
              and(
                eq(messageAttachments.workspaceId, workspaceId),
                eq(messageAttachments.conversationId, request.params.conversationId)
              )
            )
            .orderBy(desc(messageAttachments.createdAt));

          return rows.map(toAttachmentDto);
        }
      );

      return { items };
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId/attachments/:attachmentId",
    {
      schema: {
        tags: ["Intelligence - Attachments"],
        summary: "Safely download an attachment after verifying workspace and private conversation ownership",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
          attachmentId: z.string().uuid(),
        }),
        response: {
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await ctx.requireSession(request);
      const now = new Date();
      const row = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          const [conv] = await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(
              and(
                eq(conversations.workspaceId, workspaceId),
                eq(conversations.createdByUserId, userId),
                eq(conversations.id, request.params.conversationId),
                activeConversationFilter(now)
              )
            )
            .limit(1);
          if (!conv) {
            throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Private conversation not found.");
          }

          const [found] = await tx
            .select()
            .from(messageAttachments)
            .where(
              and(
                eq(messageAttachments.workspaceId, workspaceId),
                eq(messageAttachments.conversationId, request.params.conversationId),
                eq(messageAttachments.id, request.params.attachmentId)
              )
            )
            .limit(1);
          if (!found) {
            throw new HttpError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found.");
          }
          return found;
        }
      );

      const stream = await ctx.attachmentStorage.getStream(row.storageKey);
      const safeName = sanitizeSafeDownloadFilename(row.filename);
      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": row.mimeType,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "Content-Disposition": `attachment; filename="${safeName}"`,
      });
      await pipeline(stream, reply.raw);
      return reply;
    }
  );

  typed.delete(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId/attachments/:attachmentId",
    {
      schema: {
        tags: ["Intelligence - Attachments"],
        summary: "Delete an attachment record and remove stored file",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
          attachmentId: z.string().uuid(),
        }),
        response: {
          200: z.object({ deleted: z.boolean() }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const now = new Date();
      const queued = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          const [conv] = await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(
              and(
                eq(conversations.workspaceId, workspaceId),
                eq(conversations.createdByUserId, userId),
                eq(conversations.id, request.params.conversationId),
                activeConversationFilter(now)
              )
            )
            .limit(1);
          if (!conv) {
            throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Private conversation not found.");
          }

          const [deleted] = await tx
            .delete(messageAttachments)
            .where(
              and(
                eq(messageAttachments.workspaceId, workspaceId),
                eq(messageAttachments.conversationId, request.params.conversationId),
                eq(messageAttachments.id, request.params.attachmentId)
              )
            )
            .returning({ storageKey: messageAttachments.storageKey, id: messageAttachments.id });

          if (!deleted) {
            throw new HttpError(404, "ATTACHMENT_NOT_FOUND", "Attachment not found.");
          }

          const [q] = await tx
            .insert(attachmentPurgeQueue)
            .values({
              workspaceId,
              attachmentId: deleted.id,
              storageKey: deleted.storageKey,
              attempts: 0,
              nextAttemptAt: now,
            })
            .returning({ id: attachmentPurgeQueue.id });

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "attachment.deleted",
            resourceType: "message_attachment",
            resourceId: deleted.id,
            metadata: { conversationId: request.params.conversationId },
          });

          return { queueId: q?.id ?? null, storageKey: deleted.storageKey };
        }
      );

      try {
        await ctx.attachmentStorage.delete(queued.storageKey);
        if (queued.queueId) {
          await ctx.db
            .delete(attachmentPurgeQueue)
            .where(eq(attachmentPurgeQueue.id, queued.queueId));
        }
      } catch (err) {
        if (queued.queueId) {
          const msg = err instanceof Error ? err.message.slice(0, 240) : "Blob unlink error";
          await ctx.db
            .update(attachmentPurgeQueue)
            .set({
              attempts: 1,
              nextAttemptAt: new Date(Date.now() + 30_000),
              lastError: msg,
            })
            .where(eq(attachmentPurgeQueue.id, queued.queueId))
            .catch(() => undefined);
        }
      }
      return { deleted: true };
    }
  );
}
