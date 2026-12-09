import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
import { deleteUserAccount, purgeSingleWorkspace, reconcileDeletionTombstones } from "./lifecycle.js";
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

describe.skipIf(!dbUrl)("NEXUS Phase 2.5 P1 — Real PG 17 Backup, Staging Restore & Fail-Closed Anti-Resurrection", () => {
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

  it("enforces fail-closed production restore, backup/ledger HMAC integrity, dual-replacement detection, idempotent reconciliation, and explicit bootstrap", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-backup-test-"));
    const backupDir = path.join(tmpDir, "backups");
    const attDir = path.join(tmpDir, "att");
    const ledgerPath = path.join(tmpDir, "ledger", "tombstones.jsonl");
    const ledgerHmacSecret = "ledger-hmac-independent-secret-32b";
    const backupHmacSecretV1 = "backup-hmac-v1-independent-32b!";
    const backupHmacSecretV2 = "backup-hmac-v2-rotated-secret-32";

    const storage = new LocalDiskAttachmentStorage(attDir);
    const ledger = new FileDeletionLedger({
      filePath: ledgerPath,
      hmacSecret: ledgerHmacSecret,
      mode: "production",
    });

    try {
      // Explicit bootstrap initializes signed genesis record cleanly for production ledger
      const initBoot = await ledger.initializeEmpty();
      expect(initBoot.created).toBe(true);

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
            encryptedSecret: "enc:v1:k1:iv:tag:cipher",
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

      // 2. Capture REAL signed T0 custom-format backup with independent HMAC key v1 while U_anti & W_anti exist
      const backup = await createDatabaseBackup({
        databaseUrl: dbUrl!,
        mode: "production",
        backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        backupDir,
        activeKeyVersion: "1",
      });
      expect(backup.metadata.byteSize).toBeGreaterThan(1000);
      expect(backup.metadata.signatureVersion).toBe(1);
      expect(backup.metadata.signatureKeyId).toBe("v1");
      expect(backup.metadata.hmacSha256).toMatch(/^[0-9a-f]{64}$/);
      const metaContent = await fs.readFile(backup.metaPath, "utf8");
      expect(metaContent).not.toContain(backupHmacSecretV1);
      expect(metaContent).not.toContain(ledgerHmacSecret);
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
      expect(await adminDb.select().from(workspaces).where(eq(workspaces.id, wsAnti.id))).toHaveLength(0);
      expect(await adminDb.select().from(user).where(eq(user.id, antiUserId))).toHaveLength(0);

      // Save pristine backup & ledger bytes for fail-closed negative tests
      const origDumpBytes = await fs.readFile(backup.filePath);
      const origMetaBytes = await fs.readFile(backup.metaPath, "utf8");
      const origLedgerBytes = await fs.readFile(ledgerPath, "utf8");

      const assertLiveDbUntouched = async () => {
        expect(await adminDb.select().from(user).where(eq(user.id, keepUserId))).toHaveLength(1);
        expect(await adminDb.select().from(workspaces).where(eq(workspaces.id, wsKeep.id))).toHaveLength(1);
        expect(await adminDb.select().from(user).where(eq(user.id, antiUserId))).toHaveLength(0);
        expect(await adminDb.select().from(workspaces).where(eq(workspaces.id, wsAnti.id))).toHaveLength(0);
      };

      // TEST 2: Missing ledger -> restoration fails BEFORE DB exposure & leaves active DB untouched
      const missingLedger = new FileDeletionLedger({
        filePath: path.join(tmpDir, "missing", "absent.jsonl"),
        hmacSecret: ledgerHmacSecret,
        mode: "production",
      });
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: missingLedger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        })
      ).rejects.toMatchObject({ code: "LEDGER_MISSING" });
      await assertLiveDbUntouched();

      // TEST 3: Missing HMAC key (both ledger key AND backup key) -> production restoration fails
      const noKeyLedger = new FileDeletionLedger({
        filePath: ledgerPath,
        hmacSecret: null,
        mode: "production",
      });
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: noKeyLedger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        })
      ).rejects.toMatchObject({ code: "LEDGER_HMAC_KEY_REQUIRED" });

      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          mode: "production",
          backupHmacSecret: null,
        })
      ).rejects.toMatchObject({ code: "BACKUP_HMAC_KEY_REQUIRED" });
      await assertLiveDbUntouched();

      // TEST 4: Corrupted & zero-byte truncated ledger -> restoration fails
      await fs.writeFile(ledgerPath, `${origLedgerBytes}{"corrupt_truncated":true`, "utf8");
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        })
      ).rejects.toMatchObject({ code: "LEDGER_CORRUPT_JSON" });

      await fs.writeFile(ledgerPath, "", "utf8");
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        })
      ).rejects.toMatchObject({ code: "LEDGER_EMPTY_OR_TRUNCATED" });
      await fs.writeFile(ledgerPath, origLedgerBytes, "utf8");
      await assertLiveDbUntouched();

      // TEST 5: Tampered ledger HMAC & wrong HMAC key -> restoration fails
      const wrongKeyLedger = new FileDeletionLedger({
        filePath: ledgerPath,
        hmacSecret: "completely-different-ledger-key-32",
        mode: "production",
      });
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: wrongKeyLedger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        })
      ).rejects.toMatchObject({ code: "LEDGER_HMAC_INVALID" });

      const lines = origLedgerBytes.trimEnd().split("\n");
      const lastObj = JSON.parse(lines[lines.length - 1]!) as { hmac: string };
      lastObj.hmac = "0".repeat(64);
      lines[lines.length - 1] = JSON.stringify(lastObj);
      await fs.writeFile(ledgerPath, `${lines.join("\n")}\n`, "utf8");
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        })
      ).rejects.toMatchObject({ code: "LEDGER_HMAC_INVALID" });
      await fs.writeFile(ledgerPath, origLedgerBytes, "utf8");

      // TEST 6: Missing backup signature / missing .meta.json -> restoration fails
      await fs.rm(backup.metaPath);
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        })
      ).rejects.toMatchObject({ code: "BACKUP_METADATA_MISSING" });

      const unkeyedMeta = JSON.parse(origMetaBytes) as Record<string, unknown>;
      delete unkeyedMeta.hmacSha256;
      await fs.writeFile(backup.metaPath, JSON.stringify(unkeyedMeta, null, 2), "utf8");
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        })
      ).rejects.toMatchObject({ code: "BACKUP_SIGNATURE_MISSING" });

      // TEST 7: Attacker replaces BOTH dump AND recomputes matching unkeyed SHA-256 + byteSize in .meta.json
      const rogueDumpBytes = Buffer.concat([origDumpBytes, Buffer.from("-rogue-db-payload")]);
      const rogueSha = createHash("sha256").update(rogueDumpBytes).digest("hex");
      const rogueMeta = JSON.parse(origMetaBytes) as Record<string, unknown>;
      rogueMeta.sha256 = rogueSha;
      rogueMeta.byteSize = rogueDumpBytes.length;
      await fs.writeFile(backup.filePath, rogueDumpBytes);
      await fs.writeFile(backup.metaPath, JSON.stringify(rogueMeta, null, 2), "utf8");
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        })
      ).rejects.toMatchObject({ code: "BACKUP_SIGNATURE_INVALID" });

      // Restore authentic dump & metadata before live staging verification
      await fs.writeFile(backup.filePath, origDumpBytes);
      await fs.writeFile(backup.metaPath, origMetaBytes, "utf8");
      await assertLiveDbUntouched();

      // Reject overwriting live database without allowOverwriteLive
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
          targetDb: "nexus",
        })
      ).rejects.toMatchObject({ code: "LIVE_OVERWRITE_FORBIDDEN" });

      // Interrupted restore drops temporary staging DB cleanly
      const interruptDbName = `nexus_int_${randomUUID().slice(0, 6)}`;
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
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

      // TEST 1 & TEST 8 (+ rotated key ring verifying v1 signature): Valid restore & repeated idempotent reconcile
      const stagingDbName = `nexus_stg_${randomUUID().slice(0, 6)}`;
      let repeatReconcileResult: {
        verifiedLedgerEntries: number;
        workspacesRePurged: number;
        usersRePurged: number;
        blobsEnqueued: number;
      } | null = null;

      const summary = await restoreAndVerifyBackup({
        databaseUrl: dbUrl!,
        backupFilePath: backup.filePath,
        deletionLedger: ledger,
        mode: "production",
        backupHmacKeys: {
          activeKeyId: "v2",
          keys: { v1: backupHmacSecretV1, v2: backupHmacSecretV2 },
        },
        attachmentStorage: storage,
        targetDb: stagingDbName,
        onVerifiedBeforeCleanup: async ({ restoredPool }) => {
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

          const stgDb = createDbClient(restoredPool);
          repeatReconcileResult = await reconcileDeletionTombstones(stgDb, {
            deletionLedger: ledger,
            ledgerMode: "production",
          });
        },
      });

      expect(summary.isStagingDatabase).toBe(true);
      expect(summary.stagingDropped).toBe(true);
      expect(summary.reconciled.workspacesRePurged).toBeGreaterThanOrEqual(1);
      expect(summary.reconciled.usersRePurged).toBeGreaterThanOrEqual(1);
      expect(repeatReconcileResult).toEqual({
        verifiedLedgerEntries: 2,
        workspacesRePurged: 0,
        usersRePurged: 0,
        blobsEnqueued: 0,
      });
      expect(summary.verification.nexusAppRoleValid).toBe(true);
      expect(summary.verification.forceRlsTablesVerified).toBe(18);
      expect(summary.verification.readOnlyCatalogVerified).toBe(true);
      expect(summary.verification.migrationsCount).toBeGreaterThanOrEqual(10);
      expect(summary.verification.resurrectedUsersCount).toBe(0);
      expect(summary.verification.resurrectedWorkspacesCount).toBe(0);
      await expect(fs.stat(path.join(attDir, antiAttKey))).rejects.toThrow();

      // Retired v1 key removed -> verifying v1 backup fails closed
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: ledger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v2", keys: { v2: backupHmacSecretV2 } },
        })
      ).rejects.toMatchObject({ code: "BACKUP_SIGNATURE_KEY_UNKNOWN" });

      // TEST 10: Fresh development initialization works explicitly via bootstrap path without weakening production mode
      const devLedgerPath = path.join(tmpDir, "dev-fresh", "tombstones.jsonl");
      const devLedger = new FileDeletionLedger({
        filePath: devLedgerPath,
        hmacSecret: null,
        mode: "development",
      });
      const devInit = await devLedger.initializeEmpty();
      expect(devInit.created).toBe(true);
      expect(await devLedger.verifyAndReadAll()).toEqual([]);

      // Explicit development-only unsigned restore fails if forced under production mode
      await expect(
        restoreAndVerifyBackup({
          databaseUrl: dbUrl!,
          backupFilePath: backup.filePath,
          deletionLedger: devLedger,
          mode: "production",
          backupHmacKeys: { activeKeyId: "v1", keys: { v1: backupHmacSecretV1 } },
        })
      ).rejects.toMatchObject({ code: "LEDGER_HMAC_KEY_REQUIRED" });
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);

  it("enforces fail-closed CLI operational modes across ledger-init.mjs, backup.mjs, and restore.mjs", async () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-cli-backup-"));
    const dumpPath = path.join(tmpDir, "cli.dump");
    const ledgerPath = path.join(tmpDir, "cli-ledger.jsonl");
    const cliEnvBase = {
      ...process.env,
      NEXUS_DELETION_LEDGER_PATH: ledgerPath,
      NEXUS_DELETION_LEDGER_HMAC_KEY: "cli-ledger-hmac-independent-32b!",
      NEXUS_BACKUP_HMAC_KEY: "cli-backup-hmac-independent-32b!",
    };

    try {
      // Production rejects --dev-mode flags on ledger-init, backup, and restore
      expect(() =>
        execFileSync(process.execPath, [path.join(repoRoot, "infra/scripts/restore.mjs"), "--file", dumpPath, "--dev-mode"], {
          cwd: repoRoot,
          env: { ...cliEnvBase, NODE_ENV: "production" },
          stdio: "pipe",
        })
      ).toThrow();

      // Missing NEXUS_BACKUP_HMAC_KEY fails production CLI backup cleanly
      expect(() =>
        execFileSync(process.execPath, [path.join(repoRoot, "infra/scripts/backup.mjs"), "--out", dumpPath], {
          cwd: repoRoot,
          env: { ...cliEnvBase, NODE_ENV: "production", NEXUS_BACKUP_HMAC_KEY: "", NEXUS_BACKUP_HMAC_KEYS_JSON: "" },
          stdio: "pipe",
        })
      ).toThrow();

      // Valid production CLI ledger-init -> backup -> restore staging flow
      const initOut = execFileSync(process.execPath, [path.join(repoRoot, "infra/scripts/ledger-init.mjs")], {
        cwd: repoRoot,
        env: { ...cliEnvBase, NODE_ENV: "production" },
        encoding: "utf8",
      });
      expect(initOut).toContain('"hmacProtected":true');

      const backupOut = execFileSync(
        process.execPath,
        [path.join(repoRoot, "infra/scripts/backup.mjs"), "--out", dumpPath],
        { cwd: repoRoot, env: { ...cliEnvBase, NODE_ENV: "production" }, encoding: "utf8" }
      );
      expect(backupOut).toContain('"signed":true');

      const restoreOut = execFileSync(
        process.execPath,
        [path.join(repoRoot, "infra/scripts/restore.mjs"), "--file", dumpPath],
        { cwd: repoRoot, env: { ...cliEnvBase, NODE_ENV: "production" }, encoding: "utf8" }
      );
      expect(restoreOut).toContain('"mode":"production"');
      expect(restoreOut).toContain('"stagingDropped":true');

      // Missing ledger fails production CLI restore before DB exposure
      await fs.rm(ledgerPath);
      expect(() =>
        execFileSync(
          process.execPath,
          [path.join(repoRoot, "infra/scripts/restore.mjs"), "--file", dumpPath],
          { cwd: repoRoot, env: { ...cliEnvBase, NODE_ENV: "production" }, stdio: "pipe" }
        )
      ).toThrow();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 45_000);
});
