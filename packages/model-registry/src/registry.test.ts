import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createDbClient,
  createDbPool,
  createWorkspaceWithDefaults,
  providerCredentials,
  runMigrations,
  seedGlobalModelCatalog,
  user,
  withWorkspaceScope,
  workspaceMembers,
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
});
