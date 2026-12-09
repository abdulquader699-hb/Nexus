import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDbClient,
  createDbPool,
  createWorkspaceWithDefaults,
  modelRouteFallbacks,
  modelRoutes,
  providerCooldowns,
  providerCredentials,
  runMigrations,
  seedGlobalModelCatalog,
  user,
  withWorkspaceScope,
  workspaceMembers,
  workspaceModelCapabilityEvidence,
  workspaceModels,
  type NexusDatabase,
} from "@nexus/db";
import { DeterministicTestAdapter } from "@nexus/provider-adapters";
import { CredentialCipher } from "@nexus/security";
import { listGlobalCatalog, listWorkspaceModels, probeWorkspaceModel, syncWorkspaceModels } from "./index.js";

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

describe.skipIf(!dbUrl)("Model Registry Stage 2 PostgreSQL 17 integration & isolation", () => {
  const adminPool = createDbPool(dbUrl!);
  const adminDb: NexusDatabase = createDbClient(adminPool);
  const appPool = createDbPool(dbUrl!, { role: "nexus_app" });
  const appDb: NexusDatabase = createDbClient(appPool);

  beforeAll(async () => {
    await runMigrations(dbUrl!);
    await seedGlobalModelCatalog(adminDb);
  });

  afterAll(async () => {
    await appPool.end();
    await adminPool.end();
  });

  it("syncs models only for admin+, keeps unverified capabilities unknown, probes live, and isolates across workspaces", async () => {
    const suffix = randomBytes(4).toString("hex");
    const ownerA = `reg-a-${suffix}`;
    const memberA = `reg-mem-${suffix}`;
    const ownerB = `reg-b-${suffix}`;

    await adminDb.insert(user).values([
      { id: ownerA, name: "Reg Owner A", email: `${ownerA}@nexus.local`, emailVerified: false },
      { id: memberA, name: "Reg Member A", email: `${memberA}@nexus.local`, emailVerified: false },
      { id: ownerB, name: "Reg Owner B", email: `${ownerB}@nexus.local`, emailVerified: false },
    ]);

    const wsA = await createWorkspaceWithDefaults(appDb, { name: `Reg WS A ${suffix}`, ownerUserId: ownerA });
    const wsB = await createWorkspaceWithDefaults(appDb, { name: `Reg WS B ${suffix}`, ownerUserId: ownerB });
    await adminDb.insert(workspaceMembers).values({
      workspaceId: wsA.id,
      userId: memberA,
      role: "member",
    });

    const credId = randomUUID();
    const cipher = new CredentialCipher({ activeKeyVersion: 1, keys: { 1: randomBytes(32) } });
    const enc = cipher.encrypt("test-secret-0000", {
      workspaceId: wsA.id,
      credentialId: credId,
      providerKey: "test_adapter",
    });

    await withWorkspaceScope(
      appDb,
      { workspaceId: wsA.id, userId: ownerA, minimumRole: "owner" },
      async ({ tx }) => {
        await tx.insert(providerCredentials).values({
          id: credId,
          workspaceId: wsA.id,
          createdByUserId: ownerA,
          providerKey: "test_adapter",
          nickname: "Test Adapter Cred",
          encryptedSecret: enc.encryptedSecret,
          encryptionVersion: 1,
          keyVersion: 1,
          keyFingerprint: enc.keyFingerprint,
        });
      }
    );

    const adapter = new DeterministicTestAdapter();
    const syncAuth = {
      testFixture: {
        models: [
          {
            providerKey: "test_adapter" as const,
            // Intentionally name with "vision-pro" to ensure registry NEVER infers vision from name!
            externalModelId: "test/gpt-vision-pro-unverified",
            displayName: "Test Vision-Named Model",
            version: null,
            contextWindow: null,
            pricingMetadata: null,
            metadataCapabilities: [],
          },
        ],
      },
    };

    // Member cannot trigger model sync (requires admin+)
    await expect(
      syncWorkspaceModels(appDb, {
        workspaceId: wsA.id,
        userId: memberA,
        credentialId: credId,
        adapter,
        authContext: syncAuth,
      })
    ).rejects.toThrow(/requires admin/i);

    // Owner syncs models explicitly
    const syncRes = await syncWorkspaceModels(appDb, {
      workspaceId: wsA.id,
      userId: ownerA,
      credentialId: credId,
      adapter,
      authContext: syncAuth,
    });
    expect(syncRes.syncedCount).toBe(1);

    // Global catalog remains untouched
    const catalog = await listGlobalCatalog(appDb);
    expect(catalog.some((c) => c.externalModelId === "test/gpt-vision-pro-unverified")).toBe(false);

    // Unprobed capabilities remain strictly "unknown" despite "vision" in model name
    const modelsA = await listWorkspaceModels(appDb, { workspaceId: wsA.id, userId: memberA });
    expect(modelsA).toHaveLength(1);
    const model = modelsA[0]!;
    expect(model.availabilityState).toBe("unverified");
    expect(model.capabilities.find((c) => c.capability === "vision")?.state).toBe("unknown");
    expect(model.capabilities.find((c) => c.capability === "streaming")?.state).toBe("unknown");

    // Cross-workspace isolation: Workspace B sees 0 models from Workspace A
    const modelsB = await listWorkspaceModels(appDb, { workspaceId: wsB.id, userId: ownerB });
    expect(modelsB).toHaveLength(0);

    await expect(
      probeWorkspaceModel(appDb, {
        workspaceId: wsB.id,
        userId: ownerB,
        workspaceModelId: model.id,
        adapter,
        authContext: {},
      })
    ).rejects.toThrow(/not found/i);

    // Explicit admin probe verifies streaming -> availabilityState becomes "verified"
    const probed = await probeWorkspaceModel(appDb, {
      workspaceId: wsA.id,
      userId: ownerA,
      workspaceModelId: model.id,
      adapter,
      authContext: {},
      capabilitiesToProbe: ["streaming", "vision"],
    });
    expect(probed.find((e) => e.capability === "streaming")?.state).toBe("supported");
    expect(probed.find((e) => e.capability === "streaming")?.verificationMethod).toBe("live_probe");
    expect(probed.find((e) => e.capability === "vision")?.state).toBe("unknown");

    const afterProbe = await listWorkspaceModels(appDb, { workspaceId: wsA.id, userId: memberA });
    expect(afterProbe[0]!.availabilityState).toBe("verified");
  });

  it("enforces P0-02 personal credential sync/probe authorization & P0-03 RLS sharing_scope containment under nexus_app", async () => {
    const suffix = randomBytes(4).toString("hex");
    const ownerId = `p03-owner-${suffix}`;
    const memberId = `p03-mem-${suffix}`;
    const viewerId = `p03-view-${suffix}`;

    await adminDb.insert(user).values([
      { id: ownerId, name: "Owner", email: `${ownerId}@nexus.local`, emailVerified: true },
      { id: memberId, name: "Member", email: `${memberId}@nexus.local`, emailVerified: true },
      { id: viewerId, name: "Viewer", email: `${viewerId}@nexus.local`, emailVerified: true },
    ]);

    const ws = await createWorkspaceWithDefaults(appDb, {
      name: `P03 Scope Workspace ${suffix}`,
      ownerUserId: ownerId,
    });
    await adminDb.insert(workspaceMembers).values([
      { workspaceId: ws.id, userId: memberId, role: "member" },
      { workspaceId: ws.id, userId: viewerId, role: "viewer" },
    ]);

    const cipher = new CredentialCipher({ activeKeyVersion: 1, keys: { 1: randomBytes(32) } });
    const personalCredId = randomUUID();
    const workspaceCredId = randomUUID();
    const encPersonal = cipher.encrypt("sk-personal", {
      workspaceId: ws.id,
      credentialId: personalCredId,
      providerKey: "test_adapter",
    });
    const encWorkspace = cipher.encrypt("sk-shared", {
      workspaceId: ws.id,
      credentialId: workspaceCredId,
      providerKey: "test_adapter",
    });
    await adminDb.insert(providerCredentials).values([
      {
        id: personalCredId,
        workspaceId: ws.id,
        providerKey: "test_adapter",
        nickname: "Member Personal Cred",
        sharingScope: "personal",
        encryptedSecret: encPersonal.encryptedSecret,
        encryptionVersion: 1,
        keyVersion: 1,
        keyFingerprint: encPersonal.keyFingerprint,
        createdByUserId: memberId,
      },
      {
        id: workspaceCredId,
        workspaceId: ws.id,
        providerKey: "test_adapter",
        nickname: "Admin Shared Cred",
        sharingScope: "workspace",
        encryptedSecret: encWorkspace.encryptedSecret,
        encryptionVersion: 1,
        keyVersion: 1,
        keyFingerprint: encWorkspace.keyFingerprint,
        createdByUserId: ownerId,
      },
    ]);

    const adapter = new DeterministicTestAdapter();
    let discoverCalls = 0;
    const spiedAdapter = Object.assign(
      Object.create(adapter) as DeterministicTestAdapter,
      {
        discoverModels: async (
          ctx: Parameters<typeof adapter.discoverModels>[0],
          sig?: AbortSignal
        ) => {
          discoverCalls += 1;
          return adapter.discoverModels(ctx, sig);
        },
      }
    );

    const syncFixture = {
      apiKey: "sk-test",
      testFixture: {
        models: [
          {
            providerKey: "test_adapter" as const,
            externalModelId: "test/personal-only-model",
            displayName: "Personal Model",
            version: null,
            contextWindow: null,
            pricingMetadata: null,
            metadataCapabilities: [],
          },
        ],
      },
    };

    // Member attempting to sync workspace-shared cred must fail BEFORE calling adapter discovery
    await expect(
      syncWorkspaceModels(appDb, {
        workspaceId: ws.id,
        userId: memberId,
        credentialId: workspaceCredId,
        adapter: spiedAdapter,
        authContext: syncFixture,
      })
    ).rejects.toThrow(/requires admin/i);
    expect(discoverCalls).toBe(0);

    // Owner/admin attempting to sync member's personal cred is rejected by RLS (not found) before discovery
    await expect(
      syncWorkspaceModels(appDb, {
        workspaceId: ws.id,
        userId: ownerId,
        credentialId: personalCredId,
        adapter: spiedAdapter,
        authContext: syncFixture,
      })
    ).rejects.toThrow(/not found/i);
    expect(discoverCalls).toBe(0);

    // Member CAN sync and probe their own personal credential
    const syncMember = await syncWorkspaceModels(appDb, {
      workspaceId: ws.id,
      userId: memberId,
      credentialId: personalCredId,
      adapter: spiedAdapter,
      authContext: syncFixture,
    });
    expect(syncMember.syncedCount).toBe(1);
    expect(discoverCalls).toBe(1);

    const memberModels = await listWorkspaceModels(appDb, { workspaceId: ws.id, userId: memberId });
    expect(memberModels).toHaveLength(1);
    const personalModelId = memberModels[0]!.id;

    // Owner in same workspace MUST NOT see member's personal model (RLS enforced at PostgreSQL layer!)
    const ownerModels = await listWorkspaceModels(appDb, { workspaceId: ws.id, userId: ownerId });
    expect(ownerModels).toHaveLength(0);

    // Viewer blocked across model APIs
    await expect(
      listWorkspaceModels(appDb, { workspaceId: ws.id, userId: viewerId })
    ).rejects.toThrow(/insufficient/i);

    // Insert a cooldown tied to member's personal cred under member RLS context
    await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: memberId, minimumRole: "member" },
      async ({ tx }) => {
        await tx.insert(providerCooldowns).values({
          workspaceId: ws.id,
          credentialId: personalCredId,
          scopeKey: "provider:test_adapter",
          reasonCode: "rate_limited",
          cooldownUntil: new Date(Date.now() + 60_000),
          retryAfterSeconds: 60,
        });
      }
    );

    // Direct PostgreSQL nexus_app RLS isolation checks for Owner (another user in SAME workspace):
    // 0 rows from workspace_models, workspace_model_capability_evidence, and provider_cooldowns!
    await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: ownerId, minimumRole: "admin" },
      async ({ tx }) => {
        const wmRows = await tx.select().from(workspaceModels);
        const evRows = await tx.select().from(workspaceModelCapabilityEvidence);
        const cdRows = await tx.select().from(providerCooldowns);
        expect(wmRows).toHaveLength(0);
        expect(evRows).toHaveLength(0);
        expect(cdRows).toHaveLength(0);
      }
    );

    // Member CAN probe their own personal model; live_probe preserved across subsequent metadata sync
    const probed = await probeWorkspaceModel(appDb, {
      workspaceId: ws.id,
      userId: memberId,
      workspaceModelId: personalModelId,
      adapter: spiedAdapter,
      authContext: {},
      capabilitiesToProbe: ["streaming"],
    });
    expect(probed.find((e) => e.capability === "streaming")?.state).toBe("supported");

    // Admin CANNOT probe member's personal model
    await expect(
      probeWorkspaceModel(appDb, {
        workspaceId: ws.id,
        userId: ownerId,
        workspaceModelId: personalModelId,
        adapter: spiedAdapter,
        authContext: {},
      })
    ).rejects.toThrow(/not found/i);

    // PostgreSQL RLS WITH CHECK rejects binding a personal model into workspace model_routes or fallbacks
    async function expectPgRlsRejection(fn: () => Promise<unknown>): Promise<void> {
      let caught: unknown;
      try {
        await fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeTruthy();
      const pgCause = (caught as { cause?: { code?: string; message?: string } })?.cause;
      expect(pgCause?.code).toBe("42501");
      expect(pgCause?.message ?? "").toMatch(/row-level security/i);
    }

    await expectPgRlsRejection(() =>
      withWorkspaceScope(
        appDb,
        { workspaceId: ws.id, userId: memberId, minimumRole: "member" },
        async ({ tx }) => {
          await tx.insert(modelRoutes).values({
            workspaceId: ws.id,
            taskCategory: "general",
            routerMode: "auto",
            preferredModelId: personalModelId,
          });
        }
      )
    );

    const routeRow = await withWorkspaceScope(
      appDb,
      { workspaceId: ws.id, userId: ownerId, minimumRole: "admin" },
      async ({ tx }) => {
        const [r] = await tx
          .insert(modelRoutes)
          .values({
            workspaceId: ws.id,
            taskCategory: "general",
            routerMode: "auto",
            preferredModelId: null,
          })
          .returning({ id: modelRoutes.id });
        return r!;
      }
    );

    await expectPgRlsRejection(() =>
      withWorkspaceScope(
        appDb,
        { workspaceId: ws.id, userId: memberId, minimumRole: "member" },
        async ({ tx }) => {
          await tx.insert(modelRouteFallbacks).values({
            workspaceId: ws.id,
            routeId: routeRow.id,
            workspaceModelId: personalModelId,
            priorityOrder: 1,
          });
        }
      )
    );
  });
});
