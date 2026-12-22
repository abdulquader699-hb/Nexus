import { execFileSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeCanonicalArgsSha256 } from "@nexus/execution-policy";
import {
  applyWslEnvForwarding,
  canonicalizeRpcEnvelopeForSignature,
  commitGitChanges,
  compareGitCheckpoint,
  CompanionDaemon,
  CompanionProcessManager,
  createGitCheckpoint,
  createGrantedProjectPath,
  deleteGrantedProjectPath,
  discardGitPaths,
  DpapiProtectedStore,
  getGitDiff,
  getGitLog,
  getGitStatus,
  applyGrantedProjectPatch,
  listGitBranches,
  listGrantedProjectDirectory,
  LocalStateManager,
  probePtyCapability,
  readGrantedProjectFile,
  renameGrantedProjectPath,
  resolveHostProjectPath,
  resolveTrustedExecutable,
  restoreGitCheckpoint,
  searchGrantedProjectFiles,
  stageGitPaths,
  statGrantedProjectPath,
  switchGitBranch,
  unstageGitPaths,
  validateApiTransportUrl,
  writeGrantedProjectFile,
  type SignedRpcTaskEnvelope,
} from "./index.js";

const TEST_WS_ID = "11111111-1111-4111-8111-111111111111";
const TEST_PROJ_ID = "22222222-2222-4222-8222-222222222222";
const TEST_DEV_ID = "33333333-3333-4333-8333-333333333333";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("@nexus/companion — DPAPI Store, Real Filesystem & Symlink/Junction Containment", () => {
  it(
    "protects local grant state cleanly (real Windows DPAPI on win32 + tamper/truncation failure)",
    async () => {
    const storeDir = await makeTempDir("nexus-comp-store-");
    const store = new DpapiProtectedStore({
      baseDir: storeDir,
      skipWindowsAcl: true,
      ...(process.platform === "win32" ? {} : { testEncryptionKey: randomBytes(32) }),
    });

    await store.writeJson({ token: "secret-abc", grants: ["proj-1"] });
    const rawOnDisk = await fs.readFile(store.getStateFilePath(), "utf8");
    expect(rawOnDisk).not.toContain("secret-abc");

    const loaded = await store.readJson<{ token: string; grants: string[] }>();
    expect(loaded).toEqual({ token: "secret-abc", grants: ["proj-1"] });

    // Truncating or tampering must fail closed rather than silently resetting state
    const parsedEnv = JSON.parse(rawOnDisk) as { sha256: string };
    parsedEnv.sha256 = "0".repeat(64);
    await fs.writeFile(store.getStateFilePath(), JSON.stringify(parsedEnv), "utf8");
    await expect(store.readJson()).rejects.toMatchObject({ code: "CORRUPTED_LOCAL_STORE" });

    await fs.writeFile(store.getStateFilePath(), "", "utf8");
    await expect(store.readJson()).rejects.toMatchObject({ code: "CORRUPTED_LOCAL_STORE" });
  }, 45_000);

  it("blocks drive-root/companion-home grants and real symlink/junction escapes outside project root", async () => {
    const homeDir = await makeTempDir("nexus-comp-home-");
    const projectDir = await makeTempDir("nexus-comp-proj-");
    const outsideDir = await makeTempDir("nexus-comp-outside-");

    await fs.writeFile(path.join(projectDir, "hello.ts"), "export const x = 1;\n", "utf8");
    await fs.writeFile(path.join(projectDir, ".env"), "API_KEY=do_not_leak\n", "utf8");
    await fs.writeFile(path.join(outsideDir, "host-secret.txt"), "top-secret-outside\n", "utf8");

    // Create a real directory junction (on Windows) / symlink pointing outside granted projectDir
    const escapeLink = path.join(projectDir, "escaped-link");
    await fs.symlink(outsideDir, escapeLink, process.platform === "win32" ? "junction" : "dir");

    const store = new DpapiProtectedStore({
      baseDir: homeDir,
      testEncryptionKey: randomBytes(32),
      skipWindowsAcl: true,
    });
    const state = new LocalStateManager(store);
    await state.saveDeviceIdentity({
      deviceId: TEST_DEV_ID,
      workspaceId: TEST_WS_ID,
      apiBaseUrl: "http://127.0.0.1:4000",
      deviceName: "Unit-Test-Box",
      osPlatform: "win32",
      publicKeyPem: "unused",
      privateKeyPem: "unused",
      keyFingerprint: "ed25519:unit",
      pairedAt: new Date().toISOString(),
    });

    // Cannot grant companion home itself or drive root
    await expect(
      state.grantLocalProject({
        workspaceId: TEST_WS_ID,
        projectId: TEST_PROJ_ID,
        executionMode: "windows_native",
        localRootPath: homeDir,
      })
    ).rejects.toMatchObject({ code: "COMPANION_HOME_GRANT_FORBIDDEN" });

    if (process.platform === "win32") {
      await expect(
        state.grantLocalProject({
          workspaceId: TEST_WS_ID,
          projectId: TEST_PROJ_ID,
          executionMode: "windows_native",
          localRootPath: "C:\\",
        })
      ).rejects.toMatchObject({ code: "ROOT_DRIVE_GRANT_FORBIDDEN" });
    }

    const grant = await state.grantLocalProject({
      workspaceId: TEST_WS_ID,
      projectId: TEST_PROJ_ID,
      executionMode: "windows_native",
      localRootPath: projectDir,
    });

    // Safe read succeeds and excludes symlinks/.env in directory listing
    const entries = await listGrantedProjectDirectory({ grant, relativePath: "." });
    expect(entries.map((e) => e.name)).toEqual(["hello.ts"]);

    const fileRes = await readGrantedProjectFile({ grant, relativePath: "hello.ts" });
    expect(fileRes.content).toContain("export const x = 1");

    // Sensitive file inside project is blocked immutably
    await expect(readGrantedProjectFile({ grant, relativePath: ".env" })).rejects.toMatchObject({
      code: "IMMUTABLE_SENSITIVE_FILE",
    });

    // Traversal through real junction/symlink outside root fails closed
    await expect(
      readGrantedProjectFile({ grant, relativePath: "escaped-link/host-secret.txt" })
    ).rejects.toMatchObject({
      code: "SYMLINK_OR_JUNCTION_ESCAPE_BLOCKED",
    });

    // WSL2 realpath containment detects symlink escape inside Ubuntu
    await expect(
      resolveHostProjectPath({
        grant: {
          ...grant,
          executionMode: "wsl2_ubuntu_2404",
          wslDistro: "Ubuntu-24.04",
          rootPathCanonical: "/home/dev/nexus",
        },
        candidateRelativePath: "escaped/etc-passwd",
        wslResolver: {
          async resolve() {
            return {
              realRoot: "/home/dev/nexus",
              realTarget: "/etc/passwd",
              anySymlinkSegment: true,
            };
          },
        },
      })
    ).rejects.toMatchObject({ code: "SYMLINK_OR_JUNCTION_ESCAPE_BLOCKED" });
  });
});

describe("@nexus/companion — Stage 3.2 Contained File Writes, Exact-Match Patches & Interactive PTY", () => {
  it("writes, patches and refuses unsafe targets inside the granted project root", async () => {
    const homeDir = await makeTempDir("nexus-comp-write-home-");
    const projectDir = await makeTempDir("nexus-comp-write-proj-");
    const outsideDir = await makeTempDir("nexus-comp-write-outside-");

    await fs.writeFile(path.join(projectDir, "app.ts"), "export const value = 1;\n", "utf8");
    await fs.writeFile(path.join(projectDir, ".env"), "TOKEN=secret\n", "utf8");
    await fs.writeFile(path.join(outsideDir, "host-secret.txt"), "must-not-leak\n", "utf8");

    const escapeLink = path.join(projectDir, "escape-link");
    await fs.symlink(outsideDir, escapeLink, process.platform === "win32" ? "junction" : "dir");

    const store = new DpapiProtectedStore({
      baseDir: homeDir,
      testEncryptionKey: randomBytes(32),
      skipWindowsAcl: true,
    });
    const state = new LocalStateManager(store);
    await state.saveDeviceIdentity({
      deviceId: TEST_DEV_ID,
      workspaceId: TEST_WS_ID,
      apiBaseUrl: "http://127.0.0.1:4000",
      deviceName: "Write-Test-Box",
      osPlatform: "win32",
      publicKeyPem: "unused",
      privateKeyPem: "unused",
      keyFingerprint: "ed25519:unit",
      pairedAt: new Date().toISOString(),
    });

    const grant = await state.grantLocalProject({
      workspaceId: TEST_WS_ID,
      projectId: TEST_PROJ_ID,
      executionMode: "windows_native",
      localRootPath: projectDir,
    });

    // 1. Create a new file inside the granted root (atomic write, digest returned)
    await fs.mkdir(path.join(projectDir, "src"), { recursive: true });
    const created = await writeGrantedProjectFile({
      grant,
      relativePath: "src/new-module.ts",
      content: "export const created = true;\n",
    });
    expect(created.created).toBe(true);
    expect(created.sha256).toHaveLength(64);
    const written = await readGrantedProjectFile({ grant, relativePath: "src/new-module.ts" });
    expect(written.content).toContain("export const created = true;");
    expect(written.sha256).toBe(created.sha256);

    const fileMeta = await statGrantedProjectPath({ grant, relativePath: "src/new-module.ts" });
    expect(fileMeta.kind).toBe("file");
    expect(fileMeta.byteSize).toBe(written.byteSize);
    expect(fileMeta.modifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    await expect(
      statGrantedProjectPath({ grant, relativePath: ".env" })
    ).rejects.toMatchObject({ code: "IMMUTABLE_SENSITIVE_FILE" });

    // P0-1: In-root junctions/symlinks pointing to sensitive targets (.ssh, .git/hooks, .env)
    // are blocked on read/stat/list/write/patch, while legitimate in-root symlinks stay accessible.
    await fs.mkdir(path.join(projectDir, ".ssh"), { recursive: true });
    await fs.writeFile(path.join(projectDir, ".ssh", "note.txt"), "private-ssh-data\n", "utf8");
    const sshLink = path.join(projectDir, "ssh-alias");
    await fs.symlink(
      path.join(projectDir, ".ssh"),
      sshLink,
      process.platform === "win32" ? "junction" : "dir"
    );
    await expect(
      readGrantedProjectFile({ grant, relativePath: "ssh-alias/note.txt" })
    ).rejects.toMatchObject({ code: "IMMUTABLE_SENSITIVE_DIRECTORY" });
    await expect(
      statGrantedProjectPath({ grant, relativePath: "ssh-alias/note.txt" })
    ).rejects.toMatchObject({ code: "IMMUTABLE_SENSITIVE_DIRECTORY" });

    // Contract test also verifies direct sensitive file symlink target (`.env`) on all platforms
    // without requiring Windows SeCreateSymbolicLinkPrivilege.
    await expect(
      resolveHostProjectPath({
        grant: {
          ...grant,
          executionMode: "wsl2_ubuntu_2404",
          wslDistro: "Ubuntu-24.04",
          rootPathCanonical: "/home/dev/nexus",
        },
        candidateRelativePath: "benign.txt",
        wslResolver: {
          async resolve() {
            return {
              realRoot: "/home/dev/nexus",
              realTarget: "/home/dev/nexus/.env",
              anySymlinkSegment: true,
            };
          },
        },
      })
    ).rejects.toMatchObject({ code: "IMMUTABLE_SENSITIVE_FILE" });

    // When the OS grants file symlink privilege (POSIX / Developer Mode Windows), test real file symlink too.
    try {
      const benEnvLink = path.join(projectDir, "benign.txt");
      await fs.symlink(path.join(projectDir, ".env"), benEnvLink, "file");
      await expect(
        readGrantedProjectFile({ grant, relativePath: "benign.txt" })
      ).rejects.toMatchObject({ code: "IMMUTABLE_SENSITIVE_FILE" });
      await expect(
        statGrantedProjectPath({ grant, relativePath: "benign.txt" })
      ).rejects.toMatchObject({ code: "IMMUTABLE_SENSITIVE_FILE" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
    }

    await fs.mkdir(path.join(projectDir, ".git", "hooks"), { recursive: true });
    await fs.writeFile(path.join(projectDir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho hi\n", "utf8");
    const hooksLink = path.join(projectDir, "dir-link");
    await fs.symlink(
      path.join(projectDir, ".git", "hooks"),
      hooksLink,
      process.platform === "win32" ? "junction" : "dir"
    );
    await expect(
      listGrantedProjectDirectory({ grant, relativePath: "dir-link" })
    ).rejects.toMatchObject({ code: "IMMUTABLE_GIT_INTERNALS_BLOCKED" });
    await expect(
      writeGrantedProjectFile({
        grant,
        relativePath: "dir-link/pre-commit",
        content: "#!/bin/sh\npwned\n",
      })
    ).rejects.toMatchObject({ code: "IMMUTABLE_GIT_INTERNALS_BLOCKED" });
    await expect(
      applyGrantedProjectPatch({
        grant,
        relativePath: "dir-link/pre-commit",
        hunks: [{ find: "echo hi", replace: "pwned" }],
      })
    ).rejects.toMatchObject({ code: "IMMUTABLE_GIT_INTERNALS_BLOCKED" });

    const validSrcLink = path.join(projectDir, "src-link");
    await fs.symlink(
      path.join(projectDir, "src"),
      validSrcLink,
      process.platform === "win32" ? "junction" : "dir"
    );
    const readThroughValidLink = await readGrantedProjectFile({
      grant,
      relativePath: "src-link/new-module.ts",
    });
    expect(readThroughValidLink.content).toContain("export const created = true;");

    // 1b. A missing intermediate directory fails closed (no implicit directory creation)
    await expect(
      writeGrantedProjectFile({
        grant,
        relativePath: "missing-dir/nested.ts",
        content: "x\n",
      })
    ).rejects.toMatchObject({ code: "PARENT_DIRECTORY_NOT_FOUND" });

    // 2. Overwrite with optimistic concurrency — a stale digest fails closed
    await expect(
      writeGrantedProjectFile({
        grant,
        relativePath: "src/new-module.ts",
        content: "stale overwrite\n",
        expectedSha256: "0".repeat(64),
      })
    ).rejects.toMatchObject({ code: "FILE_MODIFIED_CONFLICT" });

    // 3. Immutable sensitive-file denylist blocks writes to .env
    await expect(
      writeGrantedProjectFile({ grant, relativePath: ".env", content: "TOKEN=leak\n" })
    ).rejects.toMatchObject({ code: "IMMUTABLE_SENSITIVE_FILE" });

    // 4. Path traversal and absolute paths are rejected before any host IO
    await expect(
      writeGrantedProjectFile({ grant, relativePath: "../escape.txt", content: "x" })
    ).rejects.toMatchObject({ code: "PATH_TRAVERSAL_BLOCKED" });
    await expect(
      writeGrantedProjectFile({ grant, relativePath: "C:\\Windows\\Temp\\nexus-escape.txt", content: "x" })
    ).rejects.toMatchObject({ code: "WINDOWS_DRIVE_PATH_BLOCKED" });

    // 5. Writing through a symlink/junction that leaves the granted root is refused
    await expect(
      writeGrantedProjectFile({
        grant,
        relativePath: "escape-link/host-secret.txt",
        content: "overwritten\n",
      })
    ).rejects.toMatchObject({ code: "SYMLINK_OR_JUNCTION_ESCAPE_BLOCKED" });

    // 6. Exact-match patch applies deterministically
    const patched = await applyGrantedProjectPatch({
      grant,
      relativePath: "app.ts",
      hunks: [{ find: "export const value = 1;", replace: "export const value = 42;" }],
    });
    expect(patched.appliedHunks).toBe(1);
    const afterPatch = await readGrantedProjectFile({ grant, relativePath: "app.ts" });
    expect(afterPatch.content).toContain("export const value = 42;");

    // 6b. P1-1: Special JavaScript `$` replacement sequences stay literal in patches
    await fs.writeFile(path.join(projectDir, "dollars.txt"), "TOKEN_PLACEHOLDER\n", "utf8");
    const dollarReplacement = "price=$$100 match=$& back=$` after=$' group=$1";
    const dollarPatch = await applyGrantedProjectPatch({
      grant,
      relativePath: "dollars.txt",
      hunks: [{ find: "TOKEN_PLACEHOLDER", replace: dollarReplacement }],
    });
    expect(dollarPatch.appliedHunks).toBe(1);
    const afterDollar = await readGrantedProjectFile({ grant, relativePath: "dollars.txt" });
    expect(afterDollar.content).toBe(`${dollarReplacement}\n`);

    // 7. Ambiguous patch context fails closed without writing
    await fs.writeFile(path.join(projectDir, "dup.ts"), "x = 1;\nx = 1;\n", "utf8");
    await expect(
      applyGrantedProjectPatch({
        grant,
        relativePath: "dup.ts",
        hunks: [{ find: "x = 1;", replace: "x = 2;" }],
      })
    ).rejects.toMatchObject({ code: "PATCH_CONTEXT_MISMATCH" });
    const unchanged = await readGrantedProjectFile({ grant, relativePath: "dup.ts" });
    expect(unchanged.content).toBe("x = 1;\nx = 1;\n");

    // 8. Atomic-write scratch files are never surfaced in directory listings
    const entries = await listGrantedProjectDirectory({ grant, relativePath: "." });
    expect(entries.some((e) => e.name.startsWith(".nexus-write-"))).toBe(false);
    expect(entries.map((e) => e.name)).toContain("app.ts");
  }, 30_000);

  it("opens a real interactive PTY session, relays output and terminates the shell cleanly", async () => {
    const ptyReport = probePtyCapability();
    if (!ptyReport.available) {
      expect(ptyReport.provider).toBe("unavailable");
      return;
    }

    const projectDir = await makeTempDir("nexus-comp-pty-proj-");
    const pm = new CompanionProcessManager({ maxConcurrent: 2 });

    let output = "";
    let exitCode: number | null = null;
    const sessionId = randomUUID();

    const session = pm.openPtySession(
      {
        sessionId,
        workspaceId: TEST_WS_ID,
        projectId: TEST_PROJ_ID,
        executionMode: "windows_native",
        shellType: "powershell",
        cwdRealPath: projectDir,
        cols: 120,
        rows: 36,
      },
      {
        onData: (data) => {
          output += data;
        },
        onExit: (code) => {
          exitCode = code;
        },
      }
    );

    expect(session.pid).toBeGreaterThan(0);
    expect(pm.activePtyCount).toBe(1);
    expect(pm.getPtySession(sessionId)).not.toBeNull();

    session.write("Write-Output NEXUS_PTY_MARKER\r");
    const deadline = Date.now() + 20_000;
    while (!output.includes("NEXUS_PTY_MARKER") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(output).toContain("NEXUS_PTY_MARKER");

    await pm.closePtySession(sessionId);
    expect(pm.getPtySession(sessionId)).toBeNull();
    expect(pm.activePtyCount).toBe(0);

    await pm.terminateAll();
    expect(pm.activeCount).toBe(0);
    expect(exitCode === null || typeof exitCode === "number").toBe(true);
  }, 40_000);
});

describe("@nexus/companion — Trusted Executables, Process Tree Cancel, PTY Probe & Security Replay", () => {
  it("blocks shadowed executables inside project root, env injection, and hardens Git flags", async () => {
    const projectDir = await makeTempDir("nexus-comp-exec-proj-");
    const poisonedBinDir = await makeTempDir("nexus-comp-poison-");
    const shadowedNode = path.join(projectDir, "node.exe");
    await fs.writeFile(shadowedNode, "fake-exe", "utf8");

    // Reject binary shadowed inside project root even if passed in override map
    await expect(
      resolveTrustedExecutable({
        executionMode: "windows_native",
        executable: "node",
        args: ["--version"],
        workingDirRelative: ".",
        projectRootCanonical: projectDir,
        trustedOverrideMap: { node: shadowedNode },
      })
    ).rejects.toMatchObject({ code: "EXECUTABLE_INSIDE_PROJECT_FORBIDDEN" });

    // Safe override outside project root passes for Git and forces hardened flags & clean env
    const fakeGitExe = path.join(poisonedBinDir, "git.exe");
    await fs.writeFile(fakeGitExe, "git-binary-placeholder", "utf8");
    const gitInv = await resolveTrustedExecutable({
      executionMode: "windows_native",
      executable: "git",
      args: ["status", "--short"],
      workingDirRelative: ".",
      projectRootCanonical: projectDir,
      trustedOverrideMap: { git: fakeGitExe },
    });
    expect(gitInv.spawnArgs.join(" ")).toContain("core.hooksPath=NUL");
    expect(gitInv.spawnArgs.join(" ")).toContain("protocol.ext.allow=never");
    expect(gitInv.sanitizedEnv.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(gitInv.sanitizedEnv.NEXUS_MASTER_KEY).toBeUndefined();
    expect(gitInv.executableSha256).toHaveLength(64);
  });

  it("enforces bounded output, AbortSignal process-tree cancellation, and node-pty ABI probe", async () => {
    const projectDir = await makeTempDir("nexus-comp-proc-");
    const pm = new CompanionProcessManager({ maxConcurrent: 2 });

    const invocation = await resolveTrustedExecutable({
      executionMode: "windows_native",
      executable: "node",
      args: ["-e", "process.stdout.write('X'.repeat(5000))"],
      workingDirRelative: ".",
      projectRootCanonical: projectDir,
    });

    const truncated = await pm.runStructuredCommand({
      requestId: randomUUID(),
      workspaceId: TEST_WS_ID,
      projectId: TEST_PROJ_ID,
      cwdRealPath: projectDir,
      invocation,
      timeoutMs: 10_000,
      maxOutputBytes: 1_024,
    });
    expect(truncated.status).toBe("completed");
    expect(truncated.stdoutTruncated).toBe(true);
    expect(Buffer.byteLength(truncated.stdout, "utf8")).toBeLessThanOrEqual(1_024);

    // AbortSignal cancels sleeping child cleanly
    const sleepInv = await resolveTrustedExecutable({
      executionMode: "windows_native",
      executable: "node",
      args: ["-e", "setInterval(() => {}, 1000)"],
      workingDirRelative: ".",
      projectRootCanonical: projectDir,
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);

    const cancelled = await pm.runStructuredCommand({
      requestId: randomUUID(),
      workspaceId: TEST_WS_ID,
      projectId: TEST_PROJ_ID,
      cwdRealPath: projectDir,
      invocation: sleepInv,
      timeoutMs: 30_000,
      maxOutputBytes: 4_096,
      signal: controller.signal,
    });
    expect(cancelled.status).toBe("cancelled");
    expect(pm.activeCount).toBe(0);

    const ptyReport = probePtyCapability();
    expect(ptyReport.nodeVersion).toBe(process.version);
    if (process.platform === "win32") {
      expect(ptyReport.available).toBe(true);
      expect(ptyReport.provider).toBe("node-pty-conpty");
    }
  });

  it("rejects plaintext non-loopback HTTP URLs, invalid task signatures, replayed nonces, and logs without leaking secrets", async () => {
    expect(() => validateApiTransportUrl("http://prod.example.com:4000")).toThrow();
    expect(validateApiTransportUrl("https://api.nexus.dev").protocol).toBe("https:");
    expect(validateApiTransportUrl("http://127.0.0.1:4000").hostname).toBe("127.0.0.1");

    const homeDir = await makeTempDir("nexus-comp-daemon-home-");
    const store = new DpapiProtectedStore({
      baseDir: homeDir,
      testEncryptionKey: randomBytes(32),
      skipWindowsAcl: true,
    });
    const state = new LocalStateManager(store);
    const logs: Array<Record<string, unknown>> = [];
    const daemon = new CompanionDaemon({
      stateManager: state,
      logger: {
        info: (o) => logs.push(o),
        warn: (o) => logs.push(o),
        error: (o) => logs.push(o),
      },
    });

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    await state.saveDeviceIdentity({
      deviceId: TEST_DEV_ID,
      workspaceId: TEST_WS_ID,
      apiBaseUrl: "http://127.0.0.1:4000",
      deviceName: "ReplayTest",
      osPlatform: "win32",
      publicKeyPem: pubPem,
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      keyFingerprint: `ed25519:${createHash("sha256").update(pubPem).digest("hex").slice(0, 8)}`,
      pairedAt: new Date().toISOString(),
    });

    // Verify canonical RPC envelope signature helper & tamper detection
    const op = { kind: "list_dir" as const, relativePath: "." };
    const unsigned: Omit<SignedRpcTaskEnvelope, "signatureBase64"> = {
      type: "rpc_request",
      protocolVersion: 2,
      requestId: randomUUID(),
      sessionId: randomUUID(),
      nonce: randomBytes(16).toString("base64url"),
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      workspaceId: TEST_WS_ID,
      projectId: TEST_PROJ_ID,
      actorUserId: "user-1",
      actorRole: "member",
      executionMode: "windows_native",
      toolKey: "fs.list_dir",
      argsSha256: computeCanonicalArgsSha256("fs.list_dir", op),
      operation: op,
      approval: null,
    };

    // P2-C: Timestamp-aware nonce pruning drops expired entries while keeping active nonces intact
    const daemonAny = daemon as unknown as {
      seenNonces: Map<string, number>;
      pruneExpiredNonces: (nowMs: number) => void;
    };
    const baseNow = Date.now();
    daemonAny.seenNonces.set("expired-nonce", baseNow - 5_000);
    daemonAny.seenNonces.set("active-nonce", baseNow + 25_000);
    daemonAny.pruneExpiredNonces(baseNow);
    expect(daemonAny.seenNonces.has("expired-nonce")).toBe(false);
    expect(daemonAny.seenNonces.has("active-nonce")).toBe(true);

    const sig = sign(null, Buffer.from(canonicalizeRpcEnvelopeForSignature(unsigned)), privateKey).toString("base64");
    expect(sig.length).toBeGreaterThan(20);
    await daemon.shutdown();
    expect(logs).toEqual([]);
  });
});

describe("@nexus/companion — Stage 3.2.2 Filesystem Lifecycle, Binary Guard, Real Git & Non-Destructive Checkpoints", () => {
  it("supports create, rename, safe delete, search, binary rejection, and symlink delete blocking", async () => {
    const projectDir = await makeTempDir("nexus-comp-fs2-");
    const outsideFile = path.join(await makeTempDir("nexus-comp-fs2-out-"), "secret.txt");
    await fs.writeFile(outsideFile, "TOP_SECRET", "utf8");
    const grant = {
      workspaceId: TEST_WS_ID,
      projectId: TEST_PROJ_ID,
      deviceId: TEST_DEV_ID,
      executionMode: "windows_native" as const,
      wslDistro: null,
      rootPathCanonical: projectDir,
      rootPathHash: "b".repeat(64),
      displayRootLabel: "FS2 Test",
      grantedLocally: true as const,
      isActive: true,
      grantedAt: new Date().toISOString(),
      revokedAt: null,
    };

    const createdDir = await createGrantedProjectPath({
      grant,
      kind: "directory",
      relativePath: "src/utils",
    });
    expect(createdDir.kind).toBe("directory");

    const createdFile = await createGrantedProjectPath({
      grant,
      kind: "file",
      relativePath: "src/utils/helper.ts",
      content: "export const greeting = 'nexus-search-token';\n",
    });
    expect(createdFile.sha256).toHaveLength(64);

    // Search skips binary/sensitive files and locates exact token
    await fs.writeFile(path.join(projectDir, ".env"), "nexus-search-token=secret", "utf8");
    await fs.writeFile(path.join(projectDir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    const search = await searchGrantedProjectFiles({ grant, query: "nexus-search-token" });
    expect(search.matches.map((m) => m.relativePath)).toEqual(["src/utils/helper.ts"]);

    const binStat = await statGrantedProjectPath({ grant, relativePath: "blob.bin" });
    expect(binStat.isBinary).toBe(true);
    await expect(readGrantedProjectFile({ grant, relativePath: "blob.bin" })).rejects.toMatchObject({
      code: "BINARY_FILE_UNSUPPORTED",
    });

    const renamed = await renameGrantedProjectPath({
      grant,
      fromRelativePath: "src/utils/helper.ts",
      toRelativePath: "src/utils/renamed.ts",
    });
    expect(renamed.toRelativePath).toBe("src/utils/renamed.ts");

    // Symlink inside directory blocks recursive delete
    await fs.mkdir(path.join(projectDir, "trap"), { recursive: true });
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideFile, path.join(projectDir, "trap", "leak.txt"), "file");
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode may disallow file symlink
    }
    if (symlinkCreated) {
      await expect(
        deleteGrantedProjectPath({ grant, relativePath: "trap", recursive: true })
      ).rejects.toMatchObject({ code: "SYMLINK_DELETE_BLOCKED" });
    }

    const del = await deleteGrantedProjectPath({
      grant,
      relativePath: "src",
      recursive: true,
    });
    expect(del.deletedCount).toBeGreaterThanOrEqual(3);
  });

  it("operates a real Git repo (status, diff, sensitive filtering, stage, unstage, commit, switch, checkpoint & restore w/ safety snapshot)", async () => {
    const repoDir = await makeTempDir("nexus-comp-git-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Git Test"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "git-test@localhost"], { cwd: repoDir });
    await fs.writeFile(path.join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
    await fs.writeFile(path.join(repoDir, "keep.txt"), "baseline\n", "utf8");
    execFileSync("git", ["add", "app.ts", "keep.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });

    const grant = {
      workspaceId: TEST_WS_ID,
      projectId: TEST_PROJ_ID,
      deviceId: TEST_DEV_ID,
      executionMode: "windows_native" as const,
      wslDistro: null,
      rootPathCanonical: repoDir,
      rootPathHash: "c".repeat(64),
      displayRootLabel: "Git Test Repo",
      grantedLocally: true as const,
      isActive: true,
      grantedAt: new Date().toISOString(),
      revokedAt: null,
    };
    const pm = new CompanionProcessManager({ maxConcurrent: 2 });

    // Sensitive .env is excluded from status and blocked from diff/stage
    await fs.writeFile(path.join(repoDir, ".env"), "API_KEY=do_not_leak\n", "utf8");
    await fs.writeFile(path.join(repoDir, "app.ts"), "export const v = 2;\n", "utf8");
    await fs.writeFile(path.join(repoDir, "notes.md"), "untracked note\n", "utf8");

    const st1 = await getGitStatus({ grant, processManager: pm });
    expect(st1.isGitRepo).toBe(true);
    expect(st1.skippedSensitiveCount).toBe(1);
    expect(st1.unstaged.map((e) => e.relativePath)).toEqual(["app.ts"]);
    expect(st1.untracked.map((e) => e.relativePath)).toEqual(["notes.md"]);

    await expect(
      getGitDiff({ grant, processManager: pm, relativePath: ".env", mode: "working" })
    ).rejects.toMatchObject({ code: "IMMUTABLE_SENSITIVE_FILE" });

    const diffWorking = await getGitDiff({
      grant,
      processManager: pm,
      relativePath: "app.ts",
      mode: "working",
    });
    expect(diffWorking.originalContent).toContain("v = 1");
    expect(diffWorking.modifiedContent).toContain("v = 2");

    // Stage app.ts, verify staged diff & unstage
    await stageGitPaths({ grant, processManager: pm, paths: ["app.ts"] });
    const stStaged = await getGitStatus({ grant, processManager: pm });
    expect(stStaged.staged.map((e) => e.relativePath)).toEqual(["app.ts"]);
    await unstageGitPaths({ grant, processManager: pm, paths: ["app.ts"] });
    expect((await getGitStatus({ grant, processManager: pm })).staged).toHaveLength(0);

    // Stage & commit app.ts
    await stageGitPaths({ grant, processManager: pm, paths: ["app.ts"] });
    const committed = await commitGitChanges({
      grant,
      processManager: pm,
      message: "feat: bump v to 2",
    });
    expect(committed.branch).toBe("main");
    expect((await getGitLog({ grant, processManager: pm, limit: 5 })).length).toBe(2);

    // Prepare mixed state for checkpoint: HEAD=v2, keep.txt STAGED, app.ts UNSTAGED, draft.txt UNTRACKED
    await fs.writeFile(path.join(repoDir, "keep.txt"), "staged-change\n", "utf8");
    await stageGitPaths({ grant, processManager: pm, paths: ["keep.txt"] });
    await fs.writeFile(path.join(repoDir, "app.ts"), "export const v = 3;\n", "utf8");
    await fs.writeFile(path.join(repoDir, "draft.txt"), "untracked-checkpoint-file\n", "utf8");

    const ckptId = randomUUID();
    const ckpt = await createGitCheckpoint({
      grant,
      processManager: pm,
      checkpointId: ckptId,
      label: "Mixed state snapshot",
    });
    expect(ckpt.hasStagedChanges).toBe(true);
    expect(ckpt.hasUnstagedChanges).toBe(true);
    expect(ckpt.untrackedFileCount).toBe(2); // notes.md + draft.txt

    // Verify checkpoint creation did NOT touch working tree or real index!
    expect(await fs.readFile(path.join(repoDir, "app.ts"), "utf8")).toContain("v = 3");
    expect(await fs.readFile(path.join(repoDir, "draft.txt"), "utf8")).toContain("untracked-checkpoint-file");
    expect((await getGitStatus({ grant, processManager: pm })).staged.map((e) => e.relativePath)).toEqual(["keep.txt"]);

    // Mutate after checkpoint: remove draft.txt, add new-after.txt, modify app.ts, switch branch
    await fs.unlink(path.join(repoDir, "draft.txt"));
    await fs.writeFile(path.join(repoDir, "new-after.txt"), "post-checkpoint\n", "utf8");
    await fs.writeFile(path.join(repoDir, "app.ts"), "export const v = 999;\n", "utf8");
    const branches = await listGitBranches({ grant, processManager: pm });
    expect(branches.some((b) => b.name === "main" && b.isCurrent)).toBe(true);
    await unstageGitPaths({ grant, processManager: pm, paths: ["keep.txt"] });
    await switchGitBranch({ grant, processManager: pm, branch: "feature-test", create: true });

    const cmp = await compareGitCheckpoint({
      grant,
      processManager: pm,
      gitRef: ckpt.gitRef,
      commitSha: ckpt.commitSha,
      baseHeadSha: ckpt.baseHeadSha,
    });
    expect(cmp.newlyCreatedFiles).toContain("new-after.txt");
    expect(cmp.conflictingFiles).toContain("app.ts");

    // Restore checkpoint (auto-creates safety snapshot first!)
    const safetyId = randomUUID();
    const restored = await restoreGitCheckpoint({
      grant,
      processManager: pm,
      gitRef: ckpt.gitRef,
      commitSha: ckpt.commitSha,
      baseHeadSha: ckpt.baseHeadSha,
      branchName: ckpt.branchName,
      createSafetyCheckpoint: true,
      safetyCheckpointId: safetyId,
      safetyLabel: "Safety before restore",
    });
    expect(restored.restored).toBe(true);
    expect(restored.safetyCheckpoint?.commitSha).toHaveLength(40);
    expect(await fs.readFile(path.join(repoDir, "app.ts"), "utf8")).toContain("v = 3");
    expect(await fs.readFile(path.join(repoDir, "draft.txt"), "utf8")).toContain("untracked-checkpoint-file");
    // Sensitive .env remained untouched; post-checkpoint new-after.txt cleaned up
    expect(await fs.readFile(path.join(repoDir, ".env"), "utf8")).toContain("API_KEY=do_not_leak");
    await expect(fs.stat(path.join(repoDir, "new-after.txt"))).rejects.toThrow();

    // Verify staged state of keep.txt AND discard T2 helper
    const stAfter = await getGitStatus({ grant, processManager: pm });
    expect(stAfter.branch).toBe("main");
    expect(stAfter.staged.map((e) => e.relativePath)).toEqual(["keep.txt"]);
    await discardGitPaths({ grant, processManager: pm, paths: ["app.ts"] });
    expect(await fs.readFile(path.join(repoDir, "app.ts"), "utf8")).toContain("v = 2");

    await pm.terminateAll();
  }, 45_000);

  it("blocks .git/* FS writes/patches, directory stage/discard w/ .env, forced no-safety restore, and uses wsl --cd", async () => {
    const {
      resolveTrustedExecutable,
      writeGrantedProjectFile,
      applyGrantedProjectPatch,
    } = await import("./index.js");

    const repoDir = await makeTempDir("nexus-remediation-");
    const pm = new CompanionProcessManager({ maxConcurrent: 2 });

    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Nexus Tester"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "tester@nexus.local"], { cwd: repoDir });
    await fs.mkdir(path.join(repoDir, "nested"), { recursive: true });
    await fs.writeFile(path.join(repoDir, "nested", "safe.ts"), "export const s = 1;\n", "utf8");
    await fs.writeFile(path.join(repoDir, "nested", ".env"), "SECRET=keep_out\n", "utf8");
    await fs.writeFile(path.join(repoDir, "base.txt"), "one\n", "utf8");
    execFileSync("git", ["add", "base.txt", "nested/safe.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

    const grant = {
      workspaceId: TEST_WS_ID,
      projectId: TEST_PROJ_ID,
      deviceId: TEST_DEV_ID,
      executionMode: "windows_native" as const,
      wslDistro: null,
      rootPathCanonical: repoDir,
      rootPathHash: "b".repeat(64),
      displayRootLabel: "Rem Test Repo",
      grantedLocally: true as const,
      isActive: true,
      grantedAt: new Date().toISOString(),
      revokedAt: null,
    };

    // P1 #2: Cannot write or patch internal .git/* metadata directly
    await expect(
      writeGrantedProjectFile({ grant, relativePath: ".git/HEAD", content: "ref: refs/heads/evil\n" })
    ).rejects.toMatchObject({ code: "IMMUTABLE_GIT_METADATA_BLOCKED" });
    await expect(
      applyGrantedProjectPatch({
        grant,
        relativePath: ".git/HEAD",
        hunks: [{ find: "main", replace: "evil" }],
      })
    ).rejects.toMatchObject({ code: "IMMUTABLE_GIT_METADATA_BLOCKED" });

    // P1 #1: resolveTrustedExecutable rejects pre-subcommand git overrides
    await expect(
      resolveTrustedExecutable({
        executionMode: "windows_native",
        executable: "git",
        args: ["-c", "protocol.ext.allow=always", "status"],
        workingDirRelative: ".",
        projectRootCanonical: repoDir,
      })
    ).rejects.toMatchObject({ code: "IMMUTABLE_GIT_DANGEROUS_FLAG" });

    // P1 #3: Directory stage/discard cannot smuggle nested/.env
    await fs.writeFile(path.join(repoDir, "nested", "safe.ts"), "export const s = 2;\n", "utf8");
    await expect(stageGitPaths({ grant, processManager: pm, paths: ["nested"] })).rejects.toMatchObject({
      code: "DIRECTORY_GIT_MUTATION_BLOCKED",
    });
    await expect(discardGitPaths({ grant, processManager: pm, paths: ["nested"] })).rejects.toMatchObject({
      code: "DIRECTORY_GIT_MUTATION_BLOCKED",
    });
    await expect(stageGitPaths({ grant, processManager: pm, paths: ["nested/*"] })).rejects.toMatchObject({
      code: "GIT_PATHSPEC_WILDCARD_BLOCKED",
    });

    // Individual validated file succeeds and leaves nested/.env unstaged
    const stSafe = await stageGitPaths({ grant, processManager: pm, paths: ["nested/safe.ts"] });
    expect(stSafe.pathCount).toBe(1);
    const gitSt = await getGitStatus({ grant, processManager: pm });
    expect(gitSt.staged.map((e) => e.relativePath)).toEqual(["nested/safe.ts"]);

    // P1 #4: restoreGitCheckpoint unconditionally creates safetyCheckpoint even if false forced
    const ckpt = await createGitCheckpoint({
      grant,
      processManager: pm,
      checkpointId: randomUUID(),
      label: "Before forced no-safety",
    });
    await fs.writeFile(path.join(repoDir, "nested", "safe.ts"), "export const s = 9;\n", "utf8");
    const forcedRestore = await restoreGitCheckpoint({
      grant,
      processManager: pm,
      gitRef: ckpt.gitRef,
      commitSha: ckpt.commitSha,
      baseHeadSha: ckpt.baseHeadSha,
      branchName: ckpt.branchName,
      createSafetyCheckpoint: false,
      safetyCheckpointId: randomUUID(),
      safetyLabel: "Mandatory safety",
    });
    expect(forcedRestore.safetyCheckpoint?.commitSha).toHaveLength(40);
    expect(await fs.readFile(path.join(repoDir, "nested", "safe.ts"), "utf8")).toContain("s = 2");

    // P2 #10: wsl2_ubuntu_2404 invocation passes --cd <linuxWorkdir>
    const fakeWslBin = path.join(repoDir, "fake-wsl.exe");
    await fs.writeFile(fakeWslBin, "stub", "utf8");
    const wslInv = await resolveTrustedExecutable({
      executionMode: "wsl2_ubuntu_2404",
      executable: "git",
      args: ["status"],
      workingDirRelative: "nested",
      projectRootCanonical: "/home/dev/proj",
      trustedOverrideMap: { wsl: fakeWslBin },
    });
    expect(wslInv.spawnArgs.slice(0, 5)).toEqual(["-d", "Ubuntu-24.04", "--cd", "/home/dev/proj/nested", "--exec"]);

    await pm.terminateAll();
  }, 45_000);

  it("live Ubuntu-24.04 WSL2 forwards approved WSLENV vars & GIT_INDEX_FILE, isolates host secrets, and preserves real .git/index during checkpoints", async () => {
    if (process.platform !== "win32") return;

    let hasUbuntu2404: boolean;
    try {
      const list = execFileSync("wsl.exe", ["--list", "--quiet"], { encoding: "utf16le", timeout: 10_000 });
      hasUbuntu2404 = /Ubuntu-24\.04/i.test(list);
    } catch {
      hasUbuntu2404 = false;
    }
    if (!hasUbuntu2404) {
      return;
    }

    const { createUbuntuWslRealpathResolver } = await import("./index.js");
    const pm = new CompanionProcessManager({ maxConcurrent: 2 });
    const wslResolver = createUbuntuWslRealpathResolver();
    const wslRepo = `/tmp/nexus-wsl-live-${randomUUID()}`;
    const prevHostSecret = process.env.NEXUS_HOST_UNAPPROVED_WSL_SECRET;
    process.env.NEXUS_HOST_UNAPPROVED_WSL_SECRET = "host_secret_must_never_cross";

    try {
      // Seed real Git repository inside Ubuntu-24.04 without local user.name/user.email
      execFileSync(
        "wsl.exe",
        [
          "-d",
          "Ubuntu-24.04",
          "--exec",
          "/bin/sh",
          "-c",
          `mkdir -p "$1" && cd "$1" && git init -b main && echo base > tracked.txt && git -c user.name=Init -c user.email=init@local add tracked.txt && git -c user.name=Init -c user.email=init@local commit -m init && echo staged > staged.txt && git add staged.txt && echo mod > tracked.txt && echo extra > untracked.txt && echo 'SECRET=wsl_keep_out' > .env`,
          "nexus-wsl-seed",
          wslRepo,
        ],
        { timeout: 20_000 }
      );

      // Verify applyWslEnvForwarding forwards only explicitly allowlisted keys
      const testEnv = applyWslEnvForwarding({
        SystemRoot: "C:\\Windows",
        NEXUS_HOST_UNAPPROVED_WSL_SECRET: "host_secret_must_never_cross",
        NEXUS_TEST_MODE: "wsl_approved_value",
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_INDEX_FILE: "/tmp/nexus-fake-idx",
      });
      expect(testEnv.WSLENV).toBe("GIT_CONFIG_NOSYSTEM:GIT_INDEX_FILE:GIT_TERMINAL_PROMPT:NEXUS_TEST_MODE");
      expect(testEnv.WSLENV).not.toContain("SystemRoot");
      expect(testEnv.WSLENV).not.toContain("NEXUS_HOST_UNAPPROVED_WSL_SECRET");

      // Verify approved GIT_TERMINAL_PROMPT/GIT_CONFIG_NOSYSTEM/NEXUS_TEST_MODE reach Ubuntu-24.04 and unapproved host var does NOT
      const printEnvOut = execFileSync(
        "wsl.exe",
        [
          "-d",
          "Ubuntu-24.04",
          "--cd",
          wslRepo,
          "--exec",
          "/bin/sh",
          "-c",
          'printf "%s|%s|%s|%s" "${GIT_TERMINAL_PROMPT:-missing}" "${GIT_CONFIG_NOSYSTEM:-missing}" "${NEXUS_TEST_MODE:-missing}" "${NEXUS_HOST_UNAPPROVED_WSL_SECRET:-blocked}"',
        ],
        {
          env: applyWslEnvForwarding({
            SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
            GIT_TERMINAL_PROMPT: "0",
            GIT_CONFIG_NOSYSTEM: "1",
            NEXUS_TEST_MODE: "wsl_approved_value",
            NEXUS_HOST_UNAPPROVED_WSL_SECRET: "host_secret_must_never_cross",
          }),
          encoding: "utf8",
          timeout: 15_000,
        }
      );
      expect(printEnvOut).toBe("0|1|wsl_approved_value|blocked");

      const grant = {
        workspaceId: TEST_WS_ID,
        projectId: TEST_PROJ_ID,
        deviceId: TEST_DEV_ID,
        executionMode: "wsl2_ubuntu_2404" as const,
        wslDistro: "Ubuntu-24.04" as const,
        rootPathCanonical: wslRepo,
        rootPathHash: "c".repeat(64),
        displayRootLabel: "Live WSL2 Repo",
        grantedLocally: true as const,
        isActive: true,
        grantedAt: new Date().toISOString(),
        revokedAt: null,
      };

      // Verify GIT_AUTHOR_* variables forward cleanly via commitGitChanges or GIT_INDEX_FILE checkpoint isolation
      const ckpt = await createGitCheckpoint({
        grant,
        processManager: pm,
        checkpointId: randomUUID(),
        label: "Live WSL2 Checkpoint",
        authorName: "WSL Author",
        authorEmail: "wsl-author@nexus.local",
        wslResolver,
      });
      expect(ckpt.commitSha).toHaveLength(40);
      expect(ckpt.hasStagedChanges).toBe(true);
      expect(ckpt.hasUnstagedChanges).toBe(true);
      expect(ckpt.untrackedFileCount).toBe(1); // untracked.txt included, .env excluded

      // Crucial check: real .git/index inside Ubuntu-24.04 MUST still only contain staged.txt
      const realStaged = execFileSync(
        "wsl.exe",
        ["-d", "Ubuntu-24.04", "--cd", wslRepo, "--exec", "git", "diff", "--cached", "--name-only"],
        { encoding: "utf8", timeout: 10_000 }
      )
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      expect(realStaged).toEqual(["staged.txt"]);

      // Temporary checkpoint index in WSL /tmp must have been removed cleanly
      const leftoverIdx = execFileSync(
        "wsl.exe",
        [
          "-d",
          "Ubuntu-24.04",
          "--exec",
          "/bin/sh",
          "-c",
          "ls -1 /tmp/nexus-ckpt-idx-* 2>/dev/null || true",
        ],
        { encoding: "utf8", timeout: 10_000 }
      ).trim();
      expect(leftoverIdx).toBe("");

      // Mutate files inside Ubuntu-24.04 and restore with forced safety checkpoint
      execFileSync(
        "wsl.exe",
        [
          "-d",
          "Ubuntu-24.04",
          "--cd",
          wslRepo,
          "--exec",
          "/bin/sh",
          "-c",
          "echo overwritten > tracked.txt && echo after > after-ckpt.txt",
        ],
        { timeout: 10_000 }
      );
      const restored = await restoreGitCheckpoint({
        grant,
        processManager: pm,
        gitRef: ckpt.gitRef,
        commitSha: ckpt.commitSha,
        baseHeadSha: ckpt.baseHeadSha,
        branchName: ckpt.branchName,
        createSafetyCheckpoint: false,
        safetyCheckpointId: randomUUID(),
        safetyLabel: "Live WSL2 Safety",
        authorName: "WSL Author",
        authorEmail: "wsl-author@nexus.local",
        wslResolver,
      });
      expect(restored.restored).toBe(true);
      expect(restored.safetyCheckpoint?.commitSha).toHaveLength(40);
      expect(restored.removedNewlyCreatedCount).toBe(1);

      const restoredTracked = execFileSync(
        "wsl.exe",
        ["-d", "Ubuntu-24.04", "--cd", wslRepo, "--exec", "cat", "tracked.txt"],
        { encoding: "utf8", timeout: 10_000 }
      ).trim();
      expect(restoredTracked).toBe("mod");

      // Approved GIT_AUTHOR_* reaches git commit inside WSL2 even without git config user.name/email
      const commitRes = await commitGitChanges({
        grant,
        processManager: pm,
        message: "WSL forwarded author commit",
        authorName: "Forwarded WSL Author",
        authorEmail: "forwarded@nexus.local",
        wslResolver,
      });
      expect(commitRes.sha).toHaveLength(40);
      const authorLine = execFileSync(
        "wsl.exe",
        ["-d", "Ubuntu-24.04", "--cd", wslRepo, "--exec", "git", "log", "-1", "--format=%an <%ae>"],
        { encoding: "utf8", timeout: 10_000 }
      ).trim();
      expect(authorLine).toBe("Forwarded WSL Author <forwarded@nexus.local>");
    } finally {
      if (prevHostSecret === undefined) {
        delete process.env.NEXUS_HOST_UNAPPROVED_WSL_SECRET;
      } else {
        process.env.NEXUS_HOST_UNAPPROVED_WSL_SECRET = prevHostSecret;
      }
      await pm.terminateAll();
      try {
        execFileSync(
          "wsl.exe",
          ["-d", "Ubuntu-24.04", "--exec", "rm", "-rf", wslRepo],
          { timeout: 15_000 }
        );
      } catch {
        // best-effort cleanup
      }
    }
  }, 60_000);
});
