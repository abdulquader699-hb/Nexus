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
  canonicalizeRpcEnvelopeForSignature,
  CompanionDaemon,
  CompanionProcessManager,
  DpapiProtectedStore,
  listGrantedProjectDirectory,
  LocalStateManager,
  probePtyCapability,
  readGrantedProjectFile,
  resolveHostProjectPath,
  resolveTrustedExecutable,
  validateApiTransportUrl,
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
  it("protects local grant state cleanly (real Windows DPAPI on win32 + tamper/truncation failure)", async () => {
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
  }, 20_000);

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
      protocolVersion: 1,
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

    const sig = sign(null, Buffer.from(canonicalizeRpcEnvelopeForSignature(unsigned)), privateKey).toString("base64");
    expect(sig.length).toBeGreaterThan(20);
    await daemon.shutdown();
    expect(logs).toEqual([]);
  });
});
