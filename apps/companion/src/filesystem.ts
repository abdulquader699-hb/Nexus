import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

/**
 * Resolves native OS canonical path (Windows GetFinalPathNameByHandleW via fs.realpathSync.native)
 * to expand 8.3 short names, junctions, reparse points, and POSIX symlinks accurately.
 */
export function realpathNativeSync(targetPath: string): string {
  return realpathSync.native(targetPath);
}
import {
  checkImmutableSensitivePath,
  evaluateSymlinkContainmentContract,
  platformForExecutionMode,
  resolveCanonicalTargetRelativePath,
  validateProjectRelativePath,
} from "@nexus/execution-policy";
import type { PersistedLocalProjectGrant } from "./grants.js";

const DEFAULT_MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_DIR_ENTRIES = 500;
const DEFAULT_MAX_FILE_WRITE_BYTES = 2 * 1024 * 1024;

/** Windows exposes WSL2 distributions through the `\\wsl$` UNC share. */
const WSL2_UNC_DISTRO_ROOT = "\\\\wsl$\\Ubuntu-24.04";
/** Reserved prefix for atomic-write scratch files (never surfaced in directory listings). */
const ATOMIC_WRITE_TMP_PREFIX = ".nexus-write-";

export class HostFilesystemError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "HostFilesystemError";
    this.code = code;
  }
}

export interface HostPathResolution {
  canonicalRelativePath: string;
  realRoot: string;
  realTarget: string;
  /** OS path root usable by Node `fs` for host IO (WSL2 roots map onto the `\\wsl$` UNC share). */
  hostIoRoot: string;
  /** Resolved (symlink-free) OS path used for host IO. */
  hostIoPath: string;
  /** Lexical (pre-symlink-resolution) OS path used for host IO. */
  hostIoLexicalPath: string;
}

export interface WslRealpathResolver {
  resolve(rootPath: string, candidateRelativePath: string): Promise<{
    realRoot: string;
    realTarget: string;
    anySymlinkSegment: boolean;
  }>;
}

/**
 * Maps a canonical Linux path inside the granted WSL2 distribution onto the Windows
 * `\\wsl$` UNC share so the Node host filesystem API can perform real reads/writes
 * against the very same Linux files the in-distro `realpath` verification inspected.
 */
function wsl2UncPath(linuxPath: string): string {
  const normalized = linuxPath.replace(/\//g, "\\");
  return `${WSL2_UNC_DISTRO_ROOT}${normalized}`;
}

function assertResolvedTargetNotSensitive(params: {
  realRoot: string;
  realTarget: string;
  executionMode: PersistedLocalProjectGrant["executionMode"];
}): void {
  const rel = resolveCanonicalTargetRelativePath(
    params.realRoot,
    params.realTarget,
    platformForExecutionMode(params.executionMode)
  );
  if (!rel) {
    throw new HostFilesystemError(
      "Canonical realpath target resolves outside the authorized project root boundary.",
      "SYMLINK_OR_JUNCTION_ESCAPE_BLOCKED"
    );
  }
  const sensitive = checkImmutableSensitivePath(rel);
  if (sensitive.blocked) {
    throw new HostFilesystemError(sensitive.reason, sensitive.code);
  }
}

/**
 * Resolves a project-relative path on the actual host filesystem using segment-by-segment
 * lstat + fs.realpath.native, blocking symlinks/junctions that leave the granted root OR
 * resolve onto an immutably restricted sensitive path inside the root.
 */
export async function resolveHostProjectPath(params: {
  grant: PersistedLocalProjectGrant;
  candidateRelativePath: string;
  allowRootItself?: boolean;
  allowNonExistentLeaf?: boolean;
  wslResolver?: WslRealpathResolver;
}): Promise<HostPathResolution> {
  const { grant, candidateRelativePath } = params;
  const relValidation = validateProjectRelativePath(candidateRelativePath, {
    allowRootItself: params.allowRootItself,
    platform: platformForExecutionMode(grant.executionMode),
  });
  if (!relValidation.valid || !relValidation.canonicalRelativePath) {
    throw new HostFilesystemError(relValidation.reason, relValidation.code);
  }

  const canonicalRelativePath = relValidation.canonicalRelativePath;
  const sensitiveCheck = checkImmutableSensitivePath(canonicalRelativePath);
  if (sensitiveCheck.blocked) {
    throw new HostFilesystemError(sensitiveCheck.reason, sensitiveCheck.code);
  }

  if (grant.executionMode === "wsl2_ubuntu_2404") {
    if (!params.wslResolver) {
      throw new HostFilesystemError(
        "WSL2 execution mode requires a verified Ubuntu 24.04 realpath resolver.",
        "WSL_RESOLVER_REQUIRED"
      );
    }
    const wslRes = await params.wslResolver.resolve(grant.rootPathCanonical, canonicalRelativePath);
    // The in-distro `realpath` already resolves every symlink segment; the containment
    // contract below proves the canonical target still lives inside the granted root.
    const contract = evaluateSymlinkContainmentContract({
      executionMode: "wsl2_ubuntu_2404",
      rootPath: grant.rootPathCanonical,
      candidateRelativePath,
      resolvedHostRealRoot: wslRes.realRoot,
      resolvedHostRealTarget: wslRes.realTarget,
      allowRootItself: params.allowRootItself,
      hostVerificationRequired: true,
    });
    if (!contract.allowed) {
      throw new HostFilesystemError(contract.reason, contract.code);
    }
    assertResolvedTargetNotSensitive({
      realRoot: wslRes.realRoot,
      realTarget: wslRes.realTarget,
      executionMode: grant.executionMode,
    });
    const hostIoRoot = wsl2UncPath(wslRes.realRoot);
    return {
      canonicalRelativePath,
      realRoot: wslRes.realRoot,
      realTarget: wslRes.realTarget,
      hostIoRoot,
      hostIoPath: wsl2UncPath(wslRes.realTarget),
      hostIoLexicalPath: path.win32.join(
        hostIoRoot,
        canonicalRelativePath === "." ? "" : canonicalRelativePath
      ),
    };
  }

  // Windows Native execution containment: lstat root + every segment + fs.realpath.native
  const rootLstat = await fs.lstat(grant.rootPathCanonical);
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new HostFilesystemError(
      "Granted project root is invalid or replaced by a symlink/junction.",
      "GRANT_ROOT_SYMLINK_BLOCKED"
    );
  }
  const realRoot = realpathNativeSync(grant.rootPathCanonical);

  if (canonicalRelativePath === ".") {
    const check = evaluateSymlinkContainmentContract({
      executionMode: grant.executionMode,
      rootPath: grant.rootPathCanonical,
      candidateRelativePath: ".",
      resolvedHostRealRoot: realRoot,
      resolvedHostRealTarget: realRoot,
      allowRootItself: true,
      hostVerificationRequired: true,
    });
    if (!check.allowed) {
      throw new HostFilesystemError(check.reason, check.code);
    }
    return {
      canonicalRelativePath: ".",
      realRoot,
      realTarget: realRoot,
      hostIoRoot: realRoot,
      hostIoPath: realRoot,
      hostIoLexicalPath: realRoot,
    };
  }

  const segments = canonicalRelativePath.split("/").filter(Boolean);
  let cursor = realRoot;

  for (let i = 0; i < segments.length; i++) {
    const isLast = i === segments.length - 1;
    cursor = path.join(cursor, segments[i]!);

    try {
      const st = await fs.lstat(cursor);
      if (st.isSymbolicLink()) {
        // Resolve symlink / junction target natively and immediately check root containment
        const realLink = realpathNativeSync(cursor);
        const linkCheck = evaluateSymlinkContainmentContract({
          executionMode: grant.executionMode,
          rootPath: grant.rootPathCanonical,
          candidateRelativePath: segments.slice(0, i + 1).join("/"),
          resolvedHostRealRoot: realRoot,
          resolvedHostRealTarget: realLink,
          allowRootItself: false,
          hostVerificationRequired: true,
        });
        if (!linkCheck.allowed) {
          throw new HostFilesystemError(linkCheck.reason, linkCheck.code);
        }
        assertResolvedTargetNotSensitive({
          realRoot,
          realTarget: realLink,
          executionMode: grant.executionMode,
        });
      }
    } catch (err) {
      if (err instanceof HostFilesystemError) {
        throw err;
      }
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        if (params.allowNonExistentLeaf && isLast) {
          const parentReal = realpathNativeSync(path.dirname(cursor));
          const syntheticTarget = path.join(parentReal, segments[i]!);
          const check = evaluateSymlinkContainmentContract({
            executionMode: grant.executionMode,
            rootPath: grant.rootPathCanonical,
            candidateRelativePath,
            resolvedHostRealRoot: realRoot,
            resolvedHostRealTarget: syntheticTarget,
            allowRootItself: false,
            hostVerificationRequired: true,
          });
          if (!check.allowed) {
            throw new HostFilesystemError(check.reason, check.code);
          }
          assertResolvedTargetNotSensitive({
            realRoot,
            realTarget: syntheticTarget,
            executionMode: grant.executionMode,
          });
          return {
            canonicalRelativePath,
            realRoot,
            realTarget: syntheticTarget,
            hostIoRoot: realRoot,
            hostIoPath: syntheticTarget,
            hostIoLexicalPath: path.join(realRoot, canonicalRelativePath),
          };
        }
        if (params.allowNonExistentLeaf) {
          // An intermediate directory is missing. Increment 1 never creates directories
          // implicitly, so the write fails closed with an explicit, actionable code.
          throw new HostFilesystemError(
            `Parent directory '${segments.slice(0, i).join("/")}' does not exist inside the granted project root.`,
            "PARENT_DIRECTORY_NOT_FOUND"
          );
        }
      }
      throw new HostFilesystemError(
        `Target path '${canonicalRelativePath}' does not exist inside granted root.`,
        "TARGET_NOT_FOUND"
      );
    }
  }

  const realTarget = realpathNativeSync(cursor);
  const finalCheck = evaluateSymlinkContainmentContract({
    executionMode: grant.executionMode,
    rootPath: grant.rootPathCanonical,
    candidateRelativePath,
    resolvedHostRealRoot: realRoot,
    resolvedHostRealTarget: realTarget,
    allowRootItself: params.allowRootItself,
    hostVerificationRequired: true,
  });
  if (!finalCheck.allowed) {
    throw new HostFilesystemError(finalCheck.reason, finalCheck.code);
  }
  assertResolvedTargetNotSensitive({
    realRoot,
    realTarget,
    executionMode: grant.executionMode,
  });

  return {
    canonicalRelativePath,
    realRoot,
    realTarget,
    hostIoRoot: realRoot,
    hostIoPath: realTarget,
    hostIoLexicalPath: path.join(realRoot, canonicalRelativePath),
  };
}

export async function listGrantedProjectDirectory(params: {
  grant: PersistedLocalProjectGrant;
  relativePath: string;
  wslResolver?: WslRealpathResolver;
}): Promise<
  Array<{
    name: string;
    kind: "file" | "directory";
    relativePath: string;
    byteSize?: number;
    modifiedAt?: string;
  }>
> {
  const resolved = await resolveHostProjectPath({
    grant: params.grant,
    candidateRelativePath: params.relativePath,
    allowRootItself: true,
    wslResolver: params.wslResolver,
  });

  const dirents = await fs.readdir(resolved.hostIoPath, { withFileTypes: true });
  const results: Array<{
    name: string;
    kind: "file" | "directory";
    relativePath: string;
    byteSize?: number;
    modifiedAt?: string;
  }> = [];

  for (const entry of dirents) {
    if (results.length >= DEFAULT_MAX_DIR_ENTRIES) break;
    if (entry.isSymbolicLink()) continue; // Do not surface symlinks as traversable project files
    if (entry.name.startsWith(ATOMIC_WRITE_TMP_PREFIX)) continue; // Internal atomic-write scratch file
    const rel =
      resolved.canonicalRelativePath === "."
        ? entry.name
        : `${resolved.canonicalRelativePath}/${entry.name}`;
    if (checkImmutableSensitivePath(rel).blocked) continue;
    const entryKind = entry.isDirectory() ? "directory" : "file";
    let byteSize: number | undefined;
    let modifiedAt: string | undefined;
    try {
      const st = await fs.lstat(path.join(resolved.hostIoPath, entry.name));
      if (st.isSymbolicLink()) continue;
      byteSize = entryKind === "directory" ? 0 : st.size;
      modifiedAt = st.mtime.toISOString();
    } catch {
      continue;
    }
    results.push({
      name: entry.name,
      kind: entryKind,
      relativePath: rel,
      byteSize,
      modifiedAt,
    });
  }

  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

export async function statGrantedProjectPath(params: {
  grant: PersistedLocalProjectGrant;
  relativePath: string;
  wslResolver?: WslRealpathResolver;
}): Promise<{
  relativePath: string;
  kind: "file" | "directory";
  byteSize: number;
  modifiedAt: string;
  isReadOnly: boolean;
}> {
  const resolved = await resolveHostProjectPath({
    grant: params.grant,
    candidateRelativePath: params.relativePath,
    allowRootItself: true,
    wslResolver: params.wslResolver,
  });

  const st = await fs.lstat(resolved.hostIoPath);
  if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
    throw new HostFilesystemError("Target is not a regular file or directory.", "NOT_REGULAR_ENTRY");
  }
  return {
    relativePath: resolved.canonicalRelativePath,
    kind: st.isDirectory() ? "directory" : "file",
    byteSize: st.isDirectory() ? 0 : st.size,
    modifiedAt: st.mtime.toISOString(),
    isReadOnly: (st.mode & 0o222) === 0,
  };
}

export async function readGrantedProjectFile(params: {
  grant: PersistedLocalProjectGrant;
  relativePath: string;
  maxBytes?: number;
  wslResolver?: WslRealpathResolver;
}): Promise<{ relativePath: string; content: string; byteSize: number; sha256: string }> {
  const maxBytes = Math.min(params.maxBytes ?? DEFAULT_MAX_FILE_READ_BYTES, DEFAULT_MAX_FILE_READ_BYTES);
  const resolved = await resolveHostProjectPath({
    grant: params.grant,
    candidateRelativePath: params.relativePath,
    allowRootItself: false,
    wslResolver: params.wslResolver,
  });

  const stat = await fs.lstat(resolved.hostIoPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new HostFilesystemError("Target is not a regular file.", "NOT_REGULAR_FILE");
  }
  if (stat.size > maxBytes) {
    throw new HostFilesystemError(
      `File exceeds bounded read cap (${maxBytes} bytes).`,
      "FILE_TOO_LARGE"
    );
  }
  const bytes = await fs.readFile(resolved.hostIoPath);
  return {
    relativePath: resolved.canonicalRelativePath,
    content: bytes.toString("utf8"),
    byteSize: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

/**
 * Creates or overwrites a single file inside the granted project root.
 *
 * Security contract:
 * - path is canonicalised and proven contained by `resolveHostProjectPath`
 *   (symlink / junction realpath verification, no traversal, no drive/UNC paths);
 * - immutable sensitive-file denylist (`.env`, private keys, `.git/config`, ...) applies;
 * - writing through a symlink/junction leaf is refused outright;
 * - the write is atomic (same-directory scratch file + rename) so readers never
 *   observe a partially written file.
 */
export async function writeGrantedProjectFile(params: {
  grant: PersistedLocalProjectGrant;
  relativePath: string;
  content: string;
  expectedSha256?: string | null;
  maxBytes?: number;
  wslResolver?: WslRealpathResolver;
}): Promise<{
  relativePath: string;
  byteSize: number;
  sha256: string;
  created: boolean;
}> {
  const maxBytes = Math.min(params.maxBytes ?? DEFAULT_MAX_FILE_WRITE_BYTES, DEFAULT_MAX_FILE_WRITE_BYTES);
  const contentBytes = Buffer.from(params.content, "utf8");
  if (contentBytes.byteLength > maxBytes) {
    throw new HostFilesystemError(
      `Write exceeds bounded file cap (${maxBytes} bytes).`,
      "FILE_TOO_LARGE"
    );
  }

  const resolved = await resolveHostProjectPath({
    grant: params.grant,
    candidateRelativePath: params.relativePath,
    allowRootItself: false,
    allowNonExistentLeaf: true,
    wslResolver: params.wslResolver,
  });

  const existingStat = await fs.lstat(resolved.hostIoLexicalPath).catch(() => null);
  if (existingStat?.isSymbolicLink()) {
    throw new HostFilesystemError(
      "Refusing to write through a symbolic link or junction.",
      "SYMLINK_WRITE_BLOCKED"
    );
  }
  if (existingStat && !existingStat.isFile()) {
    throw new HostFilesystemError("Target path is not a regular file.", "NOT_REGULAR_FILE");
  }

  if (existingStat?.isFile() && params.expectedSha256) {
    const current = await fs.readFile(resolved.hostIoPath);
    const currentSha = createHash("sha256").update(current).digest("hex");
    if (currentSha !== params.expectedSha256.toLowerCase()) {
      throw new HostFilesystemError(
        "File changed on disk since it was read; refusing to overwrite with stale content.",
        "FILE_MODIFIED_CONFLICT"
      );
    }
  }

  const scratchPath = path.join(
    path.dirname(resolved.hostIoPath),
    `${ATOMIC_WRITE_TMP_PREFIX}${randomUUID()}.tmp`
  );
  try {
    await fs.writeFile(scratchPath, contentBytes, { flag: "wx" });
    await fs.rename(scratchPath, resolved.hostIoPath);
  } catch (err) {
    await fs.rm(scratchPath, { force: true }).catch(() => undefined);
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new HostFilesystemError(
        "Target parent directory does not exist inside the granted project root.",
        "PARENT_DIRECTORY_NOT_FOUND"
      );
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new HostFilesystemError(
        "Host filesystem denied writing the target file.",
        "HOST_WRITE_DENIED"
      );
    }
    throw err;
  }

  return {
    relativePath: resolved.canonicalRelativePath,
    byteSize: contentBytes.byteLength,
    sha256: createHash("sha256").update(contentBytes).digest("hex"),
    created: !existingStat,
  };
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * Applies an ordered list of exact-match hunks to a project file.
 *
 * Every `find` block must match exactly one location in the current file content;
 * otherwise the patch fails closed with PATCH_CONTEXT_MISMATCH and nothing is written.
 */
export async function applyGrantedProjectPatch(params: {
  grant: PersistedLocalProjectGrant;
  relativePath: string;
  hunks: Array<{ find: string; replace: string }>;
  expectedSha256?: string | null;
  wslResolver?: WslRealpathResolver;
}): Promise<{
  relativePath: string;
  byteSize: number;
  sha256: string;
  appliedHunks: number;
}> {
  const current = await readGrantedProjectFile({
    grant: params.grant,
    relativePath: params.relativePath,
    wslResolver: params.wslResolver,
  });

  if (params.expectedSha256 && current.sha256 !== params.expectedSha256.toLowerCase()) {
    throw new HostFilesystemError(
      "File changed on disk since it was read; refusing to apply a stale patch.",
      "FILE_MODIFIED_CONFLICT"
    );
  }

  let next = current.content;
  for (let i = 0; i < params.hunks.length; i++) {
    const hunk = params.hunks[i]!;
    const occurrences = countOccurrences(next, hunk.find);
    if (occurrences !== 1) {
      throw new HostFilesystemError(
        `Patch hunk ${i + 1} matched ${occurrences} locations; expected exactly one.`,
        "PATCH_CONTEXT_MISMATCH"
      );
    }
    next = next.replace(hunk.find, () => hunk.replace);
  }

  if (next === current.content) {
    return {
      relativePath: current.relativePath,
      byteSize: current.byteSize,
      sha256: current.sha256,
      appliedHunks: params.hunks.length,
    };
  }

  const written = await writeGrantedProjectFile({
    grant: params.grant,
    relativePath: current.relativePath,
    content: next,
    wslResolver: params.wslResolver,
  });

  return {
    relativePath: written.relativePath,
    byteSize: written.byteSize,
    sha256: written.sha256,
    appliedHunks: params.hunks.length,
  };
}
