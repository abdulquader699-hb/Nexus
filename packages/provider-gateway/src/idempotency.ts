import { createHash } from "node:crypto";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import {
  activeStreamSlots,
  chatIdempotencyRecords,
  conversations,
  messages,
  withWorkspaceScope,
  workspaceModels,
  type NexusDatabase,
} from "@nexus/db";
import type { AdapterMessage } from "@nexus/provider-adapters";
import type { ProviderKey, RouterMode, TaskCategory } from "@nexus/shared-types";
import { sleepWithAbort } from "./retry-cooldown.js";
import {
  DEFAULT_IDEMPOTENCY_POLICY,
  GatewayError,
  GatewayIdempotencyConflictError,
  GatewayIdempotencyFailedError,
  GatewayIdempotencyInProgressError,
  type GatewayInertToolCall,
  type IdempotencyPolicy,
} from "./types.js";

const NS_IDEMPOTENCY_LOCK = 0x4e580003; // NX_IDEMP

export function deriveIdempotencyLockKey(
  workspaceId: string,
  conversationId: string,
  clientRequestId: string
): [number, number] {
  const digest = createHash("sha256")
    .update(`nexus:idemp:${workspaceId}:${conversationId}:${clientRequestId}`, "utf8")
    .digest();
  return [NS_IDEMPOTENCY_LOCK, digest.readInt32BE(0)];
}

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

export interface StoredAssistantMessageSnapshot {
  id: string;
  content: string;
  modelUsed: string | null;
  providerUsed: string | null;
  routeReason: string | null;
  tokenUsage: Record<string, unknown> | null;
  parameters: Record<string, unknown> | null;
  latencyMs: number | null;
  resolvedWorkspaceModelId: string | null;
  resolvedCredentialId: string | null;
  inertToolCalls: GatewayInertToolCall[];
}

export type BeginIdempotencyResult =
  | {
      kind: "proceed";
      recordId: string;
      recoveredFrom?: "stale_in_progress" | "failed" | "interrupted" | "cancelled";
    }
  | {
      kind: "reused";
      recordId: string;
      status: "completed";
      assistantMessage: StoredAssistantMessageSnapshot | null;
    }
  | {
      kind: "in_progress";
      recordId: string;
      startedAt: Date;
    }
  | {
      kind: "previously_failed";
      recordId: string;
      previousStatus: "failed" | "interrupted" | "cancelled";
    };

export async function assertOwnedConversation(
  db: NexusDatabase,
  params: { workspaceId: string; userId: string; conversationId: string; now?: Date }
): Promise<void> {
  const now = params.now ?? new Date();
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
            eq(conversations.id, params.conversationId),
            isNull(conversations.terminatedAt),
            or(
              eq(conversations.isTemporary, false),
              isNull(conversations.temporaryExpiresAt),
              gt(conversations.temporaryExpiresAt, now)
            )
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
 * Atomic idempotency guard serialized by a deterministic per-key PostgreSQL advisory lock
 * inside private conversation RLS (`workspace_id` + `created_by_user_id`).
 *
 * Behaviour for identical `(workspaceId, conversationId, clientRequestId)`:
 * - Mismatched `payloadHash` -> `GatewayIdempotencyConflictError` (409 IDEMPOTENCY_CONFLICT).
 * - `completed` + identical payload -> `{ kind: "reused" }` (returns stored result, zero provider call).
 * - `in_progress` + identical payload:
 *   - If orphaned past `staleInProgressMs` AND no active non-expired `active_stream_slots` holds the conversation -> crash recovery reclaims `{ kind: "proceed" }`.
 *   - Otherwise returns `{ kind: "in_progress" }` (never conflated with 409 payload conflict).
 * - `failed | interrupted | cancelled` + identical payload:
 *   - By default returns `{ kind: "previously_failed" }` (prevents accidental duplicate execution).
 *   - If `allowFailedKeyRecovery: true`, atomically transitions back to `in_progress` and returns `{ kind: "proceed" }`.
 */
export async function beginIdempotentExecution(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    conversationId: string;
    clientRequestId: string;
    payloadHash: string;
    staleInProgressMs?: number;
    allowFailedKeyRecovery?: boolean;
    now?: Date;
  }
): Promise<BeginIdempotencyResult> {
  const now = params.now ?? new Date();
  const staleInProgressMs = params.staleInProgressMs ?? DEFAULT_IDEMPOTENCY_POLICY.staleInProgressMs;
  const allowFailedKeyRecovery =
    params.allowFailedKeyRecovery ?? DEFAULT_IDEMPOTENCY_POLICY.allowFailedKeyRecovery;
  const [lockNs, lockKey] = deriveIdempotencyLockKey(
    params.workspaceId,
    params.conversationId,
    params.clientRequestId
  );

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
            eq(conversations.id, params.conversationId),
            isNull(conversations.terminatedAt),
            or(
              eq(conversations.isTemporary, false),
              isNull(conversations.temporaryExpiresAt),
              gt(conversations.temporaryExpiresAt, now)
            )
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

      // Serialize state inspection + mutation for this exact idempotency key
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockNs}::int4, ${lockKey}::int4)`);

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
        const [inserted] = await tx
          .insert(chatIdempotencyRecords)
          .values({
            workspaceId,
            conversationId: params.conversationId,
            userId,
            clientRequestId: params.clientRequestId,
            payloadHash: params.payloadHash,
            status: "in_progress",
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: chatIdempotencyRecords.id });

        if (!inserted) {
          throw new Error("Failed to insert idempotency record.");
        }
        return { kind: "proceed", recordId: inserted.id };
      }

      if (existing.payloadHash !== params.payloadHash) {
        throw new GatewayIdempotencyConflictError(
          "Duplicate clientRequestId supplied with a different request payload."
        );
      }

      if (existing.status === "in_progress") {
        const ageMs = now.getTime() - existing.updatedAt.getTime();
        if (ageMs >= staleInProgressMs) {
          // Only block stale crash recovery if THIS record's own active stream slot is still live.
          // A sibling request's slot in the same conversation must not block reclaiming this key.
          let ownSlotStillLive = false;
          if (existing.streamSlotId) {
            const liveSlots = await tx
              .select({ id: activeStreamSlots.id })
              .from(activeStreamSlots)
              .where(
                and(
                  eq(activeStreamSlots.workspaceId, workspaceId),
                  eq(activeStreamSlots.id, existing.streamSlotId),
                  gt(activeStreamSlots.expiresAt, now)
                )
              )
              .limit(1);
            ownSlotStillLive = liveSlots.length > 0;
          }

          if (!ownSlotStillLive) {
            await tx
              .update(chatIdempotencyRecords)
              .set({ status: "in_progress", streamSlotId: null, updatedAt: now })
              .where(eq(chatIdempotencyRecords.id, existing.id));
            return {
              kind: "proceed",
              recordId: existing.id,
              recoveredFrom: "stale_in_progress",
            };
          }
        }

        return {
          kind: "in_progress",
          recordId: existing.id,
          startedAt: existing.updatedAt,
        };
      }

      if (
        existing.status === "failed" ||
        existing.status === "interrupted" ||
        existing.status === "cancelled"
      ) {
        const prevStatus = existing.status;
        if (allowFailedKeyRecovery && !existing.assistantMessageId) {
          await tx
            .update(chatIdempotencyRecords)
            .set({ status: "in_progress", streamSlotId: null, updatedAt: now })
            .where(eq(chatIdempotencyRecords.id, existing.id));
          return {
            kind: "proceed",
            recordId: existing.id,
            recoveredFrom: prevStatus,
          };
        }
        return {
          kind: "previously_failed",
          recordId: existing.id,
          previousStatus: prevStatus,
        };
      }

      let assistantMessage: StoredAssistantMessageSnapshot | null = null;
      if (existing.assistantMessageId) {
        const [msg] = await tx
          .select({
            id: messages.id,
            content: messages.content,
            modelUsed: messages.modelUsed,
            providerUsed: messages.providerUsed,
            routeReason: messages.routeReason,
            tokenUsage: messages.tokenUsage,
            parameters: messages.parameters,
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
          let resolvedWorkspaceModelId: string | null = null;
          let resolvedCredentialId: string | null = null;
          if (msg.providerUsed && msg.modelUsed) {
            const [wm] = await tx
              .select({ id: workspaceModels.id, credentialId: workspaceModels.credentialId })
              .from(workspaceModels)
              .where(
                and(
                  eq(workspaceModels.workspaceId, workspaceId),
                  eq(workspaceModels.providerKey, msg.providerUsed),
                  eq(workspaceModels.externalModelId, msg.modelUsed)
                )
              )
              .limit(1);
            if (wm) {
              resolvedWorkspaceModelId = wm.id;
              resolvedCredentialId = wm.credentialId;
            }
          }
          const rawParams = msg.parameters as Record<string, unknown> | null;
          const rawTools = Array.isArray(rawParams?.inertToolCalls)
            ? (rawParams.inertToolCalls as GatewayInertToolCall[])
            : [];
          assistantMessage = {
            ...msg,
            parameters: rawParams,
            resolvedWorkspaceModelId,
            resolvedCredentialId,
            inertToolCalls: rawTools,
          };
        }
      }

      return {
        kind: "reused",
        recordId: existing.id,
        status: "completed",
        assistantMessage,
      };
    }
  );
}

export async function attachStreamSlotToIdempotency(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    recordId: string;
    streamSlotId: string;
  }
): Promise<void> {
  await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId }) => {
      await tx
        .update(chatIdempotencyRecords)
        .set({ streamSlotId: params.streamSlotId, updatedAt: new Date() })
        .where(
          and(
            eq(chatIdempotencyRecords.workspaceId, workspaceId),
            eq(chatIdempotencyRecords.id, params.recordId)
          )
        );
    }
  );
}

/**
 * Acquires execution rights or safely coalesces/awaits a concurrent identical request
 * up to `waitForInProgressMs`. Throws distinct documented errors for in-progress vs previously-failed
 * vs 409 payload conflict without ever triggering a duplicate provider call.
 */
export async function resolveOrAwaitIdempotency(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    conversationId: string;
    clientRequestId: string;
    payloadHash: string;
    policy?: Partial<IdempotencyPolicy>;
    abortSignal?: AbortSignal;
    now?: () => Date;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  }
): Promise<
  | { kind: "proceed"; recordId: string; recoveredFrom?: string }
  | {
      kind: "reused";
      recordId: string;
      status: "completed";
      assistantMessage: StoredAssistantMessageSnapshot | null;
    }
> {
  const effective: IdempotencyPolicy = {
    ...DEFAULT_IDEMPOTENCY_POLICY,
    ...(params.policy ?? {}),
  };
  const nowFn = params.now ?? (() => new Date());
  const sleepFn = params.sleep ?? sleepWithAbort;
  const deadline = nowFn().getTime() + Math.max(0, effective.waitForInProgressMs);

  let result = await beginIdempotentExecution(db, {
    workspaceId: params.workspaceId,
    userId: params.userId,
    conversationId: params.conversationId,
    clientRequestId: params.clientRequestId,
    payloadHash: params.payloadHash,
    staleInProgressMs: effective.staleInProgressMs,
    allowFailedKeyRecovery: effective.allowFailedKeyRecovery,
    now: nowFn(),
  });

  while (result.kind === "in_progress") {
    const remaining = deadline - nowFn().getTime();
    if (remaining <= 0) {
      throw new GatewayIdempotencyInProgressError({
        recordId: result.recordId,
        clientRequestId: params.clientRequestId,
        message:
          "An identical request with this clientRequestId is currently processing; poll or retry once finalized.",
      });
    }
    const stepMs = Math.min(remaining, Math.max(5, effective.pollIntervalMs));
    await sleepFn(stepMs, params.abortSignal);
    result = await beginIdempotentExecution(db, {
      workspaceId: params.workspaceId,
      userId: params.userId,
      conversationId: params.conversationId,
      clientRequestId: params.clientRequestId,
      payloadHash: params.payloadHash,
      staleInProgressMs: effective.staleInProgressMs,
      allowFailedKeyRecovery: effective.allowFailedKeyRecovery,
      now: nowFn(),
    });
  }

  if (result.kind === "previously_failed") {
    throw new GatewayIdempotencyFailedError({
      recordId: result.recordId,
      clientRequestId: params.clientRequestId,
      previousStatus: result.previousStatus,
      message: `Previous execution for clientRequestId ended with '${result.previousStatus}'; issue a new clientRequestId or enable explicit failed-key recovery.`,
    });
  }

  return result;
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
          streamSlotId: null,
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
