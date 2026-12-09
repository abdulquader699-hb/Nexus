import { expect, test } from "@playwright/test";

test.describe("NEXUS Phase 2 Stage 5 — Intelligence Studio E2E", () => {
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

  test("full live credential vault, model discovery, streaming chat, branching, attachments, and usage", async ({
    page,
  }, testInfo) => {
    test.setTimeout(150_000);
    let healthRes = await page.request.get("/api/v1/health");
    if (healthRes.status() === 429) {
      const resetSec = Number(healthRes.headers()["x-ratelimit-reset"] ?? "40");
      await page.waitForTimeout(Math.max(5, Math.min(62, resetSec + 2)) * 1000);
      healthRes = await page.request.get("/api/v1/health");
    }
    test.skip(!healthRes.ok(), "API server is not reachable for live Intelligence E2E");
    const health = (await healthRes.json()) as { database?: string };
    test.skip(health.database !== "connected", "PostgreSQL database is not connected");

    const remaining = Number(healthRes.headers()["x-ratelimit-remaining"] ?? "120");
    if (Number.isFinite(remaining) && remaining < 95) {
      const resetSec = Number(healthRes.headers()["x-ratelimit-reset"] ?? "40");
      await page.waitForTimeout(Math.max(5, Math.min(62, resetSec + 2)) * 1000);
    }

    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const txt = msg.text();
        // Negative verification steps intentionally trigger HTTP 400 (bad upload) & 429 (cooldown)
        if (!txt.includes("status of 400") && !txt.includes("status of 429")) {
          consoleErrors.push(txt);
        }
      }
    });
    page.on("pageerror", (err) => {
      consoleErrors.push(err.message);
    });

    const uniqueId = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const email = `stage5-${uniqueId}@nexus.local`;
    const password = "Stage5-Password-99!";
    const secretFixture = `sk-nexus-test-fixture-${uniqueId}-secret`;

    // 1. Register fresh user (auto-provisions private workspace as owner)
    await page.goto("/register", { waitUntil: "networkidle" });
    await page.getByLabel("Full name").fill("Stage 5 Operator");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel("Password (minimum 8 characters)").fill(password);
    await page.getByRole("button", { name: "Create account" }).click();
    await page.waitForURL("**/app");

    // 2. Navigate via AppShell UI to Intelligence Studio & verify Ctrl+K keyboard command palette
    const isMobile = testInfo.project.name.includes("mobile");
    if (isMobile) {
      await page.getByRole("button", { name: "Open navigation menu" }).click();
    }
    await page.getByRole("link", { name: "Intelligence" }).click();
    await page.waitForURL("**/app/intelligence");
    await expect(page.getByRole("heading", { name: "Intelligence Studio" })).toBeVisible();
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
    await page.keyboard.press("Escape");

    // 3. Open Providers & Models tab, verify vault + add deterministic test adapter credential
    await page.getByRole("tab", { name: "Providers & Models" }).click();
    await expect(page.getByRole("heading", { name: "Connect Provider Credential" })).toBeVisible();

    await page.getByLabel("Show deterministic test adapter").check();
    await page.getByLabel("Provider", { exact: true }).selectOption("test_adapter");
    await page.getByLabel("Connection nickname").fill("QA Deterministic Personal");
    await page.getByLabel("Visibility & sharing scope").selectOption("personal");
    await page.getByLabel("API Key / Secret (write-only)").fill(secretFixture);
    await page.getByLabel("Billing tier").selectOption("free_trial");
    await page.getByLabel("Data retention").selectOption("zero_data_retention");
    await page.getByRole("button", { name: "Save credential" }).click();

    await expect(page.getByText("QA Deterministic Personal")).toBeVisible();

    // Security guarantee: secret must NEVER appear in DOM or browser storage
    const leaked = await page.evaluate((secret) => {
      const textHit = document.body.innerText.includes(secret);
      let storageHit = false;
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const k = window.localStorage.key(i);
        if (k && window.localStorage.getItem(k)?.includes(secret)) storageHit = true;
      }
      for (let i = 0; i < window.sessionStorage.length; i += 1) {
        const k = window.sessionStorage.key(i);
        if (k && window.sessionStorage.getItem(k)?.includes(secret)) storageHit = true;
      }
      return textHit || storageHit;
    }, secretFixture);
    expect(leaked).toBe(false);

    // 4. Test connection, sync models, probe capability, and verify update-without-secret
    const credCard = page
      .locator("div")
      .filter({ hasText: "QA Deterministic Personal" })
      .filter({ has: page.getByRole("button", { name: "Sync Models" }) })
      .first();

    await credCard.getByRole("button", { name: "Test" }).click();
    await expect(page.getByText(/Connection verified/i)).toBeVisible();

    await credCard.getByRole("button", { name: "Sync Models" }).click();
    await expect(page.getByText("test/deterministic-chat-v1")).toBeVisible();

    // Update credential nickname while leaving API key blank (write-only preservation)
    await page.getByRole("button", { name: "Edit QA Deterministic Personal" }).click();
    await page.getByLabel("Connection nickname").fill("QA Deterministic Renamed");
    await page.getByRole("button", { name: "Update credential" }).click();
    await expect(page.getByRole("heading", { name: "QA Deterministic Renamed" })).toBeVisible();

    // Probe model capabilities & scroll back to top/left before screenshot
    await page.getByRole("button", { name: "Probe" }).first().click();
    await expect(page.getByText("Capabilities probed")).toBeVisible();
    await page.evaluate(() => {
      window.scrollTo(0, 0);
      document.querySelectorAll(".overflow-x-auto").forEach((el) => {
        el.scrollLeft = 0;
      });
    });

    // Verify no horizontal overflow on Providers & Models tab
    const providersOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(providersOverflow).toBe(false);

    await page.screenshot({
      path: `test-results/intelligence-providers-${testInfo.project.name}.png`,
      fullPage: true,
    });

    // 5. Switch to Workspace tab, create conversation, test mobile drawer if mobile viewport
    await page.getByRole("tab", { name: "Workspace" }).click();

    if (isMobile) {
      await page.getByRole("button", { name: "Open conversations menu" }).click();
      await page.getByRole("button", { name: "New chat" }).click();
    } else {
      await page.getByRole("button", { name: "New chat" }).click();
    }

    // Rename & set folder on sidebar item
    if (isMobile) {
      await page.getByRole("button", { name: "Open conversations menu" }).click();
    }
    await page.getByRole("button", { name: /Rename/i }).first().click();
    await page.getByRole("textbox", { name: "Conversation title" }).fill("Stage 5 Architecture Thread");
    await page.getByRole("textbox", { name: "Folder name" }).fill("Phase2-QA");
    await page.getByRole("button", { name: "Save conversation rename" }).click();
    await expect(page.getByRole("heading", { name: "Stage 5 Architecture Thread" })).toBeVisible();
    await page.getByRole("button", { name: "Pin Stage 5 Architecture Thread" }).first().click();
    await expect(page.getByText("Pinned", { exact: true }).first()).toBeAttached();
    if (isMobile) {
      await expect(
        page.locator("aside").filter({ hasText: "Conversations" }).getByText("Pinned", { exact: true })
      ).toBeVisible();
      await page.getByRole("button", { name: "Close conversation sidebar" }).click();
    } else {
      await expect(page.getByText("Pinned", { exact: true })).toBeVisible();
    }

    // 6. Verify routing mode controls & model selector metadata (unknown context + Test Fixture badge)
    await page.getByLabel("Routing mode").selectOption("manual");
    const modelSelect = page.getByLabel("Workspace model", { exact: true });
    const optionValue = await modelSelect
      .locator("option", { hasText: "test_adapter" })
      .first()
      .getAttribute("value");
    expect(optionValue).toBeTruthy();
    await modelSelect.selectOption(optionValue!);

    await expect(page.getByText("Test Fixture Only (Not Real AI)")).toBeVisible();
    await expect(page.getByText("ctx: 8,192 tok")).toBeVisible();
    await expect(page.getByText(/reasoning effort.*unverified/i)).toBeVisible();

    await page.getByRole("button", { name: "Resolve Route" }).click();
    await expect(page.getByText(/Route:/i)).toBeVisible();

    // 7. Upload a valid text attachment & verify error handling on invalid file extension
    const fileInput = page.getByLabel("Upload attachment file");
    await fileInput.setInputFiles({
      name: "invalid.exe",
      mimeType: "application/octet-stream",
      buffer: Buffer.from("MZ-invalid-binary"),
    });
    await expect(
      page.getByRole("alert").filter({ hasText: /Unsupported attachment MIME/i })
    ).toBeVisible();

    await fileInput.setInputFiles({
      name: "architecture-note.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("NEXUS Phase 2 Stage 5 real attachment verification."),
    });
    await expect(page.getByText("architecture-note.txt")).toBeVisible();

    // 8. Send prompt via Enter key -> real Fastify SSE stream -> Markdown response
    const composer = page.getByLabel("Prompt message");
    await composer.fill("Summarize Stage 5 verification status.");
    await composer.press("Enter");

    await expect(page.getByText("Summarize Stage 5 verification status.")).toBeVisible();
    await expect(page.getByText("Hello from test adapter.")).toBeVisible({ timeout: 15000 });
    await expect(page.getByText("test_adapter:test/deterministic-chat-v1").first()).toBeVisible();

    // 9. Test Edit branching & branch switcher (< 1 / 2 >)
    await page.getByRole("button", { name: "Edit and branch prompt" }).first().click();
    await page.getByLabel("Edit message prompt").fill("Branched Stage 5 prompt.");
    await page.getByRole("button", { name: "Save & Branch" }).click();

    await expect(page.getByText("Branched Stage 5 prompt.")).toBeVisible();
    await expect(page.getByText("2/2").first()).toBeVisible();
    await page.getByRole("button", { name: "Previous branch" }).click();
    await expect(page.getByText("Summarize Stage 5 verification status.")).toBeVisible();
    await page.getByRole("button", { name: "Next branch" }).click();
    await expect(page.getByText("Branched Stage 5 prompt.")).toBeVisible();

    // 10. Test Regenerate and Continue
    await page.getByRole("button", { name: "Regenerate response" }).last().click();
    await expect(page.getByText("2/2").last()).toBeVisible();

    await page.getByRole("button", { name: "Continue response" }).last().click();
    await expect(
      page.getByText("Continue concisely from where your previous response stopped.")
    ).toBeVisible();
    await expect(page.getByText("Hello from test adapter.").nth(1)).toBeVisible({ timeout: 15000 });

    // 11. Reload page and verify PostgreSQL persistence
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "Stage 5 Architecture Thread" })).toBeVisible();
    await expect(page.getByText("Branched Stage 5 prompt.")).toBeVisible();

    const workspaceOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(workspaceOverflow).toBe(false);

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: `test-results/intelligence-workspace-${testInfo.project.name}.png`,
      fullPage: true,
    });

    // 12. Verify Usage tab displays real usage & preserves unknown costs accurately
    await page.getByRole("tab", { name: "Usage" }).click();
    await expect(page.getByRole("heading", { name: "Intelligence Usage & Verified Cost Accounting" })).toBeVisible();
    await expect(page.getByText("Unknown-Cost Events")).toBeVisible();
    await expect(page.getByRole("cell", { name: "Unknown" }).first()).toBeVisible();

    const usageOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(usageOverflow).toBe(false);

    await page.screenshot({
      path: `test-results/intelligence-usage-${testInfo.project.name}.png`,
      fullPage: true,
    });

    // 13. Return to Workspace and verify 429 rate-limit & streaming Stop cancellation UX cleanly
    await page.getByRole("tab", { name: "Workspace" }).click();

    await page.route("**/conversations/*/stream", async (route) => {
      await route.fulfill({
        status: 429,
        contentType: "application/json",
        headers: { "Retry-After": "12" },
        body: JSON.stringify({
          error: {
            code: "RATE_LIMIT_EXCEEDED",
            message: "Workspace request limit reached.",
            details: { retryAfterSeconds: 12 },
          },
        }),
      });
    });

    await composer.fill("Trigger rate limit banner");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "RATE_LIMIT_EXCEEDED" })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: /Retry after 12s/i })).toBeVisible();
    await page.unroute("**/conversations/*/stream");

    await page.route("**/conversations/*/stream", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.abort("aborted").catch(() => {});
    });

    await composer.fill("Stream that will be cancelled");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByRole("button", { name: "Stop" }).first()).toBeVisible();
    await page.getByRole("button", { name: "Stop" }).first().click();
    await expect(page.getByRole("alert").filter({ hasText: "CANCELLED" })).toBeVisible();
    await expect(
      page.getByRole("alert").filter({ hasText: "Generation stopped by user request." })
    ).toBeVisible();
    await page.unroute("**/conversations/*/stream");

    // 14. Create a temporary session, verify 24h TTL indicator, and immediately revoke via End Session
    const preTempHealth = await page.request.get("/api/v1/health");
    const preTempRem = Number(preTempHealth.headers()["x-ratelimit-remaining"] ?? "120");
    if (preTempHealth.status() === 429 || (Number.isFinite(preTempRem) && preTempRem < 10)) {
      const resetSec = Number(preTempHealth.headers()["x-ratelimit-reset"] ?? "35");
      await page.waitForTimeout(Math.max(5, Math.min(62, resetSec + 2)) * 1000);
    }
    if (isMobile) {
      await page.getByRole("button", { name: "Open conversations menu" }).click();
    }
    await page.getByRole("button", { name: "New temporary chat" }).click();
    await expect(page.getByText("Temporary · 24h TTL")).toBeVisible();
    await expect(page.getByRole("button", { name: "End Session" })).toBeVisible();
    await page.getByRole("button", { name: "End Session" }).click();
    await expect(page.getByText("Temporary · 24h TTL")).toHaveCount(0);
    await expect(page.getByText("Temporary session ended")).toBeVisible();

    expect(consoleErrors).toEqual([]);
  });
});
