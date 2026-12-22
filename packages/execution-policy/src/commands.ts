import type {
  CompanionExecutionMode,
  ExecutionRiskTier,
  ProcessExecutionConstraints,
} from "@nexus/shared-types";
import {
  checkImmutableSensitivePath,
  isGitInternalMetadataPath,
  validateProjectRelativePath,
} from "./paths.js";

export interface StructuredCommandPolicyInput {
  executionMode: CompanionExecutionMode;
  executable: string;
  args: readonly string[];
  workingDirRelative: string;
  envOverrides?: Record<string, string>;
  constraints?: Partial<ProcessExecutionConstraints>;
}

export interface StructuredCommandValidationResult {
  allowed: boolean;
  immutableViolation: boolean;
  classifiedTier: ExecutionRiskTier;
  normalizedExecutable: string;
  sanitizedEnvKeys: string[];
  code: string;
  reason: string;
}

export interface ShellGuardInspectionResult {
  blocked: boolean;
  requiresApprovalTier: "T2" | "T3" | null;
  code: string;
  reason: string;
}

export const BLOCKED_EXECUTABLES = new Set([
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "wsl",
  "wsl.exe",
  "wscript",
  "wscript.exe",
  "cscript",
  "cscript.exe",
  "mshta",
  "mshta.exe",
  "reg",
  "reg.exe",
  "regedit",
  "regedit.exe",
  "format",
  "format.com",
  "diskpart",
  "diskpart.exe",
  "cipher",
  "vssadmin",
  "bcdedit",
  "runas",
  "sudo",
  "su",
  "mkfs",
  "dd",
  "fdisk",
  "parted",
  "shutdown",
  "reboot",
  "cmdkey",
  "vaultcmd",
  "schtasks",
  "at",
  "sc",
  "net",
  "net1",
  "icacls",
  "bash",
  "sh",
  "zsh",
  "fish",
]);

export const ALLOWLISTED_EXECUTABLES = new Set([
  "git",
  "pnpm",
  "npm",
  "npx",
  "node",
  "tsc",
  "eslint",
  "vitest",
  "playwright",
  "pytest",
  "python",
  "python3",
  "cargo",
  "go",
]);

export const IMMUTABLE_DANGEROUS_ENV_VARS = new Set([
  "PATH",
  "PATHEXT",
  "COMSPEC",
  "PSMODULEPATH",
  "NODE_OPTIONS",
  "NODE_EXTRA_CA_CERTS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "GIT_ASKPASS",
  "SSH_ASKPASS",
  "ELECTRON_RUN_AS_NODE",
  "IFS",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
  "PYTHONPATH",
  "PYTHONSTARTUP",
]);

export const SAFE_ENV_VAR_ALLOWLIST = new Set([
  "NODE_ENV",
  "CI",
  "FORCE_COLOR",
  "NO_COLOR",
  "TZ",
  "LANG",
  "LC_ALL",
  "TERM",
  "NEXUS_TEST_MODE",
]);

const GIT_READ_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files"]);
const GIT_REVERSIBLE_SUBCOMMANDS = new Set(["add", "commit", "switch"]);
const GIT_PRIVILEGED_SUBCOMMANDS = new Set([
  "checkout",
  "reset",
  "clean",
  "rebase",
  "merge",
  "tag",
  "branch",
  "restore",
  "stash",
  "cherry-pick",
]);
const GIT_EXTERNAL_SUBCOMMANDS = new Set(["push", "fetch", "pull", "remote", "clone", "submodule"]);

const GIT_DANGEROUS_FLAGS = [
  "core.sshcommand",
  "credential.helper",
  "core.fsmonitor",
  "core.hookspath",
  "core.pager",
  "core.autocrlf",
  "protocol.",
  "diff.external",
  "alias.",
  "http.proxy",
  "uploadpack",
  "receivepack",
  "--upload-pack",
  "--receive-pack",
  "--exec",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--no-index",
  "--output",
  "--ext-diff",
  "--config-env",
];

const GIT_SAFE_GLOBAL_FLAGS = new Set([
  "--no-pager",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-optional-locks",
]);

function checkGitArgSensitiveTarget(
  rawArg: string,
  executionMode: CompanionExecutionMode,
  isMutatingCommand: boolean
): { blocked: boolean; code: string; reason: string } {
  const platform = executionMode === "windows_native" ? "windows" : "posix";
  const candidates = [rawArg];
  const colonIdx = rawArg.indexOf(":");
  if (colonIdx !== -1 && colonIdx + 1 < rawArg.length) {
    // Handles revision specs like HEAD:.env, :0:.env, or :/.git/hooks/pre-commit
    candidates.push(rawArg.slice(colonIdx + 1));
  }
  if (rawArg.startsWith(":(")) {
    return {
      blocked: true,
      code: "IMMUTABLE_GIT_DANGEROUS_FLAG",
      reason: "Git pathspec magic modifiers (:(...)) are prohibited.",
    };
  }
  for (const cand of candidates) {
    const clean = cand.replace(/^\/+/, "");
    if (!clean) continue;
    if (/(^|[\\/])\.\.([\\/]|$)/.test(clean) || /^[a-zA-Z]:/.test(clean) || rawArg.startsWith("/") || rawArg.startsWith("\\")) {
      return {
        blocked: true,
        code: "PATH_TRAVERSAL_BLOCKED",
        reason: `Git path argument '${rawArg}' cannot traverse outside or use absolute host paths.`,
      };
    }
    const relCheck = validateProjectRelativePath(clean, {
      allowRootItself: true,
      platform,
    });
    const toInspect = relCheck.canonicalRelativePath ?? clean.replaceAll("\\", "/");
    const sens = checkImmutableSensitivePath(toInspect);
    if (sens.blocked) {
      return { blocked: true, code: sens.code, reason: sens.reason };
    }
    if (isMutatingCommand && isGitInternalMetadataPath(toInspect)) {
      return {
        blocked: true,
        code: "IMMUTABLE_GIT_METADATA_BLOCKED",
        reason: "Direct structured Git path arguments targeting .git metadata are prohibited.",
      };
    }
  }
  return { blocked: false, code: "OK", reason: "OK" };
}

function normalizeExecutableName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.exe$/, "");
}

function classifyGitArgs(
  args: readonly string[],
  executionMode: CompanionExecutionMode
): {
  tier: ExecutionRiskTier;
  immutableViolation: boolean;
  code: string;
  reason: string;
} {
  const lowered = args.map((a) => a.toLowerCase());
  for (const arg of lowered) {
    if (
      GIT_DANGEROUS_FLAGS.some((flag) => arg.includes(flag)) ||
      arg === "-o" ||
      arg.startsWith("-o=") ||
      arg.startsWith("--config=") ||
      arg === "--config"
    ) {
      return {
        tier: "T3",
        immutableViolation: true,
        code: "IMMUTABLE_GIT_DANGEROUS_FLAG",
        reason: "Git execution/config/output/repo-override flags are immutably prohibited.",
      };
    }
  }

  // Strictly validate any global flags preceding the Git subcommand (blocks -c, -C, --git-dir, etc.)
  const firstSubcmdIdx = args.findIndex((token) => !token.startsWith("-"));
  if (firstSubcmdIdx === -1) {
    return {
      tier: "T2",
      immutableViolation: false,
      code: "GIT_SUBCOMMAND_REQUIRED",
      reason: "Git invocation requires an explicit subcommand.",
    };
  }
  for (let i = 0; i < firstSubcmdIdx; i++) {
    const globalFlag = lowered[i]!;
    if (!GIT_SAFE_GLOBAL_FLAGS.has(globalFlag)) {
      return {
        tier: "T3",
        immutableViolation: true,
        code: "IMMUTABLE_GIT_DANGEROUS_FLAG",
        reason: `Global Git flag '${args[i]}' prior to subcommand is immutably prohibited.`,
      };
    }
  }

  const subcommand = lowered[firstSubcmdIdx]!;

  const isMutatingCommand = !GIT_READ_SUBCOMMANDS.has(subcommand) && subcommand !== "branch";
  // Validate every post-subcommand non-flag token against path traversal & immutable sensitive-file exclusions.
  for (let i = firstSubcmdIdx + 1; i < args.length; i++) {
    const rawToken = args[i]!;
    if (rawToken === "--") continue;
    const valPart = rawToken.startsWith("-") && rawToken.includes("=")
      ? rawToken.slice(rawToken.indexOf("=") + 1)
      : rawToken.startsWith("-")
        ? null
        : rawToken;
    if (valPart === null) continue;
    const targetCheck = checkGitArgSensitiveTarget(valPart, executionMode, isMutatingCommand);
    if (targetCheck.blocked) {
      return {
        tier: "T3",
        immutableViolation: true,
        code: targetCheck.code,
        reason: targetCheck.reason,
      };
    }
  }

  if (subcommand === "config") {
    return {
      tier: "T3",
      immutableViolation: true,
      code: "IMMUTABLE_GIT_CONFIG_BLOCKED",
      reason: "Direct mutation/reading via 'git config' is immutably blocked in structured commands.",
    };
  }
  if (
    GIT_EXTERNAL_SUBCOMMANDS.has(subcommand) ||
    lowered.includes("--force") ||
    lowered.includes("-f") ||
    lowered.includes("--discard-changes")
  ) {
    return {
      tier: "T3",
      immutableViolation: false,
      code: "GIT_REMOTE_OR_FORCE_T3",
      reason: `Git operation '${subcommand}' requires mandatory T3 human approval.`,
    };
  }
  if (subcommand === "branch") {
    const hasMutationFlag = lowered.some(
      (arg, idx) =>
        idx > 0 &&
        (["-d", "-dd", "-m", "-mm", "-c", "-cc", "--delete", "--move", "--copy", "--set-upstream-to", "--unset-upstream"].includes(
          arg.toLowerCase()
        ) ||
          (!arg.startsWith("-") && !["--list", "-l"].includes(lowered[idx - 1] ?? "")))
    );
    if (!hasMutationFlag) {
      return {
        tier: "T0",
        immutableViolation: false,
        code: "OK",
        reason: "Read-only git 'branch' listing classified as T0.",
      };
    }
    return {
      tier: "T2",
      immutableViolation: false,
      code: "OK",
      reason: "Git branch mutation requires T2 approval.",
    };
  }
  if (subcommand === "restore") {
    const stagedOnly = lowered.includes("--staged") && !lowered.includes("--worktree");
    return stagedOnly
      ? {
          tier: "T1",
          immutableViolation: false,
          code: "OK",
          reason: "Reversible git 'restore --staged' classified as T1.",
        }
      : {
          tier: "T2",
          immutableViolation: false,
          code: "OK",
          reason: "Working-tree 'git restore' overwrites files and requires T2 approval.",
        };
  }
  if (subcommand === "stash") {
    const subAction = lowered.find((t, idx) => idx > 0 && !t.startsWith("-")) ?? "push";
    if (subAction === "list" || subAction === "show") {
      return {
        tier: "T0",
        immutableViolation: false,
        code: "OK",
        reason: `Read-only git 'stash ${subAction}' classified as T0.`,
      };
    }
    if (subAction === "create") {
      return {
        tier: "T1",
        immutableViolation: false,
        code: "OK",
        reason: "Non-destructive git 'stash create' classified as T1.",
      };
    }
    return {
      tier: "T2",
      immutableViolation: false,
      code: "OK",
      reason: `Git 'stash ${subAction}' modifies working tree/stash stack and requires T2 approval.`,
    };
  }
  if (GIT_READ_SUBCOMMANDS.has(subcommand)) {
    return {
      tier: "T0",
      immutableViolation: false,
      code: "OK",
      reason: `Read-only git '${subcommand}' classified as T0.`,
    };
  }
  if (GIT_REVERSIBLE_SUBCOMMANDS.has(subcommand)) {
    if (subcommand === "switch" && (args.includes("-C") || lowered.includes("--force-create"))) {
      return {
        tier: "T2",
        immutableViolation: false,
        code: "OK",
        reason: "Force-resetting a branch with 'git switch -C' requires T2 approval.",
      };
    }
    return {
      tier: "T1",
      immutableViolation: false,
      code: "OK",
      reason: `Workspace-local git '${subcommand}' classified as T1.`,
    };
  }
  if (GIT_PRIVILEGED_SUBCOMMANDS.has(subcommand)) {
    return {
      tier: "T2",
      immutableViolation: false,
      code: "OK",
      reason: `Privileged git operation '${subcommand}' classified as T2 (requires approval).`,
    };
  }

  return {
    tier: "T2",
    immutableViolation: false,
    code: "GIT_UNCLASSIFIED_SUBCOMMAND_T2",
    reason: `Git subcommand '${subcommand}' defaults to T2 approval.`,
  };
}

function classifyPackageToolArgs(
  normalizedExec: string,
  args: readonly string[]
): { tier: ExecutionRiskTier; immutableViolation: boolean; code: string; reason: string } {
  const lowered = args.map((a) => a.toLowerCase());
  const firstPositional = lowered.find((token) => !token.startsWith("-")) ?? "";

  if (normalizedExec === "node" && lowered.some((a) => a === "-e" || a === "--eval" || a === "-p" || a === "--print")) {
    return {
      tier: "T2",
      immutableViolation: false,
      code: "INLINE_CODE_EVAL_T2",
      reason: "Inline runtime evaluation (-e/--eval) requires T2 approval.",
    };
  }
  if ((normalizedExec === "python" || normalizedExec === "python3") && lowered.includes("-c")) {
    return {
      tier: "T2",
      immutableViolation: false,
      code: "INLINE_CODE_EVAL_T2",
      reason: "Inline python -c execution requires T2 approval.",
    };
  }
  if (normalizedExec === "npx" || (normalizedExec === "pnpm" && firstPositional === "dlx")) {
    return {
      tier: "T2",
      immutableViolation: false,
      code: "REMOTE_EXEC_RUNNER_T2",
      reason: "Package runner (npx / pnpm dlx) requires T2 approval.",
    };
  }
  if (
    (normalizedExec === "pnpm" || normalizedExec === "npm") &&
    ["add", "install", "i", "update", "up", "remove", "rm", "uninstall"].includes(firstPositional)
  ) {
    return {
      tier: "T2",
      immutableViolation: false,
      code: "DEPENDENCY_MUTATION_T2",
      reason: `Dependency mutation ('${normalizedExec} ${firstPositional}') requires T2 approval.`,
    };
  }

  const safeScripts = new Set(["test", "typecheck", "lint", "build", "check"]);
  if (["tsc", "eslint", "vitest", "playwright", "pytest"].includes(normalizedExec)) {
    return {
      tier: "T1",
      immutableViolation: false,
      code: "OK",
      reason: `Verification executable '${normalizedExec}' classified as T1.`,
    };
  }
  if (
    (normalizedExec === "pnpm" || normalizedExec === "npm" || normalizedExec === "cargo" || normalizedExec === "go") &&
    (safeScripts.has(firstPositional) || (firstPositional === "run" && safeScripts.has(lowered[1] ?? "")))
  ) {
    return {
      tier: "T1",
      immutableViolation: false,
      code: "OK",
      reason: `Allowlisted build/test script classified as T1.`,
    };
  }

  return {
    tier: "T2",
    immutableViolation: false,
    code: "NON_ALLOWLISTED_SCRIPT_T2",
    reason: `Execution '${normalizedExec} ${firstPositional}' requires T2 approval.`,
  };
}

/**
 * Validates structured process execution contracts (explicit executable + args[] + shell: false).
 */
export function validateStructuredCommand(
  input: StructuredCommandPolicyInput
): StructuredCommandValidationResult {
  const shellFlag = input.constraints?.shell ?? false;
  if (shellFlag !== false) {
    return {
      allowed: false,
      immutableViolation: true,
      classifiedTier: "T3",
      normalizedExecutable: "",
      sanitizedEnvKeys: [],
      code: "IMMUTABLE_SHELL_TRUE_BLOCKED",
      reason: "Structured command execution requires shell: false.",
    };
  }

  const timeoutMs = input.constraints?.timeoutMs ?? 120_000;
  const maxOutputBytes = input.constraints?.maxOutputBytes ?? 2 * 1024 * 1024;
  if (timeoutMs < 1_000 || timeoutMs > 600_000) {
    return {
      allowed: false,
      immutableViolation: true,
      classifiedTier: "T2",
      normalizedExecutable: "",
      sanitizedEnvKeys: [],
      code: "INVALID_TIMEOUT_BOUNDS",
      reason: "Command timeoutMs must be within 1,000..600,000 ms.",
    };
  }
  if (maxOutputBytes < 1_024 || maxOutputBytes > 8 * 1024 * 1024) {
    return {
      allowed: false,
      immutableViolation: true,
      classifiedTier: "T2",
      normalizedExecutable: "",
      sanitizedEnvKeys: [],
      code: "INVALID_OUTPUT_CAP",
      reason: "Command maxOutputBytes must be within 1 KiB..8 MiB.",
    };
  }

  const rawExec = input.executable.trim();
  if (!rawExec || /[/\\\s\0:]/.test(rawExec)) {
    return {
      allowed: false,
      immutableViolation: true,
      classifiedTier: "T3",
      normalizedExecutable: "",
      sanitizedEnvKeys: [],
      code: "IMMUTABLE_EXECUTABLE_PATH_BLOCKED",
      reason: "Executable must be a bare allowlisted command name without paths or whitespace.",
    };
  }

  const rawLower = rawExec.toLowerCase();
  const normExec = normalizeExecutableName(rawExec);
  if (BLOCKED_EXECUTABLES.has(rawLower) || BLOCKED_EXECUTABLES.has(normExec)) {
    return {
      allowed: false,
      immutableViolation: true,
      classifiedTier: "T3",
      normalizedExecutable: normExec,
      sanitizedEnvKeys: [],
      code: "IMMUTABLE_BLOCKED_EXECUTABLE",
      reason: `Executable '${rawExec}' is immutably prohibited for structured command execution.`,
    };
  }

  if (!ALLOWLISTED_EXECUTABLES.has(normExec)) {
    return {
      allowed: false,
      immutableViolation: false,
      classifiedTier: "T2",
      normalizedExecutable: normExec,
      sanitizedEnvKeys: [],
      code: "EXECUTABLE_NOT_ALLOWLISTED",
      reason: `Executable '${rawExec}' is not in the structured execution allowlist.`,
    };
  }

  for (const arg of input.args) {
    if (arg.includes("\0")) {
      return {
        allowed: false,
        immutableViolation: true,
        classifiedTier: "T3",
        normalizedExecutable: normExec,
        sanitizedEnvKeys: [],
        code: "IMMUTABLE_NULL_BYTE_IN_ARG",
        reason: "Command arguments must not contain null bytes.",
      };
    }
  }

  const cwdCheck = validateProjectRelativePath(input.workingDirRelative, {
    allowRootItself: true,
    platform: input.executionMode === "windows_native" ? "windows" : "posix",
  });
  if (!cwdCheck.valid) {
    return {
      allowed: false,
      immutableViolation: true,
      classifiedTier: "T3",
      normalizedExecutable: normExec,
      sanitizedEnvKeys: [],
      code: cwdCheck.code,
      reason: `Invalid workingDirRelative: ${cwdCheck.reason}`,
    };
  }

  const envEntries = Object.entries(input.envOverrides ?? {});
  const requestedAllowlist = new Set((input.constraints?.envAllowlist ?? []).map((k) => k.toUpperCase()));
  const sanitizedEnvKeys: string[] = [];

  for (const [key] of envEntries) {
    const upper = key.toUpperCase();
    if (IMMUTABLE_DANGEROUS_ENV_VARS.has(upper)) {
      return {
        allowed: false,
        immutableViolation: true,
        classifiedTier: "T3",
        normalizedExecutable: normExec,
        sanitizedEnvKeys: [],
        code: "IMMUTABLE_DANGEROUS_ENV_VAR",
        reason: `Environment variable override '${key}' is immutably prohibited.`,
      };
    }
    if (!SAFE_ENV_VAR_ALLOWLIST.has(upper) || (requestedAllowlist.size > 0 && !requestedAllowlist.has(upper))) {
      return {
        allowed: false,
        immutableViolation: false,
        classifiedTier: "T2",
        normalizedExecutable: normExec,
        sanitizedEnvKeys: [],
        code: "ENV_VAR_NOT_ALLOWLISTED",
        reason: `Environment variable override '${key}' is not allowlisted.`,
      };
    }
    sanitizedEnvKeys.push(key);
  }

  const classification =
    normExec === "git"
      ? classifyGitArgs(input.args, input.executionMode)
      : classifyPackageToolArgs(normExec, input.args);

  if (classification.immutableViolation) {
    return {
      allowed: false,
      immutableViolation: true,
      classifiedTier: classification.tier,
      normalizedExecutable: normExec,
      sanitizedEnvKeys,
      code: classification.code,
      reason: classification.reason,
    };
  }

  return {
    allowed: true,
    immutableViolation: false,
    classifiedTier: classification.tier,
    normalizedExecutable: normExec,
    sanitizedEnvKeys,
    code: classification.code,
    reason: classification.reason,
  };
}

/**
 * Secondary safeguard for any bounded raw shell command string.
 * NOTE: Structured tools (shell: false) are the primary security boundary; this inspector exists
 * only as a fail-closed secondary guard against obfuscation, chaining, and cross-mode bypasses.
 */
export function inspectShellCommandGuards(
  rawCommand: string,
  executionMode: CompanionExecutionMode
): ShellGuardInspectionResult {
  if (typeof rawCommand !== "string" || rawCommand.trim().length === 0) {
    return {
      blocked: true,
      requiresApprovalTier: null,
      code: "EMPTY_SHELL_COMMAND",
      reason: "Shell command must be non-empty.",
    };
  }

  if (/[\0\r\n]/.test(rawCommand)) {
    return {
      blocked: true,
      requiresApprovalTier: null,
      code: "IMMUTABLE_SHELL_MULTILINE_OR_NUL",
      reason: "Multi-line commands and null bytes are immutably blocked.",
    };
  }

  const normalized = rawCommand.trim().toLowerCase();

  if (
    /-(enc|encodedcommand)\b/.test(normalized) ||
    /\b(iex|invoke-expression)\b/.test(normalized) ||
    /\b(format|diskpart|mkfs|vssadmin|bcdedit|cmdkey|vaultcmd|runas|sudo)\b/.test(normalized) ||
    /\b(iwr|invoke-webrequest|curl|wget)\b.*\|\s*(iex|sh|bash|pwsh|powershell)/.test(normalized)
  ) {
    return {
      blocked: true,
      requiresApprovalTier: null,
      code: "IMMUTABLE_DANGEROUS_SHELL_PATTERN",
      reason: "Obfuscated, destructive, privilege-escalation, or pipe-to-exec shell constructs are blocked.",
    };
  }

  if (executionMode === "windows_native" && /\bwsl(\.exe)?\b/.test(normalized)) {
    return {
      blocked: true,
      requiresApprovalTier: null,
      code: "IMMUTABLE_CROSS_MODE_WSL_BYPASS",
      reason: "Invoking wsl.exe from Windows Native mode is blocked; configure project mode to wsl2_ubuntu_2404.",
    };
  }

  if (/[;&|`]|(\$\()/.test(rawCommand)) {
    return {
      blocked: true,
      requiresApprovalTier: null,
      code: "IMMUTABLE_SHELL_CHAINING_BLOCKED",
      reason: "Shell command chaining, pipes, backticks, and subshell expansion are blocked; use structured argv execution.",
    };
  }

  return {
    blocked: false,
    requiresApprovalTier: "T2",
    code: "SHELL_REQUIRES_T2_APPROVAL",
    reason: "Raw shell execution requires explicit T2 human approval.",
  };
}
