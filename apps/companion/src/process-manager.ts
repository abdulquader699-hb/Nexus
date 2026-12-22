import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { CompanionExecutionMode } from "@nexus/shared-types";
import { applyWslEnvForwarding, type ResolvedExecutableInvocation } from "./executables.js";

const require = createRequire(import.meta.url);

export interface PtyCapabilityReport {
  available: boolean;
  provider: "node-pty-conpty" | "unavailable";
  nodeVersion: string;
  abiVersion: string;
  reason?: string;
}

/**
 * Interactive PTY session descriptor. The shell always starts inside the granted
 * project root and never inherits NEXUS/credential environment variables.
 */
export interface PtySessionDescriptor {
  sessionId: string;
  workspaceId: string;
  projectId: string;
  executionMode: CompanionExecutionMode;
  shellType: "powershell" | "wsl2_bash";
  /** Canonical host path (Windows) or canonical Linux path (WSL2) of the working directory. */
  cwdRealPath: string;
  cols: number;
  rows: number;
}

export interface ManagedPtySession {
  sessionId: string;
  workspaceId: string;
  projectId: string;
  shellType: "powershell" | "wsl2_bash";
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  terminate(): Promise<void>;
}

export interface PtySessionCallbacks {
  onData: (data: string) => void;
  onExit: (exitCode: number | null) => void;
}

export interface ManagedProcessExecutionResult {
  requestId: string;
  status: "completed" | "failed" | "cancelled" | "timed_out";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  resolvedExecutablePath: string;
  executableSha256: string;
}

interface TrackedProcess {
  requestId: string;
  workspaceId: string;
  projectId: string;
  terminate: (reason: "cancelled" | "timed_out") => Promise<void>;
}

interface NodePtyInstance {
  pid: number;
  onData: (cb: (data: string) => void) => { dispose: () => void };
  onExit: (cb: (e: { exitCode: number; signal?: number }) => void) => { dispose: () => void };
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: (signal?: string) => void;
}

interface NodePtyModule {
  spawn: (
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
      useConpty?: boolean;
    }
  ) => NodePtyInstance;
}

function resolveTaskkillExe(): string {
  const sysRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
  return path.win32.join(sysRoot, "System32", "taskkill.exe");
}

/**
 * Kills an OS child process and its entire descendant process tree reliably on Windows & POSIX.
 */
export async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || pid <= 0) return;

  if (process.platform === "win32") {
    await new Promise<void>((resolvePromise) => {
      const killer = spawn(resolveTaskkillExe(), ["/T", "/F", "/PID", String(pid)], {
        shell: false,
        windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot?.trim() || "C:\\Windows" },
        stdio: "ignore",
      });
      killer.on("error", () => resolvePromise());
      killer.on("close", () => resolvePromise());
    });
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
}

export function loadNodePtyModule(): NodePtyModule | null {
  try {
    return require("node-pty") as NodePtyModule;
  } catch {
    return null;
  }
}

export function probePtyCapability(): PtyCapabilityReport {
  const mod = loadNodePtyModule();
  if (!mod || typeof mod.spawn !== "function") {
    return {
      available: false,
      provider: "unavailable",
      nodeVersion: process.version,
      abiVersion: process.versions.modules,
      reason: "node-pty native addon unavailable.",
    };
  }
  return {
    available: true,
    provider: "node-pty-conpty",
    nodeVersion: process.version,
    abiVersion: process.versions.modules,
  };
}

/**
 * Environment variables forwarded into an interactive PTY.
 *
 * This is a strict allowlist: NEXUS master keys, API credentials, bearer tokens and
 * every other secret-shaped variable are never inherited by the interactive shell.
 * `APPDATA` / `LOCALAPPDATA` are intentionally excluded because the Companion's own
 * DPAPI-sealed key material lives under `%LOCALAPPDATA%\nexus-companion`.
 */
const PTY_ENV_ALLOWLIST = [
  "SystemRoot",
  "windir",
  "SystemDrive",
  "COMSPEC",
  "PATH",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "PROCESSOR_LEVEL",
  "PROCESSOR_REVISION",
  "HOME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TERM",
  "TZ",
  "USERNAME",
  "USER",
  "LOGNAME",
] as const;

function buildPtyEnv(executionMode: CompanionExecutionMode): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PTY_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) {
      env[key] = value;
    }
  }
  if (executionMode === "windows_native") {
    env.SystemRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
    env.PATHEXT = process.env.PATHEXT?.trim() || ".COM;.EXE;.BAT;.CMD";
    env.TERM = "xterm-256color";
  } else {
    env.TERM = "xterm-256color";
    env.LANG = env.LANG || "C.UTF-8";
    applyWslEnvForwarding(env);
  }
  return env;
}

/**
 * Tracks active host child processes and PTYs by workspace/project/requestId, enforcing
 * timeouts, output byte ceilings, AbortSignal propagation, and full tree termination.
 */
export class CompanionProcessManager {
  private readonly maxConcurrent: number;
  private readonly activeProcesses = new Map<string, TrackedProcess>();
  private readonly ptySessions = new Map<string, ManagedPtySession>();

  constructor(options?: { maxConcurrent?: number }) {
    this.maxConcurrent = Math.max(1, options?.maxConcurrent ?? 4);
  }

  get activeCount(): number {
    return this.activeProcesses.size + this.ptySessions.size;
  }

  get activePtyCount(): number {
    return this.ptySessions.size;
  }

  async runStructuredCommand(params: {
    requestId: string;
    workspaceId: string;
    projectId: string;
    cwdRealPath: string;
    invocation: ResolvedExecutableInvocation;
    timeoutMs: number;
    maxOutputBytes: number;
    signal?: AbortSignal;
  }): Promise<ManagedProcessExecutionResult> {
    if (params.signal?.aborted) {
      return {
        requestId: params.requestId,
        status: "cancelled",
        exitCode: null,
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        durationMs: 0,
        resolvedExecutablePath: params.invocation.resolvedExecutablePath,
        executableSha256: params.invocation.executableSha256,
      };
    }

    if (this.activeProcesses.size >= this.maxConcurrent) {
      throw new Error(`Companion concurrent process limit (${this.maxConcurrent}) reached.`);
    }

    const startedAt = Date.now();
    const timeoutMs = Math.max(1_000, Math.min(params.timeoutMs, 600_000));
    const maxOutputBytes = Math.max(1_024, Math.min(params.maxOutputBytes, 8 * 1024 * 1024));

    const isWslInvocation =
      params.invocation.spawnCommand.toLowerCase().endsWith("wsl.exe") &&
      params.cwdRealPath.startsWith("/");
    const spawnCwd = isWslInvocation ? os.tmpdir() : params.cwdRealPath;
    const spawnEnv = isWslInvocation
      ? applyWslEnvForwarding({ ...params.invocation.sanitizedEnv })
      : params.invocation.sanitizedEnv;

    return new Promise((resolvePromise) => {
      let child: ChildProcess;
      try {
        child = spawn(params.invocation.spawnCommand, params.invocation.spawnArgs, {
          cwd: spawnCwd,
          env: spawnEnv,
          shell: false,
          windowsHide: true,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err) {
        resolvePromise({
          requestId: params.requestId,
          status: "failed",
          exitCode: null,
          stdout: "",
          stderr: err instanceof Error ? err.message : "Failed to spawn process.",
          stdoutTruncated: false,
          stderrTruncated: false,
          durationMs: Date.now() - startedAt,
          resolvedExecutablePath: params.invocation.resolvedExecutablePath,
          executableSha256: params.invocation.executableSha256,
        });
        return;
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let forcedState: "cancelled" | "timed_out" | null = null;
      let settled = false;

      const terminate = async (reason: "cancelled" | "timed_out"): Promise<void> => {
        if (!forcedState) {
          forcedState = reason;
        }
        await killProcessTree(child.pid);
      };

      const tracker: TrackedProcess = {
        requestId: params.requestId,
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        terminate,
      };
      this.activeProcesses.set(params.requestId, tracker);

      const onAbort = () => {
        void terminate("cancelled");
      };
      params.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        void terminate("timed_out");
      }, timeoutMs);

      const appendChunk = (chunk: Buffer, target: Buffer[], markTruncated: () => void) => {
        if (totalBytes >= maxOutputBytes) {
          markTruncated();
          return;
        }
        const remaining = maxOutputBytes - totalBytes;
        if (chunk.length <= remaining) {
          target.push(chunk);
          totalBytes += chunk.length;
        } else {
          target.push(chunk.subarray(0, remaining));
          totalBytes = maxOutputBytes;
          markTruncated();
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        appendChunk(chunk, stdoutChunks, () => {
          stdoutTruncated = true;
        });
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        appendChunk(chunk, stderrChunks, () => {
          stderrTruncated = true;
        });
      });

      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        params.signal?.removeEventListener("abort", onAbort);
        this.activeProcesses.delete(params.requestId);

        const status: ManagedProcessExecutionResult["status"] = forcedState
          ? forcedState
          : exitCode === 0
            ? "completed"
            : "failed";

        resolvePromise({
          requestId: params.requestId,
          status,
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          stdoutTruncated,
          stderrTruncated,
          durationMs: Date.now() - startedAt,
          resolvedExecutablePath: params.invocation.resolvedExecutablePath,
          executableSha256: params.invocation.executableSha256,
        });
      };

      child.on("error", () => finish(null));
      child.on("close", (code) => finish(code));
    });
  }

  /**
   * Opens a tracked interactive PTY bound to a workspace/project/session.
   *
   * Windows native defaults to Windows PowerShell; WSL2 mode launches Ubuntu 24.04
   * bash through the trusted `wsl.exe` launcher. The shell always starts inside the
   * granted project root and receives only the sanitized allowlisted environment.
   */
  openPtySession(
    descriptor: PtySessionDescriptor,
    callbacks: PtySessionCallbacks
  ): ManagedPtySession {
    const ptyMod = loadNodePtyModule();
    if (!ptyMod) {
      throw new Error("node-pty is unavailable on this workstation.");
    }
    if (this.ptySessions.has(descriptor.sessionId)) {
      throw new Error(`PTY session '${descriptor.sessionId}' already exists.`);
    }
    if (this.ptySessions.size >= this.maxConcurrent) {
      throw new Error(`Companion concurrent PTY limit (${this.maxConcurrent}) reached.`);
    }

    const sysRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
    const shellExe =
      descriptor.executionMode === "windows_native"
        ? path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        : path.win32.join(sysRoot, "System32", "wsl.exe");
    const args =
      descriptor.executionMode === "windows_native"
        ? ["-NoLogo", "-NoProfile"]
        : [
            "-d",
            "Ubuntu-24.04",
            "--cd",
            descriptor.cwdRealPath,
            "--exec",
            "/bin/bash",
            "-i",
          ];

    const cols = Math.max(20, Math.min(descriptor.cols, 400));
    const rows = Math.max(5, Math.min(descriptor.rows, 160));

    let pty: NodePtyInstance;
    try {
      pty = ptyMod.spawn(shellExe, args, {
        name: "xterm-256color",
        cols,
        rows,
        cwd: descriptor.executionMode === "windows_native" ? descriptor.cwdRealPath : undefined,
        env: buildPtyEnv(descriptor.executionMode),
        ...(process.platform === "win32" ? { useConpty: true } : {}),
      });
    } catch (err) {
      throw new Error(
        `Failed to start interactive shell: ${err instanceof Error ? err.message : "unknown error"}`,
        { cause: err }
      );
    }

    const session: ManagedPtySession = {
      sessionId: descriptor.sessionId,
      workspaceId: descriptor.workspaceId,
      projectId: descriptor.projectId,
      shellType: descriptor.shellType,
      pid: pty.pid,
      write: (data: string) => {
        try {
          pty.write(data);
        } catch {
          // Session already exited; the exit callback reports the terminal state.
        }
      },
      resize: (nextCols: number, nextRows: number) => {
        try {
          pty.resize(
            Math.max(20, Math.min(nextCols, 400)),
            Math.max(5, Math.min(nextRows, 160))
          );
        } catch {
          // Resize on an exited session is a no-op.
        }
      },
      terminate: async () => {
        // On Windows, node-pty's own `kill()` spawns a ConPTY console-list agent that
        // calls AttachConsole(); when the Companion already owns a console the agent
        // fails and takes the daemon down with an unhandled rejection. Terminating the
        // host shell tree with taskkill is both reliable and side-effect free, and
        // node-pty still observes the exit through its ConPTY output socket.
        if (process.platform !== "win32") {
          try {
            pty.kill();
          } catch {
            // already closed
          }
        }
        await killProcessTree(pty.pid);
        this.ptySessions.delete(descriptor.sessionId);
      },
    };

    this.ptySessions.set(descriptor.sessionId, session);

    pty.onData((data: string) => {
      callbacks.onData(data);
    });

    pty.onExit((event: { exitCode: number; signal?: number }) => {
      this.ptySessions.delete(descriptor.sessionId);
      callbacks.onExit(typeof event.exitCode === "number" ? event.exitCode : null);
    });

    return session;
  }

  getPtySession(sessionId: string): ManagedPtySession | null {
    return this.ptySessions.get(sessionId) ?? null;
  }

  async closePtySession(sessionId: string): Promise<boolean> {
    const session = this.ptySessions.get(sessionId);
    if (!session) return false;
    await session.terminate();
    return true;
  }

  async cancelByRequestId(requestId: string): Promise<boolean> {
    const pty = this.ptySessions.get(requestId);
    if (pty) {
      await pty.terminate();
      return true;
    }
    const entry = this.activeProcesses.get(requestId);
    if (!entry) return false;
    await entry.terminate("cancelled");
    return true;
  }

  async terminateProjectProcesses(workspaceId: string, projectId: string): Promise<number> {
    const matching = [...this.activeProcesses.values()].filter(
      (p) => p.workspaceId === workspaceId && p.projectId === projectId
    );
    const matchingPtys = [...this.ptySessions.values()].filter(
      (p) => p.workspaceId === workspaceId && p.projectId === projectId
    );
    await Promise.all(matching.map((p) => p.terminate("cancelled")));
    await Promise.all(matchingPtys.map((p) => p.terminate()));
    return matching.length + matchingPtys.length;
  }

  async terminateAll(): Promise<void> {
    const all = [...this.activeProcesses.values()];
    const allPtys = [...this.ptySessions.values()];
    await Promise.all(all.map((p) => p.terminate("cancelled")));
    await Promise.all(allPtys.map((p) => p.terminate()));
    this.ptySessions.clear();
  }
}
