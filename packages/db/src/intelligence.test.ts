import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path, { resolve } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CredentialCipher,
  FileDeletionLedger,
  LocalDiskAttachmentStorage,
} from "@nexus/security";
import { companionDevices, humanApprovalRequests } from "./companion-schema.js";
import { replaceDatabaseNameInUrl } from "./backup-restore.js";
import { createDbClient, createDbPool, type NexusDatabase } from "./client.js";
import { runIntelligenceGarbageCollection } from "./gc.js";
import {
  activeStreamSlots,
  attachmentPurgeQueue,
  chatIdempotencyRecords,
  conversations,
  globalModelCatalog,
  messageAttachments,
  messages,
  modelRoutes,
  providerCooldowns,
  providerCredentials,
  usageEvents,
  workspaceAiLimits,
  workspaceModels,
} from "./intelligence-schema.js";
import {
  cancelWorkspaceDeletion,
  deleteUserAccount,
  removeWorkspaceMember,
  requestWorkspaceDeletion,
  transferWorkspaceOwnership,
} from "./lifecycle.js";
import { runMigrations } from "./migrate.js";
import { rotateApprovalReplayMasterKeys, rotateCredentialMasterKeys } from "./rotate-keys.js";
import {
  auditEvents,
  deletionTombstones,
  projects,
  securityAuditEvents,
  user,
  verification,
  workspaceInvitations,
  workspaceMembers,
  workspacePlatformPolicies,
  workspaces,
} from "./schema.js";
import { seedGlobalModelCatalog } from "./seed-models.js";
import {
  deriveAdvisoryLockKeys,
  releaseStreamSlot,
  renewStreamSlot,
  reserveStreamSlot,
  StreamConcurrencyLimitError,
} from "./stream-locks.js";
import { createWorkspaceWithDefaults, withWorkspaceScope } from "./tenant.js";

function loadRootEnv(): void {
  const envPath = resolve(import.meta.dirname, "../../../.env");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = trimmed.slice(0, eqIdx).trim();
    const v = trimmed.slice(eqIdx + 1).trim();
    if (!(k in process.env)) process.env[k] = v;
  }
}

loadRootEnv();
const dbUrl = process.env.DATABASE_URL;

function extractPgCauseMessage(err: unknown): string {
  if (!err || typeof err !== "object") return String(err);
  const rec = err as { message?: string; cause?: { message?: string; code?: string } };
  return `${rec.cause?.code ?? ""} ${rec.cause?.message ?? ""} ${rec.message ?? ""}`;
}

describe.skipIf(!dbUrl)("Phase 2 Stage 1 PostgreSQL 17 Schema, FKs, RLS, Rotation & Concurrency", () => {
  const adminPool = createDbPool(dbUrl!);
  const adminDb: NexusDatabase = createDbClient(adminPool);
  const appPool = createDbPool(dbUrl!, { role: "nexus_app", max: 10 });
  const appDb: NexusDatabase = createDbClient(appPool);

  beforeAll(async () => {
    await runMigrations(dbUrl!);
  });

  afterAll(async () => {
    await appPool.end();
    await adminPool.end();
  });

  it("seeds global_model_catalog as admin and enforces read-only for nexus_app", async () => {
    const seeded = await seedGlobalModelCatalog(adminDb);
    expect(seeded).toBeGreaterThanOrEqual(3);

    const rows = await appDb.select().from(globalModelCatalog);
    expect(rows.length).toBeGreaterThanOrEqual(3);

    let insertErr: unknown;
    try {
      await appDb.insert(globalModelCatalog).values({
        providerKey: "nvidia",
        externalModelId: "unauthorized-write",
        displayName: "Should fail",
        inferenceHosting: "cloud_third_party",
      });
    } catch (e) {
      insertErr = e;
    }
    expect(extractPgCauseMessage(insertErr)).toMatch(/42501|permission denied/i);

    let updateErr: unknown;
    try {
      await appDb
        .update(globalModelCatalog)
        .set({ displayName: "Tampered" })
        .where(eq(globalModelCatalog.providerKey, "nvidia"));
    } catch (e) {
      updateErr = e;
    }
    expect(extractPgCauseMessage(updateErr)).toMatch(/42501|permission denied/i);

    let deleteErr: unknown;
    try {
      await appDb.delete(globalModelCatalog).where(eq(globalModelCatalog.providerKey, "nvidia"));
    } catch (e) {
      deleteErr = e;
    }
    expect(extractPgCauseMessage(deleteErr)).toMatch(/42501|permission denied/i);
  });

  it("enforces column-specific ON DELETE SET NULL, 3-col self-FK, deferred leaf FK & private conversation RLS", async () => {
    const suffix = randomBytes(4).toString("hex");
    const userA = `stage1-a-${suffix}`;
    const userB = `stage1-b-${suffix}`;

    await adminDb.insert(user).values([
      { id: userA, name: "Stage1 User A", email: `${userA}@nexus.local`, emailVerified: false },
      { id: userB, name: "Stage1 User B", email: `${userB}@nexus.local`, emailVerified: false },
    ]);

    const ws = await createWorkspaceWithDefaults(appDb, {
      name: `Stage1 WS ${suffix}`,
      ownerUserId: userA,
    });
    // Add User B as ADMIN in the SAME workspace to test private conversation isolation
    await adminDb.insert(workspaceMembers).values({
      workspaceId: ws.id,
      userId: userB,
      role: "admin",
    });

    const credId = randomUUID();
    const cipher = new CredentialCipher({ activeKeyVersion: 1, keys: { 1: randomBytes(32) } });
    const enc = cipher.encrypt("nvapi-stage1-secret-9999", {
      workspaceId: ws.id,
      credentialId: credId,
      providerKey: "nvidia",
    });

    const fixture = await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: userA, minimumRole: "owner" },
      async ({ tx }) => {
        const [proj] = await tx
          .insert(projects)
          .values({
            workspaceId: ws.id,
            name: "Stage1 Project",
            slug: `stage1-proj-${suffix}`,
            createdByUserId: userA,
          })
          .returning();

        await tx.insert(providerCredentials).values({
          id: credId,
          workspaceId: ws.id,
          createdByUserId: userA,
          providerKey: "nvidia",
          nickname: "NVIDIA Eval",
          encryptedSecret: enc.encryptedSecret,
          encryptionVersion: enc.encryptionVersion,
          keyVersion: enc.keyVersion,
          keyFingerprint: enc.keyFingerprint,
          billingClassification: "free_trial",
          dataRetentionPolicy: "may_retain_for_improvement",
        });

        const [model] = await tx
          .insert(workspaceModels)
          .values({
            workspaceId: ws.id,
            credentialId: credId,
            providerKey: "nvidia",
            externalModelId: "nvidia/test-model",
            displayName: "NVIDIA Test Model",
          })
          .returning();

        const [route] = await tx
          .insert(modelRoutes)
          .values({
            workspaceId: ws.id,
            taskCategory: "general",
            routerMode: "auto",
            preferredModelId: model!.id,
          })
          .returning();

        const [conv] = await tx
          .insert(conversations)
          .values({
            workspaceId: ws.id,
            projectId: proj!.id,
            createdByUserId: userA,
            title: "Private Branch Test",
            selectedModelId: model!.id,
          })
          .returning();

        const [msg1] = await tx
          .insert(messages)
          .values({
            workspaceId: ws.id,
            conversationId: conv!.id,
            role: "user",
            content: "Parent message",
          })
          .returning();

        const [msg2] = await tx
          .insert(messages)
          .values({
            workspaceId: ws.id,
            conversationId: conv!.id,
            parentMessageId: msg1!.id,
            role: "assistant",
            content: "Child message",
          })
          .returning();

        // Deferred FK permits setting active_leaf_message_id inside same transaction
        await tx
          .update(conversations)
          .set({ activeLeafMessageId: msg2!.id })
          .where(eq(conversations.id, conv!.id));

        await tx.insert(messageAttachments).values({
          workspaceId: ws.id,
          conversationId: conv!.id,
          messageId: msg1!.id,
          uploadedByUserId: userA,
          filename: "notes.txt",
          mimeType: "text/plain",
          byteSize: 12,
          sha256: "abc",
          storageKey: `${ws.id}/notes.txt`,
        });

        const [usage] = await tx
          .insert(usageEvents)
          .values({
            workspaceId: ws.id,
            userId: userA,
            projectId: proj!.id,
            credentialId: credId,
            workspaceModelId: model!.id,
            providerKey: "nvidia",
            externalModelId: "nvidia/test-model",
            status: "success",
            latencyMs: 120,
            routeReason: "test",
          })
          .returning();

        return {
          projId: proj!.id,
          modelId: model!.id,
          routeId: route!.id,
          convId: conv!.id,
          msg1Id: msg1!.id,
          msg2Id: msg2!.id,
          usageId: usage!.id,
        };
      }
    );

    // Same-workspace Admin User B MUST NOT read or write User A's private conversation, messages, or attachments
    await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: userB, minimumRole: "admin" },
      async ({ tx }) => {
        const seenConvs = await tx.select().from(conversations);
        expect(seenConvs).toHaveLength(0);

        const seenMsgs = await tx.select().from(messages);
        expect(seenMsgs).toHaveLength(0);

        const seenAtts = await tx.select().from(messageAttachments);
        expect(seenAtts).toHaveLength(0);

        let rlsErr: unknown;
        try {
          await tx.insert(messages).values({
            workspaceId: ws.id,
            conversationId: fixture.convId,
            role: "user",
            content: "Cross-user injection",
          });
        } catch (e) {
          rlsErr = e;
        }
        expect(extractPgCauseMessage(rlsErr)).toMatch(/42501|row-level security policy/i);
      }
    );

    // Delete parent message M1 -> M2 stays, only M2.parentMessageId becomes NULL
    await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: userA, minimumRole: "member" },
      async ({ tx }) => {
        await tx.delete(messages).where(eq(messages.id, fixture.msg1Id));
        const [remaining] = await tx
          .select()
          .from(messages)
          .where(eq(messages.id, fixture.msg2Id));
        expect(remaining).toBeDefined();
        expect(remaining!.parentMessageId).toBeNull();
        expect(remaining!.workspaceId).toBe(ws.id);
        expect(remaining!.conversationId).toBe(fixture.convId);

        // Delete project -> only projectId becomes NULL on conversation & usage_events
        await tx.delete(projects).where(eq(projects.id, fixture.projId));
        const [convAfterProj] = await tx
          .select()
          .from(conversations)
          .where(eq(conversations.id, fixture.convId));
        expect(convAfterProj!.projectId).toBeNull();
        expect(convAfterProj!.workspaceId).toBe(ws.id);

        // Delete workspace_model -> only preferredModelId / selectedModelId / workspaceModelId become NULL
        await tx.delete(workspaceModels).where(eq(workspaceModels.id, fixture.modelId));
        const [routeAfterModel] = await tx
          .select()
          .from(modelRoutes)
          .where(eq(modelRoutes.id, fixture.routeId));
        expect(routeAfterModel!.preferredModelId).toBeNull();
        expect(routeAfterModel!.workspaceId).toBe(ws.id);

        const [usageAfterModel] = await tx
          .select()
          .from(usageEvents)
          .where(eq(usageEvents.id, fixture.usageId));
        expect(usageAfterModel!.workspaceModelId).toBeNull();
        expect(usageAfterModel!.projectId).toBeNull();
        expect(usageAfterModel!.workspaceId).toBe(ws.id);
      }
    );
  });

  it("P0-10: rotates workspace-shared and personal credential master keys across multiple workspaces under nexus_app RLS", async () => {
    const suffix = randomBytes(4).toString("hex");
    const userId = `rot-${suffix}`;
    const memberId = `rot-mem-${suffix}`;
    await adminDb.insert(user).values([
      { id: userId, name: "Rotator", email: `${userId}@nexus.local`, emailVerified: false },
      { id: memberId, name: "Rotator Member", email: `${memberId}@nexus.local`, emailVerified: false },
    ]);
    const ws1 = await createWorkspaceWithDefaults(appDb, {
      name: `Rot WS1 ${suffix}`,
      ownerUserId: userId,
    });
    const ws2 = await createWorkspaceWithDefaults(appDb, {
      name: `Rot WS2 ${suffix}`,
      ownerUserId: memberId,
    });
    await adminDb.insert(workspaceMembers).values({
      workspaceId: ws1.id,
      userId: memberId,
      role: "member",
    });

    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    const cipherV1 = new CredentialCipher({ activeKeyVersion: 1, keys: { 1: key1 } });

    const credSharedId = randomUUID();
    const credPersonalMemberId = randomUUID();
    const credOtherWsId = randomUUID();

    const encShared = cipherV1.encrypt("sk-rot-shared-1", {
      workspaceId: ws1.id,
      credentialId: credSharedId,
      providerKey: "groq",
    });
    const encPersonal = cipherV1.encrypt("sk-rot-personal-2", {
      workspaceId: ws1.id,
      credentialId: credPersonalMemberId,
      providerKey: "nvidia",
    });
    const encOther = cipherV1.encrypt("sk-rot-other-ws-3", {
      workspaceId: ws2.id,
      credentialId: credOtherWsId,
      providerKey: "openrouter",
    });

    await withWorkspaceScope(
      appDb,
      { workspaceId: ws1.id, userId, minimumRole: "owner" },
      async ({ tx }) => {
        await tx.insert(providerCredentials).values({
          id: credSharedId,
          workspaceId: ws1.id,
          createdByUserId: userId,
          providerKey: "groq",
          nickname: "Groq Shared Rot",
          sharingScope: "workspace",
          encryptedSecret: encShared.encryptedSecret,
          encryptionVersion: 1,
          keyVersion: 1,
          keyFingerprint: encShared.keyFingerprint,
        });
      }
    );

    await withWorkspaceScope(
      appDb,
      { workspaceId: ws1.id, userId: memberId, minimumRole: "member" },
      async ({ tx }) => {
        await tx.insert(providerCredentials).values({
          id: credPersonalMemberId,
          workspaceId: ws1.id,
          createdByUserId: memberId,
          providerKey: "nvidia",
          nickname: "Member Personal Rot",
          sharingScope: "personal",
          encryptedSecret: encPersonal.encryptedSecret,
          encryptionVersion: 1,
          keyVersion: 1,
          keyFingerprint: encPersonal.keyFingerprint,
        });
      }
    );

    await withWorkspaceScope(
      appDb,
      { workspaceId: ws2.id, userId: memberId, minimumRole: "owner" },
      async ({ tx }) => {
        await tx.insert(providerCredentials).values({
          id: credOtherWsId,
          workspaceId: ws2.id,
          createdByUserId: memberId,
          providerKey: "openrouter",
          nickname: "Other WS Rot",
          sharingScope: "workspace",
          encryptedSecret: encOther.encryptedSecret,
          encryptionVersion: 1,
          keyVersion: 1,
          keyFingerprint: encOther.keyFingerprint,
        });
      }
    );

    // Rotate WS1 ONLY using nexus_app (NOBYPASSRLS + FORCE RLS) — must rotate both owner shared + member personal, leaving WS2 untouched
    const cipherV2 = new CredentialCipher({ activeKeyVersion: 2, keys: { 1: key1, 2: key2 } });
    const summaryWs1 = await rotateCredentialMasterKeys(appDb, cipherV2, { workspaceId: ws1.id });
    expect(summaryWs1.scanned).toBe(2);
    expect(summaryWs1.rotated).toBe(2);

    // Rotate multiple workspaces under nexus_app (now ws1 is already k2 so only ws2 rotates -> rotated=1)
    const summaryMulti = await rotateCredentialMasterKeys(appDb, cipherV2, {
      workspaceIds: [ws1.id, ws2.id],
    });
    expect(summaryMulti.scanned).toBe(1);
    expect(summaryMulti.rotated).toBe(1);

    const rowsAfter = await adminDb
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.keyVersion, 2));
    const rotatedShared = rowsAfter.find((r) => r.id === credSharedId);
    const rotatedPersonal = rowsAfter.find((r) => r.id === credPersonalMemberId);
    const rotatedOther = rowsAfter.find((r) => r.id === credOtherWsId);

    expect(rotatedShared?.encryptedSecret).toMatch(/^enc:v1:k2:/);
    expect(rotatedPersonal?.encryptedSecret).toMatch(/^enc:v1:k2:/);
    expect(rotatedOther?.encryptedSecret).toMatch(/^enc:v1:k2:/);

    const cipherV2Only = new CredentialCipher({ activeKeyVersion: 2, keys: { 2: key2 } });
    expect(
      cipherV2Only.decrypt(rotatedShared!.encryptedSecret!, {
        workspaceId: ws1.id,
        credentialId: credSharedId,
        providerKey: "groq",
      })
    ).toBe("sk-rot-shared-1");
    expect(
      cipherV2Only.decrypt(rotatedPersonal!.encryptedSecret!, {
        workspaceId: ws1.id,
        credentialId: credPersonalMemberId,
        providerKey: "nvidia",
      })
    ).toBe("sk-rot-personal-2");
    expect(
      cipherV2Only.decrypt(rotatedOther!.encryptedSecret!, {
        workspaceId: ws2.id,
        credentialId: credOtherWsId,
        providerKey: "openrouter",
      })
    ).toBe("sk-rot-other-ws-3");
  });

  it("enforces two-level advisory locks for multi-user and same-user stream concurrency & lease recovery", async () => {
    const suffix = randomBytes(4).toString("hex");
    const u1 = `conc1-${suffix}`;
    const u2 = `conc2-${suffix}`;
    await adminDb.insert(user).values([
      { id: u1, name: "Conc 1", email: `${u1}@nexus.local`, emailVerified: false },
      { id: u2, name: "Conc 2", email: `${u2}@nexus.local`, emailVerified: false },
    ]);
    const ws = await createWorkspaceWithDefaults(appDb, {
      name: `Conc WS ${suffix}`,
      ownerUserId: u1,
    });
    await adminDb.insert(workspaceMembers).values({
      workspaceId: ws.id,
      userId: u2,
      role: "member",
    });

    // Deterministic lock keys differ for workspace vs user
    const locks1 = deriveAdvisoryLockKeys(ws.id, u1);
    const locks2 = deriveAdvisoryLockKeys(ws.id, u2);
    expect(locks1.workspaceLock).toEqual(locks2.workspaceLock);
    expect(locks1.userLock).not.toEqual(locks2.userLock);

    const conv1 = await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: u1, minimumRole: "member" },
      async ({ tx }) => {
        await tx.insert(workspaceAiLimits).values({
          workspaceId: ws.id,
          maxConcurrentStreamsPerWorkspace: 2,
          maxConcurrentStreamsPerUser: 2,
        });
        const [c] = await tx
          .insert(conversations)
          .values({ workspaceId: ws.id, createdByUserId: u1, title: "U1 Conv" })
          .returning();
        return c!.id;
      }
    );

    const conv2 = await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: u2, minimumRole: "member" },
      async ({ tx }) => {
        const [c] = await tx
          .insert(conversations)
          .values({ workspaceId: ws.id, createdByUserId: u2, title: "U2 Conv" })
          .returning();
        return c!.id;
      }
    );

    // Cross-user conversation FK on active_stream_slots must reject referencing U1's conversation for U2
    await expect(
      withWorkspaceScope(
        appDb,
        { workspaceId: ws.id, userId: u2, minimumRole: "member" },
        async ({ tx }) => {
          await tx.insert(activeStreamSlots).values({
            workspaceId: ws.id,
            userId: u2,
            conversationId: conv1,
            expiresAt: new Date(Date.now() + 60_000),
          });
        }
      )
    ).rejects.toThrow();

    // Parallel multi-user race test: workspace cap = 2, 6 simultaneous requests across u1 & u2
    const multiRace = await Promise.allSettled([
      reserveStreamSlot(appDb, { workspaceId: ws.id, userId: u1, conversationId: conv1 }),
      reserveStreamSlot(appDb, { workspaceId: ws.id, userId: u2, conversationId: conv2 }),
      reserveStreamSlot(appDb, { workspaceId: ws.id, userId: u1, conversationId: conv1 }),
      reserveStreamSlot(appDb, { workspaceId: ws.id, userId: u2, conversationId: conv2 }),
      reserveStreamSlot(appDb, { workspaceId: ws.id, userId: u1, conversationId: conv1 }),
      reserveStreamSlot(appDb, { workspaceId: ws.id, userId: u2, conversationId: conv2 }),
    ]);

    const succeeded = multiRace.filter((r) => r.status === "fulfilled");
    const rejected = multiRace.filter((r) => r.status === "rejected");
    expect(succeeded).toHaveLength(2);
    expect(rejected).toHaveLength(4);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(StreamConcurrencyLimitError);
    }

    // Release slots, tighten per-user cap to 1 (workspace cap 5), run parallel same-user race test
    for (const r of succeeded) {
      const uid = r.value.slotId;
      // Release under respective owner or admin
      await adminDb.delete(activeStreamSlots).where(eq(activeStreamSlots.id, uid));
    }
    await adminDb
      .update(workspaceAiLimits)
      .set({ maxConcurrentStreamsPerWorkspace: 5, maxConcurrentStreamsPerUser: 1 })
      .where(eq(workspaceAiLimits.workspaceId, ws.id));

    const userRace = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        reserveStreamSlot(appDb, { workspaceId: ws.id, userId: u1, conversationId: conv1 })
      )
    );
    const userOk = userRace.filter((r) => r.status === "fulfilled");
    const userErr = userRace.filter((r) => r.status === "rejected");
    expect(userOk).toHaveLength(1);
    expect(userErr).toHaveLength(3);

    const slotId = userOk[0]!.value.slotId;
    expect(await renewStreamSlot(appDb, { workspaceId: ws.id, userId: u1, slotId })).toBe(true);
    await releaseStreamSlot(appDb, { workspaceId: ws.id, userId: u1, slotId });

    // Crash recovery: expired slot is automatically pruned when reserving next slot
    await adminDb.insert(activeStreamSlots).values({
      workspaceId: ws.id,
      userId: u1,
      conversationId: conv1,
      expiresAt: sql`now() - interval '10 seconds'`,
    });
    const recovered = await reserveStreamSlot(appDb, {
      workspaceId: ws.id,
      userId: u1,
      conversationId: conv1,
    });
    expect(recovered.slotId).toBeDefined();
    await releaseStreamSlot(appDb, {
      workspaceId: ws.id,
      userId: u1,
      slotId: recovered.slotId,
    });
  });

  it("P0-12: sweeps expired temporary & terminated chats, retries failed blob unlinks, and honors advisory lock concurrency", async () => {
    const suffix = randomBytes(4).toString("hex");
    const gcUserId = `gc-${suffix}`;
    await adminDb.insert(user).values({
      id: gcUserId,
      name: "GC Owner",
      email: `${gcUserId}@nexus.local`,
      emailVerified: false,
    });
    const ws = await createWorkspaceWithDefaults(appDb, {
      name: `GC WS ${suffix}`,
      ownerUserId: gcUserId,
    });

    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-gc-test-"));
    const storage = new LocalDiskAttachmentStorage(storageDir);
    const futureDate = new Date(Date.now() + 12 * 3600 * 1000);
    const pastDate = new Date(Date.now() - 60_000);

    try {
      const ids = await withWorkspaceScope(
        appDb,
        { workspaceId: ws.id, userId: gcUserId, minimumRole: "member" },
        async ({ tx }) => {
          const [perm] = await tx
            .insert(conversations)
            .values({ workspaceId: ws.id, createdByUserId: gcUserId, title: "Permanent" })
            .returning();
          const [activeTemp] = await tx
            .insert(conversations)
            .values({
              workspaceId: ws.id,
              createdByUserId: gcUserId,
              title: "Active Temp",
              isTemporary: true,
              temporaryExpiresAt: futureDate,
            })
            .returning();
          const [expiredTemp] = await tx
            .insert(conversations)
            .values({
              workspaceId: ws.id,
              createdByUserId: gcUserId,
              title: "Expired Temp",
              isTemporary: true,
              temporaryExpiresAt: pastDate,
            })
            .returning();
          const [terminatedConv] = await tx
            .insert(conversations)
            .values({
              workspaceId: ws.id,
              createdByUserId: gcUserId,
              title: "Ended Session",
              isTemporary: true,
              temporaryExpiresAt: futureDate,
              terminatedAt: new Date(),
            })
            .returning();

          const permAttKey = `${ws.id}/${perm!.id}/keep.txt`;
          const expAttKey = `${ws.id}/${expiredTemp!.id}/expired.txt`;
          const termAttKey = `${ws.id}/${terminatedConv!.id}/ended.txt`;
          await storage.put({ storageKey: permAttKey, bytes: Buffer.from("keep"), mimeType: "text/plain" });
          await storage.put({ storageKey: expAttKey, bytes: Buffer.from("exp"), mimeType: "text/plain" });
          await storage.put({ storageKey: termAttKey, bytes: Buffer.from("end"), mimeType: "text/plain" });

          await tx.insert(messageAttachments).values([
            {
              workspaceId: ws.id,
              conversationId: perm!.id,
              uploadedByUserId: gcUserId,
              filename: "keep.txt",
              mimeType: "text/plain",
              byteSize: 4,
              sha256: "a".repeat(64),
              storageKey: permAttKey,
            },
            {
              workspaceId: ws.id,
              conversationId: expiredTemp!.id,
              uploadedByUserId: gcUserId,
              filename: "expired.txt",
              mimeType: "text/plain",
              byteSize: 3,
              sha256: "b".repeat(64),
              storageKey: expAttKey,
            },
            {
              workspaceId: ws.id,
              conversationId: terminatedConv!.id,
              uploadedByUserId: gcUserId,
              filename: "ended.txt",
              mimeType: "text/plain",
              byteSize: 3,
              sha256: "c".repeat(64),
              storageKey: termAttKey,
            },
          ]);

          return {
            permId: perm!.id,
            activeTempId: activeTemp!.id,
            expiredTempId: expiredTemp!.id,
            terminatedId: terminatedConv!.id,
            permAttKey,
            expAttKey,
            termAttKey,
          };
        }
      );

      // 1. Advisory lock contention check: holding the lock on another connection causes concurrent GC to skip immediately
      const lockHolder = await appPool.connect();
      try {
        await lockHolder.query("SELECT pg_advisory_lock($1::int4, $2::int4)", [0x4e580004, 1]);
        const skippedSummary = await runIntelligenceGarbageCollection(appPool, appDb, storage);
        expect(skippedSummary.acquiredLock).toBe(false);
        expect(skippedSummary.expiredOrTerminatedPurged).toBe(0);
      } finally {
        await lockHolder.query("SELECT pg_advisory_unlock($1::int4, $2::int4)", [0x4e580004, 1]);
        lockHolder.release();
      }

      // 2. Flaky storage wrapper fails once for expAttKey to test retry queue & audit, then succeeds on next sweep
      let failOnce = true;
      const flakyStorage = {
        ...storage,
        put: storage.put.bind(storage),
        getStream: storage.getStream.bind(storage),
        async delete(key: string) {
          if (failOnce && key === ids.expAttKey) {
            failOnce = false;
            throw new Error("Simulated EBUSY transient unlink failure");
          }
          await storage.delete(key);
        },
      };

      const sweep1 = await runIntelligenceGarbageCollection(appPool, appDb, flakyStorage, {
        workspaceId: ws.id,
        batchSize: 50,
      });
      expect(sweep1.acquiredLock).toBe(true);
      expect(sweep1.expiredOrTerminatedPurged).toBeGreaterThanOrEqual(2);
      expect(sweep1.blobsDeleted).toBeGreaterThanOrEqual(1);
      expect(sweep1.blobsFailed).toBeGreaterThanOrEqual(1);

      // Permanent & active-temp conversations remain intact alongside permanent attachment blob
      const remaining = await withWorkspaceScope(
        appDb,
        { workspaceId: ws.id, userId: gcUserId, minimumRole: "member" },
        ({ tx }) => tx.select({ id: conversations.id }).from(conversations)
      );
      expect(remaining.map((r) => r.id).sort()).toEqual([ids.activeTempId, ids.permId].sort());
      await expect(fs.stat(path.join(storageDir, ids.permAttKey))).resolves.toBeTruthy();
      await expect(fs.stat(path.join(storageDir, ids.termAttKey))).rejects.toThrow();

      // Failed blob sits in attachment_purge_queue with retry metadata; bump next_attempt_at -> retry sweep deletes it
      const queuedRows = await adminDb
        .select()
        .from(attachmentPurgeQueue)
        .where(eq(attachmentPurgeQueue.workspaceId, ws.id));
      expect(queuedRows).toHaveLength(1);
      expect(queuedRows[0]?.attempts).toBe(1);
      expect(queuedRows[0]?.lastError).toContain("EBUSY");

      await adminDb
        .update(attachmentPurgeQueue)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(eq(attachmentPurgeQueue.id, queuedRows[0]!.id));

      const sweep2 = await runIntelligenceGarbageCollection(appPool, appDb, flakyStorage, {
        workspaceId: ws.id,
        batchSize: 50,
      });
      expect(sweep2.acquiredLock).toBe(true);
      expect(sweep2.blobsDeleted).toBe(1);
      expect(sweep2.blobsFailed).toBe(0);
      await expect(fs.stat(path.join(storageDir, ids.expAttKey))).rejects.toThrow();

      const remainingQueue = await adminDb
        .select()
        .from(attachmentPurgeQueue)
        .where(eq(attachmentPurgeQueue.workspaceId, ws.id));
      expect(remainingQueue).toHaveLength(0);
    } finally {
      await fs.rm(storageDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("P1-0007: enforces CHECK constraints, composite index plans via EXPLAIN, and D-025 hybrid user FKs under nexus_app", async () => {
    const uid = `u-0007-${randomUUID().slice(0, 8)}`;
    await adminDb.insert(user).values({
      id: uid,
      name: "P1 Hardening User",
      email: `${uid}@example.com`,
      emailVerified: true,
    });
    const ws = await createWorkspaceWithDefaults(appDb, {
      name: `P1 0007 WS ${uid}`,
      ownerUserId: uid,
    });

    async function expectCheckViolation(promise: Promise<unknown>, constraintName: string) {
      let caught: unknown;
      try {
        await promise;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      const errObj = caught as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
      const pgCode = errObj.cause?.code ?? errObj.code;
      const pgConstraint = errObj.cause?.constraint ?? errObj.constraint;
      expect(pgCode).toBe("23514");
      expect(pgConstraint).toBe(constraintName);
    }

    // 1. CHECK constraints fail under nexus_app on invalid domain or bound values
    await expectCheckViolation(
      adminDb
        .update(user)
        .set({ platformRole: "super_root" as unknown as "user" })
        .where(eq(user.id, uid)),
      "user_platform_role_chk"
    );

    await expectCheckViolation(
      withWorkspaceScope(
        appDb,
        { workspaceId: ws.id, userId: uid, minimumRole: "owner" },
        async ({ tx }) => {
          await tx.insert(workspaceAiLimits).values({
            workspaceId: ws.id,
            requestsPerUserPerMinute: 0,
          });
        }
      ),
      "workspace_ai_limits_bounds_chk"
    );

    await expectCheckViolation(
      withWorkspaceScope(
        appDb,
        { workspaceId: ws.id, userId: uid, minimumRole: "member" },
        async ({ tx }) => {
          await tx.insert(usageEvents).values({
            workspaceId: ws.id,
            userId: uid,
            providerKey: "test_adapter",
            externalModelId: "test/model",
            status: "completed",
            latencyMs: -5,
            routeReason: "manual",
          });
        }
      ),
      "usage_events_latency_chk"
    );

    // Table CHECK rejects ownerless personal credential (even for admin/migration roles) AND nexus_app RLS also blocks it (42501)
    await expectCheckViolation(
      adminDb.insert(providerCredentials).values({
        workspaceId: ws.id,
        createdByUserId: null,
        providerKey: "test_adapter",
        nickname: "Ownerless Personal",
        sharingScope: "personal",
        keyVersion: 1,
        keyFingerprint: "fp-none",
      }),
      "provider_credentials_personal_owner_chk"
    );

    // 2. EXPLAIN verifies planner recognizes new composite indexes under nexus_app
    const planSummary = await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: uid, minimumRole: "member" },
      async ({ tx }) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        const p1 = await tx.execute(
          sql`EXPLAIN (FORMAT TEXT) SELECT id FROM usage_events WHERE workspace_id = ${ws.id}::uuid AND user_id = ${uid} ORDER BY created_at DESC LIMIT 5`
        );
        const p2 = await tx.execute(
          sql`EXPLAIN (FORMAT TEXT) SELECT id FROM provider_cooldowns WHERE workspace_id = ${ws.id}::uuid AND cooldown_until > now() ORDER BY cooldown_until ASC LIMIT 5`
        );
        const p3 = await tx.execute(
          sql`EXPLAIN (FORMAT TEXT) SELECT id FROM messages WHERE workspace_id = ${ws.id}::uuid AND conversation_id = ${randomUUID()}::uuid ORDER BY created_at ASC LIMIT 5`
        );
        return {
          usagePlan: p1.rows.map((r) => Object.values(r)[0]).join("\n"),
          cooldownPlan: p2.rows.map((r) => Object.values(r)[0]).join("\n"),
          messagesPlan: p3.rows.map((r) => Object.values(r)[0]).join("\n"),
        };
      }
    );
    expect(planSummary.usagePlan).toMatch(/usage_events_ws_user_created_idx/);
    expect(planSummary.cooldownPlan).toMatch(/provider_cooldowns_ws_until_idx/);
    expect(planSummary.messagesPlan).toMatch(/messages_ws_conv_created_idx/);

    // 3. Hybrid D-025 user FK behavior: shared project, workspace cred & usage survive with SET NULL; private conversation cascades
    const projId = await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: uid, minimumRole: "member" },
      async ({ tx }) => {
        const [p] = await tx
          .insert(projects)
          .values({
            workspaceId: ws.id,
            name: "Surviving Project",
            slug: `surv-${randomUUID().slice(0, 6)}`,
            createdByUserId: uid,
          })
          .returning({ id: projects.id });
        const [cred] = await tx
          .insert(providerCredentials)
          .values({
            workspaceId: ws.id,
            createdByUserId: uid,
            providerKey: "test_adapter",
            nickname: "Shared Key",
            sharingScope: "workspace",
            encryptedSecret: "enc",
            keyVersion: 1,
            keyFingerprint: "fp-ws",
          })
          .returning({ id: providerCredentials.id });
        await tx.insert(conversations).values({
          workspaceId: ws.id,
          createdByUserId: uid,
          title: "Private Cascade Thread",
        });
        await tx.insert(usageEvents).values({
          workspaceId: ws.id,
          userId: uid,
          projectId: p!.id,
          credentialId: cred!.id,
          providerKey: "test_adapter",
          externalModelId: "test/model",
          status: "completed",
          latencyMs: 12,
          routeReason: "manual",
        });
        return { projectId: p!.id, credId: cred!.id };
      }
    );

    await adminDb.delete(user).where(eq(user.id, uid));

    const [survProj] = await adminDb
      .select()
      .from(projects)
      .where(eq(projects.id, projId.projectId));
    expect(survProj?.createdByUserId).toBeNull();

    const [survCred] = await adminDb
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.id, projId.credId));
    expect(survCred?.createdByUserId).toBeNull();

    const [survUsage] = await adminDb
      .select()
      .from(usageEvents)
      .where(eq(usageEvents.workspaceId, ws.id));
    expect(survUsage?.userId).toBeNull();

    const remainingConvs = await adminDb
      .select()
      .from(conversations)
      .where(eq(conversations.workspaceId, ws.id));
    expect(remainingConvs).toHaveLength(0);
  });

  it("P1-0008: enforces 5-stage workspace deletion, 14d grace/freeze, D-025 sole-owner + hybrid user deletion, durable ledger, and retention rules under nexus_app", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p1-lifecycle-"));
    const storage = new LocalDiskAttachmentStorage(path.join(tmpDir, "att"));
    const ledger = new FileDeletionLedger({
      filePath: path.join(tmpDir, "ledger", "tombstones.jsonl"),
      hmacSecret: "p1-lifecycle-test-hmac-secret-32b",
      mode: "development",
    });
    await ledger.initializeEmpty();

    try {
      const ownerId = `u-own-${randomUUID().slice(0, 8)}`;
      const coMemberId = `u-mem-${randomUUID().slice(0, 8)}`;
      await adminDb.insert(user).values([
        { id: ownerId, name: "Owner SecretPII", email: `${ownerId}@example.com`, emailVerified: true },
        { id: coMemberId, name: "Member Two", email: `${coMemberId}@example.com`, emailVerified: true },
      ]);

      const wsShared = await createWorkspaceWithDefaults(appDb, {
        name: "Team Survival WS",
        ownerUserId: ownerId,
      });
      await adminDb.insert(workspaceMembers).values({
        workspaceId: wsShared.id,
        userId: coMemberId,
        role: "admin",
      });

      const wsDisposable = await createWorkspaceWithDefaults(appDb, {
        name: "Disposable WS",
        ownerUserId: ownerId,
      });

      // Seed shared & personal data in wsShared, plus retention fixtures
      const sharedAttKey = `${wsShared.id}/${randomUUID()}.txt`;
      const orphanOldKey = `${wsShared.id}/${randomUUID()}.txt`;
      const personalAttKey = `${wsShared.id}/${randomUUID()}.txt`;
      const dispAttKey = `${wsDisposable.id}/${randomUUID()}.txt`;
      await storage.put({ storageKey: sharedAttKey, bytes: Buffer.from("shared"), mimeType: "text/plain" });
      await storage.put({ storageKey: orphanOldKey, bytes: Buffer.from("orphan"), mimeType: "text/plain" });
      await storage.put({ storageKey: personalAttKey, bytes: Buffer.from("priv"), mimeType: "text/plain" });
      await storage.put({ storageKey: dispAttKey, bytes: Buffer.from("disp"), mimeType: "text/plain" });

      const seededShared = await withWorkspaceScope(
        appDb,
        { workspaceId: wsShared.id, userId: ownerId, minimumRole: "owner" },
        async ({ tx }) => {
          const [proj] = await tx
            .insert(projects)
            .values({
              workspaceId: wsShared.id,
              name: "Shared Survivor Project",
              slug: `surv-${randomUUID().slice(0, 6)}`,
              createdByUserId: ownerId,
            })
            .returning();
          const [wsCred] = await tx
            .insert(providerCredentials)
            .values({
              workspaceId: wsShared.id,
              createdByUserId: ownerId,
              providerKey: "test_adapter",
              nickname: "Team Key",
              sharingScope: "workspace",
              encryptedSecret: "enc-team",
              keyVersion: 1,
              keyFingerprint: "fp-team",
            })
            .returning();
          const [persCred] = await tx
            .insert(providerCredentials)
            .values({
              workspaceId: wsShared.id,
              createdByUserId: ownerId,
              providerKey: "test_adapter",
              nickname: "Owner Private Key",
              sharingScope: "personal",
              encryptedSecret: "enc-priv",
              keyVersion: 1,
              keyFingerprint: "fp-priv",
            })
            .returning();
          const [conv] = await tx
            .insert(conversations)
            .values({
              workspaceId: wsShared.id,
              createdByUserId: ownerId,
              title: "Owner Private Chat",
            })
            .returning();
          await tx.insert(messageAttachments).values([
            {
              workspaceId: wsShared.id,
              conversationId: conv!.id,
              uploadedByUserId: ownerId,
              filename: "priv.txt",
              mimeType: "text/plain",
              byteSize: 4,
              sha256: "a".repeat(64),
              storageKey: personalAttKey,
            },
            {
              workspaceId: wsShared.id,
              conversationId: conv!.id,
              messageId: null,
              uploadedByUserId: ownerId,
              filename: "orphan-old.txt",
              mimeType: "text/plain",
              byteSize: 6,
              sha256: "b".repeat(64),
              storageKey: orphanOldKey,
              createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
            },
          ]);

          // Old audit event (> 90d) MUST NOT be discarded by retention sweeps
          const [oldAudit] = await tx
            .insert(auditEvents)
            .values({
              workspaceId: wsShared.id,
              userId: ownerId,
              action: "historical.audit",
              resourceType: "project",
              resourceId: proj!.id,
              createdAt: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000),
            })
            .returning();

          // Idempotency records: active in_progress >7d stays, completed >7d is purged
          const [activeIdemp] = await tx
            .insert(chatIdempotencyRecords)
            .values({
              workspaceId: wsShared.id,
              conversationId: conv!.id,
              userId: ownerId,
              clientRequestId: randomUUID(),
              payloadHash: "hash-active",
              status: "in_progress",
              updatedAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
            })
            .returning();
          const [oldIdemp] = await tx
            .insert(chatIdempotencyRecords)
            .values({
              workspaceId: wsShared.id,
              conversationId: conv!.id,
              userId: ownerId,
              clientRequestId: randomUUID(),
              payloadHash: "hash-old",
              status: "completed",
              updatedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
            })
            .returning();

          // Expired cooldown
          await tx.insert(providerCooldowns).values({
            workspaceId: wsShared.id,
            credentialId: wsCred!.id,
            scopeKey: "expired-scope",
            reasonCode: "429",
            cooldownUntil: new Date(Date.now() - 60_000),
          });

          return {
            projectId: proj!.id,
            wsCredId: wsCred!.id,
            persCredId: persCred!.id,
            oldAuditId: oldAudit!.id,
            activeIdempId: activeIdemp!.id,
            oldIdempId: oldIdemp!.id,
          };
        }
      );

      // Expired verification token (>24h / past expiresAt)
      const expVerId = `ver-${randomUUID().slice(0, 8)}`;
      await adminDb.insert(verification).values({
        id: expVerId,
        identifier: "ver@example.com",
        value: "tok",
        expiresAt: new Date(Date.now() - 60_000),
      });

      // Seed attachment in wsDisposable before requesting deletion
      await withWorkspaceScope(
        appDb,
        { workspaceId: wsDisposable.id, userId: ownerId, minimumRole: "owner" },
        async ({ tx }) => {
          const [c] = await tx
            .insert(conversations)
            .values({ workspaceId: wsDisposable.id, createdByUserId: ownerId, title: "Disp" })
            .returning();
          await tx.insert(messageAttachments).values({
            workspaceId: wsDisposable.id,
            conversationId: c!.id,
            uploadedByUserId: ownerId,
            filename: "disp.txt",
            mimeType: "text/plain",
            byteSize: 4,
            sha256: "d".repeat(64),
            storageKey: dispAttKey,
          });
        }
      );

      // 1. Workspace deletion enters 14d grace_period & freezes writes; cancellation restores active
      const delStatus = await requestWorkspaceDeletion(appDb, {
        workspaceId: wsDisposable.id,
        actorUserId: ownerId,
      });
      expect(delStatus.lifecycleState).toBe("grace_period");
      const diffDays =
        (delStatus.graceExpiresAt!.getTime() - delStatus.deletionRequestedAt!.getTime()) /
        (24 * 60 * 60 * 1000);
      expect(Math.round(diffDays)).toBe(14);

      await expect(
        withWorkspaceScope(
          appDb,
          { workspaceId: wsDisposable.id, userId: ownerId, minimumRole: "member", requireActiveWorkspace: true },
          async () => "should-not-write"
        )
      ).rejects.toMatchObject({ code: "WORKSPACE_DELETION_FROZEN" });

      const cancelled = await cancelWorkspaceDeletion(appDb, {
        workspaceId: wsDisposable.id,
        actorUserId: ownerId,
      });
      expect(cancelled.lifecycleState).toBe("active");

      // Re-request & simulate expired 14d grace period -> run GC -> workspace & its blob purged cleanly
      await requestWorkspaceDeletion(appDb, { workspaceId: wsDisposable.id, actorUserId: ownerId });
      await adminDb
        .update(workspaces)
        .set({ graceExpiresAt: new Date(Date.now() - 1000) })
        .where(eq(workspaces.id, wsDisposable.id));

      const gcRes = await runIntelligenceGarbageCollection(appPool, appDb, storage, {
        deletionLedger: ledger,
      });
      expect(gcRes.workspacesPurged).toBeGreaterThanOrEqual(1);
      expect(gcRes.orphanAttachmentsPurged).toBeGreaterThanOrEqual(1);
      expect(gcRes.expiredIdempotencyPurged).toBeGreaterThanOrEqual(1);
      expect(gcRes.expiredVerificationPurged).toBeGreaterThanOrEqual(1);
      expect(gcRes.expiredCooldownsPurged).toBeGreaterThanOrEqual(1);

      // Old audit event and active in_progress idempotency MUST survive GC
      const survivingOldAudit = await adminDb
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.id, seededShared.oldAuditId));
      expect(survivingOldAudit).toHaveLength(1);
      const survivingActiveIdemp = await adminDb
        .select()
        .from(chatIdempotencyRecords)
        .where(eq(chatIdempotencyRecords.id, seededShared.activeIdempId));
      expect(survivingActiveIdemp).toHaveLength(1);
      const goneOldIdemp = await adminDb
        .select()
        .from(chatIdempotencyRecords)
        .where(eq(chatIdempotencyRecords.id, seededShared.oldIdempId));
      expect(goneOldIdemp).toHaveLength(0);
      await expect(fs.stat(path.join(tmpDir, "att", dispAttKey))).rejects.toThrow();
      await expect(fs.stat(path.join(tmpDir, "att", orphanOldKey))).rejects.toThrow();

      // 2. Sole owner blocked from account deletion until transferring ownership
      await expect(
        deleteUserAccount(appDb, { userId: ownerId, deletionLedger: ledger })
      ).rejects.toMatchObject({ code: "SOLE_OWNER_REQUIRES_TRANSFER_OR_DELETION" });

      await transferWorkspaceOwnership(appDb, {
        workspaceId: wsShared.id,
        currentOwnerUserId: ownerId,
        targetUserId: coMemberId,
      });

      const delUserRes = await deleteUserAccount(appDb, {
        userId: ownerId,
        deletionLedger: ledger,
      });
      expect(delUserRes.deleted).toBe(true);
      expect(delUserRes.personalCredentialsRemoved).toBe(1);
      expect(delUserRes.blobsEnqueued).toBeGreaterThanOrEqual(1);

      // Drain queued user attachments -> verify zero orphan blob remains for personalAttKey, sharedAttKey untouched
      await runIntelligenceGarbageCollection(appPool, appDb, storage, {
        deletionLedger: ledger,
      });
      await expect(fs.stat(path.join(tmpDir, "att", personalAttKey))).rejects.toThrow();
      await expect(fs.stat(path.join(tmpDir, "att", sharedAttKey))).resolves.toBeTruthy();

      // Shared project, workspace-shared credential & redacted audit survive with [Deleted User] / null owner
      const [survProject] = await adminDb
        .select()
        .from(projects)
        .where(eq(projects.id, seededShared.projectId));
      expect(survProject?.createdByUserId).toBeNull();
      const [survWsCred] = await adminDb
        .select()
        .from(providerCredentials)
        .where(eq(providerCredentials.id, seededShared.wsCredId));
      expect(survWsCred?.createdByUserId).toBeNull();
      const gonePersCred = await adminDb
        .select()
        .from(providerCredentials)
        .where(eq(providerCredentials.id, seededShared.persCredId));
      expect(gonePersCred).toHaveLength(0);
      const [redactedAudit] = await adminDb
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.id, seededShared.oldAuditId));
      expect(redactedAudit?.userId).toBeNull();
      expect(redactedAudit?.actorLabel).toBe("[Deleted User]");

      // Verify durable ledger + DB deletion_tombstones contain zero PII & valid integrity chain
      const ledgerEntries = await ledger.verifyAndReadAll();
      expect(ledgerEntries.some((e) => e.entityType === "workspace" && e.entityId === wsDisposable.id)).toBe(true);
      expect(ledgerEntries.some((e) => e.entityType === "user" && e.entityId === ownerId)).toBe(true);
      expect(JSON.stringify(ledgerEntries)).not.toContain("SecretPII");

      const secEvents = await adminDb.select().from(securityAuditEvents);
      expect(secEvents.some((e) => e.action === "account.deleted" && e.actorLabel === "[Deleted User]")).toBe(true);
      const dbTombs = await adminDb.select().from(deletionTombstones);
      expect(dbTombs.some((t) => t.entityType === "user" && t.entityId === ownerId)).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 20_000);

  it("P2-0009: enforces disabled platform credential default, trigger guard against workspace admins, invite FORCE RLS, and member removal personal cleanup under nexus_app", async () => {
    const ownerId = `u-p2own-${randomUUID().slice(0, 8)}`;
    const memberId = `u-p2mem-${randomUUID().slice(0, 8)}`;
    const strangerEmail = `stranger-${randomUUID().slice(0, 8)}@example.com`;
    const memberEmail = `${memberId}@example.com`;

    await adminDb.insert(user).values([
      { id: ownerId, name: "P2 Owner", email: `${ownerId}@example.com`, emailVerified: true },
      { id: memberId, name: "P2 Member", email: memberEmail, emailVerified: true },
    ]);

    const ws = await createWorkspaceWithDefaults(appDb, {
      name: `P2 0009 WS ${ownerId}`,
      ownerUserId: ownerId,
    });

    // 1. workspace_platform_policies defaults strictly to allow_platform_credentials = false
    const pol = await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: ownerId, minimumRole: "owner" },
      async ({ tx }) => {
        const [row] = await tx
          .select()
          .from(workspacePlatformPolicies)
          .where(eq(workspacePlatformPolicies.workspaceId, ws.id));
        return row;
      }
    );
    expect(pol?.allowPlatformCredentials).toBe(false);
    expect(pol?.workspaceOptOut).toBe(false);

    // 2. Database trigger rejects workspace owner setting allowPlatformCredentials = true under nexus_app (42501)
    let caughtTriggerErr: unknown;
    try {
      await withWorkspaceScope(
        appDb,
        { workspaceId: ws.id, userId: ownerId, minimumRole: "owner" },
        async ({ tx }) => {
          await tx
            .update(workspacePlatformPolicies)
            .set({ allowPlatformCredentials: true })
            .where(eq(workspacePlatformPolicies.workspaceId, ws.id));
        }
      );
    } catch (err) {
      caughtTriggerErr = err;
    }
    expect(caughtTriggerErr).toBeDefined();
    const errObj = caughtTriggerErr as { code?: string; cause?: { code?: string } };
    expect(errObj.cause?.code ?? errObj.code).toBe("42501");

    // Workspace owner MAY toggle workspaceOptOut cleanly
    await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: ownerId, minimumRole: "owner" },
      async ({ tx }) => {
        await tx
          .update(workspacePlatformPolicies)
          .set({ workspaceOptOut: true })
          .where(eq(workspacePlatformPolicies.workspaceId, ws.id));
      }
    );

    // 3. Invitation FORCE RLS isolates by workspace OR exact matching email + token_hash
    const tokenHash = randomBytes(32).toString("hex");
    await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: ownerId, minimumRole: "admin" },
      async ({ tx }) => {
        await tx.insert(workspaceInvitations).values({
          workspaceId: ws.id,
          email: memberEmail,
          role: "member",
          tokenHash,
          invitedByUserId: ownerId,
          expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
        });
      }
    );

    const wrongLookup = await appDb.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.current_user_email', ${strangerEmail}, true), set_config('app.current_invite_token_hash', ${tokenHash}, true)`
      );
      return tx.select().from(workspaceInvitations);
    });
    expect(wrongLookup).toHaveLength(0);

    const exactLookup = await appDb.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.current_user_email', ${memberEmail}, true), set_config('app.current_invite_token_hash', ${tokenHash}, true)`
      );
      return tx.select().from(workspaceInvitations);
    });
    expect(exactLookup).toHaveLength(1);

    // 4. removeWorkspaceMember removes member personal creds/private threads cleanly while preserving shared project
    await adminDb.insert(workspaceMembers).values({
      workspaceId: ws.id,
      userId: memberId,
      role: "member",
    });

    await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: memberId, minimumRole: "member" },
      async ({ tx }) => {
        await tx.insert(projects).values({
          workspaceId: ws.id,
          name: "Member Contributed Shared Project",
          slug: `shared-${randomUUID().slice(0, 6)}`,
          createdByUserId: memberId,
        });
        await tx.insert(providerCredentials).values({
          workspaceId: ws.id,
          createdByUserId: memberId,
          providerKey: "test_adapter",
          nickname: "Member Personal Key",
          sharingScope: "personal",
          encryptedSecret: "enc-mem",
          keyVersion: 1,
          keyFingerprint: "fp-mem",
        });
        await tx.insert(conversations).values({
          workspaceId: ws.id,
          createdByUserId: memberId,
          title: "Member Private Thread",
        });
      }
    );

    const rmRes = await removeWorkspaceMember(appDb, {
      workspaceId: ws.id,
      actorUserId: ownerId,
      targetUserId: memberId,
    });
    expect(rmRes.removed).toBe(true);
    expect(rmRes.personalCredentialsRemoved).toBe(1);
    expect(rmRes.privateConversationsRemoved).toBe(1);

    const survivingProj = await adminDb.select().from(projects).where(eq(projects.workspaceId, ws.id));
    expect(survivingProj).toHaveLength(1);
    expect(await adminDb.select().from(conversations).where(eq(conversations.workspaceId, ws.id))).toHaveLength(0);
    expect(
      await adminDb.select().from(providerCredentials).where(eq(providerCredentials.workspaceId, ws.id))
    ).toHaveLength(0);
  });

  it("enforces 0014 terminal_replay_cleared CHECK constraint & rotates approval replay key versions under nexus_app", async () => {
    const ownerId = `p1-0014-owner-${randomUUID()}`;
    await adminDb.insert(user).values({
      id: ownerId,
      name: "0014 Owner",
      email: `${ownerId}@nexus.local`,
      emailVerified: true,
    });
    const ws = await createWorkspaceWithDefaults(appDb, {
      name: "0014 Check & Key Rotation WS",
      ownerUserId: ownerId,
    });

    const deviceId = randomUUID();
    const approvalId = randomUUID();
    let projectId = "";
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    const cipher1 = new CredentialCipher({ activeKeyVersion: 1, keys: { 1: key1 } });
    const cipher2 = new CredentialCipher({ activeKeyVersion: 2, keys: { 1: key1, 2: key2 } });

    await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: ownerId, minimumRole: "owner" },
      async ({ tx }) => {
        const [proj] = await tx
          .insert(projects)
          .values({
            workspaceId: ws.id,
            createdByUserId: ownerId,
            name: "0014 Proj",
            slug: `p1-0014-${randomUUID().slice(0, 8)}`,
          })
          .returning();
        projectId = proj!.id;
        await tx.insert(companionDevices).values({
          id: deviceId,
          workspaceId: ws.id,
          userId: ownerId,
          deviceName: "0014-Dev",
          osPlatform: "win32",
          publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----",
          keyFingerprint: "ed25519:0014test",
          status: "active",
        });

        const sealed = cipher1.encrypt(
          JSON.stringify({ actionKind: "fs_delete", relativePath: "foo.txt", recursive: false }),
          {
            workspaceId: ws.id,
            credentialId: approvalId,
            providerKey: `dev_approval_v1:${projectId}:${ownerId}:${deviceId}:fs_delete`,
          }
        );

        await tx.insert(humanApprovalRequests).values({
          id: approvalId,
          workspaceId: ws.id,
          projectId,
          userId: ownerId,
          deviceId,
          actionKind: "fs_delete",
          riskTier: "T2",
          payloadSha256: "a".repeat(64),
          replayPayload: null,
          replayPayloadEnc: sealed.encryptedSecret,
          replayEncryptionVersion: sealed.encryptionVersion,
          replayKeyVersion: sealed.keyVersion,
          summary: "Delete foo.txt",
          targetLabel: "foo.txt",
          status: "pending",
          executionOutcome: "pending",
          expiresAt: new Date(Date.now() + 600_000),
        });
      }
    );

    await expect(
      withWorkspaceScope(
        appDb,
        { workspaceId: ws.id, userId: ownerId, minimumRole: "owner" },
        async ({ tx }) => {
          await tx
            .update(humanApprovalRequests)
            .set({ status: "consumed", executionOutcome: "succeeded" })
            .where(eq(humanApprovalRequests.id, approvalId));
        }
      )
    ).rejects.toThrow();

    const rot = await rotateApprovalReplayMasterKeys(appDb, cipher2, {
      workspaceId: ws.id,
      userId: ownerId,
    });
    expect(rot.rotated).toBe(1);

    // P2-1 regression: global/workspace-wide rotation omitting userId must still discover and rotate under nexus_app RLS
    const key3 = randomBytes(32);
    const cipher3 = new CredentialCipher({ activeKeyVersion: 3, keys: { 1: key1, 2: key2, 3: key3 } });
    const rotWsOnly = await rotateApprovalReplayMasterKeys(appDb, cipher3, {
      workspaceId: ws.id,
    });
    expect(rotWsOnly.rotated).toBe(1);

    const [rotatedRow] = await adminDb
      .select()
      .from(humanApprovalRequests)
      .where(eq(humanApprovalRequests.id, approvalId));
    expect(rotatedRow?.replayKeyVersion).toBe(3);
    expect(rotatedRow?.replayPayloadEnc).toMatch(/^enc:v1:k3:/);
    const decrypted = cipher3.decrypt(rotatedRow!.replayPayloadEnc!, {
      workspaceId: ws.id,
      credentialId: approvalId,
      providerKey: `dev_approval_v1:${projectId}:${ownerId}:${deviceId}:fs_delete`,
    });
    expect(JSON.parse(decrypted)).toEqual({
      actionKind: "fs_delete",
      relativePath: "foo.txt",
      recursive: false,
    });
  });

  it("globally discovers and rotates approval replay rows with no options across multiple workspaces and users under nexus_app FORCE RLS", async () => {
    const isoDbName = `nexus_rot_global_${randomUUID().slice(0, 8).replace(/-/g, "")}`;
    await adminPool.query(`CREATE DATABASE "${isoDbName}"`);
    const isoUrl = replaceDatabaseNameInUrl(dbUrl!, isoDbName);
    let isoAdminPool: ReturnType<typeof createDbPool> | null = null;
    let isoAppPool: ReturnType<typeof createDbPool> | null = null;

    try {
      await runMigrations(isoUrl);
      isoAdminPool = createDbPool(isoUrl);
      const isoAdminDb = createDbClient(isoAdminPool);
      isoAppPool = createDbPool(isoUrl, { role: "nexus_app", max: 4 });
      const isoAppDb = createDbClient(isoAppPool);

      const u1 = `rot-u1-${randomUUID()}`;
      const u2 = `rot-u2-${randomUUID()}`;
      await isoAdminDb.insert(user).values([
        { id: u1, name: "Global Rot U1", email: `${u1}@nexus.local`, emailVerified: true },
        { id: u2, name: "Global Rot U2", email: `${u2}@nexus.local`, emailVerified: true },
      ]);

      const ws1 = await createWorkspaceWithDefaults(isoAppDb, { name: "Rot Global WS1", ownerUserId: u1 });
      const ws2 = await createWorkspaceWithDefaults(isoAppDb, { name: "Rot Global WS2", ownerUserId: u2 });

      const key1 = randomBytes(32);
      const key2 = randomBytes(32);
      const cipher1 = new CredentialCipher({ activeKeyVersion: 1, keys: { 1: key1 } });
      const cipher2 = new CredentialCipher({ activeKeyVersion: 2, keys: { 1: key1, 2: key2 } });
      const cipher2Only = new CredentialCipher({ activeKeyVersion: 2, keys: { 2: key2 } });

      const dev1 = randomUUID();
      const dev2 = randomUUID();
      const a1 = randomUUID();
      const a1Done = randomUUID();
      const a2 = randomUUID();
      let proj1 = "";
      let proj2 = "";

      await withWorkspaceScope(
        isoAppDb,
        { workspaceId: ws1.id, userId: u1, minimumRole: "owner" },
        async ({ tx }) => {
          const [p1] = await tx
            .insert(projects)
            .values({
              workspaceId: ws1.id,
              createdByUserId: u1,
              name: "Global Rot P1",
              slug: `p1-${randomUUID().slice(0, 8)}`,
            })
            .returning();
          proj1 = p1!.id;
          await tx.insert(companionDevices).values({
            id: dev1,
            workspaceId: ws1.id,
            userId: u1,
            deviceName: "Dev1",
            osPlatform: "win32",
            publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----",
            keyFingerprint: "ed25519:rot1",
            status: "active",
          });
          const sealed1 = cipher1.encrypt(
            JSON.stringify({ actionKind: "fs_delete", relativePath: "ws1.txt", recursive: false }),
            {
              workspaceId: ws1.id,
              credentialId: a1,
              providerKey: `dev_approval_v1:${proj1}:${u1}:${dev1}:fs_delete`,
            }
          );
          await tx.insert(humanApprovalRequests).values([
            {
              id: a1,
              workspaceId: ws1.id,
              projectId: proj1,
              userId: u1,
              deviceId: dev1,
              actionKind: "fs_delete",
              riskTier: "T2",
              payloadSha256: "b".repeat(64),
              replayPayload: null,
              replayPayloadEnc: sealed1.encryptedSecret,
              replayEncryptionVersion: sealed1.encryptionVersion,
              replayKeyVersion: sealed1.keyVersion,
              summary: "Delete ws1.txt",
              targetLabel: "ws1.txt",
              status: "pending",
              executionOutcome: "pending",
              expiresAt: new Date(Date.now() + 600_000),
            },
            {
              id: a1Done,
              workspaceId: ws1.id,
              projectId: proj1,
              userId: u1,
              deviceId: dev1,
              actionKind: "fs_delete",
              riskTier: "T2",
              payloadSha256: "c".repeat(64),
              replayPayload: null,
              replayPayloadEnc: null,
              replayEncryptionVersion: null,
              replayKeyVersion: null,
              summary: "Already consumed",
              targetLabel: "done.txt",
              status: "consumed",
              executionOutcome: "succeeded",
              expiresAt: new Date(Date.now() + 600_000),
            },
          ]);
        }
      );

      await withWorkspaceScope(
        isoAppDb,
        { workspaceId: ws2.id, userId: u2, minimumRole: "owner" },
        async ({ tx }) => {
          const [p2] = await tx
            .insert(projects)
            .values({
              workspaceId: ws2.id,
              createdByUserId: u2,
              name: "Global Rot P2",
              slug: `p2-${randomUUID().slice(0, 8)}`,
            })
            .returning();
          proj2 = p2!.id;
          await tx.insert(companionDevices).values({
            id: dev2,
            workspaceId: ws2.id,
            userId: u2,
            deviceName: "Dev2",
            osPlatform: "win32",
            publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA\n-----END PUBLIC KEY-----",
            keyFingerprint: "ed25519:rot2",
            status: "active",
          });
          const sealed2 = cipher1.encrypt(
            JSON.stringify({
              actionKind: "structured_exec",
              executable: "node",
              args: ["-e", "console.log(1)"],
              workingDirRelative: ".",
              constraints: { shell: false, timeoutMs: 30_000, maxOutputBytes: 65_536, envAllowlist: [] },
            }),
            {
              workspaceId: ws2.id,
              credentialId: a2,
              providerKey: `dev_approval_v1:${proj2}:${u2}:${dev2}:structured_exec`,
            }
          );
          await tx.insert(humanApprovalRequests).values({
            id: a2,
            workspaceId: ws2.id,
            projectId: proj2,
            userId: u2,
            deviceId: dev2,
            actionKind: "structured_exec",
            riskTier: "T2",
            payloadSha256: "d".repeat(64),
            replayPayload: null,
            replayPayloadEnc: sealed2.encryptedSecret,
            replayEncryptionVersion: sealed2.encryptionVersion,
            replayKeyVersion: sealed2.keyVersion,
            summary: "Execute structured command: node -e [REDACTED_INLINE_CODE]",
            targetLabel: "node",
            status: "approved",
            executionOutcome: "pending",
            expiresAt: new Date(Date.now() + 600_000),
          });
        }
      );

      // Verify FORCE RLS still blocks unscoped reads under nexus_app
      expect(await isoAppDb.select().from(humanApprovalRequests)).toHaveLength(0);
      expect(await isoAppDb.select().from(companionDevices)).toHaveLength(0);

      // Global rotation with NO options must still discover and rotate across all workspaces and users
      const globalRot = await rotateApprovalReplayMasterKeys(isoAppDb, cipher2);
      expect(globalRot).toEqual({ scanned: 2, rotated: 2, skipped: 0 });

      const allRows = await isoAdminDb.select().from(humanApprovalRequests);
      const row1 = allRows.find((r) => r.id === a1);
      const row1Done = allRows.find((r) => r.id === a1Done);
      const row2 = allRows.find((r) => r.id === a2);

      expect(row1?.replayKeyVersion).toBe(2);
      expect(row1?.replayPayloadEnc).toMatch(/^enc:v1:k2:/);
      expect(
        JSON.parse(
          cipher2Only.decrypt(row1!.replayPayloadEnc!, {
            workspaceId: ws1.id,
            credentialId: a1,
            providerKey: `dev_approval_v1:${proj1}:${u1}:${dev1}:fs_delete`,
          })
        )
      ).toEqual({ actionKind: "fs_delete", relativePath: "ws1.txt", recursive: false });

      expect(row2?.replayKeyVersion).toBe(2);
      expect(row2?.replayPayloadEnc).toMatch(/^enc:v1:k2:/);
      expect(
        JSON.parse(
          cipher2Only.decrypt(row2!.replayPayloadEnc!, {
            workspaceId: ws2.id,
            credentialId: a2,
            providerKey: `dev_approval_v1:${proj2}:${u2}:${dev2}:structured_exec`,
          })
        )
      ).toMatchObject({ actionKind: "structured_exec", executable: "node" });

      expect(row1Done?.status).toBe("consumed");
      expect(row1Done?.replayPayload).toBeNull();
      expect(row1Done?.replayPayloadEnc).toBeNull();
      expect(row1Done?.replayKeyVersion).toBeNull();
      expect(row1Done?.replayEncryptionVersion).toBeNull();
    } finally {
      await isoAppPool?.end().catch(() => undefined);
      await isoAdminPool?.end().catch(() => undefined);
      await adminPool.query(`DROP DATABASE IF EXISTS "${isoDbName}" WITH (FORCE)`).catch(() => undefined);
    }
  }, 30_000);
});
