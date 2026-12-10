import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import type { CompanionExecutionMode } from "@nexus/shared-types";
import type { ResolvedExecutableInvocation } from "./executables.js";

const require = createRequire(import.meta.url);

export interface PtyCapabilityReport {
  available: boolean;
  provider: "node-pty-conpty" | "unavailable";
  nodeVersion: string;
  abiVersion: string;
  reason?: string;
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
 * Tracks active host child processes and PTYs by workspace/project/requestId, enforcing
 * timeouts, output byte ceilings, AbortSignal propagation, and full tree termination.
 */
export class CompanionProcessManager {
  private readonly maxConcurrent: number;
  private readonly activeProcesses = new Map<string, TrackedProcess>();

  constructor(options?: { maxConcurrent?: number }) {
    this.maxConcurrent = Math.max(1, options?.maxConcurrent ?? 4);
  }

  get activeCount(): number {
    return this.activeProcesses.size;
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

    return new Promise((resolvePromise) => {
      let child: ChildProcess;
      try {
        child = spawn(params.invocation.spawnCommand, params.invocation.spawnArgs, {
          cwd: params.cwdRealPath,
          env: params.invocation.sanitizedEnv,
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
   * Stage 3.1 PTY compatibility foundation: spawns an isolated PTY handle bound to workspace/project
   * (Stage 3.2 exposes live interactive terminal streaming in Development Studio).
   */
  spawnTrackedPtySmoke(params: {
    sessionId: string;
    workspaceId: string;
    projectId: string;
    executionMode: CompanionExecutionMode;
    cwdRealPath: string;
    commandLine: string;
    cols?: number;
    rows?: number;
  }): { pty: NodePtyInstance; terminate: () => Promise<void> } {
    const ptyMod = loadNodePtyModule();
    if (!ptyMod) {
      throw new Error("node-pty is unavailable on this workstation.");
    }
    const sysRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
    const shellExe =
      params.executionMode === "windows_native"
        ? path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        : path.win32.join(sysRoot, "System32", "wsl.exe");
    const args =
      params.executionMode === "windows_native"
        ? ["-NoLogo", "-NoProfile", "-Command", params.commandLine]
        : ["-d", "Ubuntu-24.04", "--cd", params.cwdRealPath, "--exec", "/bin/bash", "-lc", params.commandLine];

    const pty = ptyMod.spawn(shellExe, args, {
      cols: params.cols ?? 100,
      rows: params.rows ?? 30,
      cwd: params.executionMode === "windows_native" ? params.cwdRealPath : undefined,
      env: { SystemRoot: sysRoot, TERM: "xterm-256color" },
    });

    const terminate = async () => {
      try {
        pty.kill();
      } catch {
        // ignore already closed
      }
      await killProcessTree(pty.pid);
      this.activeProcesses.delete(params.sessionId);
    };

    this.activeProcesses.set(params.sessionId, {
      requestId: params.sessionId,
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      terminate,
    });

    pty.onExit(() => {
      this.activeProcesses.delete(params.sessionId);
    });

    return { pty, terminate };
  }

  async cancelByRequestId(requestId: string): Promise<boolean> {
    const entry = this.activeProcesses.get(requestId);
    if (!entry) return false;
    await entry.terminate("cancelled");
    return true;
  }

  async terminateProjectProcesses(workspaceId: string, projectId: string): Promise<number> {
    const matching = [...this.activeProcesses.values()].filter(
      (p) => p.workspaceId === workspaceId && p.projectId === projectId
    );
    await Promise.all(matching.map((p) => p.terminate("cancelled")));
    return matching.length;
  }

  async terminateAll(): Promise<void> {
    const all = [...this.activeProcesses.values()];
    await Promise.all(all.map((p) => p.terminate("cancelled")));
  }
}
