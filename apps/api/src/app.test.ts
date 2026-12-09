import { randomBytes } from "node:crypto";
import os from "node:os";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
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
  let pool: Pool;

  beforeAll(async () => {
    await runMigrations(testDbUrl!);
    const env = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: testDbUrl!,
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
});
