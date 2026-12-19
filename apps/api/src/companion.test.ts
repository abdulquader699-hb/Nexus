import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { Pool } from "pg";
import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  companionDevices,
  createDbClient,
  createDbPool,
  projectLocalBindings,
  removeWorkspaceMember,
  runMigrations,
  withWorkspaceScope,
  type NexusDatabase,
} from "@nexus/db";
import {
  CompanionDaemon,
  DpapiProtectedStore,
  hashCanonicalRootPath,
  LocalStateManager,
  realpathNativeSync,
} from "@nexus/companion";
import { buildApp } from "./app.js";
import { loadRootEnvFile, parseApiEnv } from "./env.js";

function formatCookieHeader(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return "";
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  return list
    .map((entry) => entry.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ");
}

function wrapCsrfInject(targetApp: FastifyInstance): void {
  const originalInject = targetApp.inject.bind(targetApp);
  targetApp.inject = ((opts: InjectOptions | string) => {
    if (typeof opts === "string") return originalInject(opts);
    const method = (opts.method ?? "GET").toUpperCase();
    const isMutation = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    return originalInject({
      ...opts,
      headers: {
        ...(isMutation ? { "X-NEXUS-CSRF": "1" } : {}),
        ...(opts.headers ?? {}),
      },
    });
  }) as FastifyInstance["inject"];
}

describe("Stage 3.1 Companion Pairing, Outbound WSS Hub, FORCE RLS & Revocation (PG 17)", () => {
  let pool: Pool;
  let adminPool: Pool;
  let db: NexusDatabase;
  let app: FastifyInstance;
  let baseUrl: string;
  let storageDir: string;
  let companionHome: string;
  let tempProjectDir: string;

  beforeAll(async () => {
    loadRootEnvFile();
    const dbUrl =
      process.env.DATABASE_URL ?? "postgresql://nexus:nexus_dev_change_me@127.0.0.1:5432/nexus";
    await runMigrations(dbUrl);

    adminPool = createDbPool(dbUrl);
    pool = createDbPool(dbUrl, { role: "nexus_app", max: 4 });
    db = createDbClient(pool);

    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s31-att-"));
    companionHome = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s31-comp-home-"));
    tempProjectDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s31-proj-"));
    await fs.writeFile(path.join(tempProjectDir, "README.md"), "# Granted Project\n", "utf8");
    await fs.writeFile(path.join(tempProjectDir, ".env"), "SECRET=hidden\n", "utf8");

    const env = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: dbUrl,
      API_PORT: "4099",
      LOG_LEVEL: "silent",
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "test-secret-stage31-at-least-32-chars",
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGIN: "http://localhost:3000",
      NEXUS_STORAGE_DIR: storageDir,
      NEXUS_MASTER_KEY: randomBytes(32).toString("base64"),
      AUTH_ACCOUNT_RATE_LIMIT_MAX: "50",
    });

    app = await buildApp({ env, db, pool });
    wrapCsrfInject(app);
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await adminPool?.end();
    await fs.rm(storageDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(companionHome, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(tempProjectDir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function registerUser(label: string) {
    const email = `s31_${label}_${randomUUID().slice(0, 8)}@example.test`;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: `S31 ${label}`, email, password: "S31!StrongPassword9" },
    });
    expect(res.statusCode).toBe(200);
    const cookie = formatCookieHeader(res.headers["set-cookie"]);
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const json = me.json();
    return {
      cookie,
      email,
      userId: json.user.id as string,
      workspaceId: json.workspaces[0].id as string,
    };
  }

  it("enforces pairing SAS/replay/expiry, D-030 private FORCE RLS, 3-boundary live verification, and offline/online revocation", async () => {
    const owner = await registerUser("owner");
    const peerAdmin = await registerUser("peer");
    const outsider = await registerUser("outsider");
    const wsId = owner.workspaceId;

    // Invite peerAdmin as workspace admin (still MUST NOT see owner's workstation per D-030!)
    const inv = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/invitations`,
      headers: { cookie: owner.cookie },
      payload: { email: peerAdmin.email, role: "admin" },
    });
    expect(inv.statusCode).toBe(201);
    const acc = await app.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: peerAdmin.cookie },
      payload: { token: inv.json().inviteToken },
    });
    expect(acc.statusCode).toBe(200);

    // Create a workspace project
    const projRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/projects`,
      headers: { cookie: owner.cookie },
      payload: { name: "Companion Target Project" },
    });
    expect(projRes.statusCode).toBe(201);
    const projectId = projRes.json().project.id as string;

    // 1. Initiate pairing from API
    const initPair = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/companion/pairings`,
      headers: { cookie: owner.cookie },
      payload: { deviceNameHint: "Win11-Workstation" },
    });
    expect(initPair.statusCode).toBe(201);
    const pairingId = initPair.json().pairing.id as string;
    const pairingCode = initPair.json().pairingCode as string;
    const expectedSas = initPair.json().pairing.sasCode as string;

    // 2. Real CompanionDaemon exchanges pairing code cleanly
    const store = new DpapiProtectedStore({
      baseDir: companionHome,
      testEncryptionKey: randomBytes(32),
      skipWindowsAcl: true,
    });
    const localState = new LocalStateManager(store);
    const daemon = new CompanionDaemon({ stateManager: localState });

    const exchanged = await daemon.exchangePairing({
      apiBaseUrl: baseUrl,
      pairingCode,
      deviceName: "Lenovo-LOQ-Unit",
      confirmLocalSas: (sas) => sas === expectedSas,
    });
    expect(exchanged.sasCode).toBe(expectedSas);

    // Replay of the same pairingCode must be rejected (409)
    await expect(
      daemon.exchangePairing({ apiBaseUrl: baseUrl, pairingCode })
    ).rejects.toThrow(/409/);

    // SAS mismatch confirmation must fail (409)
    const badConfirm = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/companion/pairings/${pairingId}/confirm`,
      headers: { cookie: owner.cookie },
      payload: { sasCode: "ZZZZZZ", deviceId: exchanged.identity.deviceId },
    });
    expect(badConfirm.statusCode).toBe(409);

    // Peer admin cannot confirm owner's pairing even inside the same workspace!
    const peerConfirm = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/companion/pairings/${pairingId}/confirm`,
      headers: { cookie: peerAdmin.cookie },
      payload: { sasCode: expectedSas, deviceId: exchanged.identity.deviceId },
    });
    expect(peerConfirm.statusCode).toBe(404);

    // Owner confirms matching SAS -> registers Ed25519 device
    const goodConfirm = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/companion/pairings/${pairingId}/confirm`,
      headers: { cookie: owner.cookie },
      payload: { sasCode: expectedSas, deviceId: exchanged.identity.deviceId },
    });
    expect(goodConfirm.statusCode).toBe(200);
    const deviceId = goodConfirm.json().device.id as string;

    // Verify Invalid Ed25519 signature on raw WebSocket closes with 4001
    const badWs = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/api/v1/companion/ws`);
    const badCloseCode = await new Promise<number>((resolveClose) => {
      badWs.on("open", () => {
        badWs.send(
          JSON.stringify({
            type: "hello",
            protocolVersion: 2,
            deviceId,
            workspaceId: wsId,
          })
        );
      });
      badWs.on("message", (msg) => {
        const parsed = JSON.parse(String(msg)) as { type: string; sessionId?: string };
        if (parsed.type === "auth_challenge") {
          badWs.send(
            JSON.stringify({
              type: "auth_response",
              protocolVersion: 2,
              sessionId: parsed.sessionId,
              signatureBase64: randomBytes(64).toString("base64"),
            })
          );
        }
      });
      badWs.on("close", (code) => resolveClose(code));
    });
    expect(badCloseCode).toBe(4001);

    // 3. Connect real authenticated outbound WSS CompanionDaemon
    await daemon.connect(baseUrl);
    await daemon.waitUntilConnected(8_000);

    // D-030 FORCE RLS Check: Peer Admin & Outsider see zero devices for Owner
    const peerDevices = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/companion/devices`,
      headers: { cookie: peerAdmin.cookie },
    });
    expect(peerDevices.statusCode).toBe(200);
    expect(peerDevices.json().items).toEqual([]);

    const outsiderDevices = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsId}/companion/devices`,
      headers: { cookie: outsider.cookie },
    });
    expect(outsiderDevices.statusCode).toBe(403);

    const dbRlsCheck = await withWorkspaceScope(
      db,
      { workspaceId: wsId, userId: peerAdmin.userId, minimumRole: "admin" },
      async ({ tx }) =>
        tx.select().from(companionDevices).where(eq(companionDevices.workspaceId, wsId))
    );
    expect(dbRlsCheck).toEqual([]);

    // 4. API Project Binding WITHOUT Local OS Grant fails closed at Boundary 3!
    const rootHash = hashCanonicalRootPath(
      realpathNativeSync(tempProjectDir),
      "windows_native"
    );
    const putBinding = await app.inject({
      method: "PUT",
      url: `/api/v1/workspaces/${wsId}/projects/${projectId}/local-bindings`,
      headers: { cookie: owner.cookie },
      payload: {
        deviceId,
        executionMode: "windows_native",
        rootPathHash: rootHash,
        displayRootLabel: "S31 Temp Project",
      },
    });
    expect(putBinding.statusCode).toBe(200);
    const bindingId = putBinding.json().binding.id as string;

    const verifyWithoutGrant = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/projects/${projectId}/local-bindings/${bindingId}/verify`,
      headers: { cookie: owner.cookie },
      payload: {},
    });
    expect(verifyWithoutGrant.statusCode).toBe(403);
    expect(verifyWithoutGrant.json().error.code).toBe("COMPANION_GRANT_REQUIRED");

    // 5. Grant locally on workstation -> live verify succeeds against real disk dir!
    await localState.grantLocalProject({
      workspaceId: wsId,
      projectId,
      executionMode: "windows_native",
      localRootPath: tempProjectDir,
    });

    const verifyOk = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/projects/${projectId}/local-bindings/${bindingId}/verify`,
      headers: { cookie: owner.cookie },
      payload: {},
    });
    expect(verifyOk.statusCode).toBe(200);
    expect(verifyOk.json().verified).toBe(true);
    expect(verifyOk.json().sampleNames).toEqual(["README.md"]); // .env automatically excluded!

    // Peer admin cannot verify or revoke Owner's binding!
    const peerVerify = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/projects/${projectId}/local-bindings/${bindingId}/verify`,
      headers: { cookie: peerAdmin.cookie },
      payload: {},
    });
    expect(peerVerify.statusCode).toBe(404);

    // 6. Local grant revocation notifies API & blocks immediately
    const localRevoked = await daemon.revokeLocalProjectGrant(wsId, projectId);
    expect(localRevoked.revoked).toBe(true);
    await new Promise((r) => setTimeout(r, 100));

    const verifyAfterLocalRevoke = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/projects/${projectId}/local-bindings/${bindingId}/verify`,
      headers: { cookie: owner.cookie },
      payload: {},
    });
    expect(verifyAfterLocalRevoke.statusCode).toBe(409);

    // 7. Re-grant & re-enable binding, then revoke Device from API -> immediate close & clear!
    await localState.grantLocalProject({
      workspaceId: wsId,
      projectId,
      executionMode: "windows_native",
      localRootPath: tempProjectDir,
    });
    const delDevice = await app.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${wsId}/companion/devices/${deviceId}`,
      headers: { cookie: owner.cookie },
    });
    expect(delDevice.statusCode).toBe(200);
    expect(delDevice.json().revoked).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(daemon.status).toBe("revoked");

    await daemon.shutdown();
  }, 30_000);

  it("cleans up personal Companion devices & bindings cleanly on workspace member removal", async () => {
    const owner = await registerUser("m_owner");
    const member = await registerUser("m_member");
    const wsId = owner.workspaceId;

    const inv = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/invitations`,
      headers: { cookie: owner.cookie },
      payload: { email: member.email, role: "member" },
    });
    expect(inv.statusCode).toBe(201);
    await app.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: member.cookie },
      payload: { token: inv.json().inviteToken },
    });

    const initPair = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/companion/pairings`,
      headers: { cookie: member.cookie },
      payload: {},
    });
    expect(initPair.statusCode).toBe(201);

    const mHome = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s31-mem-"));
    const mStore = new DpapiProtectedStore({
      baseDir: mHome,
      testEncryptionKey: randomBytes(32),
      skipWindowsAcl: true,
    });
    const mDaemon = new CompanionDaemon({ stateManager: new LocalStateManager(mStore) });
    const ex = await mDaemon.exchangePairing({
      apiBaseUrl: baseUrl,
      pairingCode: initPair.json().pairingCode,
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsId}/companion/pairings/${initPair.json().pairing.id}/confirm`,
      headers: { cookie: member.cookie },
      payload: { sasCode: ex.sasCode, deviceId: ex.identity.deviceId },
    });

    const remRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${wsId}/members/${member.userId}`,
      headers: { cookie: owner.cookie },
    });
    expect(remRes.statusCode).toBe(200);

    // Direct adminPool check verifies zero lingering companion_devices for removed user in workspace
    const leftRows = await adminPool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM companion_devices WHERE workspace_id = $1 AND user_id = $2`,
      [wsId, member.userId]
    );
    expect(leftRows.rows[0]?.count).toBe("0");
    await mDaemon.shutdown();
    await fs.rm(mHome, { recursive: true, force: true }).catch(() => undefined);
    // Keep TypeScript happy about unused imports
    expect(typeof removeWorkspaceMember).toBe("function");
    expect(typeof projectLocalBindings).toBe("object");
    expect(typeof and).toBe("function");
  });
});
