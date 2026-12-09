import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../..");

function readDatabaseUrlFromEnv(): string | null {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const envPath = path.join(REPO_ROOT, ".env");
  if (!fs.existsSync(envPath)) return null;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (key === "DATABASE_URL") {
      return trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
    }
  }
  return null;
}

function grantViewerMembership(workspaceId: string, userId: string): void {
  const dbUrl = readDatabaseUrlFromEnv();
  if (!dbUrl) {
    throw new Error("DATABASE_URL unavailable for P0-01 viewer E2E setup");
  }
  const dbPkgDir = path.join(REPO_ROOT, "packages/db");
  const script = `
    import pg from "pg";
    const pool = new pg.Pool({ connectionString: process.env.NEXUS_TEST_DB_URL });
    try {
      await pool.query(
        "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'viewer') ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'viewer'",
        [process.env.NEXUS_E2E_WS_ID, process.env.NEXUS_E2E_USER_ID]
      );
    } finally {
      await pool.end();
    }
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: dbPkgDir,
    env: {
      ...process.env,
      NEXUS_TEST_DB_URL: dbUrl,
      NEXUS_E2E_WS_ID: workspaceId,
      NEXUS_E2E_USER_ID: userId,
    },
    stdio: "pipe",
  });
}

test.describe("NEXUS Phase 2.5 P0-01 — Viewer Role Non-Lockout", () => {
  test.afterEach(async ({ page }, testInfo) => {
    if (testInfo.project.name === "desktop-chromium") {
      const endHealth = await page.request.get("/api/v1/health").catch(() => null);
      if (endHealth) {
        const endRemaining = Number(endHealth.headers()["x-ratelimit-remaining"] ?? "120");
        if (endHealth.status() === 429 || (Number.isFinite(endRemaining) && endRemaining < 65)) {
          const resetSec = Number(endHealth.headers()["x-ratelimit-reset"] ?? "45");
          await page.waitForTimeout(Math.max(5, Math.min(62, resetSec + 2)) * 1000);
        }
      }
    }
  });

  test("viewer role loads /app, /app/settings, and /app/intelligence in read-only mode without lockout", async ({
    browser,
    page,
    request,
  }, testInfo) => {
    test.setTimeout(120_000);

    let healthRes = await request.get("/api/v1/health");
    if (healthRes.status() === 429) {
      const resetSec = Number(healthRes.headers()["x-ratelimit-reset"] ?? "40");
      await page.waitForTimeout(Math.max(5, Math.min(62, resetSec + 2)) * 1000);
      healthRes = await request.get("/api/v1/health");
    }
    test.skip(!healthRes.ok(), "API server is not reachable for live P0-01 viewer E2E");
    const health = (await healthRes.json()) as { database?: string };
    test.skip(health.database !== "connected", "PostgreSQL database is not connected");

    const remaining = Number(healthRes.headers()["x-ratelimit-remaining"] ?? "120");
    if (Number.isFinite(remaining) && remaining < 65) {
      const resetSec = Number(healthRes.headers()["x-ratelimit-reset"] ?? "40");
      await page.waitForTimeout(Math.max(5, Math.min(62, resetSec + 2)) * 1000);
    }

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const ownerEmail = `p01-owner-${suffix}@nexus.local`;
    const viewerEmail = `p01-viewer-${suffix}@nexus.local`;
    const password = "Viewer-P0-Test-99!";

    // 1. Register Workspace Owner via an isolated context and create a readable project
    const ownerCtx = await browser.newContext();
    const ownerHeaders = { Origin: "http://127.0.0.1:3000", "X-NEXUS-CSRF": "1" };
    const ownerSignUp = await ownerCtx.request.post("/api/v1/auth/sign-up/email", {
      headers: ownerHeaders,
      data: { name: "Owner User", email: ownerEmail, password },
    });
    expect(ownerSignUp.status()).toBe(200);
    const ownerMe = await ownerCtx.request.get("/api/v1/me");
    expect(ownerMe.status()).toBe(200);
    const ownerMeJson = (await ownerMe.json()) as {
      workspaces: Array<{ id: string; name: string; role: string }>;
    };
    const sharedWorkspace = ownerMeJson.workspaces[0];
    expect(sharedWorkspace).toBeTruthy();
    if (!sharedWorkspace) throw new Error("Missing shared workspace");

    const createProj = await ownerCtx.request.post(
      `/api/v1/workspaces/${sharedWorkspace.id}/projects`,
      {
        headers: ownerHeaders,
        data: { name: `Viewer Visible Project ${suffix}`, description: "Read-only test project" },
      }
    );
    expect(createProj.status()).toBe(201);
    await ownerCtx.close();

    // 2. Register Viewer user via UI
    const consoleErrors: string[] = [];
    const forbiddenResponses: string[] = [];
    const auditRequestsForViewer: string[] = [];

    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto("/register", { waitUntil: "networkidle" });
    await page.getByLabel("Full name").fill("Viewer User");
    await page.getByLabel("Email").fill(viewerEmail);
    await page.getByLabel("Password (minimum 8 characters)").fill(password);
    await page.getByRole("button", { name: "Create account" }).click();
    await page.waitForURL("**/app");

    const viewerMeRes = await page.request.get("/api/v1/me");
    expect(viewerMeRes.status()).toBe(200);
    const viewerMeJson = (await viewerMeRes.json()) as {
      user: { id: string };
    };

    // 3. Grant viewer membership in PostgreSQL and reload workspace list
    grantViewerMembership(sharedWorkspace.id, viewerMeJson.user.id);
    await page.reload({ waitUntil: "networkidle" });

    page.on("response", (res) => {
      if (res.status() === 403) {
        forbiddenResponses.push(`${res.status()} ${res.url()}`);
      }
      if (res.url().includes(`/workspaces/${sharedWorkspace.id}/audit-events`)) {
        auditRequestsForViewer.push(`${res.status()} ${res.url()}`);
      }
    });

    // 4. Switch to the workspace where the user has role === "viewer"
    await page.getByLabel("Active Workspace").selectOption(sharedWorkspace.id);

    // Control Centre (/app) renders read-only notice and project without full-screen error
    await expect(page.getByText("Failed to load workspace.")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Read-Only Workspace Access" })).toBeVisible();
    await expect(
      page.getByRole("button", { name: `Viewer Visible Project ${suffix}` })
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Create project" })).toHaveCount(0);
    await expect(page.getByText("Audit history requires member permissions.")).toBeVisible();

    const isMobile = testInfo.project.name.includes("mobile");

    // 5. Navigate to Settings (/app/settings) — must render settings in read-only mode
    if (isMobile) {
      await page.getByRole("button", { name: "Open navigation menu" }).click();
    }
    await page.locator("aside:visible").getByRole("link", { name: "Settings" }).click();
    await page.waitForURL("**/app/settings");
    await expect(page.getByRole("heading", { name: "Workspace Settings" })).toBeVisible();
    await expect(
      page.getByText(/Workspace settings are read-only for your current role \(viewer\)/i)
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Dark" })).toBeDisabled();

    // 6. Navigate to Intelligence (/app/intelligence) — must render without Usage tab or 403
    if (isMobile) {
      await page.getByRole("button", { name: "Open navigation menu" }).click();
    }
    await page.locator("aside:visible").getByRole("link", { name: "Intelligence" }).click();
    await page.waitForURL("**/app/intelligence");
    await expect(page.getByRole("heading", { name: "Intelligence Studio" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Usage" })).toHaveCount(0);
    await expect(page.getByText("Failed to load workspace.")).toHaveCount(0);

    // 7. No horizontal overflow, no 403 responses, no console errors, no /audit-events call
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(overflow).toBe(false);
    expect(auditRequestsForViewer).toEqual([]);
    expect(forbiddenResponses).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
