import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const STORE_AAD = Buffer.from("nexus:companion:dpapi:v1", "utf8");
const STORE_FORMAT_VERSION = 1;

export class CompanionStoreError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "CompanionStoreError";
    this.code = code;
  }
}

interface EncryptedStoreEnvelope {
  version: number;
  protection: "dpapi" | "aes-256-gcm";
  ivBase64?: string;
  tagBase64?: string;
  payloadBase64: string;
  sha256: string;
}

export interface DpapiProtectedStoreOptions {
  baseDir?: string;
  /** Optional 32-byte key for deterministic unit/non-Windows tests without spawning PowerShell DPAPI. */
  testEncryptionKey?: Buffer;
  /** Disable spawning external icacls.exe on Windows in hermetic filesystem tests if needed. */
  skipWindowsAcl?: boolean;
}

export function resolveDefaultCompanionHome(): string {
  const envOverride = process.env.NEXUS_COMPANION_HOME?.trim();
  if (envOverride) {
    return path.resolve(envOverride);
  }
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
    return path.win32.join(localAppData, "nexus-companion");
  }
  return path.join(os.homedir(), ".nexus-companion");
}

function resolveTrustedWindowsBinary(relativeFromSystem32: string): string {
  const sysRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
  return path.win32.join(sysRoot, "System32", relativeFromSystem32);
}

async function runWindowsCommandWithStdin(
  executablePath: string,
  args: string[],
  stdinText?: string
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const sysRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
    const child = spawn(executablePath, args, {
      shell: false,
      windowsHide: true,
      env: {
        SystemRoot: sysRoot,
        COMSPEC: path.win32.join(sysRoot, "System32", "cmd.exe"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new CompanionStoreError("DPAPI helper command timed out.", "DPAPI_TIMEOUT"));
    }, 15_000);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(
        new CompanionStoreError(`DPAPI helper failed to start: ${err.message}`, "DPAPI_SPAWN_FAILED")
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code !== 0) {
        rejectPromise(
          new CompanionStoreError(
            `DPAPI helper exited with code ${code}: ${stderr.trim() || "unknown error"}`,
            "DPAPI_EXEC_FAILED"
          )
        );
        return;
      }
      resolvePromise({ stdout, stderr });
    });

    if (stdinText !== undefined) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}

async function protectBytesWithWindowsDpapi(plainBytes: Buffer): Promise<string> {
  const psExe = resolveTrustedWindowsBinary("WindowsPowerShell\\v1.0\\powershell.exe");
  const entropyB64 = STORE_AAD.toString("base64");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$rawB64 = [Console]::In.ReadToEnd().Trim()",
    "$bytes = [Convert]::FromBase64String($rawB64)",
    `$entropy = [Convert]::FromBase64String('${entropyB64}')`,
    "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($enc))",
  ].join("; ");

  const { stdout } = await runWindowsCommandWithStdin(
    psExe,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    plainBytes.toString("base64")
  );
  const b64 = stdout.trim();
  if (!b64) {
    throw new CompanionStoreError("Windows DPAPI Protect returned empty ciphertext.", "DPAPI_EMPTY_OUTPUT");
  }
  return b64;
}

async function unprotectBytesWithWindowsDpapi(cipherBase64: string): Promise<Buffer> {
  const psExe = resolveTrustedWindowsBinary("WindowsPowerShell\\v1.0\\powershell.exe");
  const entropyB64 = STORE_AAD.toString("base64");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$cipherB64 = [Console]::In.ReadToEnd().Trim()",
    "$cipher = [Convert]::FromBase64String($cipherB64)",
    `$entropy = [Convert]::FromBase64String('${entropyB64}')`,
    "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($cipher, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($plain))",
  ].join("; ");

  const { stdout } = await runWindowsCommandWithStdin(
    psExe,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    cipherBase64
  );
  const b64 = stdout.trim();
  if (!b64) {
    throw new CompanionStoreError("Windows DPAPI Unprotect returned empty plaintext.", "DPAPI_UNPROTECT_EMPTY");
  }
  return Buffer.from(b64, "base64");
}

/**
 * Atomic, ACL-hardened, integrity-verified local store sealed with Windows DPAPI
 * (DataProtectionScope.CurrentUser) on Windows 11, or injected 256-bit AES-GCM key in tests.
 */
export class DpapiProtectedStore {
  readonly baseDir: string;
  private readonly testKey?: Buffer;
  private readonly skipWindowsAcl: boolean;
  private readonly verifiedReadCache = new Map<string, { rawSha256: string; plainJsonText: string }>();
  private readonly inFlightReads = new Map<string, Promise<string>>();

  constructor(options?: DpapiProtectedStoreOptions) {
    this.baseDir = path.resolve(options?.baseDir ?? resolveDefaultCompanionHome());
    this.testKey = options?.testEncryptionKey;
    this.skipWindowsAcl = options?.skipWindowsAcl === true;

    if (this.testKey && this.testKey.length !== 32) {
      throw new CompanionStoreError("testEncryptionKey must be exactly 32 bytes.", "INVALID_STORE_KEY");
    }
  }

  getStateFilePath(filename = "companion-state.dat"): string {
    if (!/^[a-zA-Z0-9._-]+$/.test(filename) || filename.includes("..")) {
      throw new CompanionStoreError("Invalid state filename.", "INVALID_FILENAME");
    }
    return path.join(this.baseDir, filename);
  }

  private async ensureHardenedDir(): Promise<void> {
    await fs.mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(this.baseDir);
    if (stat.isSymbolicLink()) {
      throw new CompanionStoreError(
        "Companion storage directory cannot be a symlink or junction.",
        "STORE_SYMLINK_FORBIDDEN"
      );
    }

    if (process.platform !== "win32") {
      await fs.chmod(this.baseDir, 0o700);
      return;
    }

    if (!this.skipWindowsAcl) {
      const userName = process.env.USERNAME?.trim();
      if (userName && /^[a-zA-Z0-9._ -]+$/.test(userName)) {
        const icaclsExe = resolveTrustedWindowsBinary("icacls.exe");
        await runWindowsCommandWithStdin(icaclsExe, [
          this.baseDir,
          "/inheritance:r",
          "/grant:r",
          `${userName}:(OI)(CI)F`,
        ]).catch(() => undefined);
      }
    }
  }

  private async hardenFilePermissions(filePath: string): Promise<void> {
    if (process.platform !== "win32") {
      await fs.chmod(filePath, 0o600);
      return;
    }
    if (!this.skipWindowsAcl) {
      const userName = process.env.USERNAME?.trim();
      if (userName && /^[a-zA-Z0-9._ -]+$/.test(userName)) {
        const icaclsExe = resolveTrustedWindowsBinary("icacls.exe");
        await runWindowsCommandWithStdin(icaclsExe, [
          filePath,
          "/inheritance:r",
          "/grant:r",
          `${userName}:F`,
        ]).catch(() => undefined);
      }
    }
  }

  async writeJson<T>(data: T, filename = "companion-state.dat"): Promise<void> {
    await this.ensureHardenedDir();
    const targetPath = this.getStateFilePath(filename);
    const plainBytes = Buffer.from(JSON.stringify(data), "utf8");
    const sha256 = createHash("sha256").update(plainBytes).digest("hex");

    let envelope: EncryptedStoreEnvelope;
    if (this.testKey) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", this.testKey, iv);
      cipher.setAAD(STORE_AAD);
      const enc = Buffer.concat([cipher.update(plainBytes), cipher.final()]);
      const tag = cipher.getAuthTag();
      envelope = {
        version: STORE_FORMAT_VERSION,
        protection: "aes-256-gcm",
        ivBase64: iv.toString("base64"),
        tagBase64: tag.toString("base64"),
        payloadBase64: enc.toString("base64"),
        sha256,
      };
    } else if (process.platform === "win32") {
      const payloadBase64 = await protectBytesWithWindowsDpapi(plainBytes);
      envelope = {
        version: STORE_FORMAT_VERSION,
        protection: "dpapi",
        payloadBase64,
        sha256,
      };
    } else {
      throw new CompanionStoreError(
        "DPAPI protection requires Windows 11 or explicit 32-byte key configuration.",
        "DPAPI_UNSUPPORTED_PLATFORM"
      );
    }

    const tempPath = `${targetPath}.${randomBytes(8).toString("hex")}.tmp`;
    const envelopeJson = JSON.stringify(envelope);
    const handle = await fs.open(tempPath, "wx", 0o600);
    try {
      await handle.writeFile(envelopeJson, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await this.hardenFilePermissions(tempPath);
    await fs.rename(tempPath, targetPath);
    this.verifiedReadCache.set(targetPath, {
      rawSha256: createHash("sha256").update(envelopeJson, "utf8").digest("hex"),
      plainJsonText: plainBytes.toString("utf8"),
    });
  }

  async readJson<T>(filename = "companion-state.dat"): Promise<T | null> {
    const targetPath = this.getStateFilePath(filename);
    let raw: string;
    try {
      const st = await fs.lstat(targetPath);
      if (st.isSymbolicLink()) {
        throw new CompanionStoreError("Companion store file cannot be a symlink.", "STORE_SYMLINK_FORBIDDEN");
      }
      if (st.size === 0) {
        throw new CompanionStoreError("Companion store file is zero-byte truncated.", "CORRUPTED_LOCAL_STORE");
      }
      raw = await fs.readFile(targetPath, "utf8");
    } catch (err) {
      this.verifiedReadCache.delete(targetPath);
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }

    const rawSha256 = createHash("sha256").update(raw, "utf8").digest("hex");
    const cached = this.verifiedReadCache.get(targetPath);
    if (cached && cached.rawSha256 === rawSha256) {
      return JSON.parse(cached.plainJsonText) as T;
    }

    const inflightKey = `${targetPath}:${rawSha256}`;
    let pending = this.inFlightReads.get(inflightKey);
    if (!pending) {
      pending = (async () => {
        try {
          const plainJsonText = await this.decryptAndVerifyEnvelope(raw);
          this.verifiedReadCache.set(targetPath, { rawSha256, plainJsonText });
          return plainJsonText;
        } finally {
          this.inFlightReads.delete(inflightKey);
        }
      })();
      this.inFlightReads.set(inflightKey, pending);
    }

    const plainJsonText = await pending;
    return JSON.parse(plainJsonText) as T;
  }

  private async decryptAndVerifyEnvelope(raw: string): Promise<string> {
    let envelope: EncryptedStoreEnvelope;
    try {
      envelope = JSON.parse(raw) as EncryptedStoreEnvelope;
    } catch {
      throw new CompanionStoreError("Companion store JSON envelope is corrupted.", "CORRUPTED_LOCAL_STORE");
    }

    if (
      !envelope ||
      envelope.version !== STORE_FORMAT_VERSION ||
      typeof envelope.payloadBase64 !== "string" ||
      typeof envelope.sha256 !== "string"
    ) {
      throw new CompanionStoreError("Companion store envelope failed format validation.", "CORRUPTED_LOCAL_STORE");
    }

    let plainBytes: Buffer;
    if (envelope.protection === "aes-256-gcm") {
      if (!this.testKey || !envelope.ivBase64 || !envelope.tagBase64) {
        throw new CompanionStoreError(
          "AES-256-GCM protected store cannot be decrypted without matching key.",
          "STORE_KEY_MISMATCH"
        );
      }
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          this.testKey,
          Buffer.from(envelope.ivBase64, "base64")
        );
        decipher.setAAD(STORE_AAD);
        decipher.setAuthTag(Buffer.from(envelope.tagBase64, "base64"));
        plainBytes = Buffer.concat([
          decipher.update(Buffer.from(envelope.payloadBase64, "base64")),
          decipher.final(),
        ]);
      } catch {
        throw new CompanionStoreError("Companion store authentication tag failed.", "CORRUPTED_LOCAL_STORE");
      }
    } else if (envelope.protection === "dpapi") {
      if (process.platform !== "win32") {
        throw new CompanionStoreError("DPAPI envelope cannot be decrypted outside Windows.", "DPAPI_UNSUPPORTED_PLATFORM");
      }
      plainBytes = await unprotectBytesWithWindowsDpapi(envelope.payloadBase64);
    } else {
      throw new CompanionStoreError("Unknown protection format in local store.", "CORRUPTED_LOCAL_STORE");
    }

    const actualHash = createHash("sha256").update(plainBytes).digest("hex");
    if (actualHash !== envelope.sha256) {
      throw new CompanionStoreError("Companion store SHA-256 integrity check failed.", "CORRUPTED_LOCAL_STORE");
    }

    const plainJsonText = plainBytes.toString("utf8");
    try {
      JSON.parse(plainJsonText);
      return plainJsonText;
    } catch {
      throw new CompanionStoreError("Decrypted Companion state payload is corrupted JSON.", "CORRUPTED_LOCAL_STORE");
    }
  }
}
