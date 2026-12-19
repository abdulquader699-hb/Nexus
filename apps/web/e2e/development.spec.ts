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
const API_BASE_URL = "http://127.0.0.1:4000";

function runCompanionCli(args: string[], envVars: Record<string, string>): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [CLI_PATH, ...args],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, ...envVars },
        timeout: 30_000,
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

test.describe("NEXUS Phase 3 Stage 3.2 — Development Studio E2E", () => {
  test("browses, edits, patches, runs a command and drives an interactive terminal on the paired workstation", async ({
    page,
  }, testInfo) => {
    test.setTimeout(240_000);

    let healthRes = await page.request.get("/api/v1/health");
    const remaining = Number(healthRes.headers()["x-ratelimit-remaining"] ?? "120");
    if (healthRes.status() === 429 || remaining < 65) {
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
    const email = `e2e_dev_${suffix}@example.test`;
    const password = "Stage32!StrongPassword";

    // 1. Register the developer and create a project
    await page.goto("/register", { waitUntil: "networkidle" });
    await page.getByLabel("Full name").fill("Development Tester");
    await page.getByLabel("Email").fill(email);
    await page.getByLabel(/Password/i).fill(password);
    await page.getByRole("button", { name: /Create account/i }).click();
    await page.waitForURL("**/app");

    const projTitle = `Stage32Proj_${suffix}`;
    await page.getByLabel("Project name").fill(projTitle);
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByRole("button", { name: projTitle, exact: true })).toBeVisible({
      timeout: 10_000,
    });

    const projBTitle = `Stage32ProjB_${suffix}`;
    await page.getByLabel("Project name").fill(projBTitle);
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByRole("button", { name: projBTitle, exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await page.getByRole("button", { name: projTitle, exact: true }).click();

    // Create a second workspace to test workspace switching resets cleanly as well.
    const secondWsRes = await page.request.post("/api/v1/workspaces", {
      headers: { "X-NEXUS-CSRF": "1" },
      data: { name: `SecondaryWS_${suffix}` },
    });
    expect(secondWsRes.status()).toBe(201);
    const secondWsId = ((await secondWsRes.json()) as { workspace: { id: string } }).workspace.id;
    const secondWsProjRes = await page.request.post(`/api/v1/workspaces/${secondWsId}/projects`, {
      headers: { "X-NEXUS-CSRF": "1" },
      data: { name: `SecondaryProj_${suffix}` },
    });
    expect(secondWsProjRes.status()).toBe(201);

    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-e2e-dev-"));
    const companionHome = path.join(tempRoot, "nexus-companion");
    const projectDir = path.join(tempRoot, "project-dir");
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, "README.md"), "# E2E Project\n\nalpha\n", "utf8");
    // A sensitive file that must never be surfaced in the explorer.
    await fs.writeFile(path.join(projectDir, ".env"), "SECRET=must-not-leak\n", "utf8");

    const envVars = { NEXUS_COMPANION_HOME: companionHome };
    let daemonChild: ChildProcess | null = null;

    try {
      // 2. Pair the real Companion CLI identity through the Companion console
      await page.goto("/app/companion", { waitUntil: "networkidle" });
      await expect(page.getByRole("heading", { name: "Local Workstation Companion" })).toBeVisible();

      await page.getByPlaceholder("e.g. Lenovo-LOQ-Win11").fill("Playwright-DEV");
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

      await runCompanionCli(
        [
          "pair",
          "--api",
          API_BASE_URL,
          "--code",
          pairingCode,
          "--name",
          "Playwright-DEV",
          "--confirm-sas",
          sasCode,
        ],
        envVars
      );

      await page.getByRole("button", { name: "Refresh" }).click();
      const sasInput = page.getByPlaceholder("Enter SAS").first();
      await expect(sasInput).toBeVisible({ timeout: 10_000 });
      await sasInput.fill(sasCode);
      await page.getByRole("button", { name: "Confirm SAS" }).first().click();
      await expect(page.getByText("Playwright-DEV").first()).toBeVisible({ timeout: 10_000 });

      // 3. Grant the local folder on the workstation (Boundary 3) and record the API binding (Boundary 1)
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

      await page.getByPlaceholder("64-character hex rootPathHash").fill(grantRes.rootPathHash);
      await page.getByPlaceholder("e.g. Nexus Workspace").fill("E2E Development Root");
      await page.getByRole("button", { name: "Save Project Binding" }).click();
      await expect(page.getByText("E2E Development Root").first()).toBeVisible({ timeout: 10_000 });

      // 4. Start the real Companion daemon
      daemonChild = spawn(process.execPath, [CLI_PATH, "start"], {
        cwd: REPO_ROOT,
        env: { ...process.env, ...envVars },
        stdio: "ignore",
      });

      await page.goto("/app/development", { waitUntil: "networkidle" });
      await expect(page.getByRole("heading", { name: "Development Studio" })).toBeVisible();

      // The workstation binding must reach the "connected" state before the plane is usable.
      const connectedBadge = page.getByText("Connected", { exact: true }).first();
      await expect(connectedBadge).toBeVisible({ timeout: 30_000 });

      // 5. File explorer lists the granted folder and hides immutable sensitive files
      const tree = page.getByTestId("development-tree");
      await expect(tree).toBeVisible({ timeout: 20_000 });
      await expect(tree.getByRole("button", { name: "Open file README.md" })).toBeVisible({
        timeout: 20_000,
      });
      await expect(tree.getByRole("button", { name: "Open file .env" })).toHaveCount(0);

      // 6. Open the file, inspect metadata, edit it and save it through the API + Companion
      await tree.getByRole("button", { name: "Open file README.md" }).click();
      await expect(page.getByTestId("development-file-meta")).toBeVisible({ timeout: 15_000 });
      const editor = page.getByLabel("File contents");
      await expect(editor).toBeVisible({ timeout: 15_000 });
      await expect(editor).toHaveValue(/alpha/);
      await editor.fill("# E2E Project\n\nomega\n");
      await page.getByRole("button", { name: "Save" }).click();
      await expect(page.getByText(/Saved README\.md/i)).toBeVisible({ timeout: 15_000 });
      expect(await fs.readFile(path.join(projectDir, "README.md"), "utf8")).toContain("omega");

      // 7. Apply a deterministic exact-match patch
      await page.getByLabel("Patch find text").fill("omega");
      await page.getByLabel("Patch replacement text").fill("patched");
      await page.getByRole("button", { name: "Apply Patch" }).click();
      await expect(page.getByText(/Applied 1 patch hunk/i)).toBeVisible({ timeout: 15_000 });
      expect(await fs.readFile(path.join(projectDir, "README.md"), "utf8")).toContain("patched");

      // 8. Run an allowlisted structured command (argv only, shell disabled)
      await page.getByLabel("Executable").selectOption("git");
      await page.getByLabel("Arguments (one per line)").fill("rev-parse\n--is-inside-work-tree");
      await page.getByRole("button", { name: "Run" }).click();
      const execOutput = page.getByTestId("development-exec-output");
      await expect(execOutput).toBeVisible({ timeout: 30_000 });
      await expect(execOutput).toContainText("status=");

      // 9. Drive the interactive @xterm/xterm terminal over the ticket-protected browser WebSocket
      const startBtn = page.getByRole("button", { name: "Start Terminal" });
      await startBtn.click();
      await expect(page.getByText("connected", { exact: true })).toBeVisible({ timeout: 30_000 });

      const terminalOutput = page.getByTestId("development-terminal-output");
      await expect(terminalOutput).toBeVisible({ timeout: 10_000 });
      await terminalOutput.click();
      await page.keyboard.type("Write-Output S32_E2E_MARKER");
      await page.keyboard.press("Enter");
      await expect(terminalOutput).toContainText("S32_E2E_MARKER", { timeout: 30_000 });

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      expect(overflow).toBe(false);

      await page.screenshot({
        path: `test-results/development-${testInfo.project.name}.png`,
        fullPage: true,
      });

      // 10. P1-3: Switching projects closes the open terminal, clears file/terminal/exec state,
      // and loads only the newly selected project's unbound state (zero leaked state/wrong DELETEs).
      const activeProjectSwitcher = page.getByLabel("Active Project").last();
      const projBOption = await activeProjectSwitcher
        .locator("option", { hasText: projBTitle })
        .getAttribute("value");
      expect(projBOption).toBeTruthy();
      await activeProjectSwitcher.selectOption(projBOption!);

      await expect(page.getByLabel("File contents")).toHaveCount(0);
      await expect(page.getByTestId("development-file-meta")).toHaveCount(0);
      await expect(page.getByTestId("development-exec-output")).toHaveCount(0);
      await expect(
        page.getByText("No active project-local Companion binding for this project.")
      ).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole("button", { name: "Start Terminal" })).toBeVisible({
        timeout: 15_000,
      });

      // Switch back to Project A cleanly and verify workspace switcher also resets cleanly
      const projAOption = await activeProjectSwitcher
        .locator("option", { hasText: projTitle })
        .getAttribute("value");
      expect(projAOption).toBeTruthy();
      await activeProjectSwitcher.selectOption(projAOption!);
      await expect(page.getByText("Connected", { exact: true }).first()).toBeVisible({
        timeout: 20_000,
      });

      await page.reload({ waitUntil: "networkidle" });
      await page.locator("#ws-switcher").selectOption(secondWsId);
      await expect(
        page.getByText("No active project-local Companion binding for this project.")
      ).toBeVisible({ timeout: 15_000 });
    } finally {
      if (daemonChild && daemonChild.exitCode === null) {
        daemonChild.kill("SIGTERM");
      }
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    expect(consoleErrors).toEqual([]);
  });
});
