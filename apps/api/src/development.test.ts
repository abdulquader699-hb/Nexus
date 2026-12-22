import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { Pool } from "pg";
import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  auditEvents,
  createDbClient,
  createDbPool,
  gitCheckpoints,
  humanApprovalRequests,
  runMigrations,
  terminalSessions,
  withWorkspaceScope,
  type NexusDatabase,
} from "@nexus/db";
import { DevelopmentWsTicketCapacityError, DevelopmentWsTicketStore } from "./development-ws-tickets.js";
import {
  CompanionDaemon,
  DpapiProtectedStore,
  LocalStateManager,
  hashCanonicalRootPath,
  realpathNativeSync,
} from "@nexus/companion";
import { buildApp } from "./app.js";
import { loadRootEnvFile, parseApiEnv } from "./env.js";

function formatCookieHeader(setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return "";
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  return list
    .map((entry) => entry.split(";")[0]?.trim() ?? "")
    .filter(Boolean)
    .join("; ");
}

function wrapCsrfInject(targetApp: FastifyInstance): void {
  const originalInject = targetApp.inject.bind(targetApp);
  targetApp.inject = ((opts: InjectOptions | string) => {
    if (typeof opts === "string") return originalInject(opts);
    const method = (opts.method ?? "GET").toUpperCase();
    const isMutation = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    return originalInject({
      ...opts,
      headers: {
        ...(isMutation ? { "X-NEXUS-CSRF": "1" } : {}),
        ...(opts.headers ?? {}),
      },
    });
  }) as FastifyInstance["inject"];
}

describe("Stage 3.2 Increment 1 — Development Studio vertical slice (PG 17)", () => {
  let pool: Pool;
  let db: NexusDatabase;
  let app: FastifyInstance;
  let baseUrl: string;
  let storageDir: string;
  let tempProjectDir: string;
  const companionHomes: string[] = [];

  let daemon: CompanionDaemon;
  let localState: LocalStateManager;

  beforeAll(async () => {
    loadRootEnvFile();
    const dbUrl =
      process.env.DATABASE_URL ?? "postgresql://nexus:nexus_dev_change_me@127.0.0.1:5432/nexus";
    await runMigrations(dbUrl);

    pool = createDbPool(dbUrl, { role: "nexus_app", max: 4 });
    db = createDbClient(pool);

    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s32-att-"));
    tempProjectDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s32-proj-"));
    await fs.writeFile(path.join(tempProjectDir, "README.md"), "# Granted Project\n", "utf8");
    await fs.writeFile(path.join(tempProjectDir, ".env"), "SECRET=hidden\n", "utf8");

    const env = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: dbUrl,
      API_PORT: "4098",
      LOG_LEVEL: "silent",
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "test-secret-stage32-at-least-32-chars",
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGIN: "http://localhost:3000",
      NEXUS_STORAGE_DIR: storageDir,
      NEXUS_MASTER_KEY: randomBytes(32).toString("base64"),
      AUTH_ACCOUNT_RATE_LIMIT_MAX: "50",
    });

    app = await buildApp({ env, db, pool });
    wrapCsrfInject(app);
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await daemon?.shutdown().catch(() => undefined);
    await app?.close();
    await pool?.end();
    await fs.rm(storageDir, { recursive: true, force: true }).catch(() => undefined);
    for (const home of companionHomes) {
      await fs.rm(home, { recursive: true, force: true }).catch(() => undefined);
    }
    await fs.rm(tempProjectDir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function registerUser(label: string) {
    const email = `s32_${label}_${randomUUID().slice(0, 8)}@example.test`;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: `S32 ${label}`, email, password: "S32!StrongPassword9" },
    });
    expect(res.statusCode).toBe(200);
    const cookie = formatCookieHeader(res.headers["set-cookie"]);
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const json = me.json();
    return {
      cookie,
      email,
      userId: json.user.id as string,
      workspaceId: json.workspaces[0].id as string,
    };
  }

  /**
   * Pairs a real Companion daemon, grants the local project folder, and registers the API binding.
   * Each station gets its own protected store directory so encryption keys never cross sessions.
   */
  async function setupPairedStation(owner: { cookie: string; workspaceId: string }, projectId: string) {
    const initPair = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/companion/pairings`,
      headers: { cookie: owner.cookie },
      payload: { deviceNameHint: "S32-Workstation" },
    });
    expect(initPair.statusCode).toBe(201);
    const pairingId = initPair.json().pairing.id as string;
    const pairingCode = initPair.json().pairingCode as string;
    const sasCode = initPair.json().pairing.sasCode as string;

    const stationHome = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s32-station-"));
    companionHomes.push(stationHome);
    const store = new DpapiProtectedStore({
      baseDir: stationHome,
      testEncryptionKey: randomBytes(32),
      skipWindowsAcl: true,
    });
    localState = new LocalStateManager(store);
    daemon = new CompanionDaemon({ stateManager: localState });

    const exchanged = await daemon.exchangePairing({
      apiBaseUrl: baseUrl,
      pairingCode,
      confirmLocalSas: (sas) => sas === sasCode,
    });

    const confirmed = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/companion/pairings/${pairingId}/confirm`,
      headers: { cookie: owner.cookie },
      payload: { sasCode, deviceId: exchanged.identity.deviceId },
    });
    expect(confirmed.statusCode).toBe(200);
    const deviceId = confirmed.json().device.id as string;

    // Boundary 3: local OS-confirmed grant on the workstation
    await localState.grantLocalProject({
      workspaceId: owner.workspaceId,
      projectId,
      executionMode: "windows_native",
      localRootPath: tempProjectDir,
    });

    // Boundary 1: API-side project-local binding
    const rootHash = hashCanonicalRootPath(realpathNativeSync(tempProjectDir), "windows_native");
    const putBinding = await app.inject({
      method: "PUT",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/local-bindings`,
      headers: { cookie: owner.cookie },
      payload: {
        deviceId,
        executionMode: "windows_native",
        rootPathHash: rootHash,
        displayRootLabel: "S32 Temp Project",
      },
    });
    expect(putBinding.statusCode).toBe(200);

    await daemon.connect(baseUrl);
    await daemon.waitUntilConnected(10_000);

    return { deviceId };
  }

  it("serves the development status snapshot without exposing the host root path", async () => {
    const owner = await registerUser("status");
    const projRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects`,
      headers: { cookie: owner.cookie },
      payload: { name: "Status Project" },
    });
    expect(projRes.statusCode).toBe(201);
    const projectId = projRes.json().project.id as string;

    // No binding yet -> 404 with an explicit code
    const noBinding = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/status`,
      headers: { cookie: owner.cookie },
    });
    expect(noBinding.statusCode).toBe(404);
    expect(noBinding.json().error.code).toBe("NO_ACTIVE_PROJECT_BINDING");

    const { deviceId } = await setupPairedStation(owner, projectId);

    const status = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/status`,
      headers: { cookie: owner.cookie },
    });
    expect(status.statusCode).toBe(200);
    const body = status.json();
    expect(body.isConnected).toBe(true);
    expect(body.deviceId).toBe(deviceId);
    expect(body.executionMode).toBe("windows_native");
    expect(body.displayRootLabel).toBe("S32 Temp Project");
    expect(body.canRead).toBe(true);
    expect(body.canWrite).toBe(true);
    expect(body.canExecute).toBe(true);
    expect(body.canOpenTerminal).toBe(true);
    // The absolute host root must never cross the API boundary.
    expect(JSON.stringify(body)).not.toContain(tempProjectDir);
    expect(body.rootPath).toBeUndefined();

    // Unauthenticated access is rejected
    const anon = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/status`,
    });
    expect(anon.statusCode).toBe(401);
  }, 60_000);

  it("lists and reads project files, hiding immutable sensitive files", async () => {
    const owner = await registerUser("tree");
    const projRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects`,
      headers: { cookie: owner.cookie },
      payload: { name: "Tree Project" },
    });
    const projectId = projRes.json().project.id as string;
    await setupPairedStation(owner, projectId);

    const tree = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/tree?path=${encodeURIComponent(".")}`,
      headers: { cookie: owner.cookie },
    });
    expect(tree.statusCode).toBe(200);
    const names = tree.json().entries.map((e: { name: string }) => e.name);
    expect(names).toContain("README.md");
    // `.env` is immutably denylisted and must never be surfaced.
    expect(names).not.toContain(".env");

    const read = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file?path=${encodeURIComponent("README.md")}`,
      headers: { cookie: owner.cookie },
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().content).toContain("# Granted Project");
    expect(read.json().sha256).toMatch(/^[0-9a-f]{64}$/);

    const statRes = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file/stat?path=${encodeURIComponent("README.md")}`,
      headers: { cookie: owner.cookie },
    });
    expect(statRes.statusCode).toBe(200);
    expect(statRes.json().kind).toBe("file");
    expect(statRes.json().byteSize).toBe(read.json().byteSize);
    expect(statRes.json().modifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const statEnv = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file/stat?path=${encodeURIComponent(".env")}`,
      headers: { cookie: owner.cookie },
    });
    expect(statEnv.statusCode).toBe(403);
    expect(statEnv.json().error.code).toBe("IMMUTABLE_SENSITIVE_FILE");

    // Reading the immutable denylisted file fails closed at the API policy boundary.
    const readEnv = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file?path=${encodeURIComponent(".env")}`,
      headers: { cookie: owner.cookie },
    });
    expect(readEnv.statusCode).toBe(403);
    expect(readEnv.json().error.code).toBe("IMMUTABLE_SENSITIVE_FILE");

    // Traversal attempts are rejected before any host IO.
    const traversal = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file?path=${encodeURIComponent("../secrets.txt")}`,
      headers: { cookie: owner.cookie },
    });
    expect(traversal.statusCode).toBe(403);
    expect(traversal.json().error.code).toBe("PATH_TRAVERSAL_BLOCKED");
  }, 60_000);

  it("writes, patches and audits project files with optimistic concurrency", async () => {
    const owner = await registerUser("write");
    const projRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects`,
      headers: { cookie: owner.cookie },
      payload: { name: "Write Project" },
    });
    const projectId = projRes.json().project.id as string;
    await setupPairedStation(owner, projectId);

    // 1. Create a new file on the workstation
    const created = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file`,
      headers: { cookie: owner.cookie },
      payload: { relativePath: "notes.md", content: "# Notes\n\nalpha\n" },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().created).toBe(true);
    const createdSha = created.json().sha256 as string;
    expect(createdSha).toMatch(/^[0-9a-f]{64}$/);
    const onDisk = await fs.readFile(path.join(tempProjectDir, "notes.md"), "utf8");
    expect(onDisk).toContain("alpha");

    // 2. A stale expectedSha256 fails closed
    const stale = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file`,
      headers: { cookie: owner.cookie },
      payload: {
        relativePath: "notes.md",
        content: "stale\n",
        expectedSha256: "0".repeat(64),
      },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("FILE_MODIFIED_CONFLICT");

    // 3. Writes to the immutable denylist are refused
    const envWrite = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file`,
      headers: { cookie: owner.cookie },
      payload: { relativePath: ".env", content: "TOKEN=leak\n" },
    });
    expect(envWrite.statusCode).toBe(403);
    expect(envWrite.json().error.code).toBe("IMMUTABLE_SENSITIVE_FILE");

    // 4. Deterministic exact-match patch
    const patched = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file/patch`,
      headers: { cookie: owner.cookie },
      payload: {
        relativePath: "notes.md",
        hunks: [{ find: "alpha", replace: "omega" }],
        expectedSha256: createdSha,
      },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().appliedHunks).toBe(1);
    expect(await fs.readFile(path.join(tempProjectDir, "notes.md"), "utf8")).toContain("omega");

    // 5. Ambiguous patch context fails closed without writing
    await fs.writeFile(path.join(tempProjectDir, "dup.md"), "x = 1;\nx = 1;\n", "utf8");
    const ambiguous = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file/patch`,
      headers: { cookie: owner.cookie },
      payload: { relativePath: "dup.md", hunks: [{ find: "x = 1;", replace: "x = 2;" }] },
    });
    expect(ambiguous.statusCode).toBe(409);
    expect(ambiguous.json().error.code).toBe("PATCH_CONTEXT_MISMATCH");
    expect(await fs.readFile(path.join(tempProjectDir, "dup.md"), "utf8")).toBe("x = 1;\nx = 1;\n");

    // 6. Audit trail records the write and the patch
    const audits = await withWorkspaceScope(
      db,
      { workspaceId: owner.workspaceId, userId: owner.userId, minimumRole: "viewer" },
      async ({ tx }) =>
        tx
          .select()
          .from(auditEvents)
          .where(
            and(
              eq(auditEvents.workspaceId, owner.workspaceId),
              eq(auditEvents.action, "development.file_written")
            )
          )
    );
    expect(audits.length).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("runs allowlisted structured commands with shell disabled", async () => {
    const owner = await registerUser("exec");
    const projRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects`,
      headers: { cookie: owner.cookie },
      payload: { name: "Exec Project" },
    });
    const projectId = projRes.json().project.id as string;
    await setupPairedStation(owner, projectId);

    // Initialize a real git repository inside the granted root so the read-only
    // git subcommands below operate against a genuine work tree.
    const repoDir = path.join(tempProjectDir, "repo");
    await fs.mkdir(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir, windowsHide: true });
    await fs.writeFile(path.join(repoDir, "tracked.txt"), "tracked\n", "utf8");

    // `git status` is a read-only (T0) git subcommand under the execution policy.
    const ok = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
      headers: { cookie: owner.cookie },
      payload: {
        executable: "git",
        args: ["rev-parse", "--is-inside-work-tree"],
        workingDirRelative: "repo",
        envOverrides: {},
        constraints: {
          timeoutMs: 30_000,
          maxOutputBytes: 65_536,
          shell: false,
          envAllowlist: [],
        },
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe("completed");
    expect(ok.json().exitCode).toBe(0);

    // Command injection through an argument must not spawn a shell. The payload below
    // would create a file on disk if any shell interpreted the metacharacters; because
    // execution is argv-only (shell: false), git receives it as one literal option and
    // no side effect can occur.
    const injectionMarker = path.join(repoDir, "INJECTION_MARKER.txt");
    const injection = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
      headers: { cookie: owner.cookie },
      payload: {
        executable: "git",
        args: ["status", `--short & echo PWNED > ${injectionMarker}`],
        workingDirRelative: "repo",
        envOverrides: {},
        constraints: {
          timeoutMs: 30_000,
          maxOutputBytes: 65_536,
          shell: false,
          envAllowlist: [],
        },
      },
    });
    expect(injection.statusCode).toBe(200);
    expect(injection.json().exitCode).not.toBe(0);
    await expect(fs.access(injectionMarker)).rejects.toThrow();

    // A shell request is rejected by the request contract itself.
    const shellAttempt = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
      headers: { cookie: owner.cookie },
      payload: {
        executable: "git",
        args: ["status", "--short"],
        workingDirRelative: "repo",
        envOverrides: {},
        constraints: {
          timeoutMs: 30_000,
          maxOutputBytes: 65_536,
          shell: true,
          envAllowlist: [],
        },
      },
    });
    expect(shellAttempt.statusCode).toBe(400);

    // A blocked executable (e.g. cmd.exe) is refused by the immutable denylist.
    const blocked = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
      headers: { cookie: owner.cookie },
      payload: {
        executable: "cmd.exe",
        args: ["/c", "echo PWNED"],
        workingDirRelative: "repo",
        envOverrides: {},
        constraints: {
          timeoutMs: 30_000,
          maxOutputBytes: 65_536,
          shell: false,
          envAllowlist: [],
        },
      },
    });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("IMMUTABLE_BLOCKED_EXECUTABLE");
  }, 60_000);

  it("opens an interactive terminal, relays PTY output over the browser WebSocket, and cleans up", async () => {
    const owner = await registerUser("terminal");
    const projRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects`,
      headers: { cookie: owner.cookie },
      payload: { name: "Terminal Project" },
    });
    const projectId = projRes.json().project.id as string;
    await setupPairedStation(owner, projectId);

    // 1. Open the terminal session through the REST plane
    const termRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/terminals`,
      headers: { cookie: owner.cookie },
      payload: { shellType: "powershell", cols: 120, rows: 36 },
    });
    expect(termRes.statusCode).toBe(201);
    const sessionId = termRes.json().sessionId as string;
    expect(termRes.json().status).toBe("active");

    // A mismatched shell type for the bound execution mode is refused.
    const wrongShell = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/terminals`,
      headers: { cookie: owner.cookie },
      payload: { shellType: "wsl2_bash", cols: 120, rows: 36 },
    });
    expect(wrongShell.statusCode).toBe(409);
    expect(wrongShell.json().error.code).toBe("PTY_SHELL_MODE_MISMATCH");

    // 2. Issue a single-use, scoped WebSocket ticket and prove CSWSH cross-origin is rejected
    const badOriginTicketRes = await app.inject({
      method: "POST",
      url: "/api/v1/development/ws-ticket",
      headers: { cookie: owner.cookie },
      payload: { workspaceId: owner.workspaceId, projectId },
    });
    expect(badOriginTicketRes.statusCode).toBe(200);
    const badOriginWsUrl = `${baseUrl.replace(/^http/, "ws")}/api/v1/development/ws?ticket=${encodeURIComponent(
      badOriginTicketRes.json().ticket as string
    )}`;
    const cswshWs = new WebSocket(badOriginWsUrl, { headers: { origin: "https://evil.example.net" } });
    const cswshCloseCode = await new Promise<number>((resolveClose) => {
      cswshWs.on("close", (code) => resolveClose(code));
      cswshWs.on("error", () => resolveClose(0));
    });
    expect(cswshCloseCode).toBe(4400);

    const ticketRes = await app.inject({
      method: "POST",
      url: "/api/v1/development/ws-ticket",
      headers: { cookie: owner.cookie },
      payload: { workspaceId: owner.workspaceId, projectId },
    });
    expect(ticketRes.statusCode).toBe(200);
    const ticket = ticketRes.json().ticket as string;
    expect(ticketRes.json().wsPath).toBe("/api/v1/development/ws");

    const wsUrl = `${baseUrl.replace(/^http/, "ws")}/api/v1/development/ws?ticket=${encodeURIComponent(ticket)}`;
    const ws = new WebSocket(wsUrl, { headers: { origin: "http://localhost:3000" } });

    const events: Array<{ type: string; [k: string]: unknown }> = [];
    ws.on("message", (raw) => {
      events.push(JSON.parse(String(raw)) as { type: string });
    });

    await new Promise<void>((resolvePromise, rejectPromise) => {
      ws.on("open", () => resolvePromise());
      ws.on("error", (err) => rejectPromise(err));
      setTimeout(() => rejectPromise(new Error("WS open timeout")), 10_000);
    });

    // 3. Resize and send input, then expect the shell echo/marker in the relayed output
    ws.send(JSON.stringify({ type: "pty_resize", sessionId, cols: 90, rows: 28 }));
    ws.send(JSON.stringify({ type: "pty_input", sessionId, data: "Write-Output S32_PTY_MARKER\r" }));

    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const hasMarker = events.some(
        (e) => e.type === "pty_output" && String(e.data ?? "").includes("S32_PTY_MARKER")
      );
      if (hasMarker) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const markerSeen = events.some(
      (e) => e.type === "pty_output" && String(e.data ?? "").includes("S32_PTY_MARKER")
    );
    expect(markerSeen).toBe(true);

    // 4. The ticket is single-use: a second connection with the same ticket is rejected.
    const replay = new WebSocket(wsUrl, { headers: { origin: "http://localhost:3000" } });
    const replayCloseCode = await new Promise<number>((resolveClose) => {
      replay.on("close", (code) => resolveClose(code));
      replay.on("error", () => resolveClose(0));
    });
    expect(replayCloseCode).toBe(4401);

    // 5. Closing the browser socket terminates the host shell and the session record.
    ws.close();
    await new Promise((r) => setTimeout(r, 1_500));

    const closeRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/terminals/${sessionId}`,
      headers: { cookie: owner.cookie },
    });
    expect(closeRes.statusCode).toBe(200);
    expect(closeRes.json().closed).toBe(true);
  }, 90_000);

  it("denies cross-user and cross-project access to the development plane", async () => {
    const owner = await registerUser("iso_owner");
    const outsider = await registerUser("iso_outsider");
    const projRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects`,
      headers: { cookie: owner.cookie },
      payload: { name: "Isolation Project" },
    });
    const projectId = projRes.json().project.id as string;
    await setupPairedStation(owner, projectId);

    // Outsider has no membership in the owner's workspace.
    const outsiderStatus = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/status`,
      headers: { cookie: outsider.cookie },
    });
    expect(outsiderStatus.statusCode).toBe(403);

    // A viewer member is read-only: writes are denied by the role policy layer.
    const inv = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/invitations`,
      headers: { cookie: owner.cookie },
      payload: { email: outsider.email, role: "viewer" },
    });
    expect(inv.statusCode).toBe(201);
    await app.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: outsider.cookie },
      payload: { token: inv.json().inviteToken },
    });

    const viewerTree = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/tree?path=${encodeURIComponent(".")}`,
      headers: { cookie: outsider.cookie },
    });
    // The viewer has no project-local binding of their own, so nothing is exposed.
    expect([403, 404]).toContain(viewerTree.statusCode);

    const viewerWrite = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file`,
      headers: { cookie: outsider.cookie },
      payload: { relativePath: "intruder.md", content: "nope\n" },
    });
    expect([403, 404]).toContain(viewerWrite.statusCode);
    await expect(
      fs.access(path.join(tempProjectDir, "intruder.md"))
    ).rejects.toThrow();

    // P2-A: Even if a user already owns a device/binding and is demoted to viewer,
    // all workstation operations are denied by the role execution policy layer.
    const ownerDevices = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/companion/devices`,
      headers: { cookie: owner.cookie },
    });
    expect(ownerDevices.statusCode).toBe(200);
    // Invite a second member with their own device, then demote to viewer cleanly
    const demoteUser = await registerUser("demote_member");
    const demoteInv = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/invitations`,
      headers: { cookie: owner.cookie },
      payload: { email: demoteUser.email, role: "member" },
    });
    expect(demoteInv.statusCode).toBe(201);
    await app.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: demoteUser.cookie },
      payload: { token: demoteInv.json().inviteToken },
    });
    await setupPairedStation({ cookie: demoteUser.cookie, workspaceId: owner.workspaceId }, projectId);

    // Demote member -> viewer
    const membersRes = await app.inject({
      method: "GET",
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      headers: { cookie: owner.cookie },
    });
    const demoteMemberRow = (membersRes.json().items as Array<{ userId: string }>).find(
      (m) => m.userId === demoteUser.userId
    );
    expect(demoteMemberRow).toBeTruthy();
    const rolePatch = await app.inject({
      method: "PATCH",
      url: `/api/v1/workspaces/${owner.workspaceId}/members/${demoteUser.userId}`,
      headers: { cookie: owner.cookie },
      payload: { role: "viewer" },
    });
    expect(rolePatch.statusCode).toBe(200);

    for (const checkUrl of [
      `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/tree?path=.`,
      `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file/stat?path=README.md`,
      `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/file?path=README.md`,
    ]) {
      const res = await app.inject({
        method: "GET",
        url: checkUrl,
        headers: { cookie: demoteUser.cookie },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe("VIEWER_EXECUTION_FORBIDDEN");
    }
    const demotedTerm = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/terminals`,
      headers: { cookie: demoteUser.cookie },
      payload: { shellType: "powershell", cols: 80, rows: 24 },
    });
    expect(demotedTerm.statusCode).toBe(403);
    expect(demotedTerm.json().error.code).toBe("VIEWER_EXECUTION_FORBIDDEN");
    const demotedTicket = await app.inject({
      method: "POST",
      url: "/api/v1/development/ws-ticket",
      headers: { cookie: demoteUser.cookie },
      payload: { workspaceId: owner.workspaceId, projectId },
    });
    expect(demotedTicket.statusCode).toBe(403);
    expect(demotedTicket.json().error.code).toBe("VIEWER_EXECUTION_FORBIDDEN");
  }, 60_000);

  it("P1-2, P1-4 & P2: enforces strict WS Origin, disconnect/revocation termination across multi-sessions/devices, ticket cap & terminal limits", async () => {
    // 1. P2-B: DevelopmentWsTicketStore capacity limit & expiry sweep
    const smallStore = new DevelopmentWsTicketStore({ ttlMs: 30_000, maxTickets: 2 });
    const tCtx = {
      userId: "u1",
      workspaceId: randomUUID(),
      projectId: randomUUID(),
      deviceId: randomUUID(),
      executionMode: "windows_native" as const,
      role: "member" as const,
    };
    const t1 = smallStore.issue(tCtx);
    smallStore.issue(tCtx);
    expect(() => smallStore.issue(tCtx)).toThrow(DevelopmentWsTicketCapacityError);
    expect(smallStore.consume(t1.ticket)?.userId).toBe("u1");
    expect(smallStore.consume(t1.ticket)).toBeNull();

    // 2. Pair User A (deviceA) and User B (deviceB) independently
    const userA = await registerUser("multi_a");
    const projARes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${userA.workspaceId}/projects`,
      headers: { cookie: userA.cookie },
      payload: { name: "MultiDev A" },
    });
    const projAId = projARes.json().project.id as string;
    const { deviceId: devAId } = await setupPairedStation(userA, projAId);
    const daemonA = daemon;

    const userB = await registerUser("multi_b");
    const projBRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${userB.workspaceId}/projects`,
      headers: { cookie: userB.cookie },
      payload: { name: "MultiDev B" },
    });
    const projBId = projBRes.json().project.id as string;
    const { deviceId: devBId } = await setupPairedStation(userB, projBId);
    const daemonB = daemon;

    // 3. P1-2: Strict Origin enforcement rejects missing, empty, malformed, and "null" origins with 4400
    const ticketRes = await app.inject({
      method: "POST",
      url: "/api/v1/development/ws-ticket",
      headers: { cookie: userA.cookie },
      payload: { workspaceId: userA.workspaceId, projectId: projAId },
    });
    expect(ticketRes.statusCode).toBe(200);
    const unusedWsUrl = `${baseUrl.replace(/^http/, "ws")}/api/v1/development/ws?ticket=${encodeURIComponent(
      ticketRes.json().ticket as string
    )}`;

    for (const badHeaders of [
      {},
      { origin: "" },
      { origin: "not-a-valid-url" },
      { origin: "null" },
    ] as Array<Record<string, string>>) {
      const badWs = new WebSocket(unusedWsUrl, { headers: badHeaders });
      const code = await new Promise<number>((resolveClose) => {
        badWs.on("close", (c) => resolveClose(c));
        badWs.on("error", () => resolveClose(0));
      });
      expect(code).toBe(4400);
    }

    // 4. Open 2 PTY sessions on deviceA and 1 on deviceB, verifying terminal concurrency cap (max 4)
    const openSessionIdsA: string[] = [];
    for (let i = 0; i < 2; i++) {
      const r = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${userA.workspaceId}/projects/${projAId}/development/terminals`,
        headers: { cookie: userA.cookie },
        payload: { shellType: "powershell", cols: 80, rows: 24 },
      });
      expect(r.statusCode).toBe(201);
      openSessionIdsA.push(r.json().sessionId as string);
    }
    const rB = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${userB.workspaceId}/projects/${projBId}/development/terminals`,
      headers: { cookie: userB.cookie },
      payload: { shellType: "powershell", cols: 80, rows: 24 },
    });
    expect(rB.statusCode).toBe(201);
    const sessionBId = rB.json().sessionId as string;

    // 5. Connect browser WebSockets for deviceA and deviceB
    const browserA = new WebSocket(unusedWsUrl, { headers: { origin: "http://localhost:3000" } });
    const eventsA: Array<{ type: string; code?: string; sessionId?: string }> = [];
    browserA.on("message", (raw) => eventsA.push(JSON.parse(String(raw)) as { type: string }));
    await new Promise<void>((res, rej) => {
      browserA.on("open", () => res());
      browserA.on("error", (e) => rej(e));
    });

    const ticketBRes = await app.inject({
      method: "POST",
      url: "/api/v1/development/ws-ticket",
      headers: { cookie: userB.cookie },
      payload: { workspaceId: userB.workspaceId, projectId: projBId },
    });
    const browserB = new WebSocket(
      `${baseUrl.replace(/^http/, "ws")}/api/v1/development/ws?ticket=${encodeURIComponent(
        ticketBRes.json().ticket as string
      )}`,
      { headers: { origin: "http://localhost:3000" } }
    );
    await new Promise<void>((res, rej) => {
      browserB.on("open", () => res());
      browserB.on("error", (e) => rej(e));
    });

    // 6. P1-4: Explicit device revocation on deviceA notifies & closes browserA, kills host PTYs,
    // marks deviceA DB sessions terminated, and leaves deviceB's active PTY & browserB intact!
    const closePromiseA = new Promise<number>((resolveClose) => {
      browserA.on("close", (code) => resolveClose(code));
    });
    const revokeA = await app.inject({
      method: "DELETE",
      url: `/api/v1/workspaces/${userA.workspaceId}/companion/devices/${devAId}`,
      headers: { cookie: userA.cookie },
    });
    expect(revokeA.statusCode).toBe(200);
    const closedCodeA = await closePromiseA;
    expect(closedCodeA).toBe(4403);
    expect(eventsA.some((e) => e.type === "error" && e.code === "COMPANION_DEVICE_REVOKED")).toBe(true);
    for (const sid of openSessionIdsA) {
      expect(eventsA.some((e) => e.type === "pty_exit" && e.sessionId === sid)).toBe(true);
    }

    // DB rows for deviceA must all be marked 'terminated' (idempotently via FORCE RLS),
    // and Companion's async OS process-tree taskkill clears all active PTYs on deviceA.
    const cleanupDeadline = Date.now() + 5_000;
    while (daemonA.processManager.activePtyCount > 0 && Date.now() < cleanupDeadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const dbSessionsA = await withWorkspaceScope(
      db,
      { workspaceId: userA.workspaceId, userId: userA.userId, minimumRole: "viewer" },
      async ({ tx }) =>
        tx
          .select({ id: terminalSessions.id, status: terminalSessions.status })
          .from(terminalSessions)
          .where(eq(terminalSessions.deviceId, devAId))
    );
    expect(dbSessionsA).toHaveLength(2);
    expect(dbSessionsA.every((row) => row.status === "terminated")).toBe(true);
    expect(daemonA.processManager.activePtyCount).toBe(0);

    // Unrelated deviceB remains online & its session remains active!
    expect(browserB.readyState).toBe(WebSocket.OPEN);
    expect(daemonB.processManager.activePtyCount).toBe(1);

    // 7. P2-E: Check server-side active terminal session limit (4) on deviceB,
    // including unexpected Companion disconnect cleanup afterward.
    for (let k = 0; k < 3; k++) {
      const more = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${userB.workspaceId}/projects/${projBId}/development/terminals`,
        headers: { cookie: userB.cookie },
        payload: { shellType: "powershell", cols: 80, rows: 24 },
      });
      expect(more.statusCode).toBe(201);
    }
    const overLimit = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${userB.workspaceId}/projects/${projBId}/development/terminals`,
      headers: { cookie: userB.cookie },
      payload: { shellType: "powershell", cols: 80, rows: 24 },
    });
    expect(overLimit.statusCode).toBe(429);
    expect(overLimit.json().error.code).toBe("TERMINAL_SESSION_LIMIT_EXCEEDED");

    // 8. P1-4: Unexpected Companion disconnect on deviceB closes browserB cleanly & marks all DB rows terminated
    const closePromiseB = new Promise<number>((resolveClose) => {
      browserB.on("close", (code) => resolveClose(code));
    });
    await daemonB.shutdown();
    expect(await closePromiseB).toBe(4403);
    await new Promise((r) => setTimeout(r, 300));
    const dbSessionsB = await withWorkspaceScope(
      db,
      { workspaceId: userB.workspaceId, userId: userB.userId, minimumRole: "viewer" },
      async ({ tx }) =>
        tx
          .select({ id: terminalSessions.id, status: terminalSessions.status })
          .from(terminalSessions)
          .where(eq(terminalSessions.deviceId, devBId))
    );
    expect(dbSessionsB.find((s) => s.id === sessionBId)?.status).toBe("terminated");
    expect(dbSessionsB.every((s) => s.status === "terminated")).toBe(true);
    expect(daemonB.processManager.activePtyCount).toBe(0);
  }, 90_000);
});

describe("Stage 3.2 Increment 2 — FS Lifecycle, Git & Checkpoints, PG 17 RLS & Approvals", () => {
  let pool: Pool;
  let db: NexusDatabase;
  let app: FastifyInstance;
  let baseUrl: string;
  let storageDir: string;
  const companionHomes: string[] = [];

  beforeAll(async () => {
    loadRootEnvFile();
    const dbUrl =
      process.env.DATABASE_URL ?? "postgresql://nexus:nexus_dev_change_me@127.0.0.1:5432/nexus";
    await runMigrations(dbUrl);

    pool = createDbPool(dbUrl, { role: "nexus_app", max: 4 });
    db = createDbClient(pool);
    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s32-inc2-att-"));

    const env = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: dbUrl,
      API_PORT: "4099",
      LOG_LEVEL: "silent",
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "test-secret-stage32-at-least-32-chars",
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGIN: "http://localhost:3000",
      NEXUS_STORAGE_DIR: storageDir,
      NEXUS_MASTER_KEY: randomBytes(32).toString("base64"),
      AUTH_ACCOUNT_RATE_LIMIT_MAX: "50",
    });

    app = await buildApp({ env, db, pool });
    wrapCsrfInject(app);
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await fs.rm(storageDir, { recursive: true, force: true }).catch(() => undefined);
    for (const home of companionHomes) {
      await fs.rm(home, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function registerUser(label: string) {
    const email = `s32_inc2_${label}_${randomUUID().slice(0, 8)}@example.test`;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: `S32 ${label}`, email, password: "S32!StrongPassword9" },
    });
    expect(res.statusCode).toBe(200);
    const cookie = formatCookieHeader(res.headers["set-cookie"]);
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const json = me.json();
    return {
      cookie,
      email,
      userId: json.user.id as string,
      workspaceId: json.workspaces[0].id as string,
    };
  }

  it("enforces Stage 3.2.2 FS lifecycle, real Git & checkpoints, PG 17 RLS, and disconnect-safe T2 approval lifecycle", async () => {
    const owner = await registerUser("inc2-owner");
    const outsider = await registerUser("inc2-outsider");

    // Initialize a real Git repo in a fresh temp dir and bind it cleanly
    const gitProjRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects`,
      headers: { cookie: owner.cookie },
      payload: { name: "Increment 2 Repo Project" },
    });
    expect(gitProjRes.statusCode).toBe(201);
    const projectId = gitProjRes.json().project.id as string;

    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s32-git-api-"));
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "API Tester"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "api-tester@localhost"], { cwd: repoDir });
      await fs.writeFile(path.join(repoDir, "index.ts"), "export const stage = 1;\n", "utf8");
      await fs.writeFile(path.join(repoDir, "keep.txt"), "initial\n", "utf8");
      await fs.writeFile(path.join(repoDir, ".env"), "SECRET_KEY=topsecret\n", "utf8");
      execFileSync("git", ["add", "index.ts", "keep.txt"], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir });

      // Pair and grant repoDir specifically
      const initPair = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/companion/pairings`,
        headers: { cookie: owner.cookie },
        payload: { deviceNameHint: "Inc2-Workstation" },
      });
      const pairingId = initPair.json().pairing.id as string;
      const pairingCode = initPair.json().pairingCode as string;
      const sasCode = initPair.json().pairing.sasCode as string;

      const stationHome = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s32-inc2-station-"));
      companionHomes.push(stationHome);
      const store = new DpapiProtectedStore({
        baseDir: stationHome,
        testEncryptionKey: randomBytes(32),
        skipWindowsAcl: true,
      });
      const stLocal = new LocalStateManager(store);
      const gitDaemon = new CompanionDaemon({ stateManager: stLocal });
      const exchanged = await gitDaemon.exchangePairing({
        apiBaseUrl: baseUrl,
        pairingCode,
        confirmLocalSas: (sas) => sas === sasCode,
      });
      await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/companion/pairings/${pairingId}/confirm`,
        headers: { cookie: owner.cookie },
        payload: { sasCode, deviceId: exchanged.identity.deviceId },
      });
      const deviceId = exchanged.identity.deviceId;
      await stLocal.grantLocalProject({
        workspaceId: owner.workspaceId,
        projectId,
        executionMode: "windows_native",
        localRootPath: repoDir,
      });
      await app.inject({
        method: "PUT",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/local-bindings`,
        headers: { cookie: owner.cookie },
        payload: {
          deviceId,
          executionMode: "windows_native",
          rootPathHash: hashCanonicalRootPath(realpathNativeSync(repoDir), "windows_native"),
          displayRootLabel: "Inc2 Git Root",
        },
      });
      await gitDaemon.connect(baseUrl);
      await gitDaemon.waitUntilConnected(10_000);

      try {
        // 1. FS lifecycle: create, search, rename
        const createRes = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/paths`,
          headers: { cookie: owner.cookie },
          payload: {
            kind: "file",
            relativePath: "src/hello.ts",
            content: "export const marker = 'INC2_API_TOKEN';\n",
          },
        });
        expect(createRes.statusCode).toBe(200);

        const searchRes = await app.inject({
          method: "GET",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/search?query=INC2_API_TOKEN`,
          headers: { cookie: owner.cookie },
        });
        expect(searchRes.statusCode).toBe(200);
        expect(searchRes.json().matches.map((m: { relativePath: string }) => m.relativePath)).toEqual([
          "src/hello.ts",
        ]);

        const renameRes = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/paths/rename`,
          headers: { cookie: owner.cookie },
          payload: { fromRelativePath: "src/hello.ts", toRelativePath: "src/world.ts" },
        });
        expect(renameRes.statusCode).toBe(200);

        // 2. Git status, sensitive filtering, stage, commit & checkpoint
        const statusRes = await app.inject({
          method: "GET",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/git/status`,
          headers: { cookie: owner.cookie },
        });
        expect(statusRes.statusCode).toBe(200);
        expect(statusRes.json().skippedSensitiveCount).toBe(1);

        const envDiffRes = await app.inject({
          method: "GET",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/git/diff?path=.env`,
          headers: { cookie: owner.cookie },
        });
        expect(envDiffRes.statusCode).toBe(403);

        const stageRes = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/git/stage`,
          headers: { cookie: owner.cookie },
          payload: { paths: ["src/world.ts"] },
        });
        expect(stageRes.statusCode).toBe(200);

        // Also leave unstaged + untracked changes before creating checkpoint
        await fs.writeFile(path.join(repoDir, "index.ts"), "export const stage = 2;\n", "utf8");
        await fs.writeFile(path.join(repoDir, "untracked.md"), "checkpoint-untracked\n", "utf8");

        const ckptRes = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/git/checkpoints`,
          headers: { cookie: owner.cookie },
          payload: { label: "Before risky edit" },
        });
        expect(ckptRes.statusCode).toBe(200);
        const ckptId = ckptRes.json().checkpoint.id as string;
        expect(ckptRes.json().checkpoint.hasStagedChanges).toBe(true);
        expect(ckptRes.json().checkpoint.hasUnstagedChanges).toBe(true);
        expect(ckptRes.json().checkpoint.untrackedFileCount).toBe(1);

        // Corrupt state & remove untracked file
        await fs.unlink(path.join(repoDir, "untracked.md"));
        await fs.writeFile(path.join(repoDir, "index.ts"), "export const stage = 99;\n", "utf8");

        // 3. T2 Checkpoint Restore approval gate + pre_restore_auto safety snapshot + anti-replay
        const restorePending = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/git/checkpoints/${ckptId}/restore`,
          headers: { cookie: owner.cookie },
          payload: { createSafetyCheckpoint: true },
        });
        expect(restorePending.statusCode).toBe(202);
        const restoreApprovalId = restorePending.json().approval.id as string;

        // Mismatch check: try reusing restoreApprovalId for fs_delete -> 403!
        const wrongTargetRes = await app.inject({
          method: "DELETE",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/paths`,
          headers: { cookie: owner.cookie },
          payload: { relativePath: "keep.txt", approvalId: restoreApprovalId },
        });
        expect(wrongTargetRes.statusCode).toBe(403);

        // Approve and restore
        const approveRestore = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${restoreApprovalId}/decision`,
          headers: { cookie: owner.cookie },
          payload: { decision: "approve" },
        });
        expect(approveRestore.statusCode).toBe(200);

        const restoreExec = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/git/checkpoints/${ckptId}/restore`,
          headers: { cookie: owner.cookie },
          payload: { createSafetyCheckpoint: true, approvalId: restoreApprovalId },
        });
        expect(restoreExec.statusCode).toBe(200);
        expect(restoreExec.json().restored).toBe(true);
        expect(restoreExec.json().safetyCheckpoint?.checkpointKind).toBe("pre_restore_auto");
        expect(await fs.readFile(path.join(repoDir, "index.ts"), "utf8")).toContain("stage = 2");
        expect(await fs.readFile(path.join(repoDir, "untracked.md"), "utf8")).toContain(
          "checkpoint-untracked"
        );

        // Replay of consumed approval fails closed with 409 HUMAN_APPROVAL_ALREADY_CONSUMED
        const replayRes = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/git/checkpoints/${ckptId}/restore`,
          headers: { cookie: owner.cookie },
          payload: { createSafetyCheckpoint: true, approvalId: restoreApprovalId },
        });
        expect(replayRes.statusCode).toBe(409);
        expect(replayRes.json().error.code).toBe("HUMAN_APPROVAL_ALREADY_CONSUMED");

        // 4. Transient pre-dispatch offline recovery + concurrent double-claim race protection
        const delPending = await app.inject({
          method: "DELETE",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/paths`,
          headers: { cookie: owner.cookie },
          payload: { relativePath: "src/world.ts", recursive: false },
        });
        expect(delPending.statusCode).toBe(202);
        const delApprovalId = delPending.json().approval.id as string;

        await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${delApprovalId}/decision`,
          headers: { cookie: owner.cookie },
          payload: { decision: "approve" },
        });

        // Disconnect Companion -> execute returns 503 COMPANION_OFFLINE AND approval remains 'approved'!
        await gitDaemon.shutdown();
        const offlineExec = await app.inject({
          method: "DELETE",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/paths`,
          headers: { cookie: owner.cookie },
          payload: { relativePath: "src/world.ts", recursive: false, approvalId: delApprovalId },
        });
        expect(offlineExec.statusCode).toBe(503);
        expect(offlineExec.json().error.code).toBe("COMPANION_OFFLINE");

        const [stillApproved] = await withWorkspaceScope(
          db,
          { workspaceId: owner.workspaceId, userId: owner.userId, minimumRole: "member" },
          async ({ tx }) =>
            tx
              .select({ status: humanApprovalRequests.status })
              .from(humanApprovalRequests)
              .where(eq(humanApprovalRequests.id, delApprovalId))
        );
        expect(stillApproved?.status).toBe("approved");

        // Reconnect and send two concurrent delete requests with the same approvalId -> exactly 1 succeeds!
        await gitDaemon.connect(baseUrl);
        await gitDaemon.waitUntilConnected(10_000);
        const [race1, race2] = await Promise.all([
          app.inject({
            method: "DELETE",
            url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/paths`,
            headers: { cookie: owner.cookie },
            payload: { relativePath: "src/world.ts", recursive: false, approvalId: delApprovalId },
          }),
          app.inject({
            method: "DELETE",
            url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/paths`,
            headers: { cookie: owner.cookie },
            payload: { relativePath: "src/world.ts", recursive: false, approvalId: delApprovalId },
          }),
        ]);
        const raceStatuses = [race1.statusCode, race2.statusCode].sort();
        expect(raceStatuses).toEqual([200, 409]);

        // 5. FORCE RLS isolation verification under nexus_app: outsider cannot see owner's approvals or checkpoints
        const leakedRows = await withWorkspaceScope(
          db,
          { workspaceId: outsider.workspaceId, userId: outsider.userId, minimumRole: "owner" },
          async ({ tx }) => {
            const apps = await tx.select().from(humanApprovalRequests);
            const ckpts = await tx.select().from(gitCheckpoints);
            return { apps, ckpts };
          }
        );
        expect(leakedRows.apps).toHaveLength(0);
        expect(leakedRows.ckpts).toHaveLength(0);

        // 6. Denial, expiration, and mid-flight disconnect ambiguity protection
        const denyPending = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/git/discard`,
          headers: { cookie: owner.cookie },
          payload: { paths: ["index.ts"], includeUntracked: false },
        });
        expect(denyPending.statusCode).toBe(202);
        const denyId = denyPending.json().approval.id as string;
        await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${denyId}/decision`,
          headers: { cookie: owner.cookie },
          payload: { decision: "deny", reason: "Not ready" },
        });
        const useDenied = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/git/discard`,
          headers: { cookie: owner.cookie },
          payload: { paths: ["index.ts"], includeUntracked: false, approvalId: denyId },
        });
        expect(useDenied.statusCode).toBe(403);
        expect(useDenied.json().error.code).toBe("HUMAN_APPROVAL_DENIED");

        // Post-dispatch mid-flight disconnect on an approved T2 structured command marks ambiguous_disconnect
        const execPending = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
          headers: { cookie: owner.cookie },
          payload: {
            executable: "node",
            args: ["-e", "setTimeout(() => {}, 5000)"],
            workingDirRelative: ".",
            envOverrides: {},
            constraints: { timeoutMs: 15_000, maxOutputBytes: 65_536, shell: false, envAllowlist: [] },
          },
        });
        expect(execPending.statusCode).toBe(202);
        const midFlightId = execPending.json().approval.id as string;
        await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${midFlightId}/decision`,
          headers: { cookie: owner.cookie },
          payload: { decision: "approve" },
        });

        const slowReqPromise = app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
          headers: { cookie: owner.cookie },
          payload: {
            executable: "node",
            args: ["-e", "setTimeout(() => {}, 5000)"],
            workingDirRelative: ".",
            envOverrides: {},
            constraints: { timeoutMs: 15_000, maxOutputBytes: 65_536, shell: false, envAllowlist: [] },
            approvalId: midFlightId,
          },
        });
        await new Promise((r) => setTimeout(r, 150));
        await gitDaemon.shutdown();
        const slowRes = await slowReqPromise;
        expect([503, 504]).toContain(slowRes.statusCode);

        const [ambiguousRow] = await withWorkspaceScope(
          db,
          { workspaceId: owner.workspaceId, userId: owner.userId, minimumRole: "member" },
          async ({ tx }) =>
            tx
              .select({
                status: humanApprovalRequests.status,
                executionOutcome: humanApprovalRequests.executionOutcome,
              })
              .from(humanApprovalRequests)
              .where(eq(humanApprovalRequests.id, midFlightId))
        );
        expect(ambiguousRow?.status).toBe("consumed");
        expect(ambiguousRow?.executionOutcome).toBe("ambiguous_disconnect");
      } finally {
        await gitDaemon.shutdown().catch(() => undefined);
      }
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);
});

describe("Stage 3.2 Remediation Verification — P0/P1 & P2 Regression Suite (PG 17)", () => {
  let pool: Pool;
  let db: NexusDatabase;
  let app: FastifyInstance;
  let baseUrl: string;
  let storageDir: string;
  const companionHomes: string[] = [];

  beforeAll(async () => {
    loadRootEnvFile();
    const dbUrl =
      process.env.DATABASE_URL ?? "postgresql://nexus:nexus_dev_change_me@127.0.0.1:5432/nexus";
    await runMigrations(dbUrl);

    pool = createDbPool(dbUrl, { role: "nexus_app", max: 4 });
    db = createDbClient(pool);
    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s32-rem-att-"));

    const env = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: dbUrl,
      API_PORT: "4101",
      LOG_LEVEL: "silent",
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "test-secret-stage32-at-least-32-chars",
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGIN: "http://localhost:3000",
      NEXUS_STORAGE_DIR: storageDir,
      NEXUS_MASTER_KEY: randomBytes(32).toString("base64"),
      AUTH_ACCOUNT_RATE_LIMIT_MAX: "50",
    });

    app = await buildApp({ env, db, pool });
    wrapCsrfInject(app);
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await fs.rm(storageDir, { recursive: true, force: true }).catch(() => undefined);
    for (const home of companionHomes) {
      await fs.rm(home, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function registerUser(label: string) {
    const email = `s32_rem_${label}_${randomUUID().slice(0, 8)}@example.test`;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: `S32R ${label}`, email, password: "S32!StrongPassword9" },
    });
    expect(res.statusCode).toBe(200);
    const cookie = formatCookieHeader(res.headers["set-cookie"]);
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const json = me.json();
    return {
      cookie,
      email,
      userId: json.user.id as string,
      workspaceId: json.workspaces[0].id as string,
    };
  }

  it("blocks git exec bypasses, demoted-member live WS/tickets, expired-decision overwrite, >120s timeout mismatch & executes durable post-reload approvals", async () => {
    const owner = await registerUser("rem-owner");
    const member = await registerUser("rem-member");

    const projRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects`,
      headers: { cookie: owner.cookie },
      payload: { name: "Remediation Repo", description: "Security regression project" },
    });
    expect(projRes.statusCode).toBe(201);
    const projectId = projRes.json().project.id as string;

    const inv = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/invitations`,
      headers: { cookie: owner.cookie },
      payload: { email: member.email, role: "member" },
    });
    expect(inv.statusCode).toBe(201);
    const acc = await app.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: member.cookie },
      payload: { token: inv.json().inviteToken },
    });
    expect(acc.statusCode).toBe(200);

    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-rem-proj-"));
    const repoDir = path.join(tempBase, "repo");
    const companionHome = path.join(tempBase, "companion-home");
    companionHomes.push(tempBase);
    await fs.mkdir(repoDir, { recursive: true });
    await fs.mkdir(companionHome, { recursive: true });

    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Nexus Rem"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "rem@nexus.local"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "README.md"), "# Remediation\n", "utf8");
    await fs.writeFile(path.join(repoDir, "delete-after-reload.txt"), "remove me\n", "utf8");
    await fs.writeFile(path.join(repoDir, ".env"), "TOP_SECRET=never_leak\n", "utf8");
    execFileSync("git", ["add", "README.md", "delete-after-reload.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });

    const pairingStart = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/companion/pairings`,
      headers: { cookie: member.cookie },
      payload: { deviceNameHint: "Rem-Workstation" },
    });
    expect(pairingStart.statusCode).toBe(201);
    const pairingId = pairingStart.json().pairing.id as string;
    const pairingCode = pairingStart.json().pairingCode as string;
    const sasCode = pairingStart.json().pairing.sasCode as string;

    const store = new DpapiProtectedStore({
      baseDir: companionHome,
      testEncryptionKey: randomBytes(32),
      skipWindowsAcl: true,
    });
    const stateManager = new LocalStateManager(store);
    const daemon = new CompanionDaemon({ stateManager });
    const exchanged = await daemon.exchangePairing({
      apiBaseUrl: baseUrl,
      pairingCode,
      confirmLocalSas: (sas) => sas === sasCode,
    });
    const deviceId = exchanged.identity.deviceId;
    await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/companion/pairings/${pairingId}/confirm`,
      headers: { cookie: member.cookie },
      payload: { sasCode, deviceId },
    });
    const realRoot = realpathNativeSync(repoDir);
    await stateManager.grantLocalProject({
      workspaceId: owner.workspaceId,
      projectId,
      executionMode: "windows_native",
      localRootPath: realRoot,
    });
    await app.inject({
      method: "PUT",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/local-bindings`,
      headers: { cookie: member.cookie },
      payload: {
        deviceId,
        executionMode: "windows_native",
        rootPathHash: hashCanonicalRootPath(realRoot, "windows_native"),
        displayRootLabel: "Rem Root",
      },
    });

    await daemon.connect(baseUrl);
    await daemon.waitUntilConnected(10_000);

    try {
      // 1. P0/P1 #1: Blocked git structured command bypass attempts
      for (const badArgs of [
        ["diff", "--no-index", ".env", "README.md"],
        ["show", "HEAD:.env"],
        ["-c", "protocol.ext.allow=always", "status"],
        ["diff", "--output=.git/hooks/pre-commit", "HEAD"],
      ]) {
        const res = await app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
          headers: { cookie: member.cookie },
          payload: {
            executable: "git",
            args: badArgs,
            workingDirRelative: ".",
            envOverrides: {},
            constraints: { timeoutMs: 15_000, maxOutputBytes: 65_536, shell: false, envAllowlist: [] },
          },
        });
        expect(res.statusCode).toBe(403);
      }

      // P1 #4: API rejects createSafetyCheckpoint: false
      const badRestore = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/git/checkpoints/${randomUUID()}/restore`,
        headers: { cookie: member.cookie },
        payload: { createSafetyCheckpoint: false },
      });
      expect(badRestore.statusCode).toBe(400);

      // P2 #8: Structured command with 150s constraint (> old 120s CompanionHub cap) completes cleanly
      const longExec = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
        headers: { cookie: member.cookie },
        payload: {
          executable: "git",
          args: ["status", "--short"],
          workingDirRelative: ".",
          envOverrides: {},
          constraints: { timeoutMs: 150_000, maxOutputBytes: 65_536, shell: false, envAllowlist: [] },
        },
      });
      expect(longExec.statusCode).toBe(200);
      expect(longExec.json().status).toBe("completed");

      // P2 #9 & #7: Durable post-reload approval execution + terminal-state expiry guard
      const delReq = await app.inject({
        method: "DELETE",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/paths`,
        headers: { cookie: member.cookie },
        payload: { relativePath: "delete-after-reload.txt", recursive: false },
      });
      expect(delReq.statusCode).toBe(202);
      const approvalId = delReq.json().approval.id as string;
      expect(delReq.json().approval.canReplay).toBe(true);

      // Pending cannot be executed via /execute
      const execPending = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${approvalId}/execute`,
        headers: { cookie: member.cookie },
        payload: {},
      });
      expect(execPending.statusCode).toBe(403);
      expect(execPending.json().error.code).toBe("HUMAN_APPROVAL_NOT_APPROVED");

      // Approve, verify listing persists canReplay=true, then execute directly via /execute (simulating post-reload)
      const approveRes = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${approvalId}/decision`,
        headers: { cookie: member.cookie },
        payload: { decision: "approve" },
      });
      expect(approveRes.statusCode).toBe(200);
      expect(approveRes.json().approval.canReplay).toBe(true);

      const execApproved = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${approvalId}/execute`,
        headers: { cookie: member.cookie },
        payload: {},
      });
      expect(execApproved.statusCode).toBe(200);
      expect(execApproved.json().executed).toBe(true);
      await expect(fs.stat(path.join(repoDir, "delete-after-reload.txt"))).rejects.toThrow();

      // Replaying consumed approval returns 409 HUMAN_APPROVAL_ALREADY_CONSUMED
      const replayExec = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${approvalId}/execute`,
        headers: { cookie: member.cookie },
        payload: {},
      });
      expect(replayExec.statusCode).toBe(409);
      expect(replayExec.json().error.code).toBe("HUMAN_APPROVAL_ALREADY_CONSUMED");

      // P2 #7: Set expiresAt in past on already-consumed row -> decision must NOT overwrite status to 'expired'
      await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "member" },
        async ({ tx }) => {
          await tx
            .update(humanApprovalRequests)
            .set({ expiresAt: new Date(Date.now() - 60_000) })
            .where(eq(humanApprovalRequests.id, approvalId));
        }
      );
      const staleDecide = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${approvalId}/decision`,
        headers: { cookie: member.cookie },
        payload: { decision: "deny" },
      });
      expect(staleDecide.statusCode).toBe(409);
      expect(staleDecide.json().error.code).toBe("APPROVAL_NOT_PENDING");
      const [postDecideRow] = await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "member" },
        async ({ tx }) =>
          tx
            .select({ status: humanApprovalRequests.status })
            .from(humanApprovalRequests)
            .where(eq(humanApprovalRequests.id, approvalId))
      );
      expect(postDecideRow?.status).toBe("consumed");

      // P1 #5: Member opens PTY & holds an open WS + unconsumed ticket, gets demoted -> viewer
      const termOpen = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/terminals`,
        headers: { cookie: member.cookie },
        payload: { shellType: "powershell", cols: 80, rows: 24 },
      });
      expect(termOpen.statusCode).toBe(201);
      const sessionId = termOpen.json().sessionId as string;

      const t1 = await app.inject({
        method: "POST",
        url: "/api/v1/development/ws-ticket",
        headers: { cookie: member.cookie },
        payload: { workspaceId: owner.workspaceId, projectId },
      });
      expect(t1.statusCode).toBe(200);
      const t2Unconsumed = await app.inject({
        method: "POST",
        url: "/api/v1/development/ws-ticket",
        headers: { cookie: member.cookie },
        payload: { workspaceId: owner.workspaceId, projectId },
      });
      expect(t2Unconsumed.statusCode).toBe(200);

      const wsUrl = baseUrl.replace("http://", "ws://");
      const ws1 = new WebSocket(`${wsUrl}/api/v1/development/ws?ticket=${t1.json().ticket}`, {
        headers: { origin: "http://localhost:3000" },
      });
      const ws1Events: Array<{ type: string; code?: string }> = [];
      const ws1Closed = new Promise<number>((resolveClose) => {
        ws1.on("close", (code) => resolveClose(code));
      });
      ws1.on("message", (buf) => {
        ws1Events.push(JSON.parse(buf.toString()) as { type: string; code?: string });
      });
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws1.once("open", () => resolveOpen());
        ws1.once("error", rejectOpen);
      });

      // Dispatch-time authorization check: even without API hook callback, demoting role in DB forces
      // per-frame rejection of pty_input, revokes active connection (4403), and terminates host PTY.
      await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: owner.userId, minimumRole: "owner" },
        async ({ tx }) => {
          const { workspaceMembers } = await import("@nexus/db");
          await tx
            .update(workspaceMembers)
            .set({ role: "viewer" })
            .where(
              and(
                eq(workspaceMembers.workspaceId, owner.workspaceId),
                eq(workspaceMembers.userId, member.userId)
              )
            );
        }
      );
      ws1.send(JSON.stringify({ type: "pty_input", sessionId, data: "Write-Output DENIED\r" }));
      expect(await ws1Closed).toBe(4403);
      expect(ws1Events.some((e) => e.type === "error" && e.code === "VIEWER_EXECUTION_FORBIDDEN")).toBe(
        true
      );

      // Promote back briefly, verify PATCH .../members/:id -> viewer also immediately revokes open WS & pending tickets
      const repromote = await app.inject({
        method: "PATCH",
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${member.userId}`,
        headers: { cookie: owner.cookie },
        payload: { role: "member" },
      });
      expect(repromote.statusCode).toBe(200);
      const t3 = await app.inject({
        method: "POST",
        url: "/api/v1/development/ws-ticket",
        headers: { cookie: member.cookie },
        payload: { workspaceId: owner.workspaceId, projectId },
      });
      expect(t3.statusCode).toBe(200);
      const ws3 = new WebSocket(`${wsUrl}/api/v1/development/ws?ticket=${t3.json().ticket}`, {
        headers: { origin: "http://localhost:3000" },
      });
      const ws3Closed = new Promise<number>((resolveClose) => {
        ws3.on("close", (code) => resolveClose(code));
      });
      await new Promise<void>((resolveOpen, rejectOpen) => {
        ws3.once("open", () => resolveOpen());
        ws3.once("error", rejectOpen);
      });

      const demoteRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${member.userId}`,
        headers: { cookie: owner.cookie },
        payload: { role: "viewer" },
      });
      expect(demoteRes.statusCode).toBe(200);
      expect(await ws3Closed).toBe(4403);

      // Unconsumed ticket t2 issued prior to demotion is rejected (cannot restore access)
      const ws2 = new WebSocket(
        `${wsUrl}/api/v1/development/ws?ticket=${t2Unconsumed.json().ticket}`,
        { headers: { origin: "http://localhost:3000" } }
      );
      const ws2CloseCode = await new Promise<number>((resolveClose) => {
        ws2.on("close", (code) => resolveClose(code));
      });
      expect([4401, 4403]).toContain(ws2CloseCode);

      // Check persisted session status was terminated on role demotion (under member's RLS scope)
      await expect
        .poll(
          async () => {
            const [sessRow] = await withWorkspaceScope(
              db,
              { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "viewer" },
              async ({ tx }) =>
                tx
                  .select({ status: terminalSessions.status })
                  .from(terminalSessions)
                  .where(eq(terminalSessions.id, sessionId))
            );
            return sessRow?.status;
          },
          { timeout: 5_000, interval: 100 }
        )
        .toBe("terminated");
    } finally {
      await daemon.shutdown().catch(() => undefined);
    }
  }, 60_000);
});

describe("Stage 3.2 Final P1 Remediation — Structured Exec Replay, Ciphertext 0014 & Lifecycle Erasure (PG 17)", () => {
  let pool: Pool;
  let db: NexusDatabase;
  let app: FastifyInstance;
  let baseUrl: string;
  let storageDir: string;
  let tempProjectDir: string;
  let masterKeyHex: string;
  const companionHomes: string[] = [];

  beforeAll(async () => {
    loadRootEnvFile();
    const dbUrl =
      process.env.DATABASE_URL ?? "postgresql://nexus:nexus_dev_change_me@127.0.0.1:5432/nexus";
    await runMigrations(dbUrl);

    pool = createDbPool(dbUrl, { role: "nexus_app", max: 4 });
    db = createDbClient(pool);
    storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s32-p1-att-"));
    tempProjectDir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s32-p1-proj-"));
    await fs.writeFile(path.join(tempProjectDir, "hello.txt"), "hello world\n", "utf8");
    masterKeyHex = randomBytes(32).toString("hex");

    const env = parseApiEnv({
      NODE_ENV: "test",
      DATABASE_URL: dbUrl,
      API_PORT: "4095",
      LOG_LEVEL: "silent",
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "test-secret-stage32-p1-at-least-32",
      BETTER_AUTH_URL: "http://127.0.0.1:4000",
      WEB_ORIGIN: "http://localhost:3000",
      NEXUS_STORAGE_DIR: storageDir,
      NEXUS_MASTER_KEY: masterKeyHex,
      AUTH_ACCOUNT_RATE_LIMIT_MAX: "50",
    });

    app = await buildApp({ env, db, pool });
    wrapCsrfInject(app);
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  });

  async function registerP1User(label: string) {
    const email = `s32p1_${label}_${randomUUID().slice(0, 8)}@example.test`;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sign-up/email",
      payload: { name: `S32P1 ${label}`, email, password: "S32P1!StrongPassword9" },
    });
    expect(res.statusCode).toBe(200);
    const cookie = formatCookieHeader(res.headers["set-cookie"]);
    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
    expect(me.statusCode).toBe(200);
    const json = me.json();
    return {
      cookie,
      email,
      userId: json.user.id as string,
      workspaceId: json.workspaces[0].id as string,
    };
  }

  afterAll(async () => {
    await app.close();
    await pool.end();
    await fs.rm(storageDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(tempProjectDir, { recursive: true, force: true }).catch(() => undefined);
    for (const h of companionHomes) {
      await fs.rm(h, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("encrypts replay_payload at rest (0014), fixes structured_exec replay hash, enforces concurrent claim + integrity + expiry/revocation cleanup", async () => {
    const owner = await registerP1User("OwnerP1");
    const outsider = await registerP1User("OutsiderP1");
    const member = await registerP1User("MemberP1");

    const inv = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/invitations`,
      headers: { cookie: owner.cookie },
      payload: { email: member.email, role: "member" },
    });
    expect(inv.statusCode).toBe(201);
    const acc = await app.inject({
      method: "POST",
      url: "/api/v1/invitations/accept",
      headers: { cookie: member.cookie },
      payload: { token: inv.json().inviteToken },
    });
    expect(acc.statusCode).toBe(200);

    const projRes = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects`,
      headers: { cookie: owner.cookie },
      payload: { name: "Encrypted Replay Project" },
    });
    expect(projRes.statusCode).toBe(201);
    const projectId = projRes.json().project.id as string;

    const companionHome = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-s32-p1-home-"));
    companionHomes.push(companionHome);
    const store = new DpapiProtectedStore({
      baseDir: companionHome,
      testEncryptionKey: randomBytes(32),
      skipWindowsAcl: true,
    });
    const localState = new LocalStateManager(store);

    let activeDaemon = new CompanionDaemon({ stateManager: localState });
    const pairStart = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/companion/pairings`,
      headers: { cookie: member.cookie },
      payload: { deviceNameHint: "P1-Replay-Host" },
    });
    expect(pairStart.statusCode).toBe(201);
    const pairingId = pairStart.json().pairing.id as string;
    const pairingCode = pairStart.json().pairingCode as string;
    const sasCode = pairStart.json().pairing.sasCode as string;

    const exchanged = await activeDaemon.exchangePairing({
      apiBaseUrl: baseUrl,
      pairingCode,
      confirmLocalSas: (sas) => sas === sasCode,
    });
    const confirmPair = await app.inject({
      method: "POST",
      url: `/api/v1/workspaces/${owner.workspaceId}/companion/pairings/${pairingId}/confirm`,
      headers: { cookie: member.cookie },
      payload: { sasCode, deviceId: exchanged.identity.deviceId },
    });
    expect(confirmPair.statusCode).toBe(200);
    const deviceId = confirmPair.json().device.id as string;

    await localState.grantLocalProject({
      workspaceId: owner.workspaceId,
      projectId,
      executionMode: "windows_native",
      localRootPath: tempProjectDir,
    });
    const rootHash = hashCanonicalRootPath(realpathNativeSync(tempProjectDir), "windows_native");
    const bindRes = await app.inject({
      method: "PUT",
      url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/local-bindings`,
      headers: { cookie: member.cookie },
      payload: {
        deviceId,
        executionMode: "windows_native",
        rootPathHash: rootHash,
        displayRootLabel: "P1 Replay Repo",
      },
    });
    expect(bindRes.statusCode).toBe(200);

    await activeDaemon.connect(baseUrl);
    await activeDaemon.waitUntilConnected(10_000);
    try {
      // 1. Trigger structured_exec requiring T2 approval (-e inline script)
      const markerArg = `SECRET_ARG_MUST_BE_ENCRYPTED_${randomBytes(6).toString("hex")}`;
      const execReq = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
        headers: { cookie: member.cookie },
        payload: {
          executable: "node",
          args: ["-e", `process.stdout.write('${markerArg}|' + (process.env.NEXUS_TEST_MODE||''))`],
          workingDirRelative: ".",
          envOverrides: { NEXUS_TEST_MODE: "encrypted_env_val" },
          constraints: {
            shell: false,
            timeoutMs: 30_000,
            maxOutputBytes: 65_536,
            envAllowlist: ["NEXUS_TEST_MODE"],
          },
        },
      });
      expect(execReq.statusCode).toBe(202);
      const execApproval = execReq.json().approval;
      expect(execApproval.canReplay).toBe(true);
      expect(execApproval).not.toHaveProperty("replayPayload");
      expect(execApproval).not.toHaveProperty("replayPayloadEnc");
      expect(execReq.body).not.toContain(markerArg);
      expect(execReq.body).not.toContain("encrypted_env_val");
      expect(execReq.body).not.toContain("enc:v1:");

      // Verify raw DB row has AES-256-GCM ciphertext in replay_payload_enc & NULL in plaintext replay_payload
      const [storedRow] = await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "member" },
        async ({ tx }) =>
          tx
            .select()
            .from(humanApprovalRequests)
            .where(eq(humanApprovalRequests.id, execApproval.id))
      );
      expect(storedRow?.replayPayload).toBeNull();
      expect(storedRow?.replayPayloadEnc).toMatch(/^enc:v1:k1:/);
      expect(storedRow?.replayPayloadEnc).not.toContain(markerArg);
      expect(storedRow?.replayPayloadEnc).not.toContain("encrypted_env_val");

      // Cross-workspace & non-owner cannot access approval list or execute endpoint
      const crossList = await app.inject({
        method: "GET",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals`,
        headers: { cookie: outsider.cookie },
      });
      expect(crossList.statusCode).toBe(403);
      const crossExec = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${execApproval.id}/execute`,
        headers: { cookie: outsider.cookie },
      });
      expect(crossExec.statusCode).toBe(403);

      // Pending cannot execute
      const pendingExec = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${execApproval.id}/execute`,
        headers: { cookie: member.cookie },
      });
      expect(pendingExec.statusCode).toBe(403);

      // Approve structured_exec
      const approveRes = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${execApproval.id}/decision`,
        headers: { cookie: member.cookie },
        payload: { decision: "approve" },
      });
      expect(approveRes.statusCode).toBe(200);
      expect(approveRes.json().approval).not.toHaveProperty("replayPayload");
      expect(approveRes.json().approval).not.toHaveProperty("replayPayloadEnc");
      expect(approveRes.body).not.toContain(markerArg);
      expect(approveRes.body).not.toContain("encrypted_env_val");
      expect(approveRes.body).not.toContain("enc:v1:");

      // Tamper 1 character in stored ciphertext -> fail closed with 403 APPROVAL_REPLAY_INTEGRITY_FAILED
      const originalEnc = storedRow!.replayPayloadEnc!;
      const parts = originalEnc.split(":");
      const flipped = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3]}:${parts[4]}:${parts[5]!.slice(0, -1)}${parts[5]!.endsWith("A") ? "B" : "A"}`;
      await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "member" },
        async ({ tx }) => {
          await tx
            .update(humanApprovalRequests)
            .set({ replayPayloadEnc: flipped })
            .where(eq(humanApprovalRequests.id, execApproval.id));
        }
      );
      const tamperedRes = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${execApproval.id}/execute`,
        headers: { cookie: member.cookie },
      });
      expect(tamperedRes.statusCode).toBe(403);
      expect(tamperedRes.json().error.code).toBe("APPROVAL_REPLAY_INTEGRITY_FAILED");

      // Restore valid ciphertext, then disconnect Companion -> 503 preserves approved state & ciphertext
      await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "member" },
        async ({ tx }) => {
          await tx
            .update(humanApprovalRequests)
            .set({ replayPayloadEnc: originalEnc })
            .where(eq(humanApprovalRequests.id, execApproval.id));
        }
      );
      await activeDaemon.shutdown();
      const offlineRes = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${execApproval.id}/execute`,
        headers: { cookie: member.cookie },
      });
      expect(offlineRes.statusCode).toBe(503);
      expect(offlineRes.json().error.code).toBe("COMPANION_OFFLINE");

      // Reconnect after simulated reload, then send 2 concurrent /execute requests -> 1 succeeds (200), 1 conflicts (409)
      activeDaemon = new CompanionDaemon({ stateManager: localState });
      await activeDaemon.connect(baseUrl);
      await activeDaemon.waitUntilConnected(10_000);
      const [r1, r2] = await Promise.all([
        app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${execApproval.id}/execute`,
          headers: { cookie: member.cookie },
        }),
        app.inject({
          method: "POST",
          url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${execApproval.id}/execute`,
          headers: { cookie: member.cookie },
        }),
      ]);
      const statuses = [r1.statusCode, r2.statusCode].sort();
      expect(statuses).toEqual([200, 409]);
      const winner = r1.statusCode === 200 ? r1 : r2;
      expect(winner.json().executed).toBe(true);
      expect(winner.json().actionKind).toBe("structured_exec");
      expect(winner.json().message).toContain("exit=0");

      // Terminal consumed row MUST have scrubbed replayPayloadEnc and replayPayload to NULL
      const [consumedRow] = await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "member" },
        async ({ tx }) =>
          tx
            .select()
            .from(humanApprovalRequests)
            .where(eq(humanApprovalRequests.id, execApproval.id))
      );
      expect(consumedRow?.status).toBe("consumed");
      expect(consumedRow?.replayPayloadEnc).toBeNull();
      expect(consumedRow?.replayPayload).toBeNull();
      expect(consumedRow?.replayKeyVersion).toBeNull();

      // Replaying again returns 409
      const secondReplay = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${execApproval.id}/execute`,
        headers: { cookie: member.cookie },
      });
      expect(secondReplay.statusCode).toBe(409);

      // 2. Modified payload_sha256 rejected with 403 HUMAN_APPROVAL_ARGS_MISMATCH
      const mismatchReq = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
        headers: { cookie: member.cookie },
        payload: {
          executable: "node",
          args: ["-e", "console.log('mismatch-test')"],
          workingDirRelative: ".",
          constraints: { shell: false, timeoutMs: 30_000, maxOutputBytes: 65_536, envAllowlist: [] },
        },
      });
      const mismatchId = mismatchReq.json().approval.id as string;
      await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${mismatchId}/decision`,
        headers: { cookie: member.cookie },
        payload: { decision: "approve" },
      });
      await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "member" },
        async ({ tx }) => {
          await tx
            .update(humanApprovalRequests)
            .set({ payloadSha256: "f".repeat(64) })
            .where(eq(humanApprovalRequests.id, mismatchId));
        }
      );
      const mismatchExec = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${mismatchId}/execute`,
        headers: { cookie: member.cookie },
      });
      expect(mismatchExec.statusCode).toBe(403);
      expect(mismatchExec.json().error.code).toBe("HUMAN_APPROVAL_ARGS_MISMATCH");

      // 3. Expired approval clears replayPayloadEnc on lazy list/execute
      const expReq = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
        headers: { cookie: member.cookie },
        payload: {
          executable: "node",
          args: ["-e", "console.log('expire-me')"],
          workingDirRelative: ".",
          constraints: { shell: false, timeoutMs: 30_000, maxOutputBytes: 65_536, envAllowlist: [] },
        },
      });
      const expId = expReq.json().approval.id as string;
      await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "member" },
        async ({ tx }) => {
          await tx
            .update(humanApprovalRequests)
            .set({ expiresAt: new Date(Date.now() - 60_000) })
            .where(eq(humanApprovalRequests.id, expId));
        }
      );
      const expList = await app.inject({
        method: "GET",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals`,
        headers: { cookie: member.cookie },
      });
      expect(expList.statusCode).toBe(200);
      const [expRow] = await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "member" },
        async ({ tx }) =>
          tx.select().from(humanApprovalRequests).where(eq(humanApprovalRequests.id, expId))
      );
      expect(expRow?.status).toBe("expired");
      expect(expRow?.replayPayloadEnc).toBeNull();
      expect(expRow?.replayPayload).toBeNull();

      // 4. Role demotion to viewer scrubs active replay payloads and blocks replay
      const revReq = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
        headers: { cookie: member.cookie },
        payload: {
          executable: "node",
          args: ["-e", "console.log('demote-revoke')"],
          workingDirRelative: ".",
          constraints: { shell: false, timeoutMs: 30_000, maxOutputBytes: 65_536, envAllowlist: [] },
        },
      });
      const revId = revReq.json().approval.id as string;
      await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${revId}/decision`,
        headers: { cookie: member.cookie },
        payload: { decision: "approve" },
      });
      const demoteRes = await app.inject({
        method: "PATCH",
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${member.userId}`,
        headers: { cookie: owner.cookie },
        payload: { role: "viewer" },
      });
      expect(demoteRes.statusCode).toBe(200);

      const [revRow] = await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "viewer" },
        async ({ tx }) =>
          tx.select().from(humanApprovalRequests).where(eq(humanApprovalRequests.id, revId))
      );
      expect(revRow?.status).toBe("denied");
      expect(revRow?.replayPayloadEnc).toBeNull();

      const demotedExec = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${revId}/execute`,
        headers: { cookie: member.cookie },
      });
      expect(demotedExec.statusCode).toBe(403);

      // 4b. P2-2: In-flight Companion RPC aborted on viewer demotion records ambiguous_disconnect & scrubs replay
      // while preserving workstation pairing identity so re-promotion works cleanly.
      await app.inject({
        method: "PATCH",
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${member.userId}`,
        headers: { cookie: owner.cookie },
        payload: { role: "member" },
      });
      await activeDaemon.waitUntilConnected(10_000);
      const cliTokenArg = `cli_tok_${randomBytes(6).toString("hex")}`;
      const inflightReq = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
        headers: { cookie: member.cookie },
        payload: {
          executable: "node",
          args: ["-e", "setTimeout(() => process.stdout.write('late'), 5000)", `--token=${cliTokenArg}`],
          workingDirRelative: ".",
          constraints: { shell: false, timeoutMs: 30_000, maxOutputBytes: 65_536, envAllowlist: [] },
        },
      });
      expect(inflightReq.statusCode).toBe(202);
      expect(inflightReq.body).not.toContain(cliTokenArg);
      const inflightId = inflightReq.json().approval.id as string;
      const inflightApprove = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${inflightId}/decision`,
        headers: { cookie: member.cookie },
        payload: { decision: "approve" },
      });
      expect(inflightApprove.statusCode).toBe(200);

      const inflightExecPromise = app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/approvals/${inflightId}/execute`,
        headers: { cookie: member.cookie },
      });
      await new Promise((resolve) => setTimeout(resolve, 250));
      const inflightDemote = await app.inject({
        method: "PATCH",
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${member.userId}`,
        headers: { cookie: owner.cookie },
        payload: { role: "viewer" },
      });
      expect(inflightDemote.statusCode).toBe(200);
      const inflightExecRes = await inflightExecPromise;
      expect(inflightExecRes.statusCode).toBe(403);
      expect(inflightExecRes.json().error.code).toBe("VIEWER_EXECUTION_FORBIDDEN");

      const [inflightRow] = await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "viewer" },
        async ({ tx }) =>
          tx.select().from(humanApprovalRequests).where(eq(humanApprovalRequests.id, inflightId))
      );
      expect(inflightRow?.status).toBe("consumed");
      expect(inflightRow?.executionOutcome).toBe("ambiguous_disconnect");
      expect(inflightRow?.replayPayloadEnc).toBeNull();
      expect(inflightRow?.replayPayload).toBeNull();

      // P2-3 audit check: verify no plaintext inline script or CLI token leaked into audit_events
      const execAuditRows = await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: owner.userId, minimumRole: "owner" },
        async ({ tx }) =>
          tx.select().from(auditEvents).where(eq(auditEvents.workspaceId, owner.workspaceId))
      );
      expect(JSON.stringify(execAuditRows)).not.toContain(markerArg);
      expect(JSON.stringify(execAuditRows)).not.toContain(cliTokenArg);

      // 5. Device revocation invalidates active pending approvals and scrubs replayPayloadEnc
      await app.inject({
        method: "PATCH",
        url: `/api/v1/workspaces/${owner.workspaceId}/members/${member.userId}`,
        headers: { cookie: owner.cookie },
        payload: { role: "member" },
      });
      await activeDaemon.waitUntilConnected(10_000);
      const devRevReq = await app.inject({
        method: "POST",
        url: `/api/v1/workspaces/${owner.workspaceId}/projects/${projectId}/development/exec`,
        headers: { cookie: member.cookie },
        payload: {
          executable: "node",
          args: ["-e", "console.log('device-revoke')"],
          workingDirRelative: ".",
          constraints: { shell: false, timeoutMs: 30_000, maxOutputBytes: 65_536, envAllowlist: [] },
        },
      });
      expect(devRevReq.statusCode).toBe(202);
      const devRevId = devRevReq.json().approval.id as string;

      const devRevRes = await app.inject({
        method: "DELETE",
        url: `/api/v1/workspaces/${owner.workspaceId}/companion/devices/${deviceId}`,
        headers: { cookie: member.cookie },
      });
      expect(devRevRes.statusCode).toBe(200);

      const [devRevRow] = await withWorkspaceScope(
        db,
        { workspaceId: owner.workspaceId, userId: member.userId, minimumRole: "member" },
        async ({ tx }) =>
          tx.select().from(humanApprovalRequests).where(eq(humanApprovalRequests.id, devRevId))
      );
      expect(devRevRow?.status).toBe("denied");
      expect(devRevRow?.replayPayloadEnc).toBeNull();
    } finally {
      await activeDaemon.shutdown().catch(() => undefined);
    }
  }, 60_000);
});
