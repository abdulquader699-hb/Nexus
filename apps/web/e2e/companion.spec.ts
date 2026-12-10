import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CLI_PATH = path.join(REPO_ROOT, "apps/companion/dist/cli.js");

function runCompanionCli(args: string[], envVars: Record<string, string>): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [CLI_PATH, ...args],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, ...envVars },
        timeout: 25_000,
      },
      (err, stdout, stderr) => {
        if (err) {
          rejectPromise(new Error(`Companion CLI ${args[0]} failed: ${stderr || err.message}`));
          return;
        }
        resolvePromise(stdout.trim());
      }
    );
  });
}

test.describe("NEXUS Phase 3 Stage 3.1 — Companion Management E2E", () => {
  test("pairs real workstation CLI identity via SAS, binds & verifies granted folder, and revokes cleanly", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);

    let healthRes = await page.request.get("/api/v1/health");
    const remaining = Number(healthRes.headers()["x-ratelimit-remaining"] ?? "120");
    if (healthRes.status() === 429 || remaining < 30) {
      const resetSec = Number(healthRes.headers()["x-ratelimit-reset"] ?? "40");
      await page.waitForTimeout(Math.max(5, Math.min(62, resetSec + 2)) * 1000);
      healthRes = await page.request.get("/api/v1/health");
    }
    if (healthRes.status() !== 200) {
      test.skip(true, "API/DB offline");
      return;
    }

    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const email = `e2e_comp_${suffix}@example.test`;
    const password = "Stage31!StrongPassword";

    // Register user & create a project via UI
    await page.goto("/register", { waitUntil: "networkidle" });
    await page.getByLabel("Full name").fill("Companion Tester");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel(/Password/i).fill(password);
    await page.getByRole("button", { name: /Create account/i }).click();
    await page.waitForURL("**/app");

    const projTitle = `Stage31Proj_${suffix}`;
    await page.getByLabel("Project name").fill(projTitle);
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByRole("button", { name: projTitle, exact: true })).toBeVisible({
      timeout: 10_000,
    });

    // Navigate to Companion Console
    await page.goto("/app/companion", { waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "Local Workstation Companion" })).toBeVisible();
    await expect(page.getByText(/No workstation devices paired yet/i)).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(overflow).toBe(false);

    // Initiate pairing in UI
    await page.getByPlaceholder("e.g. Lenovo-LOQ-Win11").fill("Playwright-LOQ");
    await page.getByRole("button", { name: "Generate Pairing Code" }).click();

    const codePre = page.locator("pre").first();
    await expect(codePre).toBeVisible({ timeout: 10_000 });
    const cliText = (await codePre.innerText()).trim();
    const codeMatch = cliText.match(/--code\s+([^\s]+)/);
    expect(codeMatch?.[1]).toBeTruthy();
    const pairingCode = codeMatch![1]!;

    const sasStatusLocator = page.getByText(/verify SAS code \[/i);
    await expect(sasStatusLocator).toBeVisible({ timeout: 10_000 });
    const statusText = await sasStatusLocator.innerText();
    const sasMatch = statusText.match(/verify SAS code \[([A-Z0-9]+)\]/i);
    expect(sasMatch?.[1]).toBeTruthy();
    const sasCode = sasMatch![1]!;

    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-e2e-comp-"));
    const companionHome = path.join(tempRoot, "nexus-companion");
    const projectDir = path.join(tempRoot, "project-dir");
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, "hello-companion.txt"), "verified", "utf8");

    const envVars = { NEXUS_COMPANION_HOME: companionHome };
    let daemonChild: ChildProcess | null = null;

    try {
      const apiBaseUrl = "http://127.0.0.1:4000";

      // 1. Pair real CLI with DPAPI protection
      await runCompanionCli(
        [
          "pair",
          "--api",
          apiBaseUrl,
          "--code",
          pairingCode,
          "--name",
          "Playwright-LOQ",
          "--confirm-sas",
          sasCode,
        ],
        envVars
      );

      // 2. Refresh UI pairings & confirm SAS
      await page.getByRole("button", { name: "Refresh" }).click();
      const sasInput = page.getByPlaceholder("Enter SAS").first();
      await expect(sasInput).toBeVisible({ timeout: 10_000 });
      await sasInput.fill(sasCode);
      await page.getByRole("button", { name: "Confirm SAS" }).first().click();
      await expect(page.getByText("Playwright-LOQ").first()).toBeVisible({ timeout: 10_000 });

      // 3. Extract workspaceId & projectId via CLI status + project selector, grant local dir via CLI
      const cliStatus = JSON.parse(await runCompanionCli(["status"], envVars)) as {
        pairedDevice: { workspaceId: string; deviceId: string };
      };
      const projId = await page.getByLabel("Active Project for Bindings").inputValue();
      const grantRes = JSON.parse(
        await runCompanionCli(
          [
            "grant",
            "--workspace",
            cliStatus.pairedDevice.workspaceId,
            "--project",
            projId,
            "--root",
            projectDir,
            "--mode",
            "windows_native",
          ],
          envVars
        )
      ) as { rootPathHash: string };

      // 4. Save Project Binding in UI
      await page.getByPlaceholder("64-character hex rootPathHash").fill(grantRes.rootPathHash);
      await page.getByPlaceholder("e.g. Nexus Workspace").fill("E2E Granted Folder");
      await page.getByRole("button", { name: "Save Project Binding" }).click();
      await expect(page.getByText("E2E Granted Folder").first()).toBeVisible({ timeout: 10_000 });

      // 5. Start real Companion CLI daemon -> verify live connection & directory inspection in UI
      daemonChild = spawn(process.execPath, [CLI_PATH, "start"], {
        cwd: REPO_ROOT,
        env: { ...process.env, ...envVars },
        stdio: "ignore",
      });

      const connectedBadge = page.getByText("Connected", { exact: true }).first();
      await page.waitForTimeout(2_000);
      for (let i = 0; i < 6; i++) {
        await page.getByRole("button", { name: "Refresh" }).click();
        if (await connectedBadge.isVisible().catch(() => false)) {
          break;
        }
        await page.waitForTimeout(1_500);
      }
      await expect(connectedBadge).toBeVisible({ timeout: 10_000 });

      await page.getByRole("button", { name: "Verify Local Access" }).first().click();
      await expect(
        page.getByText(/Verified live against workstation grant \(1 root entries inspected/i)
      ).toBeVisible({ timeout: 10_000 });

      await page.screenshot({
        path: `test-results/companion-${testInfo.project.name}.png`,
        fullPage: true,
      });

      // 6. Revoke device via confirmation modal in UI
      await page.getByRole("button", { name: "Revoke Device" }).first().click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.getByRole("button", { name: "Confirm Revoke Device" }).click();
      await expect(page.getByText("Revoked").first()).toBeVisible({ timeout: 10_000 });
    } finally {
      if (daemonChild && daemonChild.exitCode === null) {
        daemonChild.kill("SIGTERM");
      }
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    expect(consoleErrors).toEqual([]);
  });
});
