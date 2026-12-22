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
    if (healthRes.status() === 429 || remaining < 105) {
      const resetSec = Number(healthRes.headers()["x-ratelimit-reset"] ?? "40");
      await page.waitForTimeout(Math.max(5, Math.min(62, resetSec + 2)) * 1000);
      healthRes = await page.request.get("/api/v1/health");
    }
    if (healthRes.status() !== 200) {
      test.skip(true, "API/DB offline");
      return;
    }

    const consoleErrors: string[] = [];
    let expectingConflict409 = false;
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (expectingConflict409 && text.includes("409 (Conflict)")) {
          return;
        }
        consoleErrors.push(text);
      }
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
    await fs.writeFile(path.join(projectDir, "second.ts"), "export const tabB = 1;\n", "utf8");
    // A sensitive file that must never be surfaced in the explorer or Git diffs.
    await fs.writeFile(path.join(projectDir, ".env"), "SECRET=must-not-leak\n", "utf8");

    // Initialize real Git repository for E2E Git & Checkpoint flows
    await new Promise<void>((resolveGit, rejectGit) => {
      execFile("git", ["init", "-b", "main"], { cwd: projectDir }, (err) =>
        err ? rejectGit(err) : resolveGit()
      );
    });
    await new Promise<void>((resolveGit, rejectGit) => {
      execFile("git", ["config", "user.name", "E2E Dev"], { cwd: projectDir }, (err) =>
        err ? rejectGit(err) : resolveGit()
      );
    });
    await new Promise<void>((resolveGit, rejectGit) => {
      execFile("git", ["config", "user.email", "e2e@localhost"], { cwd: projectDir }, (err) =>
        err ? rejectGit(err) : resolveGit()
      );
    });
    await new Promise<void>((resolveGit, rejectGit) => {
      execFile("git", ["add", "README.md", "second.ts"], { cwd: projectDir }, (err) =>
        err ? rejectGit(err) : resolveGit()
      );
    });
    await new Promise<void>((resolveGit, rejectGit) => {
      execFile("git", ["commit", "-m", "initial commit"], { cwd: projectDir }, (err) =>
        err ? rejectGit(err) : resolveGit()
      );
    });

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

      // Track external CDN requests to guarantee Monaco workers/assets load locally only
      const externalCdnRequests: string[] = [];
      page.on("request", (req) => {
        const u = req.url();
        if (u.includes("cdn.jsdelivr.net") || u.includes("unpkg.com") || u.includes("cdnjs.cloudflare.com")) {
          externalCdnRequests.push(u);
        }
      });

      // 6. Open files in multi-tab Monaco Editor, verify metadata & zero external CDN requests
      await tree.getByRole("button", { name: "Open file README.md" }).click();
      await expect(page.getByTestId("development-file-meta")).toBeVisible({ timeout: 30_000 });
      const monacoRoot = page.getByTestId("monaco-code-editor");
      await expect(monacoRoot).toBeVisible({ timeout: 30_000 });
      await expect(monacoRoot.locator(".view-lines")).toContainText("alpha", { timeout: 20_000 });
      expect(externalCdnRequests).toEqual([]);

      // Edit in Monaco, save via Ctrl+S
      await monacoRoot.locator(".view-lines").click();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.type("# E2E Project\n\nomega\n");
      await page.keyboard.press("ControlOrMeta+S");
      await expect(page.getByText(/Saved README\.md/i)).toBeVisible({ timeout: 15_000 });
      expect(await fs.readFile(path.join(projectDir, "README.md"), "utf8")).toContain("omega");

      // Multi-tab switch to second.ts and back
      await tree.getByRole("button", { name: "Open file second.ts" }).click();
      await expect(page.getByRole("tab", { name: /second\.ts/ })).toBeVisible({ timeout: 30_000 });
      await page.getByRole("tab", { name: /README\.md/ }).click();
      await expect(monacoRoot.locator(".view-lines")).toContainText("omega", { timeout: 15_000 });

      // 6b. Trigger 409 FILE_MODIFIED_CONFLICT & resolve via Monaco DiffEditor
      await monacoRoot.locator(".view-lines").click();
      await page.keyboard.type("local-edit\n");
      await fs.writeFile(path.join(projectDir, "README.md"), "# External Edit\n\ndisk-version\n", "utf8");
      expectingConflict409 = true;
      await page.getByRole("button", { name: "Save" }).click();
      await expect(page.getByTestId("file-conflict-resolver")).toBeVisible({ timeout: 15_000 });
      expectingConflict409 = false;
      await page.getByRole("button", { name: "Reload Disk Version" }).click();
      await expect(monacoRoot.locator(".view-lines")).toContainText("disk-version", { timeout: 15_000 });

      // F-3: Cursor callback updates active tab (README.md) metadata after switching tabs
      await monacoRoot.locator(".view-lines").click();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("End");
      await expect(page.getByTestId("development-file-meta")).not.toContainText("Ln 1, Col 1", {
        timeout: 10_000,
      });

      // F-2 & F-1: Unsaved buffer blocks silent disk patch overwrite AND Discard & Close disposes model cleanly
      await page.keyboard.type("unsaved-scratch");
      await page.getByLabel("Patch find text").fill("disk-version");
      await page.getByLabel("Patch replacement text").fill("patched");
      await page.getByRole("button", { name: "Apply Patch" }).click();
      await expect(
        page.getByText(/Save or discard unsaved editor changes/i)
      ).toBeVisible({ timeout: 10_000 });

      await page.getByLabel("Close tab README.md").click();
      await page.getByRole("button", { name: "Discard & Close" }).click();
      await tree.getByRole("button", { name: "Open file README.md" }).click();
      await expect(monacoRoot.locator(".view-lines")).toContainText("disk-version", { timeout: 15_000 });
      await expect(monacoRoot.locator(".view-lines")).not.toContainText("unsaved-scratch");

      // 7. Apply a deterministic exact-match patch on clean buffer
      await page.getByLabel("Patch find text").fill("disk-version");
      await page.getByLabel("Patch replacement text").fill("patched");
      await page.getByRole("button", { name: "Apply Patch" }).click();
      await expect(page.getByText(/Applied 1 patch hunk/i)).toBeVisible({ timeout: 15_000 });
      expect(await fs.readFile(path.join(projectDir, "README.md"), "utf8")).toContain("patched");

      // 7b. Git status, commit, checkpoint creation & T2-approved checkpoint restore
      await page.getByRole("button", { name: "Git & Checkpoints" }).click();
      await expect(page.getByTestId("development-git-panel")).toBeVisible({ timeout: 15_000 });
      await page.getByLabel("Stage README.md").click();
      await page.getByLabel("Commit message").fill("e2e: update README");
      await page.getByRole("button", { name: /Commit Staged \(1\)/i }).click();
      await expect(page.getByText(/Committed /i)).toBeVisible({ timeout: 15_000 });

      // Create checkpoint including untracked file
      await fs.writeFile(path.join(projectDir, "ckpt-note.txt"), "before-restore-note\n", "utf8");
      await page.getByRole("button", { name: "Sync" }).click();
      await page.getByLabel("Checkpoint label").fill("E2E Checkpoint");
      await page.getByTestId("development-git-panel").getByRole("button", { name: "Save" }).click();
      await expect(page.getByText(/Saved checkpoint/i)).toBeVisible({ timeout: 15_000 });

      // Mutate and restore checkpoint through T2 Approval UI
      await fs.writeFile(path.join(projectDir, "README.md"), "# Mutated After Ckpt\n", "utf8");
      await page.getByTestId("git-checkpoints-list").getByRole("button", { name: "Restore" }).first().click();
      await expect(page.getByTestId("development-approvals-list")).toBeVisible({ timeout: 15_000 });
      await page.getByRole("button", { name: "Approve & Run" }).first().click();
      await expect(page.getByText(/Checkpoint restored cleanly/i)).toBeVisible({ timeout: 20_000 });
      expect(await fs.readFile(path.join(projectDir, "README.md"), "utf8")).toContain("patched");
      expect(await fs.readFile(path.join(projectDir, "ckpt-note.txt"), "utf8")).toContain("before-restore-note");

      // 8. Switch to Run Command dock tab & run allowlisted structured command
      await page.getByRole("button", { name: "Run Command" }).click();
      await page.getByLabel("Executable").selectOption("git");
      await page.getByLabel("Arguments (one per line)").fill("rev-parse\n--is-inside-work-tree");
      await page.getByRole("button", { name: "Run", exact: true }).click();
      const execOutput = page.getByTestId("development-exec-output");
      await expect(execOutput).toBeVisible({ timeout: 30_000 });
      await expect(execOutput).toContainText("status=");

      // 9. Switch to Terminal dock tab & drive interactive @xterm/xterm over WS
      await page.getByRole("button", { name: "Terminal", exact: true }).click();
      const startBtn = page.getByRole("button", { name: "Start Terminal" });
      await startBtn.click();
      await expect(page.getByText("connected", { exact: true })).toBeVisible({ timeout: 30_000 });

      const terminalOutput = page.getByLabel("Interactive terminal");
      await expect(terminalOutput).toBeVisible({ timeout: 10_000 });
      await terminalOutput.click();
      await page.keyboard.type("Write-Output S32_E2E_MARKER");
      await page.keyboard.press("Enter");
      await expect(terminalOutput).toContainText("S32_E2E_MARKER", { timeout: 30_000 });

      // P2 #11: Switching bottom dock tabs preserves active PTY xterm scrollback
      await page.getByRole("button", { name: /Approvals/i }).click();
      await page.getByRole("button", { name: "Terminal", exact: true }).click();
      await expect(terminalOutput).toContainText("S32_E2E_MARKER", { timeout: 10_000 });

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

      await expect(page.getByTestId("monaco-code-editor")).toHaveCount(0);
      await expect(page.getByTestId("development-file-meta")).toHaveCount(0);
      await expect(page.getByTestId("development-exec-output")).toHaveCount(0);
      await expect(
        page.getByText("No active project-local Companion binding for this project.")
      ).toBeVisible({ timeout: 15_000 });
      await page.getByRole("button", { name: "Terminal", exact: true }).click();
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
