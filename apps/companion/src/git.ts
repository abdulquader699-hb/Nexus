import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  checkImmutableSensitivePath,
  platformForExecutionMode,
  resolveCanonicalTargetRelativePath,
  validateProjectRelativePath,
} from "@nexus/execution-policy";
import { applyWslEnvForwarding, resolveTrustedExecutable } from "./executables.js";
import {
  HostFilesystemError,
  isBufferBinary,
  resolveHostProjectPath,
  type WslRealpathResolver,
} from "./filesystem.js";
import type { PersistedLocalProjectGrant } from "./grants.js";
import type { CompanionProcessManager } from "./process-manager.js";
import { createUbuntuWslRealpathResolver } from "./wsl.js";

function effectiveWslResolver(
  grant: PersistedLocalProjectGrant,
  explicit?: WslRealpathResolver
): WslRealpathResolver | undefined {
  return explicit ?? (grant.executionMode === "wsl2_ubuntu_2404" ? createUbuntuWslRealpathResolver() : undefined);
}

const MAX_GIT_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_DIFF_CONTENT_BYTES = 1024 * 1024;
const MAX_STATUS_ENTRIES = 1_000;
const MAX_CHECKPOINT_COMPARE_FILES = 500;

export class CompanionGitError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "CompanionGitError";
    this.code = code;
  }
}

interface GitCmdResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
}

function sanitizeGitIdentityField(value: string | undefined, fallback: string): string {
  const cleaned = (value ?? "").replace(/[\0\r\n<>]/g, " ").trim();
  return cleaned.length > 0 ? cleaned.slice(0, 120) : fallback;
}

function sanitizeGitLabel(value: string): string {
  return value.replace(/[\0\r\n]/g, " ").trim().slice(0, 160);
}

async function runGitCommand(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  args: string[];
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}): Promise<GitCmdResult> {
  const resolved = await resolveTrustedExecutable({
    executionMode: params.grant.executionMode,
    executable: "git",
    args: params.args,
    workingDirRelative: ".",
    projectRootCanonical: params.grant.rootPathCanonical,
    constraints: {
      timeoutMs: params.timeoutMs ?? 30_000,
      maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
    },
    trustedOverrideMap: params.trustedOverrideMap,
  });

  if (params.extraEnv) {
    Object.assign(resolved.sanitizedEnv, params.extraEnv);
  }
  if (params.grant.executionMode === "wsl2_ubuntu_2404") {
    applyWslEnvForwarding(resolved.sanitizedEnv);
  }

  const rootHost = await resolveHostProjectPath({
    grant: params.grant,
    candidateRelativePath: ".",
    allowRootItself: true,
    wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
  });

  const res = await params.processManager.runStructuredCommand({
    requestId: randomUUID(),
    workspaceId: params.grant.workspaceId,
    projectId: params.grant.projectId,
    invocation: resolved,
    cwdRealPath: rootHost.realTarget,
    timeoutMs: params.timeoutMs ?? 30_000,
    maxOutputBytes: MAX_GIT_OUTPUT_BYTES,
    signal: params.signal,
  });

  if (res.status === "cancelled") {
    throw new CompanionGitError("Git operation cancelled.", "GIT_CANCELLED");
  }
  if (res.status === "timed_out") {
    throw new CompanionGitError("Git operation timed out.", "GIT_TIMED_OUT");
  }

  return {
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    stdoutTruncated: res.stdoutTruncated,
  };
}

async function runGitRawBuffer(params: {
  grant: PersistedLocalProjectGrant;
  args: string[];
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}): Promise<{ exitCode: number; stdout: Buffer; stderr: string }> {
  const resolved = await resolveTrustedExecutable({
    executionMode: params.grant.executionMode,
    executable: "git",
    args: params.args,
    workingDirRelative: ".",
    projectRootCanonical: params.grant.rootPathCanonical,
    constraints: { timeoutMs: 30_000, maxOutputBytes: MAX_GIT_OUTPUT_BYTES },
    trustedOverrideMap: params.trustedOverrideMap,
  });

  const rootHost = await resolveHostProjectPath({
    grant: params.grant,
    candidateRelativePath: ".",
    allowRootItself: true,
    wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
  });
  const cwdHost =
    params.grant.executionMode === "wsl2_ubuntu_2404" ? os.tmpdir() : rootHost.hostIoPath;
  if (params.grant.executionMode === "wsl2_ubuntu_2404") {
    applyWslEnvForwarding(resolved.sanitizedEnv);
  }
  const { spawn } = await import("node:child_process");
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(resolved.spawnCommand, resolved.spawnArgs, {
      cwd: cwdHost,
      env: resolved.sanitizedEnv,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      rejectPromise(new CompanionGitError("Git binary stream operation timed out.", "GIT_TIMED_OUT"));
    }, 30_000);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (outBytes < MAX_DIFF_CONTENT_BYTES + 4096) {
        outChunks.push(chunk);
        outBytes += chunk.byteLength;
      } else if (!truncated) {
        truncated = true;
        child.kill();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errBytes < 64 * 1024) {
        errChunks.push(chunk);
        errBytes += chunk.byteLength;
      }
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const full = Buffer.concat(outChunks);
      resolvePromise({
        exitCode: code ?? 1,
        stdout: truncated ? full.subarray(0, MAX_DIFF_CONTENT_BYTES) : full,
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

async function isSensitiveOrEscapingPath(params: {
  grant: PersistedLocalProjectGrant;
  relativePath: string;
  wslResolver?: WslRealpathResolver;
}): Promise<{ safe: boolean; canonicalRelativePath: string | null; code?: string }> {
  const platform = platformForExecutionMode(params.grant.executionMode);
  const relCheck = validateProjectRelativePath(params.relativePath, {
    allowRootItself: false,
    platform,
  });
  if (!relCheck.valid || !relCheck.canonicalRelativePath) {
    return { safe: false, canonicalRelativePath: null, code: relCheck.code };
  }
  const canonical = relCheck.canonicalRelativePath;
  if (canonical === ".git" || canonical.startsWith(".git/")) {
    return { safe: false, canonicalRelativePath: canonical, code: "IMMUTABLE_GIT_METADATA_BLOCKED" };
  }
  const lexicalSens = checkImmutableSensitivePath(canonical);
  if (lexicalSens.blocked) {
    return { safe: false, canonicalRelativePath: canonical, code: lexicalSens.code };
  }

  try {
    const resolved = await resolveHostProjectPath({
      grant: params.grant,
      candidateRelativePath: canonical,
      allowRootItself: false,
      allowNonExistentLeaf: true,
      wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
    });
    const realRel = resolveCanonicalTargetRelativePath(resolved.realRoot, resolved.realTarget, platform);
    if (!realRel || checkImmutableSensitivePath(realRel).blocked) {
      return { safe: false, canonicalRelativePath: canonical, code: "IMMUTABLE_SENSITIVE_FILE_BLOCKED" };
    }
    return { safe: true, canonicalRelativePath: resolved.canonicalRelativePath };
  } catch (err) {
    if (err instanceof HostFilesystemError) {
      return { safe: false, canonicalRelativePath: canonical, code: err.code };
    }
    return { safe: false, canonicalRelativePath: canonical, code: "PATH_VALIDATION_FAILED" };
  }
}

async function ensureGitRepository(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  trustedOverrideMap?: Record<string, string>;
}): Promise<{ isGitRepo: boolean; headSha: string | null }> {
  const topRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["rev-parse", "--is-inside-work-tree"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (topRes.exitCode !== 0 || topRes.stdout.trim() !== "true") {
    return { isGitRepo: false, headSha: null };
  }
  const headRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["rev-parse", "--verify", "HEAD"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  return {
    isGitRepo: true,
    headSha: headRes.exitCode === 0 ? headRes.stdout.trim() : null,
  };
}

export async function getGitStatus(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}) {
  const repo = await ensureGitRepository(params);
  if (!repo.isGitRepo) {
    return {
      isGitRepo: false,
      branch: null,
      headSha: null,
      isDetached: false,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicted: [],
      truncated: false,
      skippedSensitiveCount: 0,
    };
  }

  const statusRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["status", "--porcelain=v2", "--branch", "-z"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (statusRes.exitCode !== 0) {
    throw new CompanionGitError(statusRes.stderr.trim() || "git status failed", "GIT_STATUS_FAILED");
  }

  let branch: string | null = null;
  let headSha = repo.headSha;
  let isDetached = false;
  let ahead = 0;
  let behind = 0;

  const staged: Array<{
    relativePath: string;
    indexStatus: string;
    workTreeStatus: string;
    staged: boolean;
    unstaged: boolean;
    untracked: boolean;
    conflicted: boolean;
    renamedFrom?: string | null;
  }> = [];
  const unstaged: typeof staged = [];
  const untracked: typeof staged = [];
  const conflicted: typeof staged = [];
  let truncated = false;
  let skippedSensitiveCount = 0;

  const tokens = statusRes.stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;

    if (token.startsWith("# branch.head ")) {
      const b = token.slice("# branch.head ".length).trim();
      if (b === "(detached)") {
        isDetached = true;
        branch = null;
      } else {
        branch = b;
      }
      continue;
    }
    if (token.startsWith("# branch.oid ")) {
      const oid = token.slice("# branch.oid ".length).trim();
      headSha = oid === "(initial)" ? null : oid;
      continue;
    }
    if (token.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/.exec(token);
      if (m) {
        ahead = Number.parseInt(m[1]!, 10);
        behind = Number.parseInt(m[2]!, 10);
      }
      continue;
    }
    if (token.startsWith("#")) continue;

    if (staged.length + unstaged.length + untracked.length + conflicted.length >= MAX_STATUS_ENTRIES) {
      truncated = true;
      break;
    }

    if (token.startsWith("? ")) {
      const rel = token.slice(2);
      const check = await isSensitiveOrEscapingPath({
        grant: params.grant,
        relativePath: rel,
        wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
      });
      if (!check.safe || !check.canonicalRelativePath) {
        skippedSensitiveCount += 1;
        continue;
      }
      untracked.push({
        relativePath: check.canonicalRelativePath,
        indexStatus: "?",
        workTreeStatus: "?",
        staged: false,
        unstaged: false,
        untracked: true,
        conflicted: false,
      });
      continue;
    }

    if (token.startsWith("1 ") || token.startsWith("2 ") || token.startsWith("u ")) {
      const recordType = token[0]!;
      const parts = token.split(" ");
      const xy = parts[1] ?? "..";
      const idx = xy[0] ?? ".";
      const wt = xy[1] ?? ".";
      let rel: string;
      let renamedFrom: string | null = null;

      if (recordType === "1") {
        rel = parts.slice(8).join(" ");
      } else if (recordType === "2") {
        rel = parts.slice(9).join(" ");
        renamedFrom = tokens[i + 1] || null;
        i += 1;
      } else {
        rel = parts.slice(10).join(" ");
      }

      const check = await isSensitiveOrEscapingPath({
        grant: params.grant,
        relativePath: rel,
        wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
      });
      if (!check.safe || !check.canonicalRelativePath) {
        skippedSensitiveCount += 1;
        continue;
      }

      const entry = {
        relativePath: check.canonicalRelativePath,
        indexStatus: idx,
        workTreeStatus: wt,
        staged: recordType !== "u" && idx !== ".",
        unstaged: recordType !== "u" && wt !== ".",
        untracked: false,
        conflicted: recordType === "u",
        renamedFrom,
      };
      if (entry.conflicted) conflicted.push(entry);
      if (entry.staged) staged.push(entry);
      if (entry.unstaged) unstaged.push(entry);
    }
  }

  return {
    isGitRepo: true,
    branch,
    headSha,
    isDetached,
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    conflicted,
    truncated,
    skippedSensitiveCount,
  };
}

export async function getGitDiff(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  relativePath: string;
  mode: "working" | "staged" | "commit" | "checkpoint";
  commitSha?: string;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}) {
  const pathCheck = await isSensitiveOrEscapingPath({
    grant: params.grant,
    relativePath: params.relativePath,
    wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
  });
  if (!pathCheck.safe || !pathCheck.canonicalRelativePath) {
    throw new CompanionGitError(
      "Diff access denied for protected, sensitive, or out-of-root path.",
      pathCheck.code ?? "SENSITIVE_FILE_ACCESS_BLOCKED"
    );
  }
  const canonicalPath = pathCheck.canonicalRelativePath;

  const readGitObjectUtf8 = async (spec: string): Promise<{ text: string; isBinary: boolean; exists: boolean; truncated: boolean }> => {
    const raw = await runGitRawBuffer({
      grant: params.grant,
      args: ["show", spec],
      trustedOverrideMap: params.trustedOverrideMap,
    });
    if (raw.exitCode !== 0) {
      return { text: "", isBinary: false, exists: false, truncated: false };
    }
    const truncated = raw.stdout.byteLength > MAX_DIFF_CONTENT_BYTES;
    const sliced = truncated ? raw.stdout.subarray(0, MAX_DIFF_CONTENT_BYTES) : raw.stdout;
    if (isBufferBinary(sliced)) {
      return { text: "", isBinary: true, exists: true, truncated };
    }
    return { text: sliced.toString("utf8"), isBinary: false, exists: true, truncated };
  };

  const readWorkTreeUtf8 = async (): Promise<{ text: string; isBinary: boolean; truncated: boolean }> => {
    try {
      const resolved = await resolveHostProjectPath({
        grant: params.grant,
        candidateRelativePath: canonicalPath,
        allowRootItself: false,
        wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
      });
      const st = await fs.lstat(resolved.hostIoLexicalPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { text: "", isBinary: false, truncated: false };
      }
      const truncated = st.size > MAX_DIFF_CONTENT_BYTES;
      const bytes = await fs.readFile(resolved.hostIoPath);
      const sliced = truncated ? bytes.subarray(0, MAX_DIFF_CONTENT_BYTES) : bytes;
      if (isBufferBinary(sliced)) {
        return { text: "", isBinary: true, truncated };
      }
      return { text: sliced.toString("utf8"), isBinary: false, truncated };
    } catch {
      return { text: "", isBinary: false, truncated: false };
    }
  };

  let originalLabel: string;
  let modifiedLabel: string;
  let left: { text: string; isBinary: boolean; truncated: boolean };
  let right: { text: string; isBinary: boolean; truncated: boolean };

  if (params.mode === "staged") {
    originalLabel = "HEAD";
    modifiedLabel = "Staged Index";
    const headObj = await readGitObjectUtf8(`HEAD:${canonicalPath}`);
    const idxObj = await readGitObjectUtf8(`:${canonicalPath}`);
    left = headObj;
    right = idxObj;
  } else if (params.mode === "commit" && params.commitSha) {
    if (!/^[0-9a-f]{7,64}$/i.test(params.commitSha)) {
      throw new CompanionGitError("Invalid commit SHA format.", "INVALID_COMMIT_SHA");
    }
    originalLabel = `${params.commitSha.slice(0, 8)}^`;
    modifiedLabel = params.commitSha.slice(0, 8);
    left = await readGitObjectUtf8(`${params.commitSha}^:${canonicalPath}`);
    right = await readGitObjectUtf8(`${params.commitSha}:${canonicalPath}`);
  } else if (params.mode === "checkpoint" && params.commitSha) {
    if (!/^[0-9a-f]{7,64}$/i.test(params.commitSha)) {
      throw new CompanionGitError("Invalid checkpoint commit SHA format.", "INVALID_COMMIT_SHA");
    }
    originalLabel = `Checkpoint (${params.commitSha.slice(0, 8)})`;
    modifiedLabel = "Current Working Tree";
    left = await readGitObjectUtf8(`${params.commitSha}:${canonicalPath}`);
    right = await readWorkTreeUtf8();
  } else {
    originalLabel = "Staged / HEAD";
    modifiedLabel = "Working Tree";
    const idxObj = await readGitObjectUtf8(`:${canonicalPath}`);
    left = idxObj.exists ? idxObj : await readGitObjectUtf8(`HEAD:${canonicalPath}`);
    right = await readWorkTreeUtf8();
  }

  const isBinary = left.isBinary || right.isBinary;
  return {
    relativePath: canonicalPath,
    mode: params.mode,
    originalLabel,
    modifiedLabel,
    originalContent: isBinary ? "" : left.text,
    modifiedContent: isBinary ? "" : right.text,
    isBinary,
    truncated: left.truncated || right.truncated,
  };
}

export async function getGitLog(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  limit?: number;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}) {
  const repo = await ensureGitRepository(params);
  if (!repo.isGitRepo || !repo.headSha) {
    return [];
  }
  const limit = Math.max(1, Math.min(params.limit ?? 25, 100));
  const res = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["log", `-n${limit}`, "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI%x1e"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (res.exitCode !== 0) {
    throw new CompanionGitError(res.stderr.trim() || "git log failed", "GIT_LOG_FAILED");
  }
  return res.stdout
    .split("\x1e")
    .map((rec) => rec.trim())
    .filter(Boolean)
    .map((rec) => {
      const [sha = "", shortSha = "", subject = "", authorName = "", authoredAt = ""] = rec.split("\x1f");
      return { sha, shortSha, subject, authorName, authoredAt };
    });
}

async function sanitizeGitPathsBatch(params: {
  grant: PersistedLocalProjectGrant;
  paths: string[];
  wslResolver?: WslRealpathResolver;
}): Promise<string[]> {
  const safePaths: string[] = [];
  for (const rel of params.paths) {
    if (rel.startsWith(":(") || /[*?[\]]/.test(rel)) {
      throw new CompanionGitError(
        `Git pathspec wildcards or magic modifiers are blocked: '${rel}'.`,
        "GIT_PATHSPEC_WILDCARD_BLOCKED"
      );
    }
    const check = await isSensitiveOrEscapingPath({
      grant: params.grant,
      relativePath: rel,
      wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
    });
    if (!check.safe || !check.canonicalRelativePath) {
      throw new CompanionGitError(
        `Git operation blocked for protected or out-of-root path '${rel}'.`,
        check.code ?? "SENSITIVE_FILE_ACCESS_BLOCKED"
      );
    }

    const resolved = await resolveHostProjectPath({
      grant: params.grant,
      candidateRelativePath: check.canonicalRelativePath,
      allowRootItself: false,
      allowNonExistentLeaf: true,
      wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
    });
    const lexicalStat = await fs.lstat(resolved.hostIoLexicalPath).catch(() => null);
    if (lexicalStat?.isDirectory()) {
      throw new CompanionGitError(
        `Directory paths ('${check.canonicalRelativePath}') are blocked in selective Git stage/discard; specify individual validated files.`,
        "DIRECTORY_GIT_MUTATION_BLOCKED"
      );
    }
    if (lexicalStat && !lexicalStat.isFile()) {
      throw new CompanionGitError(
        `Unsupported non-regular file target '${check.canonicalRelativePath}'.`,
        "UNSUPPORTED_GIT_TARGET"
      );
    }

    safePaths.push(check.canonicalRelativePath);
  }
  return safePaths;
}

export async function stageGitPaths(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  paths?: string[];
  all?: boolean;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}): Promise<{ stagedAll: boolean; pathCount: number }> {
  const repo = await ensureGitRepository(params);
  if (!repo.isGitRepo) {
    throw new CompanionGitError("Project is not a Git repository.", "NOT_A_GIT_REPOSITORY");
  }

  if (params.all) {
    const status = await getGitStatus(params);
    const candidates = [
      ...status.unstaged.map((e) => e.relativePath),
      ...status.untracked.map((e) => e.relativePath),
    ];
    if (candidates.length === 0) {
      return { stagedAll: true, pathCount: 0 };
    }
    const res = await runGitCommand({
      grant: params.grant,
      processManager: params.processManager,
      args: ["add", "--", ...candidates],
      trustedOverrideMap: params.trustedOverrideMap,
    });
    if (res.exitCode !== 0) {
      throw new CompanionGitError(res.stderr.trim() || "git add failed", "GIT_STAGE_FAILED");
    }
    return { stagedAll: true, pathCount: candidates.length };
  }

  const safePaths = await sanitizeGitPathsBatch({
    grant: params.grant,
    paths: params.paths ?? [],
    wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
  });
  if (safePaths.length === 0) {
    throw new CompanionGitError("No paths specified to stage.", "NO_PATHS_SPECIFIED");
  }
  const res = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["add", "--", ...safePaths],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (res.exitCode !== 0) {
    throw new CompanionGitError(res.stderr.trim() || "git add failed", "GIT_STAGE_FAILED");
  }
  return { stagedAll: false, pathCount: safePaths.length };
}

export async function unstageGitPaths(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  paths?: string[];
  all?: boolean;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}): Promise<{ unstagedAll: boolean; pathCount: number }> {
  const repo = await ensureGitRepository(params);
  if (!repo.isGitRepo) {
    throw new CompanionGitError("Project is not a Git repository.", "NOT_A_GIT_REPOSITORY");
  }

  const targetPaths = params.all
    ? ["."]
    : await sanitizeGitPathsBatch({
        grant: params.grant,
        paths: params.paths ?? [],
        wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
      });

  if (targetPaths.length === 0) {
    throw new CompanionGitError("No paths specified to unstage.", "NO_PATHS_SPECIFIED");
  }

  // On unborn HEAD, git restore --staged fails; fallback cleanly to git rm --cached -r
  const args = repo.headSha
    ? ["restore", "--staged", "--", ...targetPaths]
    : ["rm", "--cached", "-r", "--", ...targetPaths];
  const res = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args,
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (res.exitCode !== 0) {
    throw new CompanionGitError(res.stderr.trim() || "git unstage failed", "GIT_UNSTAGE_FAILED");
  }
  return { unstagedAll: Boolean(params.all), pathCount: targetPaths.length };
}

export async function commitGitChanges(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  message: string;
  authorName?: string;
  authorEmail?: string;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}): Promise<{ sha: string; branch: string }> {
  const repo = await ensureGitRepository(params);
  if (!repo.isGitRepo) {
    throw new CompanionGitError("Project is not a Git repository.", "NOT_A_GIT_REPOSITORY");
  }

  const status = await getGitStatus(params);
  if (status.staged.length === 0) {
    throw new CompanionGitError("No staged changes to commit.", "NOTHING_STAGED_TO_COMMIT");
  }

  const extraEnv: Record<string, string> = {};
  const identRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["var", "GIT_AUTHOR_IDENT"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (identRes.exitCode !== 0) {
    const name = sanitizeGitIdentityField(params.authorName, "NEXUS User");
    const email = sanitizeGitIdentityField(params.authorEmail, "nexus-user@localhost");
    extraEnv.GIT_AUTHOR_NAME = name;
    extraEnv.GIT_AUTHOR_EMAIL = email;
    extraEnv.GIT_COMMITTER_NAME = name;
    extraEnv.GIT_COMMITTER_EMAIL = email;
  }

  const res = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["commit", "-m", params.message, "--"],
    extraEnv,
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (res.exitCode !== 0) {
    throw new CompanionGitError(res.stderr.trim() || "git commit failed", "GIT_COMMIT_FAILED");
  }

  const shaRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["rev-parse", "HEAD"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  const branchRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["rev-parse", "--abbrev-ref", "HEAD"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  return {
    sha: shaRes.stdout.trim(),
    branch: branchRes.stdout.trim() || "HEAD",
  };
}

export async function listGitBranches(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}): Promise<Array<{ name: string; isCurrent: boolean; headSha: string | null }>> {
  const repo = await ensureGitRepository(params);
  if (!repo.isGitRepo) {
    return [];
  }
  const res = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["for-each-ref", "--format=%(HEAD)%09%(refname:short)%09%(objectname)", "refs/heads"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (res.exitCode !== 0) {
    throw new CompanionGitError(res.stderr.trim() || "git branch list failed", "GIT_BRANCH_LIST_FAILED");
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const [head = "", name = "", sha = ""] = line.split("\t");
      return {
        name,
        isCurrent: head.trim() === "*",
        headSha: sha || null,
      };
    });
}

export async function switchGitBranch(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  branch: string;
  create?: boolean;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}): Promise<{ branch: string; headSha: string }> {
  const repo = await ensureGitRepository(params);
  if (!repo.isGitRepo) {
    throw new CompanionGitError("Project is not a Git repository.", "NOT_A_GIT_REPOSITORY");
  }
  if (params.branch.startsWith("-") || /[\s\0~^:?*[\\]/.test(params.branch)) {
    throw new CompanionGitError("Invalid branch name.", "INVALID_BRANCH_NAME");
  }
  // Safe branch switch only (never passes -f or --discard-changes)
  const args = params.create
    ? ["switch", "-c", params.branch]
    : ["switch", params.branch];
  const res = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args,
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (res.exitCode !== 0) {
    throw new CompanionGitError(
      res.stderr.trim() || "Unable to switch branch cleanly without overwriting local changes.",
      "GIT_SWITCH_FAILED"
    );
  }
  const shaRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["rev-parse", "HEAD"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  return { branch: params.branch, headSha: shaRes.stdout.trim() };
}

/**
 * Discards unstaged changes or approved untracked files (T2 gated at both API & Companion).
 */
export async function discardGitPaths(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  paths: string[];
  includeUntracked?: boolean;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}): Promise<{ discardedCount: number }> {
  const repo = await ensureGitRepository(params);
  if (!repo.isGitRepo) {
    throw new CompanionGitError("Project is not a Git repository.", "NOT_A_GIT_REPOSITORY");
  }
  const safePaths = await sanitizeGitPathsBatch({
    grant: params.grant,
    paths: params.paths,
    wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
  });
  if (safePaths.length === 0) {
    throw new CompanionGitError("No paths specified to discard.", "NO_PATHS_SPECIFIED");
  }

  const status = await getGitStatus(params);
  const untrackedSet = new Set(status.untracked.map((u) => u.relativePath));
  const trackedTargets = safePaths.filter((p) => !untrackedSet.has(p));
  const untrackedTargets = safePaths.filter((p) => untrackedSet.has(p));

  if (trackedTargets.length > 0) {
    const res = await runGitCommand({
      grant: params.grant,
      processManager: params.processManager,
      args: ["restore", "--worktree", "--", ...trackedTargets],
      trustedOverrideMap: params.trustedOverrideMap,
    });
    if (res.exitCode !== 0) {
      throw new CompanionGitError(res.stderr.trim() || "git restore failed", "GIT_DISCARD_FAILED");
    }
  }

  if (untrackedTargets.length > 0) {
    if (!params.includeUntracked) {
      throw new CompanionGitError(
        "Untracked file removal requires includeUntracked: true confirmation.",
        "UNTRACKED_DISCARD_NOT_CONFIRMED"
      );
    }
    const cleanRes = await runGitCommand({
      grant: params.grant,
      processManager: params.processManager,
      args: ["clean", "-f", "--", ...untrackedTargets],
      trustedOverrideMap: params.trustedOverrideMap,
    });
    if (cleanRes.exitCode !== 0) {
      throw new CompanionGitError(cleanRes.stderr.trim() || "git clean failed", "GIT_DISCARD_FAILED");
    }
  }

  return { discardedCount: safePaths.length };
}

/**
 * Creates a complete, non-destructive Git checkpoint preserving:
 * 1. base HEAD SHA & branch name
 * 2. staged index snapshot (`indexCommitSha`)
 * 3. unstaged tracked changes AND safe untracked non-ignored files (`worktreeTreeSha`)
 * pinned at `refs/nexus/checkpoints/<checkpointId>`.
 *
 * Uses a temporary `GIT_INDEX_FILE` so the user's real `.git/index`, working tree,
 * `HEAD`, and `git stash list` are untouched.
 */
export async function createGitCheckpoint(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  checkpointId: string;
  label: string;
  authorName?: string;
  authorEmail?: string;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}): Promise<{
  gitRef: string;
  commitSha: string;
  baseHeadSha: string;
  branchName: string;
  hasStagedChanges: boolean;
  hasUnstagedChanges: boolean;
  untrackedFileCount: number;
}> {
  const repo = await ensureGitRepository(params);
  if (!repo.isGitRepo || !repo.headSha) {
    throw new CompanionGitError(
      "Checkpoints require a Git repository with at least one commit.",
      "GIT_UNBORN_OR_NO_REPO"
    );
  }
  const baseHeadSha = repo.headSha;

  const branchRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["rev-parse", "--abbrev-ref", "HEAD"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  const branchName = branchRes.stdout.trim() || "HEAD";

  const status = await getGitStatus(params);
  const hasStagedChanges = status.staged.length > 0;
  const hasUnstagedChanges = status.unstaged.length > 0;

  // 1. Capture current staged index tree without altering working tree or index
  const stagedTreeRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["write-tree"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (stagedTreeRes.exitCode !== 0) {
    throw new CompanionGitError(
      stagedTreeRes.stderr.trim() || "Failed to snapshot staged index tree.",
      "CHECKPOINT_WRITE_TREE_FAILED"
    );
  }
  const stagedTreeSha = stagedTreeRes.stdout.trim();

  // 2. Capture tracked + safe untracked files in an isolated temporary index file
  const rootHostInfo = await resolveHostProjectPath({
    grant: params.grant,
    candidateRelativePath: ".",
    allowRootItself: true,
    wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
  });
  const isWsl = params.grant.executionMode === "wsl2_ubuntu_2404";
  const idxFilename = `nexus-ckpt-idx-${randomUUID()}`;
  const tempIndexGitPath = isWsl ? `/tmp/${idxFilename}` : path.join(os.tmpdir(), idxFilename);
  const tempIndexHostCleanup = isWsl
    ? `\\\\wsl$\\Ubuntu-24.04\\tmp\\${idxFilename}`
    : tempIndexGitPath;

  const untrackedSafePaths: string[] = [];
  const lsUntracked = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["ls-files", "--others", "--exclude-standard", "-z"],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (lsUntracked.exitCode === 0) {
    const rawUntracked = lsUntracked.stdout.split("\0").filter(Boolean);
    for (const rel of rawUntracked) {
      const check = await isSensitiveOrEscapingPath({
        grant: params.grant,
        relativePath: rel,
        wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
      });
      if (check.safe && check.canonicalRelativePath) {
        untrackedSafePaths.push(check.canonicalRelativePath);
      }
    }
  }

  let worktreeTreeSha: string;
  try {
    const idxEnv = { GIT_INDEX_FILE: tempIndexGitPath };
    let seededFromHostIndex = false;
    if (!isWsl) {
      const realGitIndex = path.join(rootHostInfo.hostIoPath, ".git", "index");
      try {
        await fs.copyFile(realGitIndex, tempIndexGitPath);
        seededFromHostIndex = true;
      } catch {
        seededFromHostIndex = false;
      }
    }
    if (!seededFromHostIndex) {
      const seedRes = await runGitCommand({
        grant: params.grant,
        processManager: params.processManager,
        args: ["read-tree", stagedTreeSha],
        extraEnv: idxEnv,
        trustedOverrideMap: params.trustedOverrideMap,
      });
      if (seedRes.exitCode !== 0) {
        throw new CompanionGitError(
          seedRes.stderr.trim() || "Failed to initialize temporary checkpoint index.",
          "CHECKPOINT_INDEX_FAILED"
        );
      }
    }

    const updateRes = await runGitCommand({
      grant: params.grant,
      processManager: params.processManager,
      args: ["add", "--update", "--"],
      extraEnv: idxEnv,
      trustedOverrideMap: params.trustedOverrideMap,
    });
    if (updateRes.exitCode !== 0) {
      throw new CompanionGitError(
        updateRes.stderr.trim() || "Failed to stage tracked changes into checkpoint index.",
        "CHECKPOINT_INDEX_FAILED"
      );
    }

    // Add safe untracked files in bounded chunks so command-line arg limits are never hit
    for (let i = 0; i < untrackedSafePaths.length; i += 50) {
      const slice = untrackedSafePaths.slice(i, i + 50);
      const addUntrackedRes = await runGitCommand({
        grant: params.grant,
        processManager: params.processManager,
        args: ["add", "--", ...slice],
        extraEnv: idxEnv,
        trustedOverrideMap: params.trustedOverrideMap,
      });
      if (addUntrackedRes.exitCode !== 0) {
        throw new CompanionGitError(
          addUntrackedRes.stderr.trim() || "Failed to include untracked files in checkpoint.",
          "CHECKPOINT_UNTRACKED_FAILED"
        );
      }
    }

    const wtTreeRes = await runGitCommand({
      grant: params.grant,
      processManager: params.processManager,
      args: ["write-tree"],
      extraEnv: idxEnv,
      trustedOverrideMap: params.trustedOverrideMap,
    });
    if (wtTreeRes.exitCode !== 0) {
      throw new CompanionGitError(
        wtTreeRes.stderr.trim() || "Failed to write checkpoint worktree tree.",
        "CHECKPOINT_WRITE_TREE_FAILED"
      );
    }
    worktreeTreeSha = wtTreeRes.stdout.trim();
  } finally {
    await fs.rm(tempIndexHostCleanup, { force: true }).catch(() => undefined);
  }

  const authorName = sanitizeGitIdentityField(params.authorName, "NEXUS Checkpoint");
  const authorEmail = sanitizeGitIdentityField(params.authorEmail, "nexus-checkpoint@localhost");
  const identEnv = {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
  };

  const indexCommitRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["commit-tree", stagedTreeSha, "-p", baseHeadSha, "-m", `nexus-checkpoint-index: ${sanitizeGitLabel(params.label)}`],
    extraEnv: identEnv,
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (indexCommitRes.exitCode !== 0) {
    throw new CompanionGitError(
      indexCommitRes.stderr.trim() || "Failed to create checkpoint index commit.",
      "CHECKPOINT_COMMIT_FAILED"
    );
  }
  const indexCommitSha = indexCommitRes.stdout.trim();

  const ckptCommitRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: [
      "commit-tree",
      worktreeTreeSha,
      "-p",
      baseHeadSha,
      "-p",
      indexCommitSha,
      "-m",
      `nexus-checkpoint: ${sanitizeGitLabel(params.label)}`,
    ],
    extraEnv: identEnv,
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (ckptCommitRes.exitCode !== 0) {
    throw new CompanionGitError(
      ckptCommitRes.stderr.trim() || "Failed to create checkpoint commit.",
      "CHECKPOINT_COMMIT_FAILED"
    );
  }
  const commitSha = ckptCommitRes.stdout.trim();
  const gitRef = `refs/nexus/checkpoints/${params.checkpointId}`;

  const updateRefRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["update-ref", gitRef, commitSha],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (updateRefRes.exitCode !== 0) {
    throw new CompanionGitError(
      updateRefRes.stderr.trim() || "Failed to pin checkpoint ref.",
      "CHECKPOINT_REF_FAILED"
    );
  }

  return {
    gitRef,
    commitSha,
    baseHeadSha,
    branchName,
    hasStagedChanges,
    hasUnstagedChanges,
    untrackedFileCount: untrackedSafePaths.length,
  };
}

async function listTreePaths(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  treeish: string;
  trustedOverrideMap?: Record<string, string>;
}): Promise<Set<string>> {
  const res = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["ls-tree", "-r", "--name-only", "-z", params.treeish],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (res.exitCode !== 0) {
    return new Set();
  }
  return new Set(res.stdout.split("\0").filter(Boolean));
}

export async function compareGitCheckpoint(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  gitRef: string;
  commitSha: string;
  baseHeadSha: string;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}) {
  const repo = await ensureGitRepository(params);
  if (!repo.isGitRepo) {
    throw new CompanionGitError("Project is not a Git repository.", "NOT_A_GIT_REPOSITORY");
  }

  // Verify checkpoint object & ref still exist intact
  const verifyRef = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["rev-parse", "--verify", params.gitRef],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (verifyRef.exitCode !== 0 || verifyRef.stdout.trim() !== params.commitSha) {
    throw new CompanionGitError(
      "Checkpoint ref is missing or no longer points to the recorded snapshot.",
      "CHECKPOINT_NOT_FOUND"
    );
  }

  // Diff checkpoint commit tree vs current working tree (and report newly added untracked files)
  const diffRes = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["diff", "--name-status", "-z", params.commitSha],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  const status = await getGitStatus(params);
  const ckptPaths = await listTreePaths({
    grant: params.grant,
    processManager: params.processManager,
    treeish: params.commitSha,
    trustedOverrideMap: params.trustedOverrideMap,
  });

  const files: Array<{ relativePath: string; changeKind: "added" | "modified" | "deleted" }> = [];
  let truncated = false;

  if (diffRes.exitCode === 0) {
    const tokens = diffRes.stdout.split("\0").filter(Boolean);
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      if (files.length >= MAX_CHECKPOINT_COMPARE_FILES) {
        truncated = true;
        break;
      }
      const code = tokens[i]![0] ?? "M";
      const filePath = tokens[i + 1]!;
      const check = await isSensitiveOrEscapingPath({
        grant: params.grant,
        relativePath: filePath,
        wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
      });
      if (!check.safe || !check.canonicalRelativePath) continue;
      files.push({
        relativePath: check.canonicalRelativePath,
        changeKind: code === "A" ? "added" : code === "D" ? "deleted" : "modified",
      });
    }
  }

  const newlyCreatedFiles: string[] = [];
  for (const u of status.untracked) {
    if (!ckptPaths.has(u.relativePath)) {
      newlyCreatedFiles.push(u.relativePath);
    }
  }

  const conflictingFiles = Array.from(
    new Set([
      ...status.staged.map((e) => e.relativePath),
      ...status.unstaged.map((e) => e.relativePath),
      ...status.untracked.filter((e) => ckptPaths.has(e.relativePath)).map((e) => e.relativePath),
    ])
  );

  return {
    files,
    newlyCreatedFiles,
    conflictingFiles,
    baseHeadChanged: repo.headSha !== params.baseHeadSha,
    currentHeadSha: repo.headSha,
    truncated,
  };
}

export async function restoreGitCheckpoint(params: {
  grant: PersistedLocalProjectGrant;
  processManager: CompanionProcessManager;
  gitRef: string;
  commitSha: string;
  baseHeadSha: string;
  branchName: string;
  createSafetyCheckpoint: boolean;
  safetyCheckpointId: string;
  safetyLabel: string;
  authorName?: string;
  authorEmail?: string;
  wslResolver?: WslRealpathResolver;
  trustedOverrideMap?: Record<string, string>;
}) {
  const preflight = await compareGitCheckpoint({
    grant: params.grant,
    processManager: params.processManager,
    gitRef: params.gitRef,
    commitSha: params.commitSha,
    baseHeadSha: params.baseHeadSha,
    wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
    trustedOverrideMap: params.trustedOverrideMap,
  });

  // Retrieve saved base HEAD (`^1`) and staged index commit (`^2`) from the verified checkpoint commit
  const p1Res = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["rev-parse", "--verify", `${params.commitSha}^1`],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  const p2Res = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["rev-parse", "--verify", `${params.commitSha}^2`],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (p1Res.exitCode !== 0 || p2Res.exitCode !== 0) {
    throw new CompanionGitError(
      "Checkpoint commit metadata is incomplete or corrupted.",
      "CHECKPOINT_CORRUPTED"
    );
  }
  const savedHeadSha = p1Res.stdout.trim();
  const indexCommitSha = p2Res.stdout.trim();

  // Mandatory non-destructive safeguard: restoreGitCheckpoint unconditionally creates a safety checkpoint first.
  const safetyCheckpoint = await createGitCheckpoint({
    grant: params.grant,
    processManager: params.processManager,
    checkpointId: params.safetyCheckpointId,
    label: params.safetyLabel,
    authorName: params.authorName,
    authorEmail: params.authorEmail,
    wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
    trustedOverrideMap: params.trustedOverrideMap,
  });

  // 1. Remove safe non-ignored untracked files created after checkpoint (never touches .gitignore'd node_modules/.env)
  for (const rel of preflight.newlyCreatedFiles) {
    const resolved = await resolveHostProjectPath({
      grant: params.grant,
      candidateRelativePath: rel,
      allowRootItself: false,
      wslResolver: effectiveWslResolver(params.grant, params.wslResolver),
    });
    const st = await fs.lstat(resolved.hostIoLexicalPath).catch(() => null);
    if (st && !st.isSymbolicLink() && st.isFile()) {
      await fs.unlink(resolved.hostIoPath);
    }
  }

  // 2. Restore HEAD cleanly on the saved branch (or detach if checkpoint was taken detached)
  if (params.branchName && params.branchName !== "HEAD") {
    const switchRes = await runGitCommand({
      grant: params.grant,
      processManager: params.processManager,
      args: ["switch", "-C", params.branchName, savedHeadSha, "--discard-changes"],
      trustedOverrideMap: params.trustedOverrideMap,
    });
    if (switchRes.exitCode !== 0) {
      throw new CompanionGitError(
        switchRes.stderr.trim() || "Failed to switch/reset target branch during checkpoint restore.",
        "CHECKPOINT_RESTORE_FAILED"
      );
    }
  } else {
    const resetHead = await runGitCommand({
      grant: params.grant,
      processManager: params.processManager,
      args: ["checkout", "--detach", "--force", savedHeadSha],
      trustedOverrideMap: params.trustedOverrideMap,
    });
    if (resetHead.exitCode !== 0) {
      throw new CompanionGitError(
        resetHead.stderr.trim() || "Failed to reset HEAD during checkpoint restore.",
        "CHECKPOINT_RESTORE_FAILED"
      );
    }
  }

  // 3. Apply exact worktree tree (staged + unstaged + restored untracked files)
  const readWt = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["read-tree", "--reset", "-u", params.commitSha],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (readWt.exitCode !== 0) {
    throw new CompanionGitError(
      readWt.stderr.trim() || "Failed to materialize checkpoint worktree files.",
      "CHECKPOINT_RESTORE_FAILED"
    );
  }

  // 4. Restore staged index tree without modifying materialized working tree
  const readIdx = await runGitCommand({
    grant: params.grant,
    processManager: params.processManager,
    args: ["read-tree", indexCommitSha],
    trustedOverrideMap: params.trustedOverrideMap,
  });
  if (readIdx.exitCode !== 0) {
    throw new CompanionGitError(
      readIdx.stderr.trim() || "Failed to restore staged index state.",
      "CHECKPOINT_RESTORE_FAILED"
    );
  }

  return {
    restored: true,
    restoredHeadSha: savedHeadSha,
    safetyCheckpoint,
    removedNewlyCreatedCount: preflight.newlyCreatedFiles.length,
  };
}
