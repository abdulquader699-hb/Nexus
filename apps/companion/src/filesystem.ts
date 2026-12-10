import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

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
  validateProjectRelativePath,
} from "@nexus/execution-policy";
import type { PersistedLocalProjectGrant } from "./grants.js";

const DEFAULT_MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_DIR_ENTRIES = 500;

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
}

export interface WslRealpathResolver {
  resolve(rootPath: string, candidateRelativePath: string): Promise<{
    realRoot: string;
    realTarget: string;
    anySymlinkSegment: boolean;
  }>;
}

/**
 * Resolves a project-relative path on the actual host filesystem using segment-by-segment
 * lstat + fs.realpath.native, blocking symlinks/junctions that leave the granted root.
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
    if (wslRes.anySymlinkSegment) {
      // Allow only if resolved realpath still remains inside granted root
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
    } else {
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
    }
    return {
      canonicalRelativePath,
      realRoot: wslRes.realRoot,
      realTarget: wslRes.realTarget,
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
    return { canonicalRelativePath: ".", realRoot, realTarget: realRoot };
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
      }
    } catch (err) {
      if (err instanceof HostFilesystemError) {
        throw err;
      }
      if ((err as NodeJS.ErrnoException).code === "ENOENT" && params.allowNonExistentLeaf && isLast) {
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
        return { canonicalRelativePath, realRoot, realTarget: syntheticTarget };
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

  return { canonicalRelativePath, realRoot, realTarget };
}

export async function listGrantedProjectDirectory(params: {
  grant: PersistedLocalProjectGrant;
  relativePath: string;
}): Promise<Array<{ name: string; kind: "file" | "directory"; relativePath: string }>> {
  const resolved = await resolveHostProjectPath({
    grant: params.grant,
    candidateRelativePath: params.relativePath,
    allowRootItself: true,
  });

  const dirents = await fs.readdir(resolved.realTarget, { withFileTypes: true });
  const results: Array<{ name: string; kind: "file" | "directory"; relativePath: string }> = [];

  for (const entry of dirents) {
    if (results.length >= DEFAULT_MAX_DIR_ENTRIES) break;
    if (entry.isSymbolicLink()) continue; // Do not surface symlinks as traversable project files
    const rel =
      resolved.canonicalRelativePath === "."
        ? entry.name
        : `${resolved.canonicalRelativePath}/${entry.name}`;
    if (checkImmutableSensitivePath(rel).blocked) continue;
    results.push({
      name: entry.name,
      kind: entry.isDirectory() ? "directory" : "file",
      relativePath: rel,
    });
  }

  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

export async function readGrantedProjectFile(params: {
  grant: PersistedLocalProjectGrant;
  relativePath: string;
  maxBytes?: number;
}): Promise<{ relativePath: string; content: string; byteSize: number }> {
  const maxBytes = Math.min(params.maxBytes ?? DEFAULT_MAX_FILE_READ_BYTES, DEFAULT_MAX_FILE_READ_BYTES);
  const resolved = await resolveHostProjectPath({
    grant: params.grant,
    candidateRelativePath: params.relativePath,
    allowRootItself: false,
  });

  const stat = await fs.lstat(resolved.realTarget);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new HostFilesystemError("Target is not a regular file.", "NOT_REGULAR_FILE");
  }
  if (stat.size > maxBytes) {
    throw new HostFilesystemError(
      `File exceeds bounded read cap (${maxBytes} bytes).`,
      "FILE_TOO_LARGE"
    );
  }
  const bytes = await fs.readFile(resolved.realTarget);
  return {
    relativePath: resolved.canonicalRelativePath,
    content: bytes.toString("utf8"),
    byteSize: bytes.byteLength,
  };
}
