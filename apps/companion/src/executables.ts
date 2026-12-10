import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { isPathStrictlyContained, validateStructuredCommand } from "@nexus/execution-policy";
import type { CompanionExecutionMode } from "@nexus/shared-types";
import { realpathNativeSync } from "./filesystem.js";

export class ExecutableResolutionError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "ExecutableResolutionError";
    this.code = code;
  }
}

export interface ResolvedExecutableInvocation {
  logicalExecutable: string;
  resolvedExecutablePath: string;
  executableSha256: string;
  spawnCommand: string;
  spawnArgs: string[];
  sanitizedEnv: Record<string, string>;
}

const JS_TOOL_ENTRYPOINTS: Record<string, string[]> = {
  pnpm: [
    "node_modules/pnpm/bin/pnpm.cjs",
    "pnpm/bin/pnpm.cjs",
    "corepack/shims/pnpm.cjs",
  ],
  npm: ["node_modules/npm/bin/npm-cli.js"],
  npx: ["node_modules/npm/bin/npx-cli.js"],
};

function resolveTrustedSearchDirs(): string[] {
  const dirs = new Set<string>();
  dirs.add(path.dirname(process.execPath));

  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
    const programFiles = process.env.ProgramFiles?.trim() || "C:\\Program Files";
    const localAppData = process.env.LOCALAPPDATA?.trim();
    dirs.add(path.win32.join(sysRoot, "System32"));
    dirs.add(path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0"));
    dirs.add(path.win32.join(programFiles, "Git", "cmd"));
    dirs.add(path.win32.join(programFiles, "Git", "bin"));
    dirs.add(path.win32.join(programFiles, "nodejs"));
    if (localAppData) {
      dirs.add(path.win32.join(localAppData, "pnpm"));
      dirs.add(path.win32.join(localAppData, "Programs", "Git", "cmd"));
    }
  } else {
    dirs.add("/usr/bin");
    dirs.add("/usr/local/bin");
    dirs.add("/bin");
  }
  return [...dirs];
}

async function computeFileSha256(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

function buildSanitizedChildEnv(
  executionMode: CompanionExecutionMode,
  envOverrides: Record<string, string>,
  sanitizedKeys: string[]
): Record<string, string> {
  // Never pass NEXUS_* API/master/HMAC secrets or credential envs into project child processes
  const env: Record<string, string> = {};
  if (executionMode === "windows_native") {
    env.SystemRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
    env.TEMP = process.env.TEMP?.trim() || path.win32.join(env.SystemRoot, "Temp");
    env.TMP = process.env.TMP?.trim() || env.TEMP;
    env.PATHEXT = ".EXE;.COM";
  } else {
    env.LANG = "C.UTF-8";
    env.TERM = "xterm-256color";
  }

  for (const key of sanitizedKeys) {
    const val = envOverrides[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  return env;
}

/**
 * Resolves an executable strictly inside trusted OS installation locations (never CWD or project tree),
 * prevents batch-file shell execution via CVE-2024-27980 style .cmd spawning, and prepends Git hardening flags.
 */
export async function resolveTrustedExecutable(params: {
  executionMode: CompanionExecutionMode;
  executable: string;
  args: readonly string[];
  workingDirRelative: string;
  projectRootCanonical: string;
  envOverrides?: Record<string, string>;
  constraints?: {
    timeoutMs?: number;
    maxOutputBytes?: number;
    envAllowlist?: string[];
  };
  trustedOverrideMap?: Record<string, string>;
}): Promise<ResolvedExecutableInvocation> {
  const policyCheck = validateStructuredCommand({
    executionMode: params.executionMode,
    executable: params.executable,
    args: params.args,
    workingDirRelative: params.workingDirRelative,
    envOverrides: params.envOverrides,
    constraints: {
      shell: false,
      timeoutMs: params.constraints?.timeoutMs,
      maxOutputBytes: params.constraints?.maxOutputBytes,
      envAllowlist: params.constraints?.envAllowlist,
    },
  });

  if (!policyCheck.allowed) {
    throw new ExecutableResolutionError(policyCheck.reason, policyCheck.code);
  }

  const normExec = policyCheck.normalizedExecutable;
  let realProjectRoot = path.resolve(params.projectRootCanonical);
  try {
    realProjectRoot = realpathNativeSync(params.projectRootCanonical);
  } catch {
    // virtual WSL root path or uninstalled test path falls back to resolved path
  }
  const currentPlatform = process.platform === "win32" ? "windows" : "posix";
  const sanitizedEnv = buildSanitizedChildEnv(
    params.executionMode,
    params.envOverrides ?? {},
    policyCheck.sanitizedEnvKeys
  );

  // Harden Git against malicious repository config, hooks, fsmonitor, or ext transport triggers
  let effectiveArgs = [...params.args];
  if (normExec === "git") {
    const nullHooksPath = params.executionMode === "windows_native" ? "NUL" : "/dev/null";
    effectiveArgs = [
      "-c",
      `core.hooksPath=${nullHooksPath}`,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "protocol.ext.allow=never",
      "-c",
      "core.autocrlf=false",
      ...effectiveArgs,
    ];
    sanitizedEnv.GIT_TERMINAL_PROMPT = "0";
    sanitizedEnv.GIT_CONFIG_NOSYSTEM = "1";
  }

  if (params.executionMode === "wsl2_ubuntu_2404") {
    const sysRoot = process.env.SystemRoot?.trim() || "C:\\Windows";
    const wslExe =
      params.trustedOverrideMap?.["wsl"] ??
      path.win32.join(sysRoot, "System32", "wsl.exe");
    const realWsl = await Promise.resolve(realpathNativeSync(wslExe)).catch(() => null);
    if (!realWsl) {
      throw new ExecutableResolutionError(
        "wsl.exe not found in trusted System32 location.",
        "TRUSTED_EXECUTABLE_NOT_FOUND"
      );
    }
    const sha256 = await computeFileSha256(realWsl);
    return {
      logicalExecutable: normExec,
      resolvedExecutablePath: realWsl,
      executableSha256: sha256,
      spawnCommand: realWsl,
      spawnArgs: ["-d", "Ubuntu-24.04", "--exec", normExec, ...effectiveArgs],
      sanitizedEnv,
    };
  }

  // Explicit override map used primarily in deterministic host unit tests
  if (params.trustedOverrideMap?.[normExec]) {
    const realOverride = realpathNativeSync(params.trustedOverrideMap[normExec]!);
    if (isPathStrictlyContained(realProjectRoot, realOverride, currentPlatform, { allowRootItself: true })) {
      throw new ExecutableResolutionError(
        "Executable resolution inside target project tree is forbidden.",
        "EXECUTABLE_INSIDE_PROJECT_FORBIDDEN"
      );
    }
    return {
      logicalExecutable: normExec,
      resolvedExecutablePath: realOverride,
      executableSha256: await computeFileSha256(realOverride),
      spawnCommand: realOverride,
      spawnArgs: effectiveArgs,
      sanitizedEnv,
    };
  }

  if (normExec === "node") {
    const realNode = realpathNativeSync(process.execPath);
    if (isPathStrictlyContained(realProjectRoot, realNode, currentPlatform, { allowRootItself: true })) {
      throw new ExecutableResolutionError(
        "Node runtime cannot resolve inside project tree.",
        "EXECUTABLE_INSIDE_PROJECT_FORBIDDEN"
      );
    }
    return {
      logicalExecutable: "node",
      resolvedExecutablePath: realNode,
      executableSha256: await computeFileSha256(realNode),
      spawnCommand: realNode,
      spawnArgs: effectiveArgs,
      sanitizedEnv,
    };
  }

  const trustedDirs = resolveTrustedSearchDirs();

  // Prefer Node script entrypoints over .cmd wrappers for pnpm/npm/npx on Windows (avoids shell=true requirement)
  const jsCandidates = JS_TOOL_ENTRYPOINTS[normExec];
  if (jsCandidates && process.platform === "win32") {
    const nodeDir = path.dirname(process.execPath);
    const localAppData = process.env.LOCALAPPDATA?.trim();
    const searchRoots = [
      nodeDir,
      path.dirname(nodeDir),
      ...(localAppData ? [localAppData, path.join(localAppData, "pnpm-home")] : []),
    ];
    for (const root of searchRoots) {
      for (const relEntry of jsCandidates) {
        const candidate = path.join(root, relEntry);
        try {
          const st = await fs.lstat(candidate);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          const realScript = realpathNativeSync(candidate);
          if (isPathStrictlyContained(realProjectRoot, realScript, currentPlatform, { allowRootItself: true })) {
            continue;
          }
          return {
            logicalExecutable: normExec,
            resolvedExecutablePath: realScript,
            executableSha256: await computeFileSha256(realScript),
            spawnCommand: process.execPath,
            spawnArgs: [realScript, ...effectiveArgs],
            sanitizedEnv,
          };
        } catch {
          // Try next trusted location
        }
      }
    }
  }

  const exeName = process.platform === "win32" ? `${normExec}.exe` : normExec;
  for (const dir of trustedDirs) {
    const candidate = path.join(dir, exeName);
    try {
      const st = await fs.lstat(candidate);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const realBin = realpathNativeSync(candidate);
      if (isPathStrictlyContained(realProjectRoot, realBin, currentPlatform, { allowRootItself: true })) {
        throw new ExecutableResolutionError(
          `Shadowed executable '${normExec}' inside project directory is forbidden.`,
          "EXECUTABLE_INSIDE_PROJECT_FORBIDDEN"
        );
      }
      return {
        logicalExecutable: normExec,
        resolvedExecutablePath: realBin,
        executableSha256: await computeFileSha256(realBin),
        spawnCommand: realBin,
        spawnArgs: effectiveArgs,
        sanitizedEnv,
      };
    } catch (err) {
      if (err instanceof ExecutableResolutionError) {
        throw err;
      }
    }
  }

  throw new ExecutableResolutionError(
    `Allowlisted executable '${normExec}' could not be resolved from trusted system locations.`,
    "TRUSTED_EXECUTABLE_NOT_FOUND"
  );
}
