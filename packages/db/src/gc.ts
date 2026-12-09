import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { and, asc, eq, isNotNull, lt, lte, or, sql } from "drizzle-orm";
import type { Pool } from "pg";
import { LocalDiskAttachmentStorage, type AttachmentStorage } from "@nexus/security";
import { createDbClient, createDbPool, type NexusDatabase } from "./client.js";
import { attachmentPurgeQueue, conversations, messageAttachments } from "./intelligence-schema.js";
import { auditEvents, workspaceMembers } from "./schema.js";

const GC_ADVISORY_LOCK_NS = 0x4e580004;
const GC_ADVISORY_LOCK_KEY = 1;

export interface GarbageCollectionOptions {
  batchSize?: number;
  maxBlobAttempts?: number;
  workspaceId?: string;
  now?: Date;
  signal?: AbortSignal;
}

export interface GarbageCollectionSummary {
  acquiredLock: boolean;
  expiredOrTerminatedPurged: number;
  queuedBlobsEnqueued: number;
  blobsDeleted: number;
  blobsFailed: number;
  aborted: boolean;
}

/**
 * Concurrency-safe, bounded garbage collector for:
 * 1) Expired temporary conversations (24h inactivity TTL) and End-Session terminated threads.
 * 2) Retryable attachment blob deletion from attachment_purge_queue.
 *
 * Uses a non-blocking PostgreSQL session advisory lock (`pg_try_advisory_lock`) so concurrent
 * API replicas and manual `pnpm db:gc` invocations never contend or double-purge.
 */
export async function runIntelligenceGarbageCollection(
  pool: Pool,
  db: NexusDatabase,
  attachmentStorage: AttachmentStorage,
  options: GarbageCollectionOptions = {}
): Promise<GarbageCollectionSummary> {
  const batchSize = Math.max(1, Math.min(200, options.batchSize ?? 50));
  const maxBlobAttempts = Math.max(1, Math.min(50, options.maxBlobAttempts ?? 10));
  const now = options.now ?? new Date();

  const client = await pool.connect();
  let lockHeld = false;

  try {
    const lockRes = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock($1::int4, $2::int4) AS acquired",
      [GC_ADVISORY_LOCK_NS, GC_ADVISORY_LOCK_KEY]
    );
    lockHeld = Boolean(lockRes.rows[0]?.acquired);
    if (!lockHeld) {
      return {
        acquiredLock: false,
        expiredOrTerminatedPurged: 0,
        queuedBlobsEnqueued: 0,
        blobsDeleted: 0,
        blobsFailed: 0,
        aborted: false,
      };
    }

    let expiredOrTerminatedPurged = 0;
    let queuedBlobsEnqueued = 0;

    // Step 1: Purge expired temporary conversations & logically terminated sessions per tenant scope (respects FORCE RLS)
    const scopes = await db
      .select({
        workspaceId: workspaceMembers.workspaceId,
        userId: workspaceMembers.userId,
      })
      .from(workspaceMembers)
      .where(
        options.workspaceId
          ? eq(workspaceMembers.workspaceId, options.workspaceId)
          : undefined
      );

    await db.transaction(async (tx) => {
      for (const scope of scopes) {
        if (options.signal?.aborted) break;
        if (expiredOrTerminatedPurged >= batchSize) break;

        const remaining = batchSize - expiredOrTerminatedPurged;
        await tx.execute(
          sql`SELECT
            set_config('app.current_workspace_id', ${scope.workspaceId}, true),
            set_config('app.current_user_id', ${scope.userId}, true)`
        );

        const due = await tx
          .select({ id: conversations.id })
          .from(conversations)
          .where(
            and(
              eq(conversations.workspaceId, scope.workspaceId),
              eq(conversations.createdByUserId, scope.userId),
              or(
                isNotNull(conversations.terminatedAt),
                and(
                  eq(conversations.isTemporary, true),
                  isNotNull(conversations.temporaryExpiresAt),
                  lte(conversations.temporaryExpiresAt, now)
                )
              )
            )
          )
          .limit(remaining);

        if (due.length === 0) continue;

        let count = 0;
        let enqueued = 0;

        for (const conv of due) {
          const atts = await tx
            .select({
              id: messageAttachments.id,
              storageKey: messageAttachments.storageKey,
            })
            .from(messageAttachments)
            .where(
              and(
                eq(messageAttachments.workspaceId, scope.workspaceId),
                eq(messageAttachments.conversationId, conv.id)
              )
            );

          for (const att of atts) {
            await tx.insert(attachmentPurgeQueue).values({
              workspaceId: scope.workspaceId,
              attachmentId: att.id,
              storageKey: att.storageKey,
              attempts: 0,
              nextAttemptAt: now,
            });
            enqueued += 1;
          }

          const deleted = await tx
            .delete(conversations)
            .where(
              and(
                eq(conversations.workspaceId, scope.workspaceId),
                eq(conversations.createdByUserId, scope.userId),
                eq(conversations.id, conv.id)
              )
            )
            .returning({ id: conversations.id });

          if (deleted.length > 0) count += 1;
        }

        if (count > 0) {
          await tx.insert(auditEvents).values({
            workspaceId: scope.workspaceId,
            userId: scope.userId,
            action: "gc.conversations_purged",
            resourceType: "conversation",
            resourceId: null,
            metadata: { purgedCount: count, blobsEnqueued: enqueued },
          });
        }

        expiredOrTerminatedPurged += count;
        queuedBlobsEnqueued += enqueued;
      }
    });

    if (options.signal?.aborted) {
      return {
        acquiredLock: true,
        expiredOrTerminatedPurged,
        queuedBlobsEnqueued,
        blobsDeleted: 0,
        blobsFailed: 0,
        aborted: true,
      };
    }

    // Step 2: Drain retryable blob purges from attachment_purge_queue outside open DB transactions
    let blobsDeleted = 0;
    let blobsFailed = 0;
    const queuedRows = await db
      .select()
      .from(attachmentPurgeQueue)
      .where(
        and(
          lte(attachmentPurgeQueue.nextAttemptAt, now),
          lt(attachmentPurgeQueue.attempts, maxBlobAttempts)
        )
      )
      .orderBy(asc(attachmentPurgeQueue.nextAttemptAt))
      .limit(batchSize);

    for (const item of queuedRows) {
      if (options.signal?.aborted) {
        return {
          acquiredLock: true,
          expiredOrTerminatedPurged,
          queuedBlobsEnqueued,
          blobsDeleted,
          blobsFailed,
          aborted: true,
        };
      }
      try {
        await attachmentStorage.delete(item.storageKey);
        await db.delete(attachmentPurgeQueue).where(eq(attachmentPurgeQueue.id, item.id));
        blobsDeleted += 1;
      } catch (err) {
        const nextAttempts = item.attempts + 1;
        const backoffSec = Math.min(3600, 30 * 2 ** Math.min(6, item.attempts));
        const nextAttemptAt = new Date(now.getTime() + backoffSec * 1000);
        const msg = err instanceof Error ? err.message.slice(0, 240) : "Blob deletion error";

        await db
          .update(attachmentPurgeQueue)
          .set({
            attempts: nextAttempts,
            nextAttemptAt,
            lastError: msg,
          })
          .where(eq(attachmentPurgeQueue.id, item.id));

        await db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT set_config('app.current_workspace_id', ${item.workspaceId}, true)`
          );
          await tx.insert(auditEvents).values({
            workspaceId: item.workspaceId,
            userId: null,
            action: "gc.blob_purge_failed",
            resourceType: "message_attachment",
            resourceId: item.attachmentId,
            metadata: { attempts: nextAttempts, error: msg },
          });
        }).catch(() => undefined);

        blobsFailed += 1;
      }
    }

    return {
      acquiredLock: true,
      expiredOrTerminatedPurged,
      queuedBlobsEnqueued,
      blobsDeleted,
      blobsFailed,
      aborted: false,
    };
  } finally {
    if (lockHeld) {
      await client
        .query("SELECT pg_advisory_unlock($1::int4, $2::int4)", [
          GC_ADVISORY_LOCK_NS,
          GC_ADVISORY_LOCK_KEY,
        ])
        .catch(() => undefined);
    }
    client.release();
  }
}

function loadEnvSilently(): Record<string, string | undefined> {
  const repoRoot = resolve(import.meta.dirname, "../../..");
  const envPath = resolve(repoRoot, ".env");
  const env: Record<string, string | undefined> = { ...process.env };
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (!(k in env)) env[k] = v;
    }
  }
  const rawStorage = env.NEXUS_STORAGE_DIR ?? "./data/attachments";
  env.NEXUS_STORAGE_DIR = isAbsolute(rawStorage) ? rawStorage : resolve(repoRoot, rawStorage);
  return env;
}

const isCli =
  process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);

if (isCli) {
  const env = loadEnvSilently();
  const dbUrl = env.DATABASE_URL;
  if (!dbUrl) {
    console.error("[nexus:gc] DATABASE_URL is required.");
    process.exit(1);
  }
  const pool = createDbPool(dbUrl, { role: "nexus_app", max: 4 });
  const db = createDbClient(pool);
  const storage = new LocalDiskAttachmentStorage(env.NEXUS_STORAGE_DIR!);

  runIntelligenceGarbageCollection(pool, db, storage)
    .then((summary) => {
      console.log("[nexus:gc] Sweep completed:", JSON.stringify(summary));
    })
    .catch((err) => {
      console.error("[nexus:gc] Sweep failed:", err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await pool.end();
    });
}
