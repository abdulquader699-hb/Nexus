import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Pool } from "pg";
import {
  FileDeletionLedger,
  LocalDiskAttachmentStorage,
  type AttachmentStorage,
  type DeletionLedgerMode,
} from "@nexus/security";
import { createDbClient, createDbPool, type NexusDatabase } from "./client.js";
import {
  attachmentPurgeQueue,
  chatIdempotencyRecords,
  conversations,
  messageAttachments,
  providerCooldowns,
} from "./intelligence-schema.js";
import { purgeExpiredWorkspaces } from "./lifecycle.js";
import { auditEvents, verification, workspaceMembers, workspaces } from "./schema.js";

const GC_ADVISORY_LOCK_NS = 0x4e580004;
const GC_ADVISORY_LOCK_KEY = 1;
const ORPHAN_ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TERMINAL_IDEMPOTENCY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface GarbageCollectionOptions {
  batchSize?: number;
  maxBlobAttempts?: number;
  workspaceId?: string;
  deletionLedger?: FileDeletionLedger | null;
  ledgerMode?: DeletionLedgerMode;
  now?: Date;
  signal?: AbortSignal;
}

export interface GarbageCollectionSummary {
  acquiredLock: boolean;
  expiredOrTerminatedPurged: number;
  workspacesPurged: number;
  orphanAttachmentsPurged: number;
  expiredIdempotencyPurged: number;
  expiredVerificationPurged: number;
  expiredCooldownsPurged: number;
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
        workspacesPurged: 0,
        orphanAttachmentsPurged: 0,
        expiredIdempotencyPurged: 0,
        expiredVerificationPurged: 0,
        expiredCooldownsPurged: 0,
        queuedBlobsEnqueued: 0,
        blobsDeleted: 0,
        blobsFailed: 0,
        aborted: false,
      };
    }

    let expiredOrTerminatedPurged = 0;
    let workspacesPurged = 0;
    let orphanAttachmentsPurged = 0;
    let expiredIdempotencyPurged = 0;
    let expiredVerificationPurged = 0;
    let expiredCooldownsPurged = 0;
    let queuedBlobsEnqueued = 0;
    const orphanCutoff = new Date(now.getTime() - ORPHAN_ATTACHMENT_MAX_AGE_MS);
    const idempCutoff = new Date(now.getTime() - TERMINAL_IDEMPOTENCY_RETENTION_MS);

    // Step 1a–1d: Single-roundtrip per-tenant sweep inside PostgreSQL (runs strictly under active role + FORCE RLS)
    if (!options.signal?.aborted) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`
          CREATE TEMP TABLE _nexus_gc_work (
            now_ts timestamptz NOT NULL,
            orphan_cutoff timestamptz NOT NULL,
            idemp_cutoff timestamptz NOT NULL,
            batch_limit int NOT NULL,
            target_ws uuid,
            convs_purged int NOT NULL DEFAULT 0,
            orphans_purged int NOT NULL DEFAULT 0,
            idemp_purged int NOT NULL DEFAULT 0,
            cooldowns_purged int NOT NULL DEFAULT 0,
            blobs_enqueued int NOT NULL DEFAULT 0
          ) ON COMMIT DROP
        `);

        await tx.execute(sql`
          INSERT INTO _nexus_gc_work (now_ts, orphan_cutoff, idemp_cutoff, batch_limit, target_ws)
          VALUES (${now}, ${orphanCutoff}, ${idempCutoff}, ${batchSize}, ${options.workspaceId ?? null}::uuid)
        `);

        await tx.execute(sql.raw(`
          DO $$
          DECLARE
            v_cfg record;
            v_scope record;
            v_conv record;
            v_att record;
            v_seen_ws uuid[] := ARRAY[]::uuid[];
            v_convs_total int := 0;
            v_orphans_total int := 0;
            v_idemp_total int := 0;
            v_cd_total int := 0;
            v_blobs_total int := 0;
            v_ws_conv_count int;
            v_ws_blob_count int;
            v_row_count int;
          BEGIN
            SELECT * INTO v_cfg FROM _nexus_gc_work LIMIT 1;

            FOR v_scope IN
              SELECT DISTINCT workspace_id, user_id
              FROM workspace_members
              WHERE v_cfg.target_ws IS NULL OR workspace_id = v_cfg.target_ws
            LOOP
              PERFORM
                set_config('app.current_workspace_id', v_scope.workspace_id::text, true),
                set_config('app.current_user_id', v_scope.user_id::text, true);

              -- 1a. Expired temporary chats (24h TTL) & terminated sessions
              IF v_convs_total < v_cfg.batch_limit THEN
                v_ws_conv_count := 0;
                v_ws_blob_count := 0;

                FOR v_conv IN
                  SELECT id
                  FROM conversations
                  WHERE workspace_id = v_scope.workspace_id
                    AND created_by_user_id = v_scope.user_id
                    AND (
                      terminated_at IS NOT NULL
                      OR (
                        is_temporary = true
                        AND temporary_expires_at IS NOT NULL
                        AND temporary_expires_at <= v_cfg.now_ts
                      )
                    )
                  LIMIT (v_cfg.batch_limit - v_convs_total)
                LOOP
                  FOR v_att IN
                    SELECT id, storage_key
                    FROM message_attachments
                    WHERE workspace_id = v_scope.workspace_id
                      AND conversation_id = v_conv.id
                  LOOP
                    INSERT INTO attachment_purge_queue (
                      workspace_id, attachment_id, storage_key, reason, attempts, next_attempt_at
                    ) VALUES (
                      v_scope.workspace_id, v_att.id, v_att.storage_key, 'conversation_purge', 0, v_cfg.now_ts
                    );
                    v_ws_blob_count := v_ws_blob_count + 1;
                    v_blobs_total := v_blobs_total + 1;
                  END LOOP;

                  DELETE FROM conversations
                  WHERE workspace_id = v_scope.workspace_id
                    AND created_by_user_id = v_scope.user_id
                    AND id = v_conv.id;
                  GET DIAGNOSTICS v_row_count = ROW_COUNT;
                  IF v_row_count > 0 THEN
                    v_ws_conv_count := v_ws_conv_count + 1;
                    v_convs_total := v_convs_total + 1;
                  END IF;
                END LOOP;

                IF v_ws_conv_count > 0 THEN
                  INSERT INTO audit_events (workspace_id, user_id, action, resource_type, resource_id, metadata)
                  VALUES (
                    v_scope.workspace_id,
                    v_scope.user_id,
                    'gc.conversations_purged',
                    'conversation',
                    NULL,
                    jsonb_build_object('purgedCount', v_ws_conv_count, 'blobsEnqueued', v_ws_blob_count)
                  );
                END IF;
              END IF;

              -- 1b. Orphaned unlinked attachments (> 24h old)
              IF v_orphans_total < v_cfg.batch_limit THEN
                FOR v_att IN
                  SELECT id, storage_key
                  FROM message_attachments
                  WHERE workspace_id = v_scope.workspace_id
                    AND message_id IS NULL
                    AND created_at <= v_cfg.orphan_cutoff
                  LIMIT (v_cfg.batch_limit - v_orphans_total)
                LOOP
                  INSERT INTO attachment_purge_queue (
                    workspace_id, attachment_id, storage_key, reason, attempts, next_attempt_at
                  ) VALUES (
                    v_scope.workspace_id, v_att.id, v_att.storage_key, 'orphan_attachment', 0, v_cfg.now_ts
                  );
                  DELETE FROM message_attachments
                  WHERE workspace_id = v_scope.workspace_id AND id = v_att.id;
                  v_orphans_total := v_orphans_total + 1;
                  v_blobs_total := v_blobs_total + 1;
                END LOOP;
              END IF;

              -- 1c. Per-user 7d terminal idempotency cleanup (chat_idemp_private_isolation RLS requires matching user_id)
              DELETE FROM chat_idempotency_records
              WHERE workspace_id = v_scope.workspace_id
                AND user_id = v_scope.user_id
                AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
                AND updated_at <= v_cfg.idemp_cutoff;
              GET DIAGNOSTICS v_row_count = ROW_COUNT;
              v_idemp_total := v_idemp_total + v_row_count;

              -- 1d. Per-workspace expired cooldown cleanup (audit_events never pruned)
              IF NOT (v_scope.workspace_id = ANY(v_seen_ws)) THEN
                v_seen_ws := array_append(v_seen_ws, v_scope.workspace_id);

                DELETE FROM provider_cooldowns
                WHERE workspace_id = v_scope.workspace_id
                  AND cooldown_until <= v_cfg.now_ts;
                GET DIAGNOSTICS v_row_count = ROW_COUNT;
                v_cd_total := v_cd_total + v_row_count;
              END IF;
            END LOOP;

            UPDATE _nexus_gc_work SET
              convs_purged = v_convs_total,
              orphans_purged = v_orphans_total,
              idemp_purged = v_idemp_total,
              cooldowns_purged = v_cd_total,
              blobs_enqueued = v_blobs_total;
          END $$;
        `));

        const statsRes = await tx.execute(sql`
          SELECT convs_purged, orphans_purged, idemp_purged, cooldowns_purged, blobs_enqueued
          FROM _nexus_gc_work
          LIMIT 1
        `);
        const row = statsRes.rows[0] as
          | {
              convs_purged: number;
              orphans_purged: number;
              idemp_purged: number;
              cooldowns_purged: number;
              blobs_enqueued: number;
            }
          | undefined;
        if (row) {
          expiredOrTerminatedPurged = Number(row.convs_purged ?? 0);
          orphanAttachmentsPurged = Number(row.orphans_purged ?? 0);
          expiredIdempotencyPurged = Number(row.idemp_purged ?? 0);
          expiredCooldownsPurged = Number(row.cooldowns_purged ?? 0);
          queuedBlobsEnqueued = Number(row.blobs_enqueued ?? 0);
        }

        if (!options.workspaceId) {
          const deletedVerif = await tx
            .delete(verification)
            .where(lte(verification.expiresAt, now))
            .returning({ id: verification.id });
          expiredVerificationPurged += deletedVerif.length;
        }
      });
    }

    void and;
    void isNotNull;
    void isNull;
    void or;
    void inArray;
    void conversations;
    void messageAttachments;
    void chatIdempotencyRecords;
    void providerCooldowns;
    void auditEvents;
    void workspaceMembers;
    void workspaces;

    if (options.signal?.aborted) {
      return {
        acquiredLock: true,
        expiredOrTerminatedPurged,
        workspacesPurged,
        orphanAttachmentsPurged,
        expiredIdempotencyPurged,
        expiredVerificationPurged,
        expiredCooldownsPurged,
        queuedBlobsEnqueued,
        blobsDeleted: 0,
        blobsFailed: 0,
        aborted: true,
      };
    }

    // Step 1e: Purge workspaces whose 14-day deletion grace period has expired (D-025 + durable tombstone)
    const wsPurge = await purgeExpiredWorkspaces(db, {
      deletionLedger: options.deletionLedger,
      workspaceId: options.workspaceId,
      batchSize,
      now,
    });
    workspacesPurged = wsPurge.workspacesPurged;
    queuedBlobsEnqueued += wsPurge.blobsEnqueued;
    void workspaces;

    // Step 2: Drain retryable blob purges from attachment_purge_queue outside open DB transactions
    const drain = await drainAttachmentPurgeQueue(db, attachmentStorage, {
      workspaceId: options.workspaceId,
      batchSize,
      maxBlobAttempts,
      now,
      signal: options.signal,
    });
    if (drain.aborted) {
      return {
        acquiredLock: true,
        expiredOrTerminatedPurged,
        workspacesPurged,
        orphanAttachmentsPurged,
        expiredIdempotencyPurged,
        expiredVerificationPurged,
        expiredCooldownsPurged,
        queuedBlobsEnqueued,
        blobsDeleted: drain.blobsDeleted,
        blobsFailed: drain.blobsFailed,
        aborted: true,
      };
    }

    return {
      acquiredLock: true,
      expiredOrTerminatedPurged,
      workspacesPurged,
      orphanAttachmentsPurged,
      expiredIdempotencyPurged,
      expiredVerificationPurged,
      expiredCooldownsPurged,
      queuedBlobsEnqueued,
      blobsDeleted: drain.blobsDeleted,
      blobsFailed: drain.blobsFailed,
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

export async function drainAttachmentPurgeQueue(
  db: NexusDatabase,
  attachmentStorage: AttachmentStorage,
  options: {
    workspaceId?: string;
    batchSize?: number;
    maxBlobAttempts?: number;
    now?: Date;
    signal?: AbortSignal;
  } = {}
): Promise<{ blobsDeleted: number; blobsFailed: number; aborted: boolean }> {
  const batchSize = Math.max(1, Math.min(200, options.batchSize ?? 50));
  const maxBlobAttempts = Math.max(1, Math.min(50, options.maxBlobAttempts ?? 10));
  const now = options.now ?? new Date();

  let blobsDeleted = 0;
  let blobsFailed = 0;
  const queuedRows = await db
    .select()
    .from(attachmentPurgeQueue)
    .where(
      and(
        options.workspaceId
          ? eq(attachmentPurgeQueue.workspaceId, options.workspaceId)
          : undefined,
        lte(attachmentPurgeQueue.nextAttemptAt, now),
        lt(attachmentPurgeQueue.attempts, maxBlobAttempts)
      )
    )
    .orderBy(asc(attachmentPurgeQueue.nextAttemptAt))
    .limit(batchSize);

  for (const item of queuedRows) {
    if (options.signal?.aborted) {
      return { blobsDeleted, blobsFailed, aborted: true };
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

      await db
        .transaction(async (tx) => {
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
        })
        .catch(() => undefined);

      blobsFailed += 1;
    }
  }

  return { blobsDeleted, blobsFailed, aborted: false };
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
  const rawLedger = env.NEXUS_DELETION_LEDGER_PATH ?? "./data/deletion-ledger/tombstones.jsonl";
  env.NEXUS_DELETION_LEDGER_PATH = isAbsolute(rawLedger) ? rawLedger : resolve(repoRoot, rawLedger);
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
  const gcLedgerMode: DeletionLedgerMode =
    env.NODE_ENV === "production" ? "production" : "development";
  const ledgerHmac =
    env.NEXUS_DELETION_LEDGER_HMAC_KEY ||
    (gcLedgerMode === "development" ? (env.NEXUS_MASTER_KEY ?? env.BETTER_AUTH_SECRET) : undefined) ||
    null;
  const ledger = new FileDeletionLedger({
    filePath: env.NEXUS_DELETION_LEDGER_PATH!,
    hmacSecret: ledgerHmac,
    mode: gcLedgerMode,
  });

  runIntelligenceGarbageCollection(pool, db, storage, {
    deletionLedger: ledger,
    ledgerMode: gcLedgerMode,
  })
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
