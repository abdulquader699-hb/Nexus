import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  chatIdempotencyRecords,
  conversations,
  messages,
  withWorkspaceScope,
  type NexusDatabase,
} from "@nexus/db";
import type { AdapterMessage } from "@nexus/provider-adapters";
import type { ProviderKey, RouterMode, TaskCategory } from "@nexus/shared-types";
import { GatewayError, GatewayIdempotencyConflictError } from "./types.js";

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

export function computeGatewayPayloadHash(params: {
  conversationId: string;
  selectedModelId?: string;
  routerMode?: RouterMode;
  taskCategory?: TaskCategory;
  messages: AdapterMessage[];
  temperature?: number;
  maxOutputTokens?: number;
  reasoningEffort?: string;
  structuredOutputJsonSchema?: Record<string, unknown>;
}): string {
  const canonical = stableStringify({
    conversationId: params.conversationId,
    selectedModelId: params.selectedModelId ?? null,
    routerMode: params.routerMode ?? null,
    taskCategory: params.taskCategory ?? null,
    messages: params.messages,
    temperature: params.temperature ?? null,
    maxOutputTokens: params.maxOutputTokens ?? null,
    reasoningEffort: params.reasoningEffort ?? null,
    structuredOutputJsonSchema: params.structuredOutputJsonSchema ?? null,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export type BeginIdempotencyResult =
  | { kind: "proceed"; recordId: string }
  | {
      kind: "reused";
      recordId: string;
      status: string;
      assistantMessage: {
        id: string;
        content: string;
        modelUsed: string | null;
        providerUsed: string | null;
        routeReason: string | null;
        tokenUsage: Record<string, unknown> | null;
        latencyMs: number | null;
      } | null;
    };

export async function assertOwnedConversation(
  db: NexusDatabase,
  params: { workspaceId: string; userId: string; conversationId: string }
): Promise<void> {
  await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, userId }) => {
      const [conv] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(
          and(
            eq(conversations.workspaceId, workspaceId),
            eq(conversations.createdByUserId, userId),
            eq(conversations.id, params.conversationId)
          )
        )
        .limit(1);

      if (!conv) {
        throw new GatewayError({
          code: "CONVERSATION_NOT_FOUND",
          errorClass: "policy_denied",
          httpStatus: 404,
          message: "Private conversation not found or not owned by current user.",
        });
      }
    }
  );
}

/**
 * Atomic idempotency guard backed by chat_idempotency_records unique index
 * (workspace_id, conversation_id, client_request_id) + PostgreSQL private RLS.
 */
export async function beginIdempotentExecution(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    conversationId: string;
    clientRequestId: string;
    payloadHash: string;
  }
): Promise<BeginIdempotencyResult> {
  return withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, userId }) => {
      const [conv] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(
          and(
            eq(conversations.workspaceId, workspaceId),
            eq(conversations.createdByUserId, userId),
            eq(conversations.id, params.conversationId)
          )
        )
        .limit(1);

      if (!conv) {
        throw new GatewayError({
          code: "CONVERSATION_NOT_FOUND",
          errorClass: "policy_denied",
          httpStatus: 404,
          message: "Private conversation not found or not owned by current user.",
        });
      }

      const inserted = await tx
        .insert(chatIdempotencyRecords)
        .values({
          workspaceId,
          conversationId: params.conversationId,
          userId,
          clientRequestId: params.clientRequestId,
          payloadHash: params.payloadHash,
          status: "in_progress",
        })
        .onConflictDoNothing({
          target: [
            chatIdempotencyRecords.workspaceId,
            chatIdempotencyRecords.conversationId,
            chatIdempotencyRecords.clientRequestId,
          ],
        })
        .returning({ id: chatIdempotencyRecords.id });

      if (inserted[0]) {
        return { kind: "proceed", recordId: inserted[0].id };
      }

      const [existing] = await tx
        .select()
        .from(chatIdempotencyRecords)
        .where(
          and(
            eq(chatIdempotencyRecords.workspaceId, workspaceId),
            eq(chatIdempotencyRecords.conversationId, params.conversationId),
            eq(chatIdempotencyRecords.clientRequestId, params.clientRequestId)
          )
        )
        .limit(1);

      if (!existing) {
        throw new GatewayIdempotencyConflictError("Idempotency record conflict or access denied.");
      }

      if (existing.payloadHash !== params.payloadHash) {
        throw new GatewayIdempotencyConflictError(
          "Duplicate clientRequestId supplied with a different request payload."
        );
      }

      if (existing.status === "in_progress") {
        throw new GatewayIdempotencyConflictError(
          "A request with this clientRequestId is already in progress."
        );
      }

      let assistantMessage: {
        id: string;
        content: string;
        modelUsed: string | null;
        providerUsed: string | null;
        routeReason: string | null;
        tokenUsage: Record<string, unknown> | null;
        latencyMs: number | null;
      } | null = null;

      if (existing.assistantMessageId) {
        const [msg] = await tx
          .select({
            id: messages.id,
            content: messages.content,
            modelUsed: messages.modelUsed,
            providerUsed: messages.providerUsed,
            routeReason: messages.routeReason,
            tokenUsage: messages.tokenUsage,
            latencyMs: messages.latencyMs,
          })
          .from(messages)
          .where(
            and(
              eq(messages.workspaceId, workspaceId),
              eq(messages.conversationId, params.conversationId),
              eq(messages.id, existing.assistantMessageId)
            )
          )
          .limit(1);
        if (msg) {
          assistantMessage = msg;
        }
      }

      return {
        kind: "reused",
        recordId: existing.id,
        status: existing.status,
        assistantMessage,
      };
    }
  );
}

export async function finalizeIdempotentExecution(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    conversationId: string;
    clientRequestId: string;
    status: "completed" | "failed" | "cancelled" | "interrupted";
    userMessageId?: string;
    assistantMessageId?: string;
  }
): Promise<void> {
  await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId }) => {
      await tx
        .update(chatIdempotencyRecords)
        .set({
          status: params.status,
          ...(params.userMessageId ? { userMessageId: params.userMessageId } : {}),
          ...(params.assistantMessageId ? { assistantMessageId: params.assistantMessageId } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(chatIdempotencyRecords.workspaceId, workspaceId),
            eq(chatIdempotencyRecords.conversationId, params.conversationId),
            eq(chatIdempotencyRecords.clientRequestId, params.clientRequestId)
          )
        );
    }
  );
}

export function extractReusedUsage(
  tokenUsage: Record<string, unknown> | null
): {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  providerKey: ProviderKey | null;
} {
  if (!tokenUsage) {
    return { promptTokens: null, completionTokens: null, totalTokens: null, providerKey: null };
  }
  const numOrNull = (val: unknown) =>
    typeof val === "number" && Number.isFinite(val) ? val : null;
  return {
    promptTokens: numOrNull(tokenUsage.promptTokens),
    completionTokens: numOrNull(tokenUsage.completionTokens),
    totalTokens: numOrNull(tokenUsage.totalTokens),
    providerKey: typeof tokenUsage.providerKey === "string" ? (tokenUsage.providerKey as ProviderKey) : null,
  };
}
