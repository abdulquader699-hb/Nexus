import { expect, test } from "@playwright/test";

test.describe("NEXUS Phase 1 UI & Navigation Verification", () => {
  test("landing page renders cleanly with zero console errors and responsive layout", async ({
    page,
  }, testInfo) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    await page.goto("/", { waitUntil: "networkidle" });
    await expect(
      page.getByRole("heading", { name: "One environment. Infinite possibilities." })
    ).toBeVisible();
    await expect(page.getByRole("link", { name: /Create account/i })).toBeVisible();
    await expect(page.getByRole("link", { name: /Sign in/i }).first()).toBeVisible();

    const overflow = await page.evaluate(() => {
      return document.documentElement.scrollWidth > document.documentElement.clientWidth;
    });
    expect(overflow).toBe(false);

    await page.screenshot({
      path: `test-results/landing-${testInfo.project.name}.png`,
      fullPage: true,
    });
    expect(consoleErrors).toEqual([]);
  });

  test("login and register pages render accessible forms", async ({ page }, testInfo) => {
    await page.goto("/login", { waitUntil: "networkidle" });
    await expect(page.getByLabel("Email")).toBeVisible();
    await expect(page.getByLabel("Password")).toBeVisible();
    await page.screenshot({
      path: `test-results/login-${testInfo.project.name}.png`,
      fullPage: true,
    });

    await page.goto("/register", { waitUntil: "networkidle" });
    await expect(page.getByLabel("Full name")).toBeVisible();
    await expect(page.getByLabel("Email")).toBeVisible();
    await expect(page.getByLabel(/Password/i)).toBeVisible();
    await page.screenshot({
      path: `test-results/register-${testInfo.project.name}.png`,
      fullPage: true,
    });
  });

  test("end-to-end sign-up, dashboard project CRUD, settings persistence, logout/login & screenshots when API+DB are live", async ({
    page,
  }, testInfo) => {
    const healthRes = await page.request.get("/api/v1/health").catch(() => null);
    if (!healthRes || healthRes.status() !== 200) {
      test.skip(true, "API/PostgreSQL not running in this environment");
      return;
    }
    const healthJson = (await healthRes.json()) as { database?: string };
    if (healthJson.database !== "connected") {
      test.skip(true, "PostgreSQL database unreachable");
      return;
    }

    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    const suffix = `${Date.now().toString(36)}-${testInfo.project.name}`;
    const email = `e2e-${suffix}@nexus.local`;
    const password = "NexusPlaywright!123";

    await page.goto("/register", { waitUntil: "networkidle" });
    await page.getByLabel("Full name").fill(`Test User ${suffix}`);
    await page.getByLabel("Email").fill(email);
    await page.getByLabel(/Password/i).fill(password);
    await page.getByRole("button", { name: "Create account" }).click();

    await page.waitForURL("**/app");
    await expect(page.getByRole("heading", { name: /Welcome back/i })).toBeVisible();

    // Create real project and verify reload persistence
    await page.getByLabel("Project name").fill("Phase 1 Verification Project");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(
      page.getByRole("button", { name: "Phase 1 Verification Project", exact: true })
    ).toBeVisible();

    await page.reload({ waitUntil: "networkidle" });
    await expect(
      page.getByRole("button", { name: "Phase 1 Verification Project", exact: true })
    ).toBeVisible();

    const overflow = await page.evaluate(() => {
      return document.documentElement.scrollWidth > document.documentElement.clientWidth;
    });
    expect(overflow).toBe(false);

    await page.screenshot({
      path: `test-results/dashboard-${testInfo.project.name}.png`,
      fullPage: true,
    });

    // Ctrl+K Command Palette keyboard check
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
    await page.keyboard.press("Escape");

    // Navigate to Settings and persist theme toggle
    await page.goto("/app/settings", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Light" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    await page.screenshot({
      path: `test-results/settings-${testInfo.project.name}.png`,
      fullPage: true,
    });

    // Sign out and sign back in to confirm full session lifecycle
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.waitForURL("**/login");

    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL("**/app");
    await expect(
      page.getByRole("button", { name: "Phase 1 Verification Project", exact: true })
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

    expect(consoleErrors).toEqual([]);
  });
});
