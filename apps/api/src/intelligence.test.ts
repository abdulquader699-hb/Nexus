import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activeStreamSlots,
  conversations,
  createDbClient,
  createDbPool,
  providerCredentials,
  runMigrations,
  seedGlobalModelCatalog,
  withWorkspaceScope,
  workspaceMembers,
  type NexusDatabase,
} from "@nexus/db";
import type { ProviderAdapter, TestAdapterFixture } from "@nexus/provider-adapters";
import { createDefaultAdapterRegistry, type GatewayCandidateModel } from "@nexus/provider-gateway";
import { CredentialCipher, LocalDiskAttachmentStorage } from "@nexus/security";
import { buildApp } from "./app.js";
import { loadRootEnvFile, parseApiEnv } from "./env.js";

loadRootEnvFile();

function formatCookieHeader(setCookie: string | string[] | undefined): string {
  if (!setCookie) return "";
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  return list.map((c) => c.split(";")[0] ?? "").filter(Boolean).join("; ");
}

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]);

describe("Stage 4 Fastify Intelligence API Routes, Security, SSE, Attachments & Idempotency", () => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error("DATABASE_URL must be configured to run Stage 4 API tests.");
  }

  let pool: Pool;
  let adminPool: Pool;
  let db: NexusDatabase;
  let adminDb: NexusDatabase;
  let app: FastifyInstance;
  let tempStorageDir: string;

  const masterKeyHex = randomBytes(32).toString("hex");
  const cipher = new CredentialCipher({
    activeKeyVersion: 1,
    keys: { 1: Buffer.from(masterKeyHex, "hex") },
  });

  // Mutable test fixture hooks for deterministic adapter tests
  let completionCallCount = 0;
  let activeFixtureHandler: (cand: GatewayCandidateModel) => TestAdapterFixture = () => ({
    scenario: "success",
    responseText: "Stage 4 default reply",
    streamChunks: ["Hello ", "from ", "SSE"],
  });
  let connectionTestFixtureHandler: (credId: string) => TestAdapterFixture = () => ({
    scenario: "success",
    models: [
      {
        providerKey: "test_adapter",
        externalModelId: "test-model-alpha",
        displayName: "Test Alpha",
        version: "1.0",
        contextWindow: 32768,
        pricingMetadata: { promptPerMillionUsd: 0.2, completionPerMillionUsd: 0.6, pricingSource: "stage4-test" },
        metadataCapabilities: [],
      },
      {
        providerKey: "test_adapter",
        externalModelId: "test-model-beta",
        displayName: "Test Beta",
        version: "1.0",
        contextWindow: 16384,
        pricingMetadata: null,
        metadataCapabilities: [],
      },
    ],
  });

  let ownerCookie = "";
  let ownerUserId = "";
  let admin2Cookie = "";
  let admin2UserId = "";
  let memberCookie = "";
  let memberUserId = "";
  let viewerCookie = "";
  let viewerUserId = "";
  let outsiderCookie = "";
  let wsId = "";

  async function registerUser(label: string) {
    const email = `s4_${label}_${randomUUID().slice(0, 8)}@example.test`;
    const password = "Stage4!StrongPassword9";
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: `S4 ${label}`, email, password },
    });
    expect(res.statusCode).toBe(200);
    const cookie = formatCookieHeader(res.headers["set-cookie"]);
    const me = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie },
    });
    expect(me.statusCode).toBe(200);
    const body = me.json();
    return {
      cookie,
      userId: body.user.id as string,
      workspaceId: body.workspaces[0].id as string,
    };
  }

  beforeAll(async () => {
    await runMigrations(dbUrl);
    adminPool = createDbPool(dbUrl);
    adminDb = createDbClient(adminPool);
    await seedGlobalModelCatalog(adminDb);

    pool = createDbPool(dbUrl, { role: "nexus_app", max: 12 });
    db = createDbClient(pool);
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-stage4-att-"));

    const env = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: dbUrl,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGIN: "http://localhost:3000",
      LOG_LEVEL: "silent",
      NEXUS_MASTER_KEY: masterKeyHex,
      NEXUS_STORAGE_DIR: tempStorageDir,
      NEXUS_DELETION_LEDGER_PATH: path.join(tempStorageDir, "tombstones.jsonl"),
    });

    app = await buildApp({
      env,
      db,
      pool,
      cipher,
      attachmentStorage: new LocalDiskAttachmentStorage(tempStorageDir),
      testFixtureResolver: (cand) => {
        completionCallCount += 1;
        return activeFixtureHandler(cand);
      },
      testConnectionFixtureResolver: (credId) => connectionTestFixtureHandler(credId),
    });

    const rawInject = app.inject.bind(app);
    (app as unknown as { inject: (opts: string | InjectOptions) => unknown }).inject = (
      opts: string | InjectOptions
    ) => {
      if (typeof opts === "object" && opts !== null) {
        const m = String(opts.method ?? "GET").toUpperCase();
        if (m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE") {
          return rawInject({
            ...opts,
            headers: { "x-nexus-csrf": "1", ...(opts.headers ?? {}) },
          });
        }
      }
      return rawInject(opts);
    };

    const owner = await registerUser("owner");
    ownerCookie = owner.cookie;
    ownerUserId = owner.userId;
    wsId = owner.workspaceId;

    const admin2 = await registerUser("admin2");
    admin2Cookie = admin2.cookie;
    admin2UserId = admin2.userId;

    const member = await registerUser("member");
    memberCookie = member.cookie;
    memberUserId = member.userId;

    const viewer = await registerUser("viewer");
    viewerCookie = viewer.cookie;
    viewerUserId = viewer.userId;

    const outsider = await registerUser("outsider");
    outsiderCookie = outsider.cookie;

    await adminDb.insert(workspaceMembers).values([
      { workspaceId: wsId, userId: admin2UserId, role: "admin" },
      { workspaceId: wsId, userId: memberUserId, role: "member" },
      { workspaceId: wsId, userId: viewerUserId, role: "viewer" },
    ]);
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await adminPool.end();
    await fs.rm(tempStorageDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("documents Stage 4 Intelligence routes and error/stream examples in OpenAPI /documentation/json", async () => {
    const res = await app.inject({ method: "GET", url: "/documentation/json" });
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.info.version).toBe("0.2.0");
    expect(spec.paths["/api/v1/workspaces/{workspaceId}/credentials"]).toBeDefined();
    expect(spec.paths["/api/v1/workspaces/{workspaceId}/models/sync"]).toBeDefined();
    expect(spec.paths["/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/stream"]).toBeDefined();
    expect(spec.paths["/api/v1/workspaces/{workspaceId}/conversations/{conversationId}/attachments"]).toBeDefined();

    const exampleKeys = Object.keys(spec.components?.examples ?? {});
    expect(exampleKeys).toEqual(
      expect.arrayContaining([
        "SuccessCompletion",
        "ValidationError",
        "AuthenticationError",
        "AuthorizationError",
        "RateLimitError",
        "ProviderFailureError",
        "IdempotencyConflict",
        "IdempotencyInProgress",
        "StreamingEvents",
      ])
    );
  });

  it("enforces credential lifecycle, personal vs workspace sharing, platform key non-exposure, SSRF, and secret redaction", async () => {
    // Unauthenticated & cross-workspace access fail closed
    const unauth = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/credentials`,
    });
    expect(unauth.statusCode).toBe(401);

    const crossWs = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: outsiderCookie },
    });
    expect(crossWs.statusCode).toBe(403);

    // Viewer blocked from credential reads & writes
    const viewerList = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: viewerCookie },
    });
    expect(viewerList.statusCode).toBe(403);

    // Member CANNOT create workspace-shared credentials (403)
    const memberWsCred = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: memberCookie },
      payload: {
        providerKey: "test_adapter",
        nickname: "Member Forbidden Shared",
        sharingScope: "workspace",
        secret: "member-forbidden-secret",
      },
    });
    expect(memberWsCred.statusCode).toBe(403);

    // Member CAN create their own PERSONAL credential (strictly private to member)
    const memberPersonalRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: memberCookie },
      payload: {
        providerKey: "test_adapter",
        nickname: "Member Personal Cred",
        sharingScope: "personal",
        secret: "member-private-secret-9999",
      },
    });
    expect(memberPersonalRes.statusCode).toBe(201);
    const personalCredId = memberPersonalRes.json().credential.id as string;
    expect(memberPersonalRes.json().credential.sharingScope).toBe("personal");
    expect(JSON.stringify(memberPersonalRes.json())).not.toContain("member-private-secret-9999");

    // Admin2 CANNOT see, test, update, or delete Member's personal credential (PostgreSQL RLS + API guard)
    const adminList = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: admin2Cookie },
    });
    expect(adminList.statusCode).toBe(200);
    expect(
      (adminList.json().items as Array<{ id: string }>).some((c) => c.id === personalCredId)
    ).toBe(false);

    const adminPatchPersonal = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsId}/credentials/${personalCredId}`,
      headers: { cookie: admin2Cookie },
      payload: { nickname: "Hijacked" },
    });
    expect([403, 404]).toContain(adminPatchPersonal.statusCode);

    // SSRF guard blocks private/loopback baseUrl on non-Ollama credentials
    const ssrfCred = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: ownerCookie },
      payload: {
        providerKey: "openai_compat",
        nickname: "Evil Loopback",
        sharingScope: "workspace",
        baseUrl: "http://127.0.0.1:9999/v1",
        secret: "sk-evil",
      },
    });
    expect(ssrfCred.statusCode).toBe(400);

    // P0-05: Role authorization MUST reject member BEFORE triggering outbound DNS lookup on baseUrl
    const memberPreAuthDns = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: memberCookie },
      payload: {
        providerKey: "openai_compat",
        nickname: "Unauthorized DNS Probe",
        sharingScope: "workspace",
        baseUrl: "https://unresolvable-preauth-p005-check.invalid/v1",
        secret: "sk-denied",
      },
    });
    expect(memberPreAuthDns.statusCode).toBe(403);

    // Platform env credential never leaks raw secrets (only boolean platformManagedAvailable)
    const prevPlat = process.env.NEXUS_PLATFORM_NVIDIA_API_KEY;
    process.env.NEXUS_PLATFORM_NVIDIA_API_KEY = "nvapi-platform-top-secret-do-not-expose";
    try {
      const wsCredCreate = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${wsId}/credentials`,
        headers: { cookie: ownerCookie },
        payload: {
          providerKey: "test_adapter",
          nickname: "WS Shared Test Cred",
          sharingScope: "workspace",
          secret: "ws-shared-secret-abcdef",
          billingClassification: "paid",
          dataRetentionPolicy: "no_training",
        },
      });
      expect(wsCredCreate.statusCode).toBe(201);
      const wsCredId = wsCredCreate.json().credential.id as string;
      const wsCredList = await app.inject({
        method: "GET",
        url: `/api/v1/workspaces/${wsId}/credentials`,
        headers: { cookie: memberCookie },
      });
      expect(wsCredList.statusCode).toBe(200);
      expect(wsCredList.json().platformManagedAvailable).toBe(true);
      expect(JSON.stringify(wsCredList.json())).not.toContain("nvapi-platform-top-secret-do-not-expose");
      expect(JSON.stringify(wsCredList.json())).not.toContain("ws-shared-secret-abcdef");
      expect(JSON.stringify(wsCredList.json())).not.toContain("encryptedSecret");

      // Connection test success then failure (auth error redacts secret cleanly)
      const okTest = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${wsId}/credentials/${wsCredId}/test`,
        headers: { cookie: ownerCookie },
      });
      expect(okTest.statusCode).toBe(200);
      expect(okTest.json().ok).toBe(true);
      expect(okTest.json().discoveredCount).toBe(2);

      const prevHandler = connectionTestFixtureHandler;
      connectionTestFixtureHandler = () => ({ scenario: "auth_error" });
      const failTest = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${wsId}/credentials/${wsCredId}/test`,
        headers: { cookie: ownerCookie },
      });
      connectionTestFixtureHandler = prevHandler;
      expect(failTest.statusCode).toBe(200);
      expect(failTest.json().ok).toBe(false);
      expect(failTest.json().errorCode).toBe("auth_error");

      // Verify secret stays absent from DB error message
      const [dbCred] = await withWorkspaceScope(
        db,
        { workspaceId: wsId, userId: ownerUserId, minimumRole: "member" },
        ({ tx }) => tx.select().from(providerCredentials).where(eq(providerCredentials.id, wsCredId))
      );
      expect(dbCred?.lastErrorMessage ?? "").not.toContain("ws-shared-secret-abcdef");

      // P0-02: member CAN sync, probe, and toggle availability on their own enabled personal credential;
      // admin/owner in same workspace MUST NOT access or route-bind member's personal model
      const memberSyncPersonal = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${wsId}/models/sync`,
        headers: { cookie: memberCookie },
        payload: { credentialId: personalCredId },
      });
      expect(memberSyncPersonal.statusCode).toBe(200);
      expect(memberSyncPersonal.json().syncedCount).toBe(2);

      const memberPersonalModels = await app.inject({
        method: "GET",
        url: `/api/v1/workspaces/${wsId}/models`,
        headers: { cookie: memberCookie },
      });
      expect(memberPersonalModels.statusCode).toBe(200);
      const personalAlpha = (
        memberPersonalModels.json().items as Array<{ id: string; credentialId: string }>
      ).find((m) => m.credentialId === personalCredId)!;
      expect(personalAlpha).toBeDefined();

      const memberProbePersonal = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${wsId}/models/${personalAlpha.id}/probe`,
        headers: { cookie: memberCookie },
        payload: { capabilities: ["streaming"] },
      });
      expect(memberProbePersonal.statusCode).toBe(200);

      const memberPatchPersonal = await app.inject({
        method: "PATCH",
        url: `/api/v1/workspaces/${wsId}/models/${personalAlpha.id}`,
        headers: { cookie: memberCookie },
        payload: { availabilityState: "deprecated" },
      });
      expect(memberPatchPersonal.statusCode).toBe(200);
      expect(memberPatchPersonal.json().availabilityState).toBe("deprecated");

      // Owner/admin CANNOT view, probe, patch, or route-bind member's personal model
      const ownerViewPersonalProbe = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${wsId}/models/${personalAlpha.id}/probe`,
        headers: { cookie: ownerCookie },
        payload: { capabilities: ["streaming"] },
      });
      expect(ownerViewPersonalProbe.statusCode).toBe(404);

      const ownerPatchPersonal = await app.inject({
        method: "PATCH",
        url: `/api/v1/workspaces/${wsId}/models/${personalAlpha.id}`,
        headers: { cookie: ownerCookie },
        payload: { availabilityState: "verified" },
      });
      expect(ownerPatchPersonal.statusCode).toBe(404);

      const bindPersonalRoute = await app.inject({
        method: "PUT",
        url: `/api/v1/workspaces/${wsId}/routes/general`,
        headers: { cookie: ownerCookie },
        payload: {
          routerMode: "auto",
          preferredModelId: personalAlpha.id,
          fallbackModelIds: [],
        },
      });
      expect(bindPersonalRoute.statusCode).toBe(400);

      // PATCH toggling isEnabled + omitted secret preserves encrypted secret; delete removes personal cred
      const patchRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/workspaces/${wsId}/credentials/${personalCredId}`,
        headers: { cookie: memberCookie },
        payload: { isEnabled: false },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().credential.isEnabled).toBe(false);

      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/workspaces/${wsId}/credentials/${personalCredId}`,
        headers: { cookie: memberCookie },
      });
      expect(delRes.statusCode).toBe(200);
    } finally {
      if (prevPlat === undefined) {
        delete process.env.NEXUS_PLATFORM_NVIDIA_API_KEY;
      } else {
        process.env.NEXUS_PLATFORM_NVIDIA_API_KEY = prevPlat;
      }
    }
  });

  it("handles providers, catalog, sync, explicit capability probing, routing config, and unknown-capability rejection", async () => {
    const providersRes = await app.inject({
      method: "GET",
      url: "/api/v1/providers",
      headers: { cookie: memberCookie },
    });
    expect(providersRes.statusCode).toBe(200);
    expect(providersRes.json().items.length).toBeGreaterThanOrEqual(7);

    const catalogRes = await app.inject({
      method: "GET",
      url: "/api/v1/catalog/models?providerKey=nvidia",
      headers: { cookie: memberCookie },
    });
    expect(catalogRes.statusCode).toBe(200);
    expect(catalogRes.json().items.length).toBeGreaterThan(0);

    // Create a workspace credential for test_adapter and sync its models
    const credRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: ownerCookie },
      payload: {
        providerKey: "test_adapter",
        nickname: "Registry Sync Cred",
        sharingScope: "workspace",
        secret: "sync-secret-1",
      },
    });
    const credId = credRes.json().credential.id as string;

    const syncRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/models/sync`,
      headers: { cookie: ownerCookie },
      payload: { credentialId: credId },
    });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json().syncedCount).toBe(2);

    const listModels = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/models`,
      headers: { cookie: memberCookie },
    });
    expect(listModels.statusCode).toBe(200);
    const alpha = (listModels.json().items as Array<{ id: string; externalModelId: string; capabilities: Array<{ capability: string; state: string }> }>).find(
      (m) => m.externalModelId === "test-model-alpha"
    )!;
    const beta = (listModels.json().items as Array<{ id: string; externalModelId: string }>).find(
      (m) => m.externalModelId === "test-model-beta"
    )!;

    // Unknown capabilities before probing -> gateway resolve with streaming required fails (not guessed!)
    const resolveBeforeProbe = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/routes/resolve`,
      headers: { cookie: memberCookie },
      payload: { routerMode: "manual", selectedModelId: alpha.id, streaming: true },
    });
    expect(resolveBeforeProbe.statusCode).toBe(400);

    // Member and viewer CANNOT sync, probe, or toggle workspace-shared models
    const memberSyncShared = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/models/sync`,
      headers: { cookie: memberCookie },
      payload: { credentialId: credId },
    });
    expect(memberSyncShared.statusCode).toBe(403);

    const viewerSyncShared = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/models/sync`,
      headers: { cookie: viewerCookie },
      payload: { credentialId: credId },
    });
    expect(viewerSyncShared.statusCode).toBe(403);

    const memberProbeShared = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/models/${alpha.id}/probe`,
      headers: { cookie: memberCookie },
      payload: { capabilities: ["streaming"] },
    });
    expect(memberProbeShared.statusCode).toBe(403);

    const viewerProbeShared = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/models/${alpha.id}/probe`,
      headers: { cookie: viewerCookie },
      payload: { capabilities: ["streaming"] },
    });
    expect(viewerProbeShared.statusCode).toBe(403);

    // Explicit probe marks streaming as verified/supported
    const probeRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/models/${alpha.id}/probe`,
      headers: { cookie: ownerCookie },
      payload: { capabilities: ["streaming", "tools"] },
    });
    expect(probeRes.statusCode).toBe(200);
    expect(
      (probeRes.json().evidence as Array<{ capability: string; state: string }>).find(
        (e) => e.capability === "streaming"
      )?.state
    ).toBe("supported");

    // Disable beta via PATCH availabilityState='retired' and configure general route preferring alpha
    const retireBeta = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsId}/models/${beta.id}`,
      headers: { cookie: ownerCookie },
      payload: { availabilityState: "retired" },
    });
    expect(retireBeta.statusCode).toBe(200);

    const routeRes = await app.inject({
      method: "PUT",
      url: `/api/v1/workspaces/${wsId}/routes/general`,
      headers: { cookie: ownerCookie },
      payload: {
        routerMode: "auto",
        preferredModelId: alpha.id,
        fallbackModelIds: [],
      },
    });
    expect(routeRes.statusCode).toBe(200);
    expect(routeRes.json().route.preferredModelId).toBe(alpha.id);

    const resolveAfterProbe = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/routes/resolve`,
      headers: { cookie: memberCookie },
      payload: { routerMode: "auto", taskCategory: "general", streaming: true },
    });
    expect(resolveAfterProbe.statusCode).toBe(200);
    expect(resolveAfterProbe.json().selection.selectedModelId).toBe(alpha.id);
  });

  it("supports private conversation CRUD, branching, completions, SSE streaming, cancellation, idempotency, attachments, usage & rate limits", async () => {
    // Dedicated workspace with cleanly verified alpha model
    const wsRes = await app.inject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: { cookie: ownerCookie },
      payload: { name: "Stage 4 Chat Workspace" },
    });
    const chatWsId = wsRes.json().workspace.id as string;
    await adminDb.insert(workspaceMembers).values([
      { workspaceId: chatWsId, userId: admin2UserId, role: "admin" },
      { workspaceId: chatWsId, userId: viewerUserId, role: "viewer" },
    ]);

    const credRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/credentials`,
      headers: { cookie: ownerCookie },
      payload: {
        providerKey: "test_adapter",
        nickname: "Chat Cred",
        sharingScope: "workspace",
        secret: "chat-secret",
      },
    });
    const credId = credRes.json().credential.id as string;

    await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/models/sync`,
      headers: { cookie: ownerCookie },
      payload: { credentialId: credId },
    });
    const modelsRes = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${chatWsId}/models`,
      headers: { cookie: ownerCookie },
    });
    const alphaId = (modelsRes.json().items as Array<{ id: string; externalModelId: string }>).find(
      (m) => m.externalModelId === "test-model-alpha"
    )!.id;
    await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/models/${alphaId}/probe`,
      headers: { cookie: ownerCookie },
      payload: { capabilities: ["streaming", "vision"] },
    });

    // 1. Conversation CRUD & Private Ownership Isolation (admin2 CANNOT read owner's conversation!)
    const convCreate = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations`,
      headers: { cookie: ownerCookie },
      payload: { selectedModelId: alphaId, routerMode: "manual" },
    });
    expect(convCreate.statusCode).toBe(201);
    const convId = convCreate.json().conversation.id as string;

    const admin2ReadPrivate = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}`,
      headers: { cookie: admin2Cookie },
    });
    expect(admin2ReadPrivate.statusCode).toBe(404);

    // Viewer blocked from creating conversations
    const viewerConv = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations`,
      headers: { cookie: viewerCookie },
      payload: { title: "Denied" },
    });
    expect(viewerConv.statusCode).toBe(403);

    // 2. Attachments upload validation, magic bytes, download & traversal protection
    const spoofedPng = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/attachments`,
      headers: { cookie: ownerCookie },
      payload: {
        filename: "fake.png",
        mimeType: "image/png",
        contentBase64: Buffer.from("NOT_A_PNG").toString("base64"),
      },
    });
    expect(spoofedPng.statusCode).toBe(400);

    const uploadPng = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/attachments`,
      headers: { cookie: ownerCookie },
      payload: {
        filename: "../../evil-path/tiny.png",
        mimeType: "image/png",
        contentBase64: VALID_PNG_BYTES.toString("base64"),
      },
    });
    expect(uploadPng.statusCode).toBe(201);
    const attId = uploadPng.json().attachment.id as string;
    expect(uploadPng.json().attachment.filename).toBe("tiny.png");

    // Admin2 cannot download attachment on owner's private conversation
    const admin2Att = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/attachments/${attId}`,
      headers: { cookie: admin2Cookie },
    });
    expect(admin2Att.statusCode).toBe(404);

    const ownerAtt = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/attachments/${attId}`,
      headers: { cookie: ownerCookie },
    });
    expect(ownerAtt.statusCode).toBe(200);
    expect(ownerAtt.headers["x-content-type-options"]).toBe("nosniff");
    expect(Buffer.compare(ownerAtt.rawPayload, VALID_PNG_BYTES)).toBe(0);

    // Sending PNG attachment to model whose 'vision' capability is 'unknown' fails closed cleanly (400)
    const visionRejected = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/messages`,
      headers: { cookie: ownerCookie },
      payload: {
        clientRequestId: randomUUID(),
        mode: "send",
        content: "Inspect unknown-vision PNG",
        attachmentIds: [attId],
      },
    });
    expect(visionRejected.statusCode).toBe(400);

    const uploadTxt = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/attachments`,
      headers: { cookie: ownerCookie },
      payload: {
        filename: "../../evil-path/notes.txt",
        mimeType: "text/plain",
        contentBase64: Buffer.from("Project context line", "utf8").toString("base64"),
      },
    });
    expect(uploadTxt.statusCode).toBe(201);
    const txtAttId = uploadTxt.json().attachment.id as string;
    expect(uploadTxt.json().attachment.filename).toBe("notes.txt");

    // 3. Completion request + attachment + Idempotency (concurrent burst, replay, 409 mismatch, failed state)
    completionCallCount = 0;
    const reqKey1 = randomUUID();
    activeFixtureHandler = () => ({
      scenario: "success",
      responseText: "Reply with attachment text",
      delayMs: 50,
    });

    const sendPayload = {
      clientRequestId: reqKey1,
      mode: "send" as const,
      content: "Summarize attached text",
      attachmentIds: [txtAttId],
    };

    const [c1, c2] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/messages`,
        headers: { cookie: ownerCookie },
        payload: sendPayload,
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/messages`,
        headers: { cookie: ownerCookie },
        payload: sendPayload,
      }),
    ]);

    expect(c1.statusCode).toBe(200);
    expect(c2.statusCode).toBe(200);
    expect(completionCallCount).toBe(1); // Coalesced — provider called ONCE!
    const reusedSet = [c1.json().idempotencyReused, c2.json().idempotencyReused].sort();
    expect(reusedSet).toEqual([false, true]);

    // Replay after completion
    const replayRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/messages`,
      headers: { cookie: ownerCookie },
      payload: sendPayload,
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.headers["idempotency-status"]).toBe("reused");
    expect(replayRes.json().content).toBe("Reply with attachment text");
    expect(completionCallCount).toBe(1);

    // Same key with DIFFERENT payload -> 409 IDEMPOTENCY_CONFLICT
    const mismatchRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/messages`,
      headers: { cookie: ownerCookie },
      payload: { ...sendPayload, content: "Different tampered prompt" },
    });
    expect(mismatchRes.statusCode).toBe(409);
    expect(mismatchRes.json().error.code).toBe("IDEMPOTENCY_CONFLICT");

    // 4. Branching: Edit & Regenerate create sibling branches preserving original leaf
    const firstUserMsgId = (c1.json().userMessage?.id ?? c2.json().userMessage?.id) as string;
    const firstAsstMsgId = (c1.json().assistantMessage?.id ?? c2.json().assistantMessage?.id) as string;

    activeFixtureHandler = () => ({ scenario: "success", responseText: "Regenerated sibling reply" });
    const regenRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/messages`,
      headers: { cookie: ownerCookie },
      payload: {
        clientRequestId: randomUUID(),
        mode: "regenerate",
        targetMessageId: firstAsstMsgId,
      },
    });
    expect(regenRes.statusCode).toBe(200);
    expect(regenRes.json().content).toBe("Regenerated sibling reply");

    activeFixtureHandler = () => ({ scenario: "success", responseText: "Edited branch reply" });
    const editRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/messages`,
      headers: { cookie: ownerCookie },
      payload: {
        clientRequestId: randomUUID(),
        mode: "edit",
        targetMessageId: firstUserMsgId,
        content: "Edited user prompt",
      },
    });
    expect(editRes.statusCode).toBe(200);
    const convHistory = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}`,
      headers: { cookie: ownerCookie },
    });
    expect(convHistory.json().allMessages.length).toBeGreaterThanOrEqual(5);

    // 5. Real HTTP SSE streaming + mid-flight 202 IDEMPOTENCY_IN_PROGRESS + client disconnect abort
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    activeFixtureHandler = () => ({
      scenario: "success",
      streamChunks: ["First ", "chunk ", "done"],
      delayMs: 35,
    });
    const sseKey = randomUUID();
    const sseAbort = new AbortController();
    const ssePromise = fetch(
      `${address}/api/v1/workspaces/${chatWsId}/conversations/${convId}/stream`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-nexus-csrf": "1",
          cookie: ownerCookie,
        },
        body: JSON.stringify({
          clientRequestId: sseKey,
          mode: "send",
          content: "Stream over real HTTP",
        }),
        signal: sseAbort.signal,
      }
    );

    // Wait briefly so stream #1 enters in_progress, then probe with identical key (after brief 15ms)
    // Wait: test full SSE completion cleanly first, then test 202 while active + client abort!
    const sseRes = await ssePromise;
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseBody = await sseRes.text();
    expect(sseBody).toContain("event: stream_start");
    expect(sseBody).toContain("event: text_delta");
    expect(sseBody).toContain("event: provider_done");
    expect(sseBody.match(/event: stream_end/g)).toHaveLength(1);
    expect(sseBody).toContain("\"terminalStatus\":\"completed\"");

    // Client disconnect cancellation test over real socket + concurrent 202 in_progress probe
    activeFixtureHandler = () => ({
      scenario: "success",
      streamChunks: ["slow-1", "slow-2", "slow-3", "slow-4"],
      delayMs: 700,
    });
    const cancelKey = randomUUID();
    const cancelAc = new AbortController();
    const slowRes = await fetch(
      `${address}/api/v1/workspaces/${chatWsId}/conversations/${convId}/stream`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-nexus-csrf": "1", cookie: ownerCookie },
        body: JSON.stringify({
          clientRequestId: cancelKey,
          mode: "send",
          content: "Disconnect & 202 check",
        }),
        signal: cancelAc.signal,
      }
    );
    const reader = slowRes.body!.getReader();
    await reader.read(); // read first SSE chunk -> stream is actively in_progress!

    // Duplicate call during active stream (>2000ms remaining) -> 202 IDEMPOTENCY_IN_PROGRESS
    const inProgProbe = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/messages`,
      headers: { cookie: ownerCookie },
      payload: {
        clientRequestId: cancelKey,
        mode: "send",
        content: "Disconnect & 202 check",
      },
    });
    expect(inProgProbe.statusCode).toBe(202);
    expect(inProgProbe.json().idempotency.status).toBe("in_progress");

    // Abort client connection and verify zero leaked stream slots
    cancelAc.abort();
    await reader.cancel().catch(() => undefined);
    let leakedSlots: unknown[] = [];
    for (let attempt = 0; attempt < 20; attempt++) {
      leakedSlots = await withWorkspaceScope(
        db,
        { workspaceId: chatWsId, userId: ownerUserId, minimumRole: "member" },
        ({ tx }) => tx.select().from(activeStreamSlots).where(eq(activeStreamSlots.workspaceId, chatWsId))
      );
      if (leakedSlots.length === 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(leakedSlots).toHaveLength(0);

    // 6. Mid-stream failure persists partial assistant text with terminalStatus='interrupted'
    activeFixtureHandler = () => ({
      scenario: "mid_stream_failure",
      streamChunks: ["PartialChunkBeforeFail"],
    });
    const interruptedKey = randomUUID();
    const interruptedRes = await fetch(
      `${address}/api/v1/workspaces/${chatWsId}/conversations/${convId}/stream`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-nexus-csrf": "1", cookie: ownerCookie },
        body: JSON.stringify({
          clientRequestId: interruptedKey,
          mode: "send",
          content: "Trigger interrupted stream",
        }),
      }
    );
    const interruptedText = await interruptedRes.text();
    expect(interruptedText).toContain("\"terminalStatus\":\"interrupted\"");
    expect(interruptedText.match(/event: stream_end/g)).toHaveLength(1);

    // Subsequent duplicate of previously interrupted key hits 409 IDEMPOTENCY_PREVIOUSLY_FAILED
    const prevFailProbe = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/messages`,
      headers: { cookie: ownerCookie },
      payload: {
        clientRequestId: interruptedKey,
        mode: "send",
        content: "Trigger interrupted stream",
      },
    });
    expect(prevFailProbe.statusCode).toBe(409);
    expect(prevFailProbe.json().error.code).toBe("IDEMPOTENCY_PREVIOUSLY_FAILED");

    // 7. Usage accounting & workspace AI rate limit enforcement (429)
    const usageRes = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${chatWsId}/usage`,
      headers: { cookie: ownerCookie },
    });
    expect(usageRes.statusCode).toBe(200);
    expect(usageRes.json().summary.totalEvents).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(usageRes.json())).not.toContain("Summarize attached text");
    expect(JSON.stringify(usageRes.json())).not.toContain("chat-secret");

    // Enforce tight per-user RPM limit via PATCH /ai-limits -> triggers 429 USER_RATE_LIMIT
    const tightenLimits = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${chatWsId}/ai-limits`,
      headers: { cookie: ownerCookie },
      payload: { requestsPerUserPerMinute: 1 },
    });
    expect(tightenLimits.statusCode).toBe(200);

    const rateLimited = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}/messages`,
      headers: { cookie: ownerCookie },
      payload: {
        clientRequestId: randomUUID(),
        mode: "send",
        content: "Blocked by RPM limit",
      },
    });
    expect(rateLimited.statusCode).toBe(429);
    expect(rateLimited.json().error.code).toBe("USER_RATE_LIMIT");

    // Delete conversation cleans up stored attachment files
    const deleteConv = await app.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${convId}`,
      headers: { cookie: ownerCookie },
    });
    expect(deleteConv.statusCode).toBe(200);
    const remainingFiles = await fs.readdir(path.join(tempStorageDir, chatWsId, convId)).catch(() => []);
    expect(remainingFiles).toHaveLength(0);

    // P0-12: Temporary conversation sets 24h TTL; expired temp chats & End Session revoke access immediately + purge blobs
    const tempCreate1 = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations`,
      headers: { cookie: ownerCookie },
      payload: { title: "Temporary Chat 1", isTemporary: true },
    });
    expect(tempCreate1.statusCode).toBe(201);
    const temp1Id = tempCreate1.json().conversation.id as string;
    expect(tempCreate1.json().conversation.isTemporary).toBe(true);
    expect(tempCreate1.json().conversation.temporaryExpiresAt).toBeTruthy();

    const tempAttach = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${temp1Id}/attachments`,
      headers: { cookie: ownerCookie },
      payload: {
        filename: "ephemeral.png",
        mimeType: "image/png",
        contentBase64: VALID_PNG_BYTES.toString("base64"),
      },
    });
    expect(tempAttach.statusCode).toBe(201);
    const tempAttId = tempAttach.json().attachment.id as string;

    // Immediate End Session revokes access across GET, messages, and attachments + purges attachment file
    const endSessionRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${temp1Id}/end-session`,
      headers: { cookie: ownerCookie },
      payload: {},
    });
    expect(endSessionRes.statusCode).toBe(200);
    expect(endSessionRes.json().ended).toBe(true);
    expect(endSessionRes.json().purgedAttachmentsCount).toBe(1);

    const getEnded = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${temp1Id}`,
      headers: { cookie: ownerCookie },
    });
    expect(getEnded.statusCode).toBe(404);

    const getEndedAtt = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${temp1Id}/attachments/${tempAttId}`,
      headers: { cookie: ownerCookie },
    });
    expect(getEndedAtt.statusCode).toBe(404);

    const remainingEndedFiles = await fs.readdir(path.join(tempStorageDir, chatWsId, temp1Id)).catch(() => []);
    expect(remainingEndedFiles).toHaveLength(0);

    // 24h inactivity expiry check: expired temp conversation immediately disappears & returns 404
    const tempCreate2 = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${chatWsId}/conversations`,
      headers: { cookie: ownerCookie },
      payload: { title: "Temporary Chat 2", isTemporary: true },
    });
    expect(tempCreate2.statusCode).toBe(201);
    const temp2Id = tempCreate2.json().conversation.id as string;

    await adminDb
      .update(conversations)
      .set({ temporaryExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(conversations.id, temp2Id));

    const getExpired = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${chatWsId}/conversations/${temp2Id}`,
      headers: { cookie: ownerCookie },
    });
    expect(getExpired.statusCode).toBe(404);
  }, 15_000);
});

describe("Priority 2 API: Membership, Conversation Export, and D-024 Platform Policies", () => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error("DATABASE_URL must be configured to run Priority 2 API tests.");
  }

  let pool: Pool;
  let adminPool: Pool;
  let db: NexusDatabase;
  let adminDb: NexusDatabase;
  let p2App: FastifyInstance;
  let tempStorageDir: string;
  let capturedPlatformKey: string | null = null;
  const p2MasterKeyHex = randomBytes(32).toString("hex");
  const p2Cipher = new CredentialCipher({
    activeKeyVersion: 1,
    keys: { 1: Buffer.from(p2MasterKeyHex, "hex") },
  });

  beforeAll(async () => {
    await runMigrations(dbUrl);
    adminPool = createDbPool(dbUrl);
    adminDb = createDbClient(adminPool);
    await seedGlobalModelCatalog(adminDb);

    pool = createDbPool(dbUrl, { role: "nexus_app", max: 12 });
    db = createDbClient(pool);
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-p2-att-"));

    // Bootstrap temporary app to register platAdmin and obtain immutable userId for allowlist
    const bootstrapEnv = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: dbUrl,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGIN: "http://localhost:3000",
      LOG_LEVEL: "silent",
      NEXUS_STORAGE_DIR: tempStorageDir,
    });
    const bootstrapApp = await buildApp({ env: bootstrapEnv, db, pool });
    const wrapCsrfInject = (instance: FastifyInstance) => {
      const orig = instance.inject.bind(instance);
      (instance as unknown as { inject: (opts: string | InjectOptions) => unknown }).inject = (
        opts: string | InjectOptions
      ) => {
        if (typeof opts === "object" && opts !== null) {
          const m = String(opts.method ?? "GET").toUpperCase();
          if (m === "POST" || m === "PUT" || m === "PATCH" || m === "DELETE") {
            return orig({
              ...opts,
              headers: { "x-nexus-csrf": "1", ...(opts.headers ?? {}) },
            });
          }
        }
        return orig(opts);
      };
    };
    wrapCsrfInject(bootstrapApp);
    const platEmail = `p2_platadmin_${randomUUID().slice(0, 8)}@example.test`;
    const platPassword = "P2!PlatAdminPassword9";
    const platAdminId = await (async () => {
      try {
        const su = await bootstrapApp.inject({
          method: "POST",
          url: "/api/v1/auth/sign-up/email",
          payload: { name: "P2 PlatAdmin", email: platEmail, password: platPassword },
        });
        expect(su.statusCode).toBe(200);
        const cookie = formatCookieHeader(su.headers["set-cookie"]);
        const me = await bootstrapApp.inject({
          method: "GET",
          url: "/api/v1/me",
          headers: { cookie },
        });
        const userId = me.json().user.id as string;
        await adminPool.query(`UPDATE "user" SET platform_role = 'platform_admin' WHERE id = $1`, [
          userId,
        ]);
        return userId;
      } finally {
        await bootstrapApp.close();
      }
    })();

    const adapters = createDefaultAdapterRegistry();
    const nvidiaStub: ProviderAdapter = {
      providerKey: "nvidia",
      discoverModels: async () => [],
      probeCapabilities: async (req) => ({
        providerKey: "nvidia",
        externalModelId: req.externalModelId,
        evidence: [],
      }),
      complete: async (req, auth) => {
        capturedPlatformKey = auth.apiKey ?? null;
        return {
          providerKey: "nvidia",
          externalModelId: req.externalModelId,
          content: "Platform-managed reply OK",
          finishReason: "stop",
          usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 },
          latencyMs: 11,
          rawRateLimitSnapshot: {},
        };
      },
      streamComplete: async function* (req, auth) {
        capturedPlatformKey = auth.apiKey ?? null;
        yield { type: "token", delta: "Platform " };
        yield { type: "token", delta: "SSE OK" };
        yield { type: "usage", usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 } };
        yield { type: "done", finishReason: "stop", latencyMs: 9, rateLimitSnapshot: {} };
      },
    };
    adapters.register(nvidiaStub);

    const p2Env = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: dbUrl,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGIN: "http://localhost:3000",
      LOG_LEVEL: "silent",
      NEXUS_STORAGE_DIR: tempStorageDir,
      NEXUS_PLATFORM_ADMIN_USER_IDS: platAdminId,
      NEXUS_DELETION_LEDGER_PATH: path.join(tempStorageDir, "tombstones.jsonl"),
    });

    p2App = await buildApp({
      env: p2Env,
      platformEnv: { NEXUS_PLATFORM_NVIDIA_API_KEY: "plat-nv-secret-do-not-expose" },
      db,
      pool,
      cipher: p2Cipher,
      adapters,
      testConnectionFixtureResolver: () => ({
        scenario: "success",
        models: [
          {
            providerKey: "test_adapter",
            externalModelId: "p2-shared-model",
            displayName: "P2 Shared Model",
            version: "1.0",
            contextWindow: 16384,
            pricingMetadata: null,
            metadataCapabilities: [],
          },
        ],
      }),
      testFixtureResolver: () => ({
        scenario: "success",
        responseText: "P2 test adapter reply",
      }),
    });
    wrapCsrfInject(p2App);

    // Store login creds for platAdmin on global test state via header test below
    (p2App as unknown as { __platEmail: string; __platPassword: string }).__platEmail = platEmail;
    (p2App as unknown as { __platEmail: string; __platPassword: string }).__platPassword = platPassword;
  });

  afterAll(async () => {
    await p2App?.close();
    await pool?.end();
    await adminPool?.end();
    await fs.rm(tempStorageDir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function registerP2User(label: string) {
    const email = `p2_${label}_${randomUUID().slice(0, 8)}@example.test`;
    const password = "P2!StrongPassword9";
    const res = await p2App.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: `P2 ${label}`, email, password },
    });
    expect(res.statusCode).toBe(200);
    const cookie = formatCookieHeader(res.headers["set-cookie"]);
    const me = await p2App.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie },
    });
    expect(me.statusCode).toBe(200);
    const body = me.json();
    return {
      cookie,
      email,
      userId: body.user.id as string,
      workspaceId: body.workspaces[0].id as string,
    };
  }

  it("enforces invitations, role updates, and member removal personal cleanup under FORCE RLS", async () => {
    const owner = await registerP2User("owner");
    const invitee = await registerP2User("invitee");
    const wrongUser = await registerP2User("wrong");
    const wsId = owner.workspaceId;

    // 1. Add a shared workspace credential (survives member removal)
    const sharedCredRes = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: owner.cookie },
      payload: {
        providerKey: "test_adapter",
        sharingScope: "workspace",
        nickname: "P2 Workspace Shared",
        apiKey: "test-shared-secret",
      },
    });
    expect(sharedCredRes.statusCode).toBe(201);

    // 2. Non-member cannot create invitations
    const outsiderInvite = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/invitations`,
      headers: { cookie: wrongUser.cookie },
      payload: { email: invitee.email, role: "member" },
    });
    expect(outsiderInvite.statusCode).toBe(403);

    // 3. Owner creates an invitation (raw token returned once; DB stores SHA-256 hash only)
    const invCreate = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/invitations`,
      headers: { cookie: owner.cookie },
      payload: { email: invitee.email, role: "member" },
    });
    expect(invCreate.statusCode).toBe(201);
    const invId = invCreate.json().invitation.id as string;
    const rawToken = invCreate.json().inviteToken as string;
    expect(rawToken.length).toBeGreaterThan(20);

    const dbInvRow = await adminPool.query<{ token_hash: string }>(
      `SELECT token_hash FROM workspace_invitations WHERE id = $1`,
      [invId]
    );
    expect(dbInvRow.rows[0]?.token_hash).toBeTruthy();
    expect(dbInvRow.rows[0]?.token_hash).not.toBe(rawToken);

    // 4. Wrong email user cannot accept invite (blocked by FORCE RLS + email check)
    const wrongAccept = await p2App.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: wrongUser.cookie },
      payload: { token: rawToken },
    });
    expect(wrongAccept.statusCode).toBe(403);

    // 5. Invitee accepts token, becomes member, and replay fails with 409
    const acceptOk = await p2App.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: invitee.cookie },
      payload: { token: rawToken },
    });
    expect(acceptOk.statusCode).toBe(200);
    expect(acceptOk.json().workspaceId).toBe(wsId);
    expect(acceptOk.json().role).toBe("member");

    const replayAccept = await p2App.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: invitee.cookie },
      payload: { token: rawToken },
    });
    expect(replayAccept.statusCode).toBe(409);

    // 6. Owner promotes invitee to admin & checks revocation on a second invite
    const patchAdmin = await p2App.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsId}/members/${invitee.userId}`,
      headers: { cookie: owner.cookie },
      payload: { role: "admin", canUsePlatformCredentials: false },
    });
    expect(patchAdmin.statusCode).toBe(200);
    expect(patchAdmin.json().member.role).toBe("admin");
    expect(patchAdmin.json().member.canUsePlatformCredentials).toBe(false);

    // Invitee (now admin) CANNOT invite another admin (only owner can)
    const adminInviteAdmin = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/invitations`,
      headers: { cookie: invitee.cookie },
      payload: { email: wrongUser.email, role: "admin" },
    });
    expect(adminInviteAdmin.statusCode).toBe(403);

    // P1-B regression: Concurrent invitation accept race + admin hierarchy guards
    const extraAdmin = await registerP2User("extraadmin");
    const extraInvite = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/invitations`,
      headers: { cookie: owner.cookie },
      payload: { email: extraAdmin.email, role: "member" },
    });
    expect(extraInvite.statusCode).toBe(201);
    const extraToken = extraInvite.json().inviteToken as string;

    const concurrentAccepts = await Promise.all([
      p2App.inject({
        method: "POST",
        url: "/api/v1/invitations/accept",
        headers: { cookie: extraAdmin.cookie },
        payload: { token: extraToken },
      }),
      p2App.inject({
        method: "POST",
        url: "/api/v1/invitations/accept",
        headers: { cookie: extraAdmin.cookie },
        payload: { token: extraToken },
      }),
    ]);
    expect(concurrentAccepts.map((r) => r.statusCode).sort((a, b) => a - b)).toEqual([200, 409]);

    const promoteExtra = await p2App.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsId}/members/${extraAdmin.userId}`,
      headers: { cookie: owner.cookie },
      payload: { role: "admin" },
    });
    expect(promoteExtra.statusCode).toBe(200);

    // Non-owner admin cannot toggle canUsePlatformCredentials on owner or peer admin
    const adminPatchOwner = await p2App.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsId}/members/${owner.userId}`,
      headers: { cookie: invitee.cookie },
      payload: { canUsePlatformCredentials: false },
    });
    expect(adminPatchOwner.statusCode).toBe(403);

    const adminPatchPeerAdmin = await p2App.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsId}/members/${extraAdmin.userId}`,
      headers: { cookie: invitee.cookie },
      payload: { canUsePlatformCredentials: false },
    });
    expect(adminPatchPeerAdmin.statusCode).toBe(403);

    const removeExtra = await p2App.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${wsId}/members/${extraAdmin.userId}`,
      headers: { cookie: owner.cookie },
    });
    expect(removeExtra.statusCode).toBe(200);

    // Owner creates and revokes an invite for wrongUser; revoked token fails to accept
    const revInviteCreate = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/invitations`,
      headers: { cookie: owner.cookie },
      payload: { email: wrongUser.email, role: "viewer" },
    });
    expect(revInviteCreate.statusCode).toBe(201);
    const revId = revInviteCreate.json().invitation.id as string;
    const revToken = revInviteCreate.json().inviteToken as string;

    const revDelete = await p2App.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${wsId}/invitations/${revId}`,
      headers: { cookie: owner.cookie },
    });
    expect(revDelete.statusCode).toBe(200);

    const revAccept = await p2App.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: wrongUser.cookie },
      payload: { token: revToken },
    });
    expect(revAccept.statusCode).toBe(409);

    // 7. Invitee creates a personal credential & private conversation inside wsId
    const persCredRes = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: invitee.cookie },
      payload: {
        providerKey: "test_adapter",
        sharingScope: "personal",
        nickname: "Invitee Personal Key",
        apiKey: "test-personal-secret",
      },
    });
    expect(persCredRes.statusCode).toBe(201);

    const privConvRes = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/conversations`,
      headers: { cookie: invitee.cookie },
      payload: { title: "Invitee Private Thread" },
    });
    expect(privConvRes.statusCode).toBe(201);
    const privConvId = privConvRes.json().conversation.id as string;

    const privAttRes = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/conversations/${privConvId}/attachments`,
      headers: { cookie: invitee.cookie },
      payload: {
        filename: "member-secret.png",
        mimeType: "image/png",
        contentBase64: VALID_PNG_BYTES.toString("base64"),
      },
    });
    expect(privAttRes.statusCode).toBe(201);
    const privAttDir = path.join(tempStorageDir, wsId, privConvId);
    expect((await fs.readdir(privAttDir)).length).toBe(1);

    // 8. Owner removes invitee -> personal cred & private thread cleaned up + blob drained; shared cred stays
    const delMember = await p2App.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${wsId}/members/${invitee.userId}`,
      headers: { cookie: owner.cookie },
    });
    expect(delMember.statusCode).toBe(200);
    expect(delMember.json().removed).toBe(true);
    expect(delMember.json().personalCredentialsRemoved).toBe(1);
    expect(delMember.json().privateConversationsRemoved).toBe(1);
    expect(delMember.json().blobsEnqueued).toBe(1);
    expect((await fs.readdir(privAttDir).catch(() => [])).length).toBe(0);

    // Invitee is blocked from workspace endpoints after removal
    const postRemoveGet = await p2App.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/members`,
      headers: { cookie: invitee.cookie },
    });
    expect(postRemoveGet.statusCode).toBe(403);

    // Owner's shared credential remains untouched
    const credsAfter = await p2App.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: owner.cookie },
    });
    expect(credsAfter.statusCode).toBe(200);
    expect(credsAfter.json().items.length).toBe(1);
  });

  it("exports private conversations in Markdown and JSON, persists defaultParameters, and enforces D-024 platform policies & quotas", async () => {
    const owner = await registerP2User("p2owner");
    const colleague = await registerP2User("colleague");
    const wsId = owner.workspaceId;

    // Invite colleague so we verify private export isolation across workspace admins/members
    const inv = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/invitations`,
      headers: { cookie: owner.cookie },
      payload: { email: colleague.email, role: "admin" },
    });
    expect(inv.statusCode).toBe(201);
    const acc = await p2App.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: colleague.cookie },
      payload: { token: inv.json().inviteToken },
    });
    expect(acc.statusCode).toBe(200);

    // Add test_adapter credential + sync model for local conversation export test
    const credRes = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/credentials`,
      headers: { cookie: owner.cookie },
      payload: {
        providerKey: "test_adapter",
        sharingScope: "workspace",
        nickname: "Export Test Adapter",
        apiKey: "test-key",
      },
    });
    expect(credRes.statusCode).toBe(201);
    const credId = credRes.json().credential.id as string;

    await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/models/sync`,
      headers: { cookie: owner.cookie },
      payload: { credentialId: credId },
    });
    const listModelsBefore = await p2App.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/models`,
      headers: { cookie: owner.cookie },
    });
    expect(listModelsBefore.statusCode).toBe(200);
    // D-024 default: allowPlatformCredentials = false -> NO platformModels exposed!
    expect(listModelsBefore.json().platformModels).toEqual([]);
    expect(listModelsBefore.json().platformStatus.allowPlatformCredentials).toBe(false);
    const testModelId = listModelsBefore.json().items[0].id as string;
    const probeTest = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/models/${testModelId}/probe`,
      headers: { cookie: owner.cookie },
      payload: { capabilities: ["streaming"] },
    });
    expect(probeTest.statusCode).toBe(200);

    // Create private conversation with defaultParameters & run a completion turn
    const convCreate = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/conversations`,
      headers: { cookie: owner.cookie },
      payload: {
        title: "Architecture Notes",
        selectedModelId: testModelId,
        routerMode: "manual",
        defaultParameters: { temperature: 0.25, maxOutputTokens: 512 },
      },
    });
    expect(convCreate.statusCode).toBe(201);
    expect(convCreate.json().conversation.defaultParameters).toEqual({
      temperature: 0.25,
      maxOutputTokens: 512,
    });
    const convId = convCreate.json().conversation.id as string;

    const turnRes = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/conversations/${convId}/messages`,
      headers: { cookie: owner.cookie },
      payload: {
        clientRequestId: randomUUID(),
        mode: "send",
        content: "Summarize workspace isolation.",
        selectedModelId: testModelId,
        routerMode: "manual",
      },
    });
    expect(turnRes.statusCode).toBe(200);

    // Export Markdown & JSON
    const exportMd = await p2App.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/conversations/${convId}/export?format=markdown`,
      headers: { cookie: owner.cookie },
    });
    expect(exportMd.statusCode).toBe(200);
    expect(exportMd.headers["content-type"]).toContain("text/markdown");
    expect(exportMd.headers["content-disposition"]).toContain(".md");
    expect(exportMd.body).toContain("Summarize workspace isolation.");
    expect(exportMd.body).toContain("P2 test adapter reply");

    const exportJson = await p2App.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/conversations/${convId}/export?format=json`,
      headers: { cookie: owner.cookie },
    });
    expect(exportJson.statusCode).toBe(200);
    expect(exportJson.headers["content-type"]).toContain("application/json");
    const parsedExport = JSON.parse(exportJson.body);
    expect(parsedExport.format).toBe("nexus-conversation-export-v1");
    expect(parsedExport.activeBranchMessages).toHaveLength(2);

    // Workspace admin colleague CANNOT export owner's private conversation
    const colExport = await p2App.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/conversations/${convId}/export?format=json`,
      headers: { cookie: colleague.cookie },
    });
    expect(colExport.statusCode).toBe(404);

    // D-024: Workspace owner/admin CANNOT call platform admin routes (403)
    const ownerPlatAdminAttempt = await p2App.inject({
      method: "PUT",
      url: `/api/v1/platform/admin/workspaces/${wsId}/platform-policy`,
      headers: { cookie: owner.cookie },
      payload: { allowPlatformCredentials: true, dailyRequestLimit: 10 },
    });
    expect(ownerPlatAdminAttempt.statusCode).toBe(403);

    // Sign in as platform_admin and verify platform admin grant + quota enforcement + opt-out
    const credHolder = p2App as unknown as { __platEmail: string; __platPassword: string };
    const platLogin = await p2App.inject({
      method: "POST",
      url: "/api/v1/auth/sign-in/email",
      payload: { email: credHolder.__platEmail, password: credHolder.__platPassword },
    });
    expect(platLogin.statusCode).toBe(200);
    const platCookie = formatCookieHeader(platLogin.headers["set-cookie"]);

    // Find NVIDIA catalog model seeded in global_model_catalog
    const catalogRes = await p2App.inject({
      method: "GET",
      url: "/api/v1/catalog/models?providerKey=nvidia",
      headers: { cookie: owner.cookie },
    });
    expect(catalogRes.statusCode).toBe(200);
    const nvidiaCat = catalogRes.json().items[0] as { id: string; externalModelId: string };
    expect(nvidiaCat).toBeDefined();

    // Platform admin enables NVIDIA platform credentials for wsId with dailyRequestLimit: 1
    const platGrant = await p2App.inject({
      method: "PUT",
      url: `/api/v1/platform/admin/workspaces/${wsId}/platform-policy`,
      headers: { cookie: platCookie },
      payload: {
        allowPlatformCredentials: true,
        allowedProviderKeys: ["nvidia"],
        allowedExternalModelIds: [nvidiaCat.externalModelId],
        dailyRequestLimit: 1,
        monthlyRequestLimit: 10,
        perUserDailyRequestLimit: 5,
      },
    });
    expect(platGrant.statusCode).toBe(200);
    expect(platGrant.json().policy.allowPlatformCredentials).toBe(true);
    // Secret must NEVER appear anywhere in policy or workspace listing responses
    expect(JSON.stringify(platGrant.json())).not.toContain("plat-nv-secret-do-not-expose");

    // Workspace models now surface eligible platformModels
    const listModelsAfter = await p2App.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/models`,
      headers: { cookie: owner.cookie },
    });
    expect(listModelsAfter.statusCode).toBe(200);
    expect(listModelsAfter.json().platformModels.length).toBe(1);
    expect(listModelsAfter.json().platformModels[0].id).toBe(nvidiaCat.id);
    expect(JSON.stringify(listModelsAfter.json())).not.toContain("plat-nv-secret-do-not-expose");

    // Preview route resolution selects platform ownership without a workspace provider_credentials row
    const resolveRes = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/routes/resolve`,
      headers: { cookie: owner.cookie },
      payload: {
        routerMode: "manual",
        platformCatalogModelId: nvidiaCat.id,
      },
    });
    expect(resolveRes.statusCode).toBe(200);
    expect(resolveRes.json().selection.credentialOwnership).toBe("platform");
    expect(resolveRes.json().selection.providerKey).toBe("nvidia");

    // Execute 1st platform turn -> succeeds, gateway decrypted/passed server env key without returning it
    const platConvRes = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/conversations`,
      headers: { cookie: owner.cookie },
      payload: {
        title: "Platform Model Run",
        routerMode: "manual",
        defaultParameters: { platformCatalogModelId: nvidiaCat.id },
      },
    });
    expect(platConvRes.statusCode).toBe(201);
    const platConvId = platConvRes.json().conversation.id as string;

    const platTurn1 = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/conversations/${platConvId}/messages`,
      headers: { cookie: owner.cookie },
      payload: {
        clientRequestId: randomUUID(),
        mode: "send",
        content: "Run via platform allocation",
        routerMode: "manual",
      },
    });
    expect(platTurn1.statusCode).toBe(200);
    expect(platTurn1.json().content).toBe("Platform-managed reply OK");
    expect(capturedPlatformKey).toBe("plat-nv-secret-do-not-expose");

    // Usage endpoint reflects credentialOwnership: "platform"
    const usageRes = await p2App.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/usage`,
      headers: { cookie: owner.cookie },
    });
    expect(usageRes.statusCode).toBe(200);
    const platformUsageItem = usageRes.json().items.find(
      (u: { credentialOwnership?: string }) => u.credentialOwnership === "platform"
    );
    expect(platformUsageItem).toBeDefined();

    // 2nd platform turn hits dailyRequestLimit = 1 -> auto-suspends workspace with 429
    const platTurn2 = await p2App.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/conversations/${platConvId}/messages`,
      headers: { cookie: owner.cookie },
      payload: {
        clientRequestId: randomUUID(),
        mode: "send",
        content: "Exceed platform quota",
        platformCatalogModelId: nvidiaCat.id,
        routerMode: "manual",
      },
    });
    expect(platTurn2.statusCode).toBe(429);

    const polAfterSuspend = await p2App.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/platform-policy`,
      headers: { cookie: owner.cookie },
    });
    expect(polAfterSuspend.statusCode).toBe(200);
    expect(polAfterSuspend.json().policy.isSuspended).toBe(true);

    // Platform admin lifts suspension -> raise dailyRequestLimit to 2 (1 used, 1 remaining) and verify 3-way concurrent burst
    const unsuspendRes = await p2App.inject({
      method: "POST",
      url: `/api/v1/platform/admin/workspaces/${wsId}/platform-policy/unsuspend`,
      headers: { cookie: platCookie },
      payload: {},
    });
    expect(unsuspendRes.statusCode).toBe(200);

    const raiseQuota = await p2App.inject({
      method: "PUT",
      url: `/api/v1/platform/admin/workspaces/${wsId}/platform-policy`,
      headers: { cookie: platCookie },
      payload: {
        allowPlatformCredentials: true,
        allowedProviderKeys: ["nvidia"],
        allowedExternalModelIds: [nvidiaCat.externalModelId],
        dailyRequestLimit: 2,
        monthlyRequestLimit: 10,
        perUserDailyRequestLimit: 5,
      },
    });
    expect(raiseQuota.statusCode).toBe(200);

    const burstResponses = await Promise.all([0, 1, 2].map((idx) =>
      p2App.inject({
        method: "POST",
        url: `/api/v1/workspaces/${wsId}/conversations/${platConvId}/messages`,
        headers: { cookie: owner.cookie },
        payload: {
          clientRequestId: randomUUID(),
          mode: "send",
          content: `Concurrent platform burst #${idx}`,
          platformCatalogModelId: nvidiaCat.id,
          routerMode: "manual",
        },
      })
    ));
    const burstCodes = burstResponses.map((r) => r.statusCode);
    expect(burstCodes.filter((c) => c === 200).length).toBe(1);
    expect(burstCodes.filter((c) => c === 429).length).toBe(2);

    // Workspace admin opts out -> platformModels immediately disappear

    const optOutRes = await p2App.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsId}/platform-policy`,
      headers: { cookie: owner.cookie },
      payload: { workspaceOptOut: true },
    });
    expect(optOutRes.statusCode).toBe(200);
    expect(optOutRes.json().policy.workspaceOptOut).toBe(true);

    const modelsAfterOptOut = await p2App.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/models`,
      headers: { cookie: owner.cookie },
    });
    expect(modelsAfterOptOut.statusCode).toBe(200);
    expect(modelsAfterOptOut.json().platformModels).toEqual([]);
  }, 20_000);
});
