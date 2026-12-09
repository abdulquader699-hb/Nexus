import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { Pool } from "pg";
import { createDbClient, createDbPool, runMigrations } from "@nexus/db";
import { buildApp } from "./app.js";
import { loadRootEnvFile, parseApiEnv } from "./env.js";

loadRootEnvFile();

const testDbUrl = process.env.DATABASE_URL;

async function isDatabaseReachable(url: string | undefined): Promise<boolean> {
  if (!url) return false;
  const probe = createDbPool(url);
  try {
    await probe.query("SELECT 1");
    return true;
  } catch {
    return false;
  } finally {
    await probe.end();
  }
}

function formatCookieHeader(setCookie: string | string[] | undefined): string {
  if (!setCookie) return "";
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  return list.map((c) => c.split(";")[0] ?? "").filter(Boolean).join("; ");
}

describe("NEXUS API core contract & log redaction (no DB required)", () => {
  let app: FastifyInstance;
  let pool: Pool;

  beforeAll(async () => {
    const env = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://nexus:invalid@127.0.0.1:59999/nexus_unreachable",
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGIN: "http://localhost:3000",
      LOG_LEVEL: "silent",
    });
    pool = createDbPool(env.DATABASE_URL, { role: "nexus_app" });
    const db = createDbClient(pool);
    app = await buildApp({ env, db, pool });
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it("exposes OpenAPI 3.x spec at /documentation/json", async () => {
    const res = await app.inject({ method: "GET", url: "/documentation/json" });
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.info.title).toBe("NEXUS Platform API");
    expect(spec.paths["/api/v1/workspaces"]).toBeDefined();
  });

  it("fails closed with 401 on protected routes when unauthenticated", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/workspaces" });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
  });

  it("validates UUID params before querying", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/workspaces/not-a-uuid/projects",
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("redacts authorization headers, cookies, and secrets in Fastify logs", async () => {
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const { default: fastify } = await import("fastify");
    const { LOG_REDACT_PATHS } = await import("@nexus/security");
    const probeServer = fastify({
      logger: {
        level: "info",
        stream: sink,
        redact: { paths: LOG_REDACT_PATHS, censor: "[REDACTED]" },
      },
    });
    probeServer.log.info(
      {
        req: {
          headers: {
            authorization: "Bearer secret-token",
            cookie: "better-auth.session_token=secret-cookie",
          },
        },
        password: "secret-password",
        apiKey: "secret-api-key",
        nested: {
          token: "nested-secret-token",
        },
      },
      "audit-check"
    );
    const logged = chunks.join("");
    expect(logged).toContain("[REDACTED]");
    expect(logged).not.toContain("secret-token");
    expect(logged).not.toContain("secret-cookie");
    expect(logged).not.toContain("secret-password");
    expect(logged).not.toContain("secret-api-key");
    expect(logged).not.toContain("nested-secret-token");
    await probeServer.close();
  });

  it("P0-11: resolves relative NEXUS_STORAGE_DIR stably from repo root regardless of process.cwd()", () => {
    const envA = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgresql://nexus:invalid@127.0.0.1:59999/nexus_unreachable",
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      NEXUS_STORAGE_DIR: "./data/attachments",
    });
    const origCwd = process.cwd();
    try {
      process.chdir(os.tmpdir());
      const envB = parseApiEnv({
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://nexus:invalid@127.0.0.1:59999/nexus_unreachable",
        BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
        NEXUS_STORAGE_DIR: "./data/attachments",
      });
      expect(envB.NEXUS_STORAGE_DIR).toBe(envA.NEXUS_STORAGE_DIR);
      expect(envB.NEXUS_STORAGE_DIR).not.toContain("apps\\api\\src\\data");
      expect(envB.NEXUS_STORAGE_DIR).not.toContain("apps/api/src/data");
    } finally {
      process.chdir(origCwd);
    }
  });
});

const dbAvailable = await isDatabaseReachable(testDbUrl);

describe.skipIf(!dbAvailable)("NEXUS API + PostgreSQL + Better Auth + RLS + Tenant Isolation", () => {
  let app: FastifyInstance;
  let rawInject: FastifyInstance["inject"];
  let pool: Pool;
  let tmpLedgerDir: string;

  beforeAll(async () => {
    await runMigrations(testDbUrl!);
    tmpLedgerDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-api-ledger-"));
    const env = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: testDbUrl!,
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGIN: "http://localhost:3000",
      LOG_LEVEL: "silent",
      NEXUS_DELETION_LEDGER_PATH: path.join(tmpLedgerDir, "tombstones.jsonl"),
    });
    pool = createDbPool(env.DATABASE_URL, { role: "nexus_app" });
    const db = createDbClient(pool);
    app = await buildApp({ env, db, pool });
    rawInject = app.inject.bind(app);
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
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await fs.rm(tmpLedgerDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it("reports healthy database and pgvector extension availability", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json().database).toBe("connected");

    const ext = await pool.query("SELECT extname FROM pg_extension WHERE extname = 'vector'");
    expect(ext.rowCount).toBe(1);
  });

  it("verifies registration, cookie flags, login, logout, session invalidation, CRUD, settings & cross-tenant isolation", async () => {
    const suffix = randomBytes(4).toString("hex");
    const emailA = `usera-${suffix}@nexus.local`;
    const emailB = `userb-${suffix}@nexus.local`;
    const password = "NexusTestPassword!123";

    // 1. Register User A -> verifies HttpOnly/SameSite cookie + auto-provisioned workspace
    const signUpA = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: "User Alpha", email: emailA, password },
    });
    expect(signUpA.statusCode).toBe(200);
    const rawSetCookieA = signUpA.headers["set-cookie"];
    expect(rawSetCookieA).toBeDefined();
    const cookieStrA = Array.isArray(rawSetCookieA) ? rawSetCookieA.join("; ") : rawSetCookieA!;
    expect(cookieStrA).toMatch(/HttpOnly/i);
    expect(cookieStrA).toMatch(/SameSite=Lax/i);
    expect(cookieStrA).toMatch(/Path=\//i);
    const cookieA = formatCookieHeader(rawSetCookieA);

    // 2. Register User B
    const signUpB = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: "User Beta", email: emailB, password },
    });
    expect(signUpB.statusCode).toBe(200);
    const cookieB = formatCookieHeader(signUpB.headers["set-cookie"]);

    // 3. Auto-provisioned personal workspace + project CRUD + settings persistence for User A
    const meA = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: cookieA },
    });
    expect(meA.statusCode).toBe(200);
    expect(meA.json().workspaces).toHaveLength(1);
    const wsA = meA.json().workspaces[0].id as string;

    const createProjA = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsA}/projects`,
      headers: { cookie: cookieA },
      payload: { name: "Alpha Private Project", description: "Secret scope" },
    });
    expect(createProjA.statusCode).toBe(201);
    const projAId = createProjA.json().project.id as string;

    const listProjA = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsA}/projects`,
      headers: { cookie: cookieA },
    });
    expect(listProjA.statusCode).toBe(200);
    expect(listProjA.json().items.some((p: { id: string }) => p.id === projAId)).toBe(true);

    const patchSettingsA = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsA}/settings`,
      headers: { cookie: cookieA },
      payload: { theme: "light", accentColor: "#4355C7", density: "compact", reducedMotion: true },
    });
    expect(patchSettingsA.statusCode).toBe(200);
    expect(patchSettingsA.json().settings.theme).toBe("light");
    expect(patchSettingsA.json().settings.reducedMotion).toBe(true);

    // 4. Cross-tenant isolation: User B denied reading, modifying, or deleting User A's resources
    const readProjectsAsB = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsA}/projects`,
      headers: { cookie: cookieB },
    });
    expect(readProjectsAsB.statusCode).toBe(403);

    const modifyProjectAsB = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsA}/projects/${projAId}`,
      headers: { cookie: cookieB },
      payload: { name: "Hijacked Name" },
    });
    expect(modifyProjectAsB.statusCode).toBe(403);

    const deleteProjectAsB = await app.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${wsA}/projects/${projAId}`,
      headers: { cookie: cookieB },
    });
    expect(deleteProjectAsB.statusCode).toBe(403);

    const patchSettingsAsB = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsA}/settings`,
      headers: { cookie: cookieB },
      payload: { theme: "dark", accentColor: "#8B9CF7" },
    });
    expect(patchSettingsAsB.statusCode).toBe(403);

    // 5. Logout invalidates session, then login restores session + persisted data
    const signOutA = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-out",
      headers: { cookie: cookieA },
      payload: {},
    });
    expect(signOutA.statusCode).toBe(200);

    const meAfterLogout = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: cookieA },
    });
    expect(meAfterLogout.statusCode).toBe(401);

    const badLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-in/email",
      payload: { email: emailA, password: "WrongPassword!999" },
    });
    expect(badLogin.statusCode).toBe(401);

    const reloginA = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-in/email",
      payload: { email: emailA, password },
    });
    expect(reloginA.statusCode).toBe(200);
    const freshCookieA = formatCookieHeader(reloginA.headers["set-cookie"]);

    const getSettingsAfterRelogin = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsA}/settings`,
      headers: { cookie: freshCookieA },
    });
    expect(getSettingsAfterRelogin.statusCode).toBe(200);
    expect(getSettingsAfterRelogin.json().settings.theme).toBe("light");
    expect(getSettingsAfterRelogin.json().settings.density).toBe("compact");
  });

  it("enforces PostgreSQL RLS independently of app layer and prevents connection-pool leaks", async () => {
    const suffix = randomBytes(4).toString("hex");
    const password = "NexusRlsPassword!123";

    const signUp1 = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: "RLS One", email: `rls1-${suffix}@nexus.local`, password },
    });
    const cookie1 = formatCookieHeader(signUp1.headers["set-cookie"]);
    const me1 = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: cookie1 } });
    const ws1 = me1.json().workspaces[0].id as string;

    await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${ws1}/projects`,
      headers: { cookie: cookie1 },
      payload: { name: "RLS Tenant 1 Project" },
    });

    const signUp2 = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: "RLS Two", email: `rls2-${suffix}@nexus.local`, password },
    });
    const cookie2 = formatCookieHeader(signUp2.headers["set-cookie"]);
    const me2 = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: cookie2 } });
    const ws2 = me2.json().workspaces[0].id as string;

    // Single-connection pool as NOBYPASSRLS role proves same underlying PG backend does not leak SET LOCAL state
    const singlePool = createDbPool(testDbUrl!, { role: "nexus_app", max: 1 });
    try {
      // Unscoped SELECT without setting app.current_workspace_id must return 0 rows
      const unscoped = await singlePool.query("SELECT id FROM projects");
      expect(unscoped.rowCount).toBe(0);

      // Transaction scoped to ws1 sees ws1 rows without any SQL WHERE clause
      const clientA = await singlePool.connect();
      try {
        await clientA.query("BEGIN");
        await clientA.query(`SET LOCAL app.current_workspace_id = '${ws1}'`);
        const rows1 = await clientA.query("SELECT workspace_id, name FROM projects");
        expect(rows1.rowCount).toBeGreaterThanOrEqual(1);
        expect(rows1.rows.every((r) => r.workspace_id === ws1)).toBe(true);

        // Attempting to insert into ws2 while transaction is scoped to ws1 fails RLS policy (42501)
        await expect(
          clientA.query(
            `INSERT INTO projects (workspace_id, name, slug, created_by_user_id)
             VALUES ($1, 'Cross-tenant write', 'cross-write', $2)`,
            [ws2, me1.json().user.id]
          )
        ).rejects.toThrow(/row-level security policy/i);

        await clientA.query("ROLLBACK");
      } finally {
        clientA.release();
      }

      // Re-acquiring the exact same connection from max:1 pool must have cleared app.current_workspace_id
      const afterRelease = await singlePool.query("SELECT id FROM projects");
      expect(afterRelease.rowCount).toBe(0);
    } finally {
      await singlePool.end();
    }
  });

  it("enforces D-025 workspace deletion freeze/cancel, sole-owner account deletion protection & re-auth", async () => {
    const suffix = randomBytes(4).toString("hex");
    const password = "LifecyclePassword!123";
    const ownerEmail = `life-own-${suffix}@nexus.local`;
    const memberEmail = `life-mem-${suffix}@nexus.local`;

    const suOwner = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: "Lifecycle Owner", email: ownerEmail, password },
    });
    const cookieOwner = formatCookieHeader(suOwner.headers["set-cookie"]);
    const meOwner = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: cookieOwner },
    });
    const ownerUserId = meOwner.json().user.id as string;
    const ownerWsId = meOwner.json().workspaces[0].id as string;

    const suMember = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: "Lifecycle Member", email: memberEmail, password },
    });
    const cookieMember = formatCookieHeader(suMember.headers["set-cookie"]);
    const meMember = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: cookieMember },
    });
    const memberUserId = meMember.json().user.id as string;

    // Wrong password rejected cleanly before touching data
    const wrongDel = await app.inject({
      method: "DELETE",
      url: "/api/v1/me",
      headers: { cookie: cookieOwner },
      payload: { password: "WrongPassword!" },
    });
    expect(wrongDel.statusCode).toBe(401);
    expect(wrongDel.json().error.code).toBe("INVALID_PASSWORD");

    // Sole owner cannot delete account before transferring or deleting workspace
    const soleOwnerDel = await app.inject({
      method: "DELETE",
      url: "/api/v1/me",
      headers: { cookie: cookieOwner },
      payload: { password },
    });
    expect(soleOwnerDel.statusCode).toBe(409);
    expect(soleOwnerDel.json().error.code).toBe("SOLE_OWNER_REQUIRES_TRANSFER_OR_DELETION");

    // Request workspace deletion -> write operations frozen (409) -> cancel restores writes (201)
    const delWsReq = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${ownerWsId}/deletion`,
      headers: { cookie: cookieOwner },
    });
    expect(delWsReq.statusCode).toBe(200);
    expect(delWsReq.json().lifecycleState).toBe("grace_period");

    const frozenWrite = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${ownerWsId}/projects`,
      headers: { cookie: cookieOwner },
      payload: { name: "Blocked During Grace" },
    });
    expect(frozenWrite.statusCode).toBe(409);
    expect(frozenWrite.json().error.code).toBe("WORKSPACE_DELETION_FROZEN");

    const cancelReq = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${ownerWsId}/deletion/cancel`,
      headers: { cookie: cookieOwner },
    });
    expect(cancelReq.statusCode).toBe(200);
    expect(cancelReq.json().lifecycleState).toBe("active");

    const sharedProjRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${ownerWsId}/projects`,
      headers: { cookie: cookieOwner },
      payload: { name: "Shared After Cancel" },
    });
    expect(sharedProjRes.statusCode).toBe(201);

    // Add memberUserId to workspace and transfer ownership so owner can safely delete account
    await pool.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin')`,
      [ownerWsId, memberUserId]
    );
    const xferRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${ownerWsId}/ownership-transfer`,
      headers: { cookie: cookieOwner },
      payload: { targetUserId: memberUserId },
    });
    expect(xferRes.statusCode).toBe(200);
    expect(xferRes.json().newOwnerUserId).toBe(memberUserId);
    expect(xferRes.json().previousOwnerUserId).toBe(ownerUserId);

    const okDel = await app.inject({
      method: "DELETE",
      url: "/api/v1/me",
      headers: { cookie: cookieOwner },
      payload: { password },
    });
    expect(okDel.statusCode).toBe(200);
    expect(okDel.json().deleted).toBe(true);

    // Former owner's session is permanently invalidated; co-owner still sees the shared project
    const deadMe = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: cookieOwner },
    });
    expect(deadMe.statusCode).toBe(401);

    const memberProjs = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${ownerWsId}/projects`,
      headers: { cookie: cookieMember },
    });
    expect(memberProjs.statusCode).toBe(200);
    expect(memberProjs.json().items[0].createdByUserId).toBeNull();
  });

  it("enforces P1 operational security: X-NEXUS-CSRF & Origin guards, TRUST_PROXY, account auth rate limits, production Swagger lock, and P25-Q1 fail-closed platform_admin", async () => {
    const suffix = randomBytes(4).toString("hex");
    const email = `sec-${suffix}@nexus.local`;
    const password = "SecurityOpsPassword!123";

    const su = await rawInject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      headers: { "x-nexus-csrf": "1", origin: "http://localhost:3000" },
      payload: { name: "Sec User", email, password },
    });
    expect(su.statusCode).toBe(200);
    const cookie = formatCookieHeader(su.headers["set-cookie"]);
    const me = await rawInject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    const userId = me.json().user.id as string;

    // 1. CSRF & Origin protections
    const missingCsrf = await rawInject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: { cookie, origin: "http://localhost:3000" },
      payload: { name: "No CSRF Header" },
    });
    expect(missingCsrf.statusCode).toBe(403);
    expect(missingCsrf.json().error.code).toBe("CSRF_HEADER_REQUIRED");

    const evilOrigin = await rawInject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: { cookie, "x-nexus-csrf": "1", origin: "https://evil.example" },
      payload: { name: "Evil Origin" },
    });
    expect(evilOrigin.statusCode).toBe(403);
    expect(evilOrigin.json().error.code).toBe("CSRF_ORIGIN_REJECTED");

    const evilReferer = await rawInject({
      method: "POST",
      url: "/api/v1/workspaces",
      headers: { cookie, "x-nexus-csrf": "1", referer: "https://evil.example/csrf" },
      payload: { name: "Evil Referer" },
    });
    expect(evilReferer.statusCode).toBe(403);
    expect(evilReferer.json().error.code).toBe("CSRF_ORIGIN_REJECTED");

    const preflight = await rawInject({
      method: "OPTIONS",
      url: "/api/v1/workspaces",
      headers: {
        origin: "http://localhost:3000",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,x-nexus-csrf",
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(String(preflight.headers["access-control-allow-headers"]).toLowerCase()).toContain(
      "x-nexus-csrf"
    );

    // 2. TRUST_PROXY defaults to false
    expect(parseApiEnv({ DATABASE_URL: testDbUrl!, BETTER_AUTH_SECRET: randomBytes(32).toString("hex") }).TRUST_PROXY).toBe(false);
    expect(
      parseApiEnv({
        DATABASE_URL: testDbUrl!,
        BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
        TRUST_PROXY: "1",
      }).TRUST_PROXY
    ).toBe(1);

    // 3. Account-keyed rate limit + production Swagger + fail-closed platform_admin (P25-Q1)
    const secretHex = randomBytes(32).toString("hex");
    const prodEnvEmptyList = parseApiEnv({
      NODE_ENV: "production",
      DATABASE_URL: testDbUrl!,
      BETTER_AUTH_SECRET: secretHex,
      BETTER_AUTH_URL: "https://app.nexus.local",
      WEB_ORIGIN: "https://app.nexus.local",
      LOG_LEVEL: "silent",
      TRUST_PROXY: "false",
      ENABLE_API_DOCS: "false",
      NEXUS_PLATFORM_ADMIN_USER_IDS: "",
      AUTH_ACCOUNT_RATE_LIMIT_MAX: "2",
      NEXUS_DELETION_LEDGER_PATH: path.join(tmpLedgerDir, "prod-tombstones.jsonl"),
    });
    const prodDb = createDbClient(pool);
    const prodAppNoAdmins = await buildApp({ env: prodEnvEmptyList, db: prodDb, pool });
    try {
      // Unauthenticated Swagger blocked in production
      const unauthDocs = await prodAppNoAdmins.inject({ method: "GET", url: "/documentation/json" });
      expect(unauthDocs.statusCode).toBe(401);

      // Account-keyed sign-in limiter trips at attempt #3 regardless of spoofed X-Forwarded-For IP
      const targetEmail = `ratelimit-${suffix}@nexus.local`;
      for (let i = 0; i < 2; i++) {
        const res = await prodAppNoAdmins.inject({
          method: "POST",
          url: "/api/v1/auth/sign-in/email",
          headers: {
            "x-nexus-csrf": "1",
            origin: "https://app.nexus.local",
            "x-forwarded-for": `198.51.100.${i + 10}`,
          },
          payload: { email: targetEmail, password: "WrongPassword!9" },
        });
        expect(res.statusCode).toBe(401);
      }
      const blockedSignIn = await prodAppNoAdmins.inject({
        method: "POST",
        url: "/api/v1/auth/sign-in/email",
        headers: {
          "x-nexus-csrf": "1",
          origin: "https://app.nexus.local",
          "x-forwarded-for": "203.0.113.99",
        },
        payload: { email: targetEmail, password: "WrongPassword!9" },
      });
      expect(blockedSignIn.statusCode).toBe(429);
      expect(blockedSignIn.json().error.code).toBe("ACCOUNT_RATE_LIMIT_EXCEEDED");

      // Sign in as `email` on prodAppNoAdmins to get production session cookie
      const prodLogin = await prodAppNoAdmins.inject({
        method: "POST",
        url: "/api/v1/auth/sign-in/email",
        headers: { "x-nexus-csrf": "1", origin: "https://app.nexus.local" },
        payload: { email, password },
      });
      expect(prodLogin.statusCode).toBe(200);
      const prodCookie = formatCookieHeader(prodLogin.headers["set-cookie"]);

      // Promote DB role ONLY while NEXUS_PLATFORM_ADMIN_USER_IDS is empty -> MUST fail closed (403)
      const adminPoolTmp = createDbPool(testDbUrl!);
      try {
        await adminPoolTmp.query(`UPDATE "user" SET platform_role = 'platform_admin' WHERE id = $1`, [
          userId,
        ]);
      } finally {
        await adminPoolTmp.end();
      }

      const emptyAllowDocs = await prodAppNoAdmins.inject({
        method: "GET",
        url: "/documentation/json",
        headers: { cookie: prodCookie },
      });
      expect(emptyAllowDocs.statusCode).toBe(403);
      expect(emptyAllowDocs.json().error.code).toBe("PLATFORM_ADMIN_REQUIRED");

      const emptyAllowAdminApi = await prodAppNoAdmins.inject({
        method: "GET",
        url: "/api/v1/platform/admin/status",
        headers: { cookie: prodCookie },
      });
      expect(emptyAllowAdminApi.statusCode).toBe(403);
    } finally {
      await prodAppNoAdmins.close();
    }

    // With BOTH non-empty allowlist AND DB platform_role = 'platform_admin' -> allowed; DB demotion immediately revokes!
    const prodEnvWithAdmin = parseApiEnv({
      NODE_ENV: "production",
      DATABASE_URL: testDbUrl!,
      BETTER_AUTH_SECRET: secretHex,
      BETTER_AUTH_URL: "https://app.nexus.local",
      WEB_ORIGIN: "https://app.nexus.local",
      LOG_LEVEL: "silent",
      ENABLE_API_DOCS: "false",
      NEXUS_PLATFORM_ADMIN_USER_IDS: userId,
      NEXUS_DELETION_LEDGER_PATH: path.join(tmpLedgerDir, "prod-tombstones2.jsonl"),
    });
    const prodAppWithAdmin = await buildApp({ env: prodEnvWithAdmin, db: prodDb, pool });
    try {
      const prodLogin2 = await prodAppWithAdmin.inject({
        method: "POST",
        url: "/api/v1/auth/sign-in/email",
        headers: { "x-nexus-csrf": "1", origin: "https://app.nexus.local" },
        payload: { email, password },
      });
      const adminCookie = formatCookieHeader(prodLogin2.headers["set-cookie"]);

      const allowedDocs = await prodAppWithAdmin.inject({
        method: "GET",
        url: "/documentation/json",
        headers: { cookie: adminCookie },
      });
      expect(allowedDocs.statusCode).toBe(200);

      const allowedStatus = await prodAppWithAdmin.inject({
        method: "GET",
        url: "/api/v1/platform/admin/status",
        headers: { cookie: adminCookie },
      });
      expect(allowedStatus.statusCode).toBe(200);
      expect(allowedStatus.json().authorized).toBe(true);

      // Revoke DB role -> immediately denied (403) + audited in security_audit_events
      const adminPoolTmp2 = createDbPool(testDbUrl!);
      try {
        await adminPoolTmp2.query(`UPDATE "user" SET platform_role = 'user' WHERE id = $1`, [userId]);
        const deniedAfterRevoke = await prodAppWithAdmin.inject({
          method: "GET",
          url: "/api/v1/platform/admin/status",
          headers: { cookie: adminCookie },
        });
        expect(deniedAfterRevoke.statusCode).toBe(403);

        const auditRows = await adminPoolTmp2.query<{ action: string }>(
          `SELECT action FROM security_audit_events WHERE actor_user_id = $1`,
          [userId]
        );
        const actions = auditRows.rows.map((r) => r.action);
        expect(actions).toContain("platform_admin.status_checked");
        expect(actions).toContain("platform_admin.access_denied");
      } finally {
        await adminPoolTmp2.end();
      }
    } finally {
      await prodAppWithAdmin.close();
    }
  });
});
