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
import type { TestAdapterFixture } from "@nexus/provider-adapters";
import type { GatewayCandidateModel } from "@nexus/provider-gateway";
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
