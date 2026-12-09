import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  attachmentPurgeQueue,
  auditEvents,
  chatIdempotencyRecords,
  conversations,
  messageAttachments,
  messages,
  usageEvents,
  withWorkspaceScope,
  workspaceModels,
} from "@nexus/db";
import type { AdapterMessage, AdapterMessagePart } from "@nexus/provider-adapters";
import {
  computeGatewayPayloadHash,
  type GatewayNormalizedUsage,
  type GatewayStreamEvent,
} from "@nexus/provider-gateway";
import {
  ApiErrorSchema,
  ConversationDtoSchema,
  ConversationParametersSchema,
  MessageStatusSchema,
  ProviderKeySchema,
  RouterModeSchema,
  StreamMessageRequestSchema,
  type ConversationParameters,
  type RouterMode,
} from "@nexus/shared-types";
import { slugifyIdentifier } from "@nexus/security";
import {
  assertWithinWorkspaceRpmLimits,
  HttpError,
  type IntelligenceContext,
} from "./context.js";

const MessageDtoSchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  conversationId: z.string().uuid(),
  parentMessageId: z.string().uuid().nullable(),
  siblingIndex: z.number().int(),
  role: z.string(),
  status: MessageStatusSchema,
  content: z.string(),
  modelUsed: z.string().nullable(),
  providerUsed: z.string().nullable(),
  routeReason: z.string().nullable(),
  parameters: z.record(z.string(), z.unknown()).nullable(),
  tokenUsage: z.record(z.string(), z.unknown()).nullable(),
  latencyMs: z.number().int().nullable(),
  failureCode: z.string().nullable(),
  failureReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const CompletionResponseSchema = z.object({
  requestId: z.string(),
  idempotencyReused: z.boolean(),
  userMessage: MessageDtoSchema.nullable(),
  assistantMessage: MessageDtoSchema.nullable(),
  providerKey: ProviderKeySchema,
  externalModelId: z.string(),
  routeReason: z.string(),
  content: z.string(),
  usage: z.object({
    promptTokens: z.number().int().nullable(),
    completionTokens: z.number().int().nullable(),
    totalTokens: z.number().int().nullable(),
    usageSource: z.enum(["provider_reported", "estimated", "not_reported"]),
    costStatus: z.enum(["known", "unknown"]),
    estimatedCostUsd: z.string().nullable(),
    pricingEvidence: z.string().nullable(),
  }),
  latencyMs: z.number().int(),
});

const TEMP_CHAT_TTL_MS = 24 * 60 * 60 * 1000;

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

function toConversationDto(row: typeof conversations.$inferSelect): z.infer<typeof ConversationDtoSchema> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    createdByUserId: row.createdByUserId,
    visibility: "private",
    title: row.title,
    folderName: row.folderName,
    isPinned: row.isPinned,
    isTemporary: row.isTemporary,
    temporaryExpiresAt: row.temporaryExpiresAt ? row.temporaryExpiresAt.toISOString() : null,
    systemInstruction: row.systemInstruction,
    selectedModelId: row.selectedModelId,
    routerMode: row.routerMode as RouterMode,
    defaultParameters: (row.defaultParameters as ConversationParameters | null) ?? null,
    activeLeafMessageId: row.activeLeafMessageId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toMessageDto(row: typeof messages.$inferSelect): z.infer<typeof MessageDtoSchema> {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    conversationId: row.conversationId,
    parentMessageId: row.parentMessageId,
    siblingIndex: row.siblingIndex,
    role: row.role,
    status: row.status as z.infer<typeof MessageStatusSchema>,
    content: row.content,
    modelUsed: row.modelUsed,
    providerUsed: row.providerUsed,
    routeReason: row.routeReason,
    parameters: row.parameters ?? null,
    tokenUsage: row.tokenUsage ?? null,
    latencyMs: row.latencyMs,
    failureCode: row.failureCode,
    failureReason: row.failureReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function walkBranchToRoot(
  allRows: Array<typeof messages.$inferSelect>,
  leafId: string | null
): Array<typeof messages.$inferSelect> {
  if (!leafId) return [];
  const byId = new Map(allRows.map((r) => [r.id, r]));
  const chain: Array<typeof messages.$inferSelect> = [];
  const visited = new Set<string>();
  let current = byId.get(leafId);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    chain.push(current);
    current = current.parentMessageId ? byId.get(current.parentMessageId) : undefined;
  }
  return chain.reverse();
}

async function readStreamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

interface PreparedTurn {
  conversation: typeof conversations.$inferSelect;
  branchParentMessageId: string | null;
  existingUserMessageId: string | null;
  userSiblingIndex: number;
  userPromptText: string | null;
  shouldInsertUserMessage: boolean;
  attachmentIds: string[];
  adapterMessages: AdapterMessage[];
  payloadHash: string;
}

async function prepareConversationTurn(
  ctx: IntelligenceContext,
  params: {
    workspaceId: string;
    userId: string;
    conversationId: string;
    body: z.infer<typeof StreamMessageRequestSchema>;
  }
): Promise<PreparedTurn> {
  const { body } = params;
  const attachmentIds = body.attachmentIds ?? [];

  const pre = await withWorkspaceScope(
    ctx.db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, userId }) => {
      await assertWithinWorkspaceRpmLimits(tx, workspaceId, userId);

      const now = new Date();
      const [conv] = await tx
        .select()
        .from(conversations)
        .where(
          and(
            eq(conversations.workspaceId, workspaceId),
            eq(conversations.createdByUserId, userId),
            eq(conversations.id, params.conversationId),
            activeConversationFilter(now)
          )
        )
        .limit(1);

      if (!conv) {
        throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Private conversation not found.");
      }

      if (conv.isTemporary) {
        await tx
          .update(conversations)
          .set({
            temporaryExpiresAt: new Date(now.getTime() + TEMP_CHAT_TTL_MS),
            updatedAt: now,
          })
          .where(
            and(eq(conversations.workspaceId, workspaceId), eq(conversations.id, conv.id))
          );
      }

      const allMsgs = await tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.workspaceId, workspaceId),
            eq(messages.conversationId, conv.id)
          )
        )
        .orderBy(asc(messages.createdAt));

      let attachmentRows: Array<typeof messageAttachments.$inferSelect> = [];
      if (attachmentIds.length > 0) {
        attachmentRows = await tx
          .select()
          .from(messageAttachments)
          .where(
            and(
              eq(messageAttachments.workspaceId, workspaceId),
              eq(messageAttachments.conversationId, conv.id),
              inArray(messageAttachments.id, attachmentIds)
            )
          );
        if (attachmentRows.length !== new Set(attachmentIds).size) {
          throw new HttpError(
            400,
            "INVALID_ATTACHMENT_REFERENCE",
            "One or more attachmentIds do not belong to this conversation."
          );
        }
      }

      const byId = new Map(allMsgs.map((m) => [m.id, m]));
      const countSiblings = (parentId: string | null) =>
        allMsgs.filter((m) => (m.parentMessageId ?? null) === parentId).length;

      let historyChain: Array<typeof messages.$inferSelect>;
      let branchParentMessageId: string | null = null;
      let existingUserMessageId: string | null = null;
      let userSiblingIndex = 0;
      let userPromptText: string | null = null;
      let shouldInsertUserMessage = true;

      if (body.mode === "send") {
        if (!body.content && attachmentRows.length === 0) {
          throw new HttpError(400, "EMPTY_MESSAGE", "Message content or attachments required.");
        }
        branchParentMessageId = conv.activeLeafMessageId ?? null;
        historyChain = walkBranchToRoot(allMsgs, branchParentMessageId);
        userSiblingIndex = countSiblings(branchParentMessageId);
        userPromptText = body.content ?? "[Attachment message]";
      } else if (body.mode === "edit") {
        if (!body.targetMessageId || !body.content) {
          throw new HttpError(
            400,
            "INVALID_EDIT_REQUEST",
            "Edit mode requires targetMessageId and updated content."
          );
        }
        const target = byId.get(body.targetMessageId);
        if (!target || target.role !== "user") {
          throw new HttpError(
            404,
            "TARGET_MESSAGE_NOT_FOUND",
            "Target user message not found for edit branch."
          );
        }
        branchParentMessageId = target.parentMessageId ?? null;
        historyChain = walkBranchToRoot(allMsgs, branchParentMessageId);
        userSiblingIndex = countSiblings(branchParentMessageId);
        userPromptText = body.content;
      } else {
        // regenerate mode: branch a new sibling assistant reply under an existing user prompt
        const targetId = body.targetMessageId ?? conv.activeLeafMessageId;
        if (!targetId) {
          throw new HttpError(400, "NO_TARGET_MESSAGE", "No target message available to regenerate.");
        }
        const target = byId.get(targetId);
        if (!target) {
          throw new HttpError(404, "TARGET_MESSAGE_NOT_FOUND", "Target message not found.");
        }
        const userAnchor =
          target.role === "assistant" && target.parentMessageId
            ? byId.get(target.parentMessageId)
            : target;
        if (!userAnchor || userAnchor.role !== "user") {
          throw new HttpError(
            400,
            "INVALID_REGENERATE_TARGET",
            "Regenerate requires an assistant reply or user prompt message."
          );
        }
        shouldInsertUserMessage = false;
        existingUserMessageId = userAnchor.id;
        historyChain = walkBranchToRoot(allMsgs, userAnchor.id);
      }

      return {
        conv,
        historyChain,
        attachmentRows,
        branchParentMessageId,
        existingUserMessageId,
        userSiblingIndex,
        userPromptText,
        shouldInsertUserMessage,
      };
    }
  );

  const adapterMessages: AdapterMessage[] = [];
  if (pre.conv.systemInstruction) {
    adapterMessages.push({
      role: "system",
      parts: [{ type: "text", text: pre.conv.systemInstruction }],
    });
  }

  for (const m of pre.historyChain) {
    if (m.role === "user" || m.role === "assistant" || m.role === "system") {
      adapterMessages.push({
        role: m.role,
        parts: [{ type: "text", text: m.content }],
      });
    }
  }

  if (pre.shouldInsertUserMessage) {
    const parts: AdapterMessagePart[] = [];
    if (pre.userPromptText) {
      parts.push({ type: "text", text: pre.userPromptText });
    }
    for (const att of pre.attachmentRows) {
      const stream = await ctx.attachmentStorage.getStream(att.storageKey);
      const buf = await readStreamToBuffer(stream);
      if (
        att.mimeType === "image/png" ||
        att.mimeType === "image/jpeg" ||
        att.mimeType === "image/webp"
      ) {
        parts.push({
          type: "image_base64",
          mimeType: att.mimeType,
          base64Data: buf.toString("base64"),
        });
      } else {
        const textPreview = buf.toString("utf8").slice(0, 32_000);
        parts.push({
          type: "text",
          text: `\n[Attachment: ${att.filename} (${att.mimeType})]\n${textPreview}`,
        });
      }
    }
    adapterMessages.push({ role: "user", parts });
  }

  const payloadHash = computeGatewayPayloadHash({
    conversationId: params.conversationId,
    selectedModelId:
      body.selectedModelId ??
      (body.platformCatalogModelId ? `platform:${body.platformCatalogModelId}` : undefined),
    routerMode: body.routerMode,
    taskCategory: body.taskCategory,
    messages: [
      {
        role: "user",
        parts: [
          {
            type: "text",
            text: JSON.stringify({
              mode: body.mode,
              targetMessageId: body.targetMessageId ?? null,
              content: body.content ?? null,
              attachmentIds,
            }),
          },
        ],
      },
    ],
    temperature: body.parameters?.temperature,
    maxOutputTokens: body.parameters?.maxOutputTokens,
    reasoningEffort: body.parameters?.reasoningEffort,
  });

  return {
    conversation: pre.conv,
    branchParentMessageId: pre.branchParentMessageId,
    existingUserMessageId: pre.existingUserMessageId,
    userSiblingIndex: pre.userSiblingIndex,
    userPromptText: pre.userPromptText,
    shouldInsertUserMessage: pre.shouldInsertUserMessage,
    attachmentIds,
    adapterMessages,
    payloadHash,
  };
}

async function persistTurnOutcome(
  ctx: IntelligenceContext,
  params: {
    workspaceId: string;
    userId: string;
    conversationId: string;
    prepared: PreparedTurn;
    assistantStatus: "completed" | "interrupted" | "failed" | "cancelled";
    assistantContent: string;
    providerKey: string | null;
    externalModelId: string | null;
    routeReason: string | null;
    usage?: GatewayNormalizedUsage;
    latencyMs: number;
    failureCode?: string | null;
    failureReason?: string | null;
    parameters?: Record<string, unknown>;
    toolCalls?: Array<{ index: number; id?: string; name?: string; argumentsText: string }>;
  }
): Promise<{
  userMessage: z.infer<typeof MessageDtoSchema> | null;
  assistantMessage: z.infer<typeof MessageDtoSchema>;
}> {
  return withWorkspaceScope(
    ctx.db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId }) => {
      let userMsgRow: typeof messages.$inferSelect | null = null;
      let parentForAssistant = params.prepared.existingUserMessageId;

      if (params.prepared.shouldInsertUserMessage && params.prepared.userPromptText !== null) {
        const userMsgId = randomUUID();
        const [insertedUser] = await tx
          .insert(messages)
          .values({
            id: userMsgId,
            workspaceId,
            conversationId: params.conversationId,
            parentMessageId: params.prepared.branchParentMessageId,
            siblingIndex: params.prepared.userSiblingIndex,
            role: "user",
            status: "completed",
            content: params.prepared.userPromptText,
            parameters: params.parameters ?? null,
          })
          .returning();

        if (!insertedUser) {
          throw new Error("Failed to insert user message.");
        }
        userMsgRow = insertedUser;
        parentForAssistant = insertedUser.id;

        if (params.prepared.attachmentIds.length > 0) {
          await tx
            .update(messageAttachments)
            .set({ messageId: insertedUser.id })
            .where(
              and(
                eq(messageAttachments.workspaceId, workspaceId),
                eq(messageAttachments.conversationId, params.conversationId),
                inArray(messageAttachments.id, params.prepared.attachmentIds)
              )
            );
        }
      } else if (parentForAssistant) {
        const [existingUser] = await tx
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, workspaceId),
              eq(messages.conversationId, params.conversationId),
              eq(messages.id, parentForAssistant)
            )
          )
          .limit(1);
        userMsgRow = existingUser ?? null;
      }

      const existingAssistantSiblings = parentForAssistant
        ? await tx
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                eq(messages.workspaceId, workspaceId),
                eq(messages.conversationId, params.conversationId),
                eq(messages.parentMessageId, parentForAssistant)
              )
            )
        : [];

      const assistantMsgId = randomUUID();
      const persistedParameters =
        params.toolCalls && params.toolCalls.length > 0
          ? { ...(params.parameters ?? {}), inertToolCalls: params.toolCalls }
          : (params.parameters ?? null);
      const [insertedAssistant] = await tx
        .insert(messages)
        .values({
          id: assistantMsgId,
          workspaceId,
          conversationId: params.conversationId,
          parentMessageId: parentForAssistant,
          siblingIndex: existingAssistantSiblings.length,
          role: "assistant",
          status: params.assistantStatus,
          content: params.assistantContent,
          modelUsed: params.externalModelId,
          providerUsed: params.providerKey,
          routeReason: params.routeReason,
          parameters: persistedParameters,
          tokenUsage: params.usage
            ? {
                promptTokens: params.usage.promptTokens,
                completionTokens: params.usage.completionTokens,
                totalTokens: params.usage.totalTokens,
                usageSource: params.usage.usageSource,
                costStatus: params.usage.costStatus,
                estimatedCostUsd: params.usage.estimatedCostUsd,
                providerKey: params.providerKey,
              }
            : null,
          latencyMs: Math.max(0, Math.trunc(params.latencyMs)),
          failureCode: params.failureCode ?? null,
          failureReason: params.failureReason ?? null,
        })
        .returning();

      if (!insertedAssistant) {
        throw new Error("Failed to insert assistant message.");
      }

      const nextTitle =
        params.prepared.conversation.title === "New conversation" &&
        params.prepared.userPromptText
          ? params.prepared.userPromptText.slice(0, 60)
          : undefined;

      const now = new Date();
      await tx
        .update(conversations)
        .set({
          activeLeafMessageId: insertedAssistant.id,
          ...(nextTitle ? { title: nextTitle } : {}),
          ...(params.prepared.conversation.isTemporary
            ? { temporaryExpiresAt: new Date(now.getTime() + TEMP_CHAT_TTL_MS) }
            : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(conversations.workspaceId, workspaceId),
            eq(conversations.id, params.conversationId)
          )
        );

      return {
        userMessage: userMsgRow ? toMessageDto(userMsgRow) : null,
        assistantMessage: toMessageDto(insertedAssistant),
      };
    }
  );
}

export function registerConversationAndUsageRoutes(
  app: FastifyInstance,
  ctx: IntelligenceContext
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    "/api/v1/workspaces/:workspaceId/conversations",
    {
      schema: {
        tags: ["Intelligence - Conversations"],
        summary: "Create a private conversation owned by the authenticated member",
        params: z.object({ workspaceId: z.string().uuid() }),
        body: z
          .object({
            title: z.string().trim().min(1).max(120).default("New conversation"),
            projectId: z.string().uuid().optional(),
            folderName: z.string().trim().max(80).optional(),
            isTemporary: z.boolean().default(false),
            systemInstruction: z.string().trim().max(16_000).optional(),
            selectedModelId: z.string().uuid().optional(),
            routerMode: RouterModeSchema.default("auto"),
            defaultParameters: ConversationParametersSchema.optional(),
          })
          .default({ title: "New conversation", isTemporary: false, routerMode: "auto" }),
        response: {
          201: z.object({ conversation: ConversationDtoSchema }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await ctx.requireSession(request);
      const created = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          if (request.body.selectedModelId) {
            const [m] = await tx
              .select({ id: workspaceModels.id })
              .from(workspaceModels)
              .where(
                and(
                  eq(workspaceModels.workspaceId, workspaceId),
                  eq(workspaceModels.id, request.body.selectedModelId)
                )
              )
              .limit(1);
            if (!m) {
              throw new HttpError(400, "INVALID_MODEL_ID", "selectedModelId not found in workspace.");
            }
          }

          const now = new Date();
          const [inserted] = await tx
            .insert(conversations)
            .values({
              workspaceId,
              createdByUserId: userId,
              projectId: request.body.projectId ?? null,
              visibility: "private",
              title: request.body.title,
              folderName: request.body.folderName ?? null,
              isTemporary: request.body.isTemporary,
              temporaryExpiresAt: request.body.isTemporary
                ? new Date(now.getTime() + TEMP_CHAT_TTL_MS)
                : null,
              systemInstruction: request.body.systemInstruction ?? null,
              selectedModelId: request.body.selectedModelId ?? null,
              routerMode: request.body.routerMode,
              defaultParameters: request.body.defaultParameters ?? null,
            })
            .returning();

          if (!inserted) throw new Error("Failed to create conversation.");
          return toConversationDto(inserted);
        }
      );

      return reply.status(201).send({ conversation: created });
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/conversations",
    {
      schema: {
        tags: ["Intelligence - Conversations"],
        summary: "List private conversations owned by the authenticated user",
        params: z.object({ workspaceId: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(ConversationDtoSchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const items = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          const now = new Date();
          const rows = await tx
            .select()
            .from(conversations)
            .where(
              and(
                eq(conversations.workspaceId, workspaceId),
                eq(conversations.createdByUserId, userId),
                activeConversationFilter(now)
              )
            )
            .orderBy(desc(conversations.isPinned), desc(conversations.updatedAt));
          return rows.map(toConversationDto);
        }
      );

      return { items };
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId",
    {
      schema: {
        tags: ["Intelligence - Conversations"],
        summary: "Retrieve a private conversation with active-branch and full-tree history",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
        }),
        response: {
          200: z.object({
            conversation: ConversationDtoSchema,
            activeBranchMessages: z.array(MessageDtoSchema),
            allMessages: z.array(MessageDtoSchema),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const data = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          const now = new Date();
          const [conv] = await tx
            .select()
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

          const all = await tx
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.workspaceId, workspaceId),
                eq(messages.conversationId, conv.id)
              )
            )
            .orderBy(asc(messages.createdAt));

          const activeChain = walkBranchToRoot(all, conv.activeLeafMessageId);
          return {
            conversation: toConversationDto(conv),
            activeBranchMessages: activeChain.map(toMessageDto),
            allMessages: all.map(toMessageDto),
          };
        }
      );

      return data;
    }
  );

  typed.patch(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId",
    {
      schema: {
        tags: ["Intelligence - Conversations"],
        summary: "Rename, pin, switch active branch, or update conversation model settings",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
        }),
        body: z.object({
          title: z.string().trim().min(1).max(120).optional(),
          folderName: z.string().trim().max(80).nullable().optional(),
          isPinned: z.boolean().optional(),
          systemInstruction: z.string().trim().max(16_000).nullable().optional(),
          selectedModelId: z.string().uuid().nullable().optional(),
          routerMode: RouterModeSchema.optional(),
          defaultParameters: ConversationParametersSchema.nullable().optional(),
          activeLeafMessageId: z.string().uuid().optional(),
        }),
        response: {
          200: z.object({ conversation: ConversationDtoSchema }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      const updated = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          const now = new Date();
          const [conv] = await tx
            .select()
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

          if (request.body.selectedModelId) {
            const [m] = await tx
              .select({ id: workspaceModels.id })
              .from(workspaceModels)
              .where(
                and(
                  eq(workspaceModels.workspaceId, workspaceId),
                  eq(workspaceModels.id, request.body.selectedModelId)
                )
              )
              .limit(1);
            if (!m) {
              throw new HttpError(400, "INVALID_MODEL_ID", "selectedModelId not found in workspace.");
            }
          }

          if (request.body.activeLeafMessageId) {
            const [msg] = await tx
              .select({ id: messages.id })
              .from(messages)
              .where(
                and(
                  eq(messages.workspaceId, workspaceId),
                  eq(messages.conversationId, conv.id),
                  eq(messages.id, request.body.activeLeafMessageId)
                )
              )
              .limit(1);
            if (!msg) {
              throw new HttpError(
                400,
                "INVALID_LEAF_MESSAGE",
                "activeLeafMessageId does not belong to this conversation."
              );
            }
          }

          const [saved] = await tx
            .update(conversations)
            .set({
              ...(request.body.title !== undefined ? { title: request.body.title } : {}),
              ...(request.body.folderName !== undefined
                ? { folderName: request.body.folderName }
                : {}),
              ...(request.body.isPinned !== undefined ? { isPinned: request.body.isPinned } : {}),
              ...(request.body.systemInstruction !== undefined
                ? { systemInstruction: request.body.systemInstruction }
                : {}),
              ...(request.body.selectedModelId !== undefined
                ? { selectedModelId: request.body.selectedModelId }
                : {}),
              ...(request.body.routerMode !== undefined
                ? { routerMode: request.body.routerMode }
                : {}),
              ...(request.body.defaultParameters !== undefined
                ? { defaultParameters: request.body.defaultParameters }
                : {}),
              ...(request.body.activeLeafMessageId !== undefined
                ? { activeLeafMessageId: request.body.activeLeafMessageId }
                : {}),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(conversations.workspaceId, workspaceId),
                eq(conversations.id, conv.id)
              )
            )
            .returning();

          if (!saved) throw new Error("Failed to update conversation.");
          return toConversationDto(saved);
        }
      );

      return { conversation: updated };
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId/export",
    {
      schema: {
        tags: ["Intelligence - Conversations"],
        summary: "Export a private conversation as Markdown or JSON (active branch + metadata)",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
        }),
        querystring: z.object({
          format: z.enum(["markdown", "json"]).default("markdown"),
        }),
        response: {
          200: z.string(),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await ctx.requireSession(request);
      const data = await withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId }) => {
          const now = new Date();
          const [conv] = await tx
            .select()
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

          const all = await tx
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.workspaceId, workspaceId),
                eq(messages.conversationId, conv.id)
              )
            )
            .orderBy(asc(messages.createdAt));

          const atts = await tx
            .select({
              id: messageAttachments.id,
              messageId: messageAttachments.messageId,
              filename: messageAttachments.filename,
              mimeType: messageAttachments.mimeType,
              byteSize: messageAttachments.byteSize,
              createdAt: messageAttachments.createdAt,
            })
            .from(messageAttachments)
            .where(
              and(
                eq(messageAttachments.workspaceId, workspaceId),
                eq(messageAttachments.conversationId, conv.id)
              )
            )
            .orderBy(asc(messageAttachments.createdAt));

          const activeChain = walkBranchToRoot(all, conv.activeLeafMessageId);
          return {
            conversation: toConversationDto(conv),
            activeBranchMessages: activeChain.map(toMessageDto),
            allMessages: all.map(toMessageDto),
            attachments: atts.map((a) => ({
              id: a.id,
              messageId: a.messageId,
              filename: a.filename,
              mimeType: a.mimeType,
              byteSize: a.byteSize,
              createdAt: a.createdAt.toISOString(),
            })),
          };
        }
      );

      const safeTitleSlug = slugifyIdentifier(data.conversation.title || "conversation").slice(0, 48) || "conversation";
      const shortId = data.conversation.id.slice(0, 8);
      const exportedAt = new Date().toISOString();

      if (request.query.format === "json") {
        reply.header(
          "Content-Disposition",
          `attachment; filename="${safeTitleSlug}-${shortId}.json"`
        );
        reply.header("Content-Type", "application/json; charset=utf-8");
        return reply.send(
          JSON.stringify(
            {
              format: "nexus-conversation-export-v1",
              exportedAt,
              conversation: data.conversation,
              activeBranchMessages: data.activeBranchMessages,
              allMessages: data.allMessages,
              attachments: data.attachments,
            },
            null,
            2
          )
        );
      }

      const mdLines: string[] = [
        `# ${data.conversation.title}`,
        "",
        `- **Conversation ID:** \`${data.conversation.id}\``,
        `- **Routing Mode:** \`${data.conversation.routerMode}\``,
        `- **Exported At:** ${exportedAt}`,
        ...(data.conversation.isTemporary ? [`- **Session:** Temporary (24h inactivity TTL)`] : []),
        "",
      ];

      if (data.conversation.systemInstruction) {
        mdLines.push("## System Instruction", "", data.conversation.systemInstruction, "");
      }

      mdLines.push("## Active Branch Messages", "");
      if (data.activeBranchMessages.length === 0) {
        mdLines.push("_No messages recorded in active branch._", "");
      } else {
        for (const msg of data.activeBranchMessages) {
          const roleTitle = msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : msg.role;
          const modelMeta =
            msg.providerUsed && msg.modelUsed
              ? ` (${msg.providerUsed} / \`${msg.modelUsed}\`)`
              : "";
          mdLines.push(`### ${roleTitle}${modelMeta} — ${msg.createdAt}`);
          if (msg.status !== "completed") {
            mdLines.push(`> Status: \`${msg.status}\`${msg.failureReason ? ` — ${msg.failureReason}` : ""}`);
          }
          mdLines.push("", msg.content || "_[Empty content]_", "");
          const msgAtts = data.attachments.filter((a) => a.messageId === msg.id);
          if (msgAtts.length > 0) {
            mdLines.push("**Attachments:**");
            for (const att of msgAtts) {
              mdLines.push(`- ${att.filename} (\`${att.mimeType}\`, ${att.byteSize} bytes)`);
            }
            mdLines.push("");
          }
        }
      }

      reply.header(
        "Content-Disposition",
        `attachment; filename="${safeTitleSlug}-${shortId}.md"`
      );
      reply.header("Content-Type", "text/markdown; charset=utf-8");
      return reply.send(mdLines.join("\n"));
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId/end-session",
    {
      schema: {
        tags: ["Intelligence - Conversations"],
        summary: "Immediately terminate a conversation session, revoke access, and purge its attachments",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
        }),
        response: {
          200: z.object({
            ended: z.boolean(),
            purgedAttachmentsCount: z.number().int(),
          }),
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
            .select({ id: conversations.id, isTemporary: conversations.isTemporary })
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

          const atts = await tx
            .select({ id: messageAttachments.id, storageKey: messageAttachments.storageKey })
            .from(messageAttachments)
            .where(
              and(
                eq(messageAttachments.workspaceId, workspaceId),
                eq(messageAttachments.conversationId, conv.id)
              )
            );

          const queuedRows: Array<{ queueId: string; storageKey: string }> = [];
          for (const att of atts) {
            const [q] = await tx
              .insert(attachmentPurgeQueue)
              .values({
                workspaceId,
                attachmentId: att.id,
                storageKey: att.storageKey,
                attempts: 0,
                nextAttemptAt: now,
              })
              .returning({ id: attachmentPurgeQueue.id });
            if (q) {
              queuedRows.push({ queueId: q.id, storageKey: att.storageKey });
            }
          }

          await tx
            .update(conversations)
            .set({
              terminatedAt: now,
              activeLeafMessageId: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(conversations.workspaceId, workspaceId),
                eq(conversations.createdByUserId, userId),
                eq(conversations.id, conv.id)
              )
            );

          await tx.insert(auditEvents).values({
            workspaceId,
            userId,
            action: "conversation.session_ended",
            resourceType: "conversation",
            resourceId: conv.id,
            metadata: {
              isTemporary: conv.isTemporary,
              attachmentsQueued: queuedRows.length,
            },
          });

          return queuedRows;
        }
      );

      let purgedAttachmentsCount = 0;
      for (const item of queued) {
        try {
          await ctx.attachmentStorage.delete(item.storageKey);
          await ctx.db
            .delete(attachmentPurgeQueue)
            .where(eq(attachmentPurgeQueue.id, item.queueId));
          purgedAttachmentsCount += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message.slice(0, 240) : "Blob unlink error";
          await ctx.db
            .update(attachmentPurgeQueue)
            .set({
              attempts: 1,
              nextAttemptAt: new Date(Date.now() + 30_000),
              lastError: msg,
            })
            .where(eq(attachmentPurgeQueue.id, item.queueId))
            .catch(() => undefined);
        }
      }

      return { ended: true, purgedAttachmentsCount };
    }
  );

  typed.delete(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId",
    {
      schema: {
        tags: ["Intelligence - Conversations"],
        summary: "Delete a private conversation and clean up its attachment files",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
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
          const [existing] = await tx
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

          if (!existing) {
            throw new HttpError(404, "CONVERSATION_NOT_FOUND", "Private conversation not found.");
          }

          const atts = await tx
            .select({ id: messageAttachments.id, storageKey: messageAttachments.storageKey })
            .from(messageAttachments)
            .where(
              and(
                eq(messageAttachments.workspaceId, workspaceId),
                eq(messageAttachments.conversationId, existing.id)
              )
            );

          const queuedRows: Array<{ queueId: string; storageKey: string }> = [];
          for (const att of atts) {
            const [q] = await tx
              .insert(attachmentPurgeQueue)
              .values({
                workspaceId,
                attachmentId: att.id,
                storageKey: att.storageKey,
                attempts: 0,
                nextAttemptAt: now,
              })
              .returning({ id: attachmentPurgeQueue.id });
            if (q) {
              queuedRows.push({ queueId: q.id, storageKey: att.storageKey });
            }
          }

          await tx
            .delete(conversations)
            .where(
              and(
                eq(conversations.workspaceId, workspaceId),
                eq(conversations.createdByUserId, userId),
                eq(conversations.id, existing.id)
              )
            );

          return queuedRows;
        }
      );

      for (const item of queued) {
        try {
          await ctx.attachmentStorage.delete(item.storageKey);
          await ctx.db
            .delete(attachmentPurgeQueue)
            .where(eq(attachmentPurgeQueue.id, item.queueId));
        } catch (err) {
          const msg = err instanceof Error ? err.message.slice(0, 240) : "Blob unlink error";
          await ctx.db
            .update(attachmentPurgeQueue)
            .set({
              attempts: 1,
              nextAttemptAt: new Date(Date.now() + 30_000),
              lastError: msg,
            })
            .where(eq(attachmentPurgeQueue.id, item.queueId))
            .catch(() => undefined);
        }
      }

      return { deleted: true };
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId/messages",
    {
      config: {
        rateLimit: { max: 60, timeWindow: "1 minute" },
      },
      schema: {
        tags: ["Intelligence - Conversations"],
        summary: "Execute a non-streaming completion turn with idempotency, branching, and usage accounting",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
        }),
        body: StreamMessageRequestSchema.extend({
          allowFailedKeyRecovery: z.boolean().optional(),
        }),
        response: {
          200: CompletionResponseSchema,
          202: z.object({
            error: ApiErrorSchema.shape.error,
            idempotency: z.object({
              status: z.literal("in_progress"),
              clientRequestId: z.string(),
              recordId: z.string().uuid(),
            }),
          }),
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
          429: ApiErrorSchema,
          502: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await ctx.requireSession(request);
      const prepared = await prepareConversationTurn(ctx, {
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        conversationId: request.params.conversationId,
        body: request.body,
      });

      const persistedHolder: {
        outcome: {
          userMessage: z.infer<typeof MessageDtoSchema> | null;
          assistantMessage: z.infer<typeof MessageDtoSchema>;
        } | null;
      } = { outcome: null };

      const persistedDefaultParams =
        (prepared.conversation.defaultParameters as ConversationParameters | null) ?? null;
      const selectedModelId =
        request.body.selectedModelId ?? prepared.conversation.selectedModelId ?? undefined;
      const platformCatalogModelId =
        request.body.platformCatalogModelId ??
        (request.body.selectedModelId ? undefined : persistedDefaultParams?.platformCatalogModelId);
      const routerMode =
        request.body.routerMode ?? (prepared.conversation.routerMode as RouterMode);
      const effectiveTemp = request.body.parameters?.temperature ?? persistedDefaultParams?.temperature;
      const effectiveMaxTokens =
        request.body.parameters?.maxOutputTokens ?? persistedDefaultParams?.maxOutputTokens;
      const effectiveReasoning =
        request.body.parameters?.reasoningEffort ?? persistedDefaultParams?.reasoningEffort;

      const result = await ctx.gateway.complete({
        requestId: request.id,
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        conversationId: request.params.conversationId,
        projectId: prepared.conversation.projectId ?? undefined,
        clientRequestId: request.body.clientRequestId,
        payloadHash: prepared.payloadHash,
        selectedModelId,
        platformCatalogModelId,
        platformEnv: ctx.platformEnv,
        routerMode,
        taskCategory: request.body.taskCategory,
        messages: prepared.adapterMessages,
        temperature: effectiveTemp,
        maxOutputTokens: effectiveMaxTokens,
        reasoningEffort: effectiveReasoning,
        reserveSlot: true,
        idempotencyPolicy: {
          allowFailedKeyRecovery: request.body.allowFailedKeyRecovery ?? false,
        },
        testFixtureResolver: ctx.testFixtureResolver,
        onBeforeFinalizeCompleted: async (info) => {
          const outcome = await persistTurnOutcome(ctx, {
            workspaceId: request.params.workspaceId,
            userId: sess.user.id,
            conversationId: request.params.conversationId,
            prepared,
            assistantStatus: "completed",
            assistantContent: info.content,
            providerKey: info.providerKey,
            externalModelId: info.externalModelId,
            routeReason: info.routeSelection.routeReason,
            usage: info.usage,
            latencyMs: info.latencyMs,
            parameters: request.body.parameters,
            toolCalls: info.toolCalls,
          });
          persistedHolder.outcome = outcome;
          return {
            userMessageId: outcome.userMessage?.id,
            assistantMessageId: outcome.assistantMessage.id,
          };
        },
      });

      if (result.idempotencyReused) {
        reply.header("Idempotency-Status", "reused");
        const reusedRows = await withWorkspaceScope(
          ctx.db,
          { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
          async ({ tx, workspaceId }) => {
            const [rec] = await tx
              .select()
              .from(chatIdempotencyRecords)
              .where(
                and(
                  eq(chatIdempotencyRecords.workspaceId, workspaceId),
                  eq(chatIdempotencyRecords.conversationId, request.params.conversationId),
                  eq(chatIdempotencyRecords.clientRequestId, request.body.clientRequestId)
                )
              )
              .limit(1);

            const idsToLoad = [rec?.userMessageId, rec?.assistantMessageId].filter(
              (v): v is string => Boolean(v)
            );
            const msgs =
              idsToLoad.length > 0
                ? await tx
                    .select()
                    .from(messages)
                    .where(
                      and(
                        eq(messages.workspaceId, workspaceId),
                        eq(messages.conversationId, request.params.conversationId),
                        inArray(messages.id, idsToLoad)
                      )
                    )
                : [];
            return {
              userMessage: msgs.find((m) => m.id === rec?.userMessageId) ?? null,
              assistantMessage: msgs.find((m) => m.id === rec?.assistantMessageId) ?? null,
            };
          }
        );

        return {
          requestId: result.requestId,
          idempotencyReused: true,
          userMessage: reusedRows.userMessage ? toMessageDto(reusedRows.userMessage) : null,
          assistantMessage: reusedRows.assistantMessage
            ? toMessageDto(reusedRows.assistantMessage)
            : null,
          providerKey: result.providerKey,
          externalModelId: result.externalModelId,
          routeReason: result.routeSelection.routeReason,
          content: result.content,
          usage: result.usage,
          latencyMs: result.latencyMs,
        };
      }

      return {
        requestId: result.requestId,
        idempotencyReused: false,
        userMessage: persistedHolder.outcome?.userMessage ?? null,
        assistantMessage: persistedHolder.outcome?.assistantMessage ?? null,
        providerKey: result.providerKey,
        externalModelId: result.externalModelId,
        routeReason: result.routeSelection.routeReason,
        content: result.content,
        usage: result.usage,
        latencyMs: result.latencyMs,
      };
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/conversations/:conversationId/stream",
    {
      config: {
        rateLimit: { max: 60, timeWindow: "1 minute" },
      },
      schema: {
        tags: ["Intelligence - Conversations"],
        summary: "Stream a response as normalized Server-Sent Events (SSE)",
        description:
          "SSE events emitted: stream_start, text_delta, tool_call_delta, usage, provider_done, error, cancelled, stream_end (terminalStatus: completed | failed | interrupted | cancelled).",
        params: z.object({
          workspaceId: z.string().uuid(),
          conversationId: z.string().uuid(),
        }),
        body: StreamMessageRequestSchema.extend({
          allowFailedKeyRecovery: z.boolean().optional(),
        }),
        response: {
          202: ApiErrorSchema,
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
          429: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await ctx.requireSession(request);
      const prepared = await prepareConversationTurn(ctx, {
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        conversationId: request.params.conversationId,
        body: request.body,
      });

      const ac = new AbortController();
      const onDisconnect = () => {
        if (!reply.raw.writableEnded && !reply.raw.writableFinished) {
          ac.abort();
        }
      };
      reply.raw.on("close", onDisconnect);
      request.raw.on("aborted", onDisconnect);

      let completedPersisted = false;
      let streamedText = "";
      const streamedToolCalls = new Map<
        number,
        { index: number; id?: string; name?: string; argumentsText: string }
      >();
      let lastUsage: GatewayNormalizedUsage | undefined;
      let activeProviderKey: string | null = null;
      let activeExternalModelId: string | null = null;
      let activeRouteReason: string | null = null;
      let lastLatencyMs = 0;
      let lastErrorCode: string | null = null;
      let lastErrorMessage: string | null = null;

      const persistedDefaultParams =
        (prepared.conversation.defaultParameters as ConversationParameters | null) ?? null;
      const selectedModelId =
        request.body.selectedModelId ?? prepared.conversation.selectedModelId ?? undefined;
      const platformCatalogModelId =
        request.body.platformCatalogModelId ??
        (request.body.selectedModelId ? undefined : persistedDefaultParams?.platformCatalogModelId);
      const routerMode =
        request.body.routerMode ?? (prepared.conversation.routerMode as RouterMode);
      const effectiveTemp = request.body.parameters?.temperature ?? persistedDefaultParams?.temperature;
      const effectiveMaxTokens =
        request.body.parameters?.maxOutputTokens ?? persistedDefaultParams?.maxOutputTokens;
      const effectiveReasoning =
        request.body.parameters?.reasoningEffort ?? persistedDefaultParams?.reasoningEffort;

      const streamIterable = ctx.gateway.stream({
        requestId: request.id,
        workspaceId: request.params.workspaceId,
        userId: sess.user.id,
        conversationId: request.params.conversationId,
        projectId: prepared.conversation.projectId ?? undefined,
        clientRequestId: request.body.clientRequestId,
        payloadHash: prepared.payloadHash,
        selectedModelId,
        platformCatalogModelId,
        platformEnv: ctx.platformEnv,
        routerMode,
        taskCategory: request.body.taskCategory,
        messages: prepared.adapterMessages,
        temperature: effectiveTemp,
        maxOutputTokens: effectiveMaxTokens,
        reasoningEffort: effectiveReasoning,
        reserveSlot: true,
        abortSignal: ac.signal,
        idempotencyPolicy: {
          allowFailedKeyRecovery: request.body.allowFailedKeyRecovery ?? false,
        },
        testFixtureResolver: ctx.testFixtureResolver,
        onBeforeFinalizeCompleted: async (info) => {
          const saved = await persistTurnOutcome(ctx, {
            workspaceId: request.params.workspaceId,
            userId: sess.user.id,
            conversationId: request.params.conversationId,
            prepared,
            assistantStatus: "completed",
            assistantContent: info.content,
            providerKey: info.providerKey,
            externalModelId: info.externalModelId,
            routeReason: info.routeSelection.routeReason,
            usage: info.usage,
            latencyMs: info.latencyMs,
            parameters: request.body.parameters,
            toolCalls: info.toolCalls,
          });
          completedPersisted = true;
          return {
            userMessageId: saved.userMessage?.id,
            assistantMessageId: saved.assistantMessage.id,
          };
        },
      });

      const iter = streamIterable[Symbol.asyncIterator]();
      try {
        // Pull the first gateway event BEFORE hijacking headers so pre-stream errors
        // (401/403/404/409/202/429) return clean JSON HTTP responses.
        const firstStep = await iter.next();

        reply.hijack();
        reply.raw.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });

        let streamEndEmitted = false;
        const writeEvent = async (ev: GatewayStreamEvent): Promise<void> => {
          if (ev.type === "stream_start") {
            activeProviderKey = ev.providerKey;
            activeExternalModelId = ev.externalModelId;
            activeRouteReason = ev.routeSelection.routeReason;
          } else if (ev.type === "text_delta") {
            streamedText += ev.delta;
          } else if (ev.type === "tool_call_delta") {
            const prev = streamedToolCalls.get(ev.index) ?? {
              index: ev.index,
              argumentsText: "",
            };
            if (ev.id) prev.id = ev.id;
            if (ev.name) prev.name = ev.name;
            if (ev.argumentsDelta) prev.argumentsText += ev.argumentsDelta;
            streamedToolCalls.set(ev.index, prev);
          } else if (ev.type === "usage") {
            lastUsage = ev.usage;
          } else if (ev.type === "provider_done") {
            lastLatencyMs = ev.latencyMs;
          } else if (ev.type === "error") {
            lastErrorCode = ev.error.code;
            lastErrorMessage = ev.error.message;
          } else if (ev.type === "stream_end") {
            if (streamEndEmitted) return;
            streamEndEmitted = true;

            if (
              !completedPersisted &&
              ev.terminalStatus !== "completed" &&
              (streamedText.length > 0 ||
                streamedToolCalls.size > 0 ||
                prepared.shouldInsertUserMessage)
            ) {
              const inertTools = Array.from(streamedToolCalls.values()).sort(
                (a, b) => a.index - b.index
              );
              await persistTurnOutcome(ctx, {
                workspaceId: request.params.workspaceId,
                userId: sess.user.id,
                conversationId: request.params.conversationId,
                prepared,
                assistantStatus: ev.terminalStatus,
                assistantContent: streamedText,
                providerKey: activeProviderKey,
                externalModelId: activeExternalModelId,
                routeReason: activeRouteReason,
                usage: lastUsage,
                latencyMs: lastLatencyMs,
                failureCode: lastErrorCode,
                failureReason: lastErrorMessage,
                parameters: request.body.parameters,
                toolCalls: inertTools,
              }).catch(() => undefined);
            }
          }

          if (!reply.raw.destroyed && !reply.raw.writableEnded) {
            reply.raw.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
          }
        };

        if (!firstStep.done) {
          await writeEvent(firstStep.value);
          for (let step = await iter.next(); !step.done; step = await iter.next()) {
            await writeEvent(step.value);
          }
        }

        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      } catch (err) {
        if (!reply.raw.headersSent) {
          throw err;
        }
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.end();
        }
      } finally {
        reply.raw.off("close", onDisconnect);
        request.raw.off("aborted", onDisconnect);
        await iter.return?.().catch(() => undefined);
      }
    }
  );

  typed.get(
    "/api/v1/workspaces/:workspaceId/usage",
    {
      schema: {
        tags: ["Intelligence - Usage & Accounting"],
        summary: "Retrieve tenant-isolated AI usage events and verified cost totals",
        params: z.object({ workspaceId: z.string().uuid() }),
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(50),
        }),
        response: {
          200: z.object({
            items: z.array(
              z.object({
                id: z.string().uuid(),
                userId: z.string().nullable(),
                actorLabel: z.string().nullable().optional(),
                credentialOwnership: z.enum(["workspace", "personal", "platform"]).optional(),
                providerKey: ProviderKeySchema,
                externalModelId: z.string(),
                status: z.string(),
                httpStatus: z.number().int().nullable(),
                latencyMs: z.number().int(),
                promptTokens: z.number().int().nullable(),
                completionTokens: z.number().int().nullable(),
                reportedCostUsd: z.string().nullable(),
                routeReason: z.string(),
                createdAt: z.string(),
              })
            ),
            summary: z.object({
              totalEvents: z.number().int(),
              totalPromptTokens: z.number().int(),
              totalCompletionTokens: z.number().int(),
              knownCostUsdTotal: z.string(),
              knownCostEventCount: z.number().int(),
              unknownCostEventCount: z.number().int(),
            }),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await ctx.requireSession(request);
      return withWorkspaceScope(
        ctx.db,
        { workspaceId: request.params.workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx, workspaceId, userId, role }) => {
          const isAdminOrOwner = role === "owner" || role === "admin";
          const whereClause = isAdminOrOwner
            ? eq(usageEvents.workspaceId, workspaceId)
            : and(eq(usageEvents.workspaceId, workspaceId), eq(usageEvents.userId, userId));

          const rows = await tx
            .select()
            .from(usageEvents)
            .where(whereClause)
            .orderBy(desc(usageEvents.createdAt))
            .limit(request.query.limit);

          const [agg] = await tx
            .select({
              totalEvents: sql<number>`count(*)::int`,
              totalPromptTokens: sql<number>`coalesce(sum(${usageEvents.promptTokens}), 0)::int`,
              totalCompletionTokens: sql<number>`coalesce(sum(${usageEvents.completionTokens}), 0)::int`,
              knownCostUsdTotal: sql<string>`coalesce(sum(${usageEvents.reportedCostUsd}), 0)::numeric(12,6)::text`,
              knownCostEventCount: sql<number>`count(${usageEvents.reportedCostUsd})::int`,
              unknownCostEventCount: sql<number>`count(*) filter (where ${usageEvents.reportedCostUsd} is null)::int`,
            })
            .from(usageEvents)
            .where(whereClause);

          return {
            items: rows.map((r) => ({
              id: r.id,
              userId: r.userId,
              actorLabel: r.actorLabel ?? (r.userId ? null : "[Deleted User]"),
              credentialOwnership:
                (r.credentialOwnership as "workspace" | "personal" | "platform") ?? "workspace",
              providerKey: r.providerKey as z.infer<typeof ProviderKeySchema>,
              externalModelId: r.externalModelId,
              status: r.status,
              httpStatus: r.httpStatus,
              latencyMs: r.latencyMs,
              promptTokens: r.promptTokens,
              completionTokens: r.completionTokens,
              reportedCostUsd: r.reportedCostUsd,
              routeReason: r.routeReason,
              createdAt: r.createdAt.toISOString(),
            })),
            summary: {
              totalEvents: agg?.totalEvents ?? 0,
              totalPromptTokens: agg?.totalPromptTokens ?? 0,
              totalCompletionTokens: agg?.totalCompletionTokens ?? 0,
              knownCostUsdTotal: agg?.knownCostUsdTotal ?? "0.000000",
              knownCostEventCount: agg?.knownCostEventCount ?? 0,
              unknownCostEventCount: agg?.unknownCostEventCount ?? 0,
            },
          };
        }
      );
    }
  );
}
