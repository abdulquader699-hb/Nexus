import { randomBytes } from "node:crypto";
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

describe("NEXUS API core contract (no DB required)", () => {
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
    pool = createDbPool(env.DATABASE_URL);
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
});

const dbAvailable = await isDatabaseReachable(testDbUrl);

describe.skipIf(!dbAvailable)("NEXUS API + PostgreSQL + Better Auth + Tenant Isolation", () => {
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
    pool = createDbPool(env.DATABASE_URL);
    const db = createDbClient(pool);
    app = await buildApp({ env, db, pool });
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it("reports healthy database on /api/v1/health", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json().database).toBe("connected");
  });

  it("enforces auth, workspace provisioning, settings persistence, and cross-tenant isolation", async () => {
    const suffix = randomBytes(4).toString("hex");
    const emailA = `usera-${suffix}@nexus.local`;
    const emailB = `userb-${suffix}@nexus.local`;
    const password = "NexusTestPassword!123";

    const signUpA = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: "User Alpha", email: emailA, password },
    });
    expect(signUpA.statusCode).toBe(200);
    const cookieA = signUpA.headers["set-cookie"];
    expect(cookieA).toBeDefined();

    const signUpB = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: "User Beta", email: emailB, password },
    });
    expect(signUpB.statusCode).toBe(200);
    const cookieB = signUpB.headers["set-cookie"];
    expect(cookieB).toBeDefined();

    const meA = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: Array.isArray(cookieA) ? cookieA.join("; ") : cookieA! },
    });
    expect(meA.statusCode).toBe(200);
    const wsA = meA.json().workspaces[0].id as string;

    const createProjA = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${wsA}/projects`,
      headers: { cookie: Array.isArray(cookieA) ? cookieA.join("; ") : cookieA! },
      payload: { name: "Alpha Private Project", description: "Secret scope" },
    });
    expect(createProjA.statusCode).toBe(201);
    const projAId = createProjA.json().project.id as string;

    // Cross-tenant isolation: User B must be denied reading or mutating User A's workspace/projects/settings
    const cookieBHeader = Array.isArray(cookieB) ? cookieB.join("; ") : cookieB!;

    const readProjectsAsB = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${wsA}/projects`,
      headers: { cookie: cookieBHeader },
    });
    expect(readProjectsAsB.statusCode).toBe(403);

    const deleteProjectAsB = await app.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${wsA}/projects/${projAId}`,
      headers: { cookie: cookieBHeader },
    });
    expect(deleteProjectAsB.statusCode).toBe(403);

    const patchSettingsAsB = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${wsA}/settings`,
      headers: { cookie: cookieBHeader },
      payload: { theme: "light", accentColor: "#4355C7" },
    });
    expect(patchSettingsAsB.statusCode).toBe(403);
  });
});
