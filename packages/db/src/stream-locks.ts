import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { NexusDatabase } from "./client.js";
import { activeStreamSlots, workspaceAiLimits } from "./intelligence-schema.js";
import { withWorkspaceScope } from "./tenant.js";

const NS_WORKSPACE_LOCK = 0x4e580001; // NX_WS
const NS_USER_LOCK = 0x4e580002; // NX_USR

export class StreamConcurrencyLimitError extends Error {
  readonly statusCode = 429;
  readonly code = "STREAM_CONCURRENCY_LIMIT";

  constructor(message: string) {
    super(message);
    this.name = "StreamConcurrencyLimitError";
  }
}

/**
 * Derives deterministic signed int32 advisory-lock pairs for pg_advisory_xact_lock(int4, int4).
 */
export function deriveAdvisoryLockKeys(workspaceId: string, userId: string): {
  workspaceLock: [number, number];
  userLock: [number, number];
} {
  const wsHash = createHash("sha256").update(`nexus:stream:ws:${workspaceId}`, "utf8").digest();
  const usrHash = createHash("sha256")
    .update(`nexus:stream:usr:${workspaceId}:${userId}`, "utf8")
    .digest();
  return {
    workspaceLock: [NS_WORKSPACE_LOCK, wsHash.readInt32BE(0)],
    userLock: [NS_USER_LOCK, usrHash.readInt32BE(0)],
  };
}

export async function reserveStreamSlot(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    conversationId: string;
    leaseTtlSeconds?: number;
  }
): Promise<{ slotId: string; expiresAt: Date }> {
  const leaseTtl = Math.max(10, Math.min(300, params.leaseTtlSeconds ?? 60));
  const { workspaceLock, userLock } = deriveAdvisoryLockKeys(params.workspaceId, params.userId);

  return withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, userId }) => {
      // Strict lock order: workspace lock first, user lock second
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${workspaceLock[0]}::int4, ${workspaceLock[1]}::int4)`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${userLock[0]}::int4, ${userLock[1]}::int4)`);

      // Prune expired slots first (crash recovery)
      await tx.execute(
        sql`DELETE FROM active_stream_slots WHERE workspace_id = ${workspaceId}::uuid AND expires_at <= now()`
      );

      const [limits] = await tx
        .select()
        .from(workspaceAiLimits)
        .where(eq(workspaceAiLimits.workspaceId, workspaceId))
        .limit(1);

      const maxWs = limits?.maxConcurrentStreamsPerWorkspace ?? 5;
      const maxUsr = limits?.maxConcurrentStreamsPerUser ?? 2;

      const wsCountRes = await tx.execute(
        sql`SELECT count(*)::int AS cnt FROM active_stream_slots WHERE workspace_id = ${workspaceId}::uuid`
      );
      const wsCount = Number((wsCountRes.rows[0] as { cnt?: number } | undefined)?.cnt ?? 0);
      if (wsCount >= maxWs) {
        throw new StreamConcurrencyLimitError(
          `Workspace concurrent stream limit reached (${wsCount}/${maxWs}).`
        );
      }

      const usrCountRes = await tx.execute(
        sql`SELECT count(*)::int AS cnt FROM active_stream_slots WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}`
      );
      const usrCount = Number((usrCountRes.rows[0] as { cnt?: number } | undefined)?.cnt ?? 0);
      if (usrCount >= maxUsr) {
        throw new StreamConcurrencyLimitError(
          `User concurrent stream limit reached (${usrCount}/${maxUsr}).`
        );
      }

      const [inserted] = await tx
        .insert(activeStreamSlots)
        .values({
          workspaceId,
          userId,
          conversationId: params.conversationId,
          expiresAt: sql`now() + make_interval(secs => ${leaseTtl})`,
        })
        .returning({ id: activeStreamSlots.id, expiresAt: activeStreamSlots.expiresAt });

      if (!inserted) {
        throw new Error("Failed to reserve active stream slot.");
      }

      return { slotId: inserted.id, expiresAt: inserted.expiresAt };
    }
  );
}

export async function assertStreamSlotCapacity(
  db: NexusDatabase,
  params: { workspaceId: string; userId: string }
): Promise<void> {
  const { workspaceLock, userLock } = deriveAdvisoryLockKeys(params.workspaceId, params.userId);
  await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, userId }) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${workspaceLock[0]}::int4, ${workspaceLock[1]}::int4)`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${userLock[0]}::int4, ${userLock[1]}::int4)`);

      await tx.execute(
        sql`DELETE FROM active_stream_slots WHERE workspace_id = ${workspaceId}::uuid AND expires_at <= now()`
      );

      const [limits] = await tx
        .select()
        .from(workspaceAiLimits)
        .where(eq(workspaceAiLimits.workspaceId, workspaceId))
        .limit(1);

      const maxWs = limits?.maxConcurrentStreamsPerWorkspace ?? 5;
      const maxUsr = limits?.maxConcurrentStreamsPerUser ?? 2;

      const wsCountRes = await tx.execute(
        sql`SELECT count(*)::int AS cnt FROM active_stream_slots WHERE workspace_id = ${workspaceId}::uuid`
      );
      const wsCount = Number((wsCountRes.rows[0] as { cnt?: number } | undefined)?.cnt ?? 0);
      if (wsCount >= maxWs) {
        throw new StreamConcurrencyLimitError(
          `Workspace concurrent stream limit reached (${wsCount}/${maxWs}).`
        );
      }

      const usrCountRes = await tx.execute(
        sql`SELECT count(*)::int AS cnt FROM active_stream_slots WHERE workspace_id = ${workspaceId}::uuid AND user_id = ${userId}`
      );
      const usrCount = Number((usrCountRes.rows[0] as { cnt?: number } | undefined)?.cnt ?? 0);
      if (usrCount >= maxUsr) {
        throw new StreamConcurrencyLimitError(
          `User concurrent stream limit reached (${usrCount}/${maxUsr}).`
        );
      }
    }
  );
}

export async function renewStreamSlot(
  db: NexusDatabase,
  params: { workspaceId: string; userId: string; slotId: string; leaseTtlSeconds?: number }
): Promise<boolean> {
  const leaseTtl = Math.max(10, Math.min(300, params.leaseTtlSeconds ?? 60));
  return withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, userId }) => {
      const updated = await tx
        .update(activeStreamSlots)
        .set({ expiresAt: sql`now() + make_interval(secs => ${leaseTtl})` })
        .where(
          and(
            eq(activeStreamSlots.id, params.slotId),
            eq(activeStreamSlots.workspaceId, workspaceId),
            eq(activeStreamSlots.userId, userId)
          )
        )
        .returning({ id: activeStreamSlots.id });
      return updated.length > 0;
    }
  );
}

export async function releaseStreamSlot(
  db: NexusDatabase,
  params: { workspaceId: string; userId: string; slotId: string }
): Promise<void> {
  await withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx, workspaceId, userId }) => {
      await tx
        .delete(activeStreamSlots)
        .where(
          and(
            eq(activeStreamSlots.id, params.slotId),
            eq(activeStreamSlots.workspaceId, workspaceId),
            eq(activeStreamSlots.userId, userId)
          )
        );
    }
  );
}
