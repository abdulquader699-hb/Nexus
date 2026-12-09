import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path, { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileDeletionLedger, LocalDiskAttachmentStorage } from "@nexus/security";
import {
  createDatabaseBackup,
  replaceDatabaseNameInUrl,
  restoreAndVerifyBackup,
} from "./backup-restore.js";
import { createDbClient, createDbPool, type NexusDatabase } from "./client.js";
import { conversations, messageAttachments, providerCredentials } from "./intelligence-schema.js";
import { deleteUserAccount, purgeSingleWorkspace } from "./lifecycle.js";
import { runMigrations } from "./migrate.js";
import { user, workspaces } from "./schema.js";
import { createWorkspaceWithDefaults, withWorkspaceScope } from "./tenant.js";

function loadRootEnv(): void {
  const envPath = resolve(import.meta.dirname, "../../../.env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadRootEnv();
const dbUrl = process.env.DATABASE_URL;

describe.skipIf(!dbUrl)("NEXUS Phase 2.5 P1 — Real PG 17 Backup, Staging Restore & Anti-Resurrection", () => {
  let adminPool: ReturnType<typeof createDbPool>;
  let adminDb: NexusDatabase;
  let appPool: ReturnType<typeof createDbPool>;
  let appDb: NexusDatabase;

  beforeAll(async () => {
    await runMigrations(dbUrl!);
    adminPool = createDbPool(dbUrl!);
    adminDb = createDbClient(adminPool);
    appPool = createDbPool(dbUrl!, { role: "nexus_app" });
    appDb = createDbClient(appPool);
  });

  afterAll(async () => {
    await appPool.end();
    await adminPool.end();
  });

  it("creates custom backup, rejects tampered dump & unsafe overwrite, cleans interrupted staging DBs, and prevents resurrection of deleted users/workspaces on older backup restore", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-backup-test-"));
    const backupDir = path.join(tmpDir, "backups");
    const attDir = path.join(tmpDir, "att");
    const storage = new LocalDiskAttachmentStorage(attDir);
    const ledger = new FileDeletionLedger({
      filePath: path.join(tmpDir, "ledger", "tombstones.jsonl"),
      hmacSecret: "backup-restore-test-hmac-secret-32b",
    });

    try {
      // 1. Seed User U_anti + Workspace W_anti + User U_keep + Workspace W_keep BEFORE T0 backup
      const antiUserId = `u-anti-${randomUUID().slice(0, 8)}`;
      const keepUserId = `u-keep-${randomUUID().slice(0, 8)}`;
      await adminDb.insert(user).values([
        { id: antiUserId, name: "Anti Resurrect", email: `${antiUserId}@example.com`, emailVerified: true },
        { id: keepUserId, name: "Keep Survivor", email: `${keepUserId}@example.com`, emailVerified: true },
      ]);

      const wsAnti = await createWorkspaceWithDefaults(appDb, {
        name: "AntiResurrect Workspace",
        ownerUserId: antiUserId,
      });
      const wsKeep = await createWorkspaceWithDefaults(appDb, {
        name: "Keep Survivor Workspace",
        ownerUserId: keepUserId,
      });

      const antiAttKey = `${wsAnti.id}/${randomUUID()}.txt`;
      await storage.put({ storageKey: antiAttKey, bytes: Buffer.from("anti-secret"), mimeType: "text/plain" });

      await withWorkspaceScope(
        appDb,
        { workspaceId: wsAnti.id, userId: antiUserId, minimumRole: "owner" },
        async ({ tx }) => {
          await tx.insert(providerCredentials).values({
            workspaceId: wsAnti.id,
            createdByUserId: antiUserId,
            providerKey: "test_adapter",
            nickname: "Anti Key",
            sharingScope: "personal",
            encryptedSecret: "enc-anti",
            keyVersion: 1,
            keyFingerprint: "fp-anti",
          });
          const [c] = await tx
            .insert(conversations)
            .values({ workspaceId: wsAnti.id, createdByUserId: antiUserId, title: "Anti Chat" })
            .returning();
          await tx.insert(messageAttachments).values({
            workspaceId: wsAnti.id,
            conversationId: c!.id,
            uploadedByUserId: antiUserId,
            filename: "anti.txt",
            mimeType: "text/plain",
            byteSize: 11,
            sha256: "f".repeat(64),
            storageKey: antiAttKey,
          });
        }
      );

      // 2. Capture REAL T0 custom-format backup while U_anti and W_anti STILL exist in PostgreSQL
      const backup = await createDatabaseBackup({
        databaseUrl: dbUrl!,
        backupDir,
        activeKeyVersion: "1",
      });
      expect(backup.metadata.byteSize).toBeGreaterThan(1000);
      const metaContent = await fs.readFile(backup.metaPath, "utf8");
      if (process.env.NEXUS_MASTER_KEY) {
        expect(metaContent).not.toContain(process.env.NEXUS_MASTER_KEY);
      }
      if (process.env.BETTER_AUTH_SECRET) {
        expect(metaContent).not.toContain(process.env.BETTER_AUTH_SECRET);
      }

      // 3. Delete Workspace W_anti and User U_anti AFTER T0 -> records durable tombstones in external ledger
      await purgeSingleWorkspace(appDb, {
        workspaceId: wsAnti.id,
        deletionLedger: ledger,
      });
      await deleteUserAccount(appDb, {
        userId: antiUserId,
        deletionLedger: ledger,
      });

      // Verify both are gone from active DB
      expect(await adminDb.select().from(workspaces).where(eq(workspaces.id, wsAnti.id))).toHaveLength(0);
      expect(await adminDb.select().from(user).where(eq(user.id, antiUserId))).toHaveLength(0);

      // 4. Reject overwriting live database without explicit allowOverwriteLive
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          targetDb: "nexus",
        })
      ).rejects.toMatchObject({ code: "LIVE_OVERWRITE_FORBIDDEN" });

      // 5. Interrupted restore drops its temporary staging DB cleanly without leftovers
      const interruptDbName = `nexus_int_${randomUUID().slice(0, 6)}`;
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          targetDb: interruptDbName,
          simulateInterruptAfterRestore: true,
        })
      ).rejects.toMatchObject({ code: "RESTORE_INTERRUPTED" });

      const ctlPool = createDbPool(replaceDatabaseNameInUrl(dbUrl!, "postgres"), { max: 1 });
      try {
        const leftover = await ctlPool.query("SELECT datname FROM pg_database WHERE datname = $1", [
          interruptDbName,
        ]);
        expect(leftover.rowCount).toBe(0);
      } finally {
        await ctlPool.end();
      }

      // 6. Full staging restore from the OLDER T0 backup reconciles durable ledger BEFORE completion
      const stagingDbName = `nexus_stg_${randomUUID().slice(0, 6)}`;
      const summary = await restoreAndVerifyBackup({
        databaseUrl: dbUrl!,
        backupFilePath: backup.filePath,
        deletionLedger: ledger,
        attachmentStorage: storage,
        targetDb: stagingDbName,
        onVerifiedBeforeCleanup: async ({ restoredPool }) => {
          // Prove U_keep & W_keep survived restoration while U_anti & W_anti did NOT resurrect
          const uKeep = await restoredPool.query(`SELECT id FROM "user" WHERE id = $1`, [keepUserId]);
          const wKeep = await restoredPool.query(`SELECT id FROM "workspaces" WHERE id = $1::uuid`, [
            wsKeep.id,
          ]);
          const uAnti = await restoredPool.query(`SELECT id FROM "user" WHERE id = $1`, [antiUserId]);
          const wAnti = await restoredPool.query(`SELECT id FROM "workspaces" WHERE id = $1::uuid`, [
            wsAnti.id,
          ]);
          expect(uKeep.rowCount).toBe(1);
          expect(wKeep.rowCount).toBe(1);
          expect(uAnti.rowCount).toBe(0);
          expect(wAnti.rowCount).toBe(0);
        },
      });

      expect(summary.isStagingDatabase).toBe(true);
      expect(summary.stagingDropped).toBe(true);
      expect(summary.reconciled.workspacesRePurged).toBeGreaterThanOrEqual(1);
      expect(summary.reconciled.usersRePurged).toBeGreaterThanOrEqual(1);
      expect(summary.verification.nexusAppRoleValid).toBe(true);
      expect(summary.verification.forceRlsTablesVerified).toBe(16);
      expect(summary.verification.readOnlyCatalogVerified).toBe(true);
      expect(summary.verification.migrationsCount).toBeGreaterThanOrEqual(9);
      expect(summary.verification.resurrectedUsersCount).toBe(0);
      expect(summary.verification.resurrectedWorkspacesCount).toBe(0);
      await expect(fs.stat(path.join(attDir, antiAttKey))).rejects.toThrow();

      // 7. Tampered backup file fails SHA-256 verification before touching any DB
      await fs.appendFile(backup.filePath, Buffer.from("corrupt"));
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
        })
      ).rejects.toMatchObject({ code: "BACKUP_CHECKSUM_MISMATCH" });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 45_000);
});
