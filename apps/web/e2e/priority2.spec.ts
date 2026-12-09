import { expect, test } from "@playwright/test";

test.describe("NEXUS Phase 2.5 Priority 2 — Membership, Export & D-024 Policy E2E", () => {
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

  test("two-user invitation acceptance, role updates, private export, and D-024 fail-closed policy", async ({
    browser,
    page,
    request,
  }, testInfo) => {
    test.setTimeout(150_000);

    let healthRes = await request.get("/api/v1/health");
    if (healthRes.status() === 429) {
      const resetSec = Number(healthRes.headers()["x-ratelimit-reset"] ?? "40");
      await page.waitForTimeout(Math.max(5, Math.min(62, resetSec + 2)) * 1000);
      healthRes = await request.get("/api/v1/health");
    }
    test.skip(!healthRes.ok(), "API server is not reachable for live Priority 2 E2E");
    const health = (await healthRes.json()) as { database?: string };
    test.skip(health.database !== "connected", "PostgreSQL database is not connected");

    const remaining = Number(healthRes.headers()["x-ratelimit-remaining"] ?? "120");
    if (Number.isFinite(remaining) && remaining < 85) {
      const resetSec = Number(healthRes.headers()["x-ratelimit-reset"] ?? "40");
      await page.waitForTimeout(Math.max(5, Math.min(62, resetSec + 2)) * 1000);
    }

    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const ownerEmail = `p2-owner-${suffix}@nexus.local`;
    const memberEmail = `p2-member-${suffix}@nexus.local`;
    const password = "Priority2-Test-Password-99!";

    // 1. Owner registers and inspects Home copy cleanup + Settings D-024 default
    await page.goto("/register", { waitUntil: "networkidle" });
    await page.getByLabel("Full name").fill("P2 Owner");
    await page.getByLabel("Email").fill(ownerEmail);
    await page.getByLabel("Password (minimum 8 characters)").fill(password);
    await page.getByRole("button", { name: "Create account" }).click();
    await page.waitForURL("**/app");

    // Verify stale Home "Phase 2 · Not yet available" copy is removed
    await expect(page.getByText("Active · Intelligence Studio")).toBeVisible();

    const isMobile = testInfo.project.name.includes("mobile");
    if (isMobile) {
      await page.getByRole("button", { name: "Open navigation menu" }).click();
    }
    await page.getByRole("link", { name: "Settings" }).first().click();
    await page.waitForURL("**/app/settings");
    await expect(page.getByRole("heading", { name: "Workspace Settings" })).toBeVisible();

    // Platform Administrator Console must NOT appear for non-platform-admin users (fail closed)
    await expect(
      page.getByRole("heading", { name: /Platform Administrator Console/i })
    ).toHaveCount(0);
    // D-024 disabled-by-default badge visible
    await expect(page.getByText("Disabled (Default)")).toBeVisible();

    // 2. Owner invites memberEmail -> copy single-use inviteToken
    await page.getByLabel("Email address").fill(memberEmail);
    await page.locator("#invite-role").selectOption("member");
    await page.getByRole("button", { name: "Send Invitation" }).click();
    const tokenEl = page.locator("code").first();
    await expect(tokenEl).toBeVisible();
    const inviteToken = (await tokenEl.textContent())?.trim() ?? "";
    expect(inviteToken.length).toBeGreaterThan(20);

    await page.screenshot({
      path: testInfo.outputPath(`priority2-settings-${testInfo.project.name}.png`),
      fullPage: true,
    });

    // 3. Second browser context registers User B and accepts the invite token
    const memberCtx = await browser.newContext({
      viewport: testInfo.project.use.viewport,
    });
    const memberPage = await memberCtx.newPage();
    try {
      await memberPage.goto("/register", { waitUntil: "networkidle" });
      await memberPage.getByLabel("Full name").fill("P2 Invited Member");
      await memberPage.getByLabel("Email").fill(memberEmail);
      await memberPage.getByLabel("Password (minimum 8 characters)").fill(password);
      await memberPage.getByRole("button", { name: "Create account" }).click();
      await memberPage.waitForURL("**/app");

      if (isMobile) {
        await memberPage.getByRole("button", { name: "Open navigation menu" }).click();
      }
      await memberPage.getByRole("link", { name: "Settings" }).first().click();
      await memberPage.waitForURL("**/app/settings");

      await memberPage.getByLabel("Invitation token").fill(inviteToken);
      await memberPage.getByRole("button", { name: "Join Workspace" }).click();
      await expect(memberPage.getByText(/Joined ".*" as member/i)).toBeVisible();
    } finally {
      await memberCtx.close();
    }

    // 4. Owner reloads Settings, verifies User B appears, promotes/demotes role & removes User B
    await page.reload({ waitUntil: "networkidle" });
    const roleSelect = page.getByLabel(`Role for ${memberEmail}`);
    await expect(roleSelect).toBeVisible();
    await roleSelect.selectOption("viewer");
    await expect(page.getByText(`Updated role for ${memberEmail} to viewer.`)).toBeVisible();

    await page.getByRole("button", { name: "Remove" }).first().click();
    await page.getByRole("button", { name: "Confirm Remove" }).click();
    await expect(page.getByText(new RegExp(`Removed ${memberEmail}`))).toBeVisible();

    // 5. Verify Intelligence Studio + Export MD/JSON buttons on an active conversation
    if (isMobile) {
      await page.getByRole("button", { name: "Open navigation menu" }).click();
    }
    await page.getByRole("link", { name: "Intelligence" }).click();
    await page.waitForURL("**/app/intelligence");
    await expect(page.getByRole("heading", { name: "Intelligence Studio" })).toBeVisible();

    // Create a fresh thread so Export buttons appear
    if (isMobile) {
      await page.getByRole("button", { name: "Open conversations menu" }).click();
    }
    await page.getByRole("button", { name: /New chat/i }).click();
    const exportMdBtn = page.getByRole("button", { name: "Export conversation as Markdown" });
    const exportJsonBtn = page.getByRole("button", { name: "Export conversation as JSON" });
    await expect(exportMdBtn).toBeVisible();
    await expect(exportJsonBtn).toBeVisible();

    const [mdDownload] = await Promise.all([
      page.waitForEvent("download"),
      exportMdBtn.click(),
    ]);
    expect(mdDownload.suggestedFilename()).toMatch(/\.md$/);

    const [jsonDownload] = await Promise.all([
      page.waitForEvent("download"),
      exportJsonBtn.click(),
    ]);
    expect(jsonDownload.suggestedFilename()).toMatch(/\.json$/);

    await page.screenshot({
      path: testInfo.outputPath(`priority2-intelligence-${testInfo.project.name}.png`),
      fullPage: true,
    });

    expect(consoleErrors).toEqual([]);
  });
});
