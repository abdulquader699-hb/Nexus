import path from "node:path";
import type { CompanionExecutionMode } from "@nexus/shared-types";

export type PathPlatform = "windows" | "posix";

export interface PathValidationResult {
  valid: boolean;
  canonicalRelativePath: string | null;
  segments: string[];
  code: string;
  reason: string;
}

export interface SensitivePathCheckResult {
  blocked: boolean;
  code: string;
  reason: string;
}

export interface SymlinkContainmentInput {
  executionMode: CompanionExecutionMode;
  rootPath: string;
  candidateRelativePath: string;
  resolvedHostRealRoot?: string | null;
  resolvedHostRealTarget?: string | null;
  allowRootItself?: boolean;
  hostVerificationRequired: boolean;
}

export interface SymlinkContainmentResult {
  allowed: boolean;
  hostRealpathVerified: boolean;
  canonicalRelativePath: string | null;
  code: string;
  reason: string;
}

const WINDOWS_RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/;

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".nexus-companion",
  "appdata",
]);

const SENSITIVE_EXACT_FILENAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  "_netrc",
  ".pypirc",
  ".dockercfg",
  "credentials.json",
  "secrets.json",
]);

const SENSITIVE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".pfx",
  ".p12",
  ".jks",
  ".kdbx",
  ".ppk",
]);

export function platformForExecutionMode(mode: CompanionExecutionMode): PathPlatform {
  return mode === "windows_native" ? "windows" : "posix";
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 0x20) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and normalizes a workspace/project-relative path into forward-slash canonical form
 * without permitting drive letters, drive-relative paths, UNC shares, traversal, or ADS streams.
 */
export function validateProjectRelativePath(
  candidatePath: string,
  options?: { allowRootItself?: boolean; platform?: PathPlatform }
): PathValidationResult {
  const allowRootItself = options?.allowRootItself === true;
  if (typeof candidatePath !== "string" || candidatePath.trim().length === 0) {
    return {
      valid: false,
      canonicalRelativePath: null,
      segments: [],
      code: "EMPTY_PATH",
      reason: "Path must be a non-empty relative path inside project scope.",
    };
  }

  if (hasControlCharacters(candidatePath)) {
    return {
      valid: false,
      canonicalRelativePath: null,
      segments: [],
      code: "CONTROL_CHARACTER_IN_PATH",
      reason: "Path contains forbidden control or null characters.",
    };
  }

  const trimmed = candidatePath.trim();
  if (trimmed === ".") {
    if (allowRootItself) {
      return {
        valid: true,
        canonicalRelativePath: ".",
        segments: [],
        code: "OK",
        reason: "Project root directory allowed.",
      };
    }
    return {
      valid: false,
      canonicalRelativePath: null,
      segments: [],
      code: "ROOT_REFERENCE_BLOCKED",
      reason: "Operation targets the project root directly rather than a contained file path.",
    };
  }

  if (
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("\\") ||
    trimmed.startsWith("/")
  ) {
    return {
      valid: false,
      canonicalRelativePath: null,
      segments: [],
      code: "ABSOLUTE_OR_UNC_PATH_BLOCKED",
      reason: "Absolute, root-anchored, and UNC network paths are forbidden.",
    };
  }

  if (WINDOWS_DRIVE_PREFIX_RE.test(trimmed)) {
    return {
      valid: false,
      canonicalRelativePath: null,
      segments: [],
      code: "WINDOWS_DRIVE_PATH_BLOCKED",
      reason: "Windows drive-letter and drive-relative paths are forbidden.",
    };
  }

  // Split on both POSIX and Windows separators regardless of current host OS.
  const rawSegments = trimmed.split(/[/\\]+/).filter((seg) => seg.length > 0 && seg !== ".");
  if (rawSegments.length === 0) {
    return {
      valid: false,
      canonicalRelativePath: null,
      segments: [],
      code: "EMPTY_PATH",
      reason: "Path resolves to an empty relative location.",
    };
  }

  for (const segment of rawSegments) {
    if (segment === "..") {
      return {
        valid: false,
        canonicalRelativePath: null,
        segments: [],
        code: "PATH_TRAVERSAL_BLOCKED",
        reason: "Parent-directory traversal segments ('..') are forbidden.",
      };
    }
    if (segment.includes(":")) {
      return {
        valid: false,
        canonicalRelativePath: null,
        segments: [],
        code: "ALTERNATE_DATA_STREAM_BLOCKED",
        reason: "Colons / Windows Alternate Data Streams are forbidden in relative paths.",
      };
    }
    if (WINDOWS_RESERVED_DEVICE_RE.test(segment)) {
      return {
        valid: false,
        canonicalRelativePath: null,
        segments: [],
        code: "WINDOWS_RESERVED_DEVICE_BLOCKED",
        reason: `Reserved Windows device filename ('${segment}') is forbidden.`,
      };
    }
    // Check decoded traversal tricks (%2e%2e / ..%2f) defensively in path segments.
    const lowered = segment.toLowerCase();
    if (lowered.includes("%2e") || lowered.includes("%2f") || lowered.includes("%5c")) {
      return {
        valid: false,
        canonicalRelativePath: null,
        segments: [],
        code: "ENCODED_TRAVERSAL_BLOCKED",
        reason: "Percent-encoded path separators or dot-segments are forbidden.",
      };
    }
  }

  return {
    valid: true,
    canonicalRelativePath: rawSegments.join("/"),
    segments: rawSegments,
    code: "OK",
    reason: "Relative path syntax validated.",
  };
}

/**
 * Checks strict directory containment using path.relative semantics (never naive startsWith),
 * handling Windows case-insensitivity cleanly.
 */
export function isPathStrictlyContained(
  rootPath: string,
  candidatePath: string,
  platform: PathPlatform,
  options?: { allowRootItself?: boolean }
): boolean {
  if (!rootPath || !candidatePath || hasControlCharacters(rootPath) || hasControlCharacters(candidatePath)) {
    return false;
  }

  const allowRoot = options?.allowRootItself === true;
  if (platform === "windows") {
    const resolvedRoot = path.win32.resolve(rootPath);
    const resolvedCandidate = path.win32.resolve(resolvedRoot, candidatePath);
    const rel = path.win32.relative(resolvedRoot.toLowerCase(), resolvedCandidate.toLowerCase());
    if (rel === "") {
      return allowRoot;
    }
    if (rel === ".." || rel.startsWith("..\\") || path.win32.isAbsolute(rel)) {
      return false;
    }
    return true;
  }

  const resolvedRoot = path.posix.resolve(rootPath);
  const resolvedCandidate = path.posix.resolve(resolvedRoot, candidatePath);
  const rel = path.posix.relative(resolvedRoot, resolvedCandidate);
  if (rel === "") {
    return allowRoot;
  }
  if (rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) {
    return false;
  }
  return true;
}

/**
 * Resolves a real host target path relative to the canonical project root in POSIX
 * forward-slash form. Returns `null` if the target escapes the root.
 */
export function resolveCanonicalTargetRelativePath(
  realRoot: string,
  realTarget: string,
  platform: PathPlatform
): string | null {
  if (!realRoot || !realTarget || hasControlCharacters(realRoot) || hasControlCharacters(realTarget)) {
    return null;
  }

  if (platform === "windows") {
    const resolvedRoot = path.win32.resolve(realRoot);
    const resolvedTarget = path.win32.resolve(realTarget);
    const relLower = path.win32.relative(resolvedRoot.toLowerCase(), resolvedTarget.toLowerCase());
    if (relLower === "") {
      return ".";
    }
    if (relLower === ".." || relLower.startsWith("..\\") || path.win32.isAbsolute(relLower)) {
      return null;
    }
    const rawRel = path.win32.relative(resolvedRoot, resolvedTarget);
    return rawRel === "" ? "." : rawRel.replaceAll("\\", "/");
  }

  const resolvedRoot = path.posix.resolve(realRoot);
  const resolvedTarget = path.posix.resolve(realTarget);
  const rel = path.posix.relative(resolvedRoot, resolvedTarget);
  if (rel === "") {
    return ".";
  }
  if (rel === ".." || rel.startsWith("../") || path.posix.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

/**
 * Enforces the Stage 3.0 contract requiring host realpath verification before host IO occurs
 * (actual fs.realpath.native calls run in Stage 3.1 apps/companion).
 */
export function evaluateSymlinkContainmentContract(
  input: SymlinkContainmentInput
): SymlinkContainmentResult {
  const platform = platformForExecutionMode(input.executionMode);
  const relCheck = validateProjectRelativePath(input.candidateRelativePath, {
    allowRootItself: input.allowRootItself,
    platform,
  });

  if (!relCheck.valid || !relCheck.canonicalRelativePath) {
    return {
      allowed: false,
      hostRealpathVerified: false,
      canonicalRelativePath: null,
      code: relCheck.code,
      reason: relCheck.reason,
    };
  }

  const lexicalContained = isPathStrictlyContained(
    input.rootPath,
    relCheck.canonicalRelativePath,
    platform,
    { allowRootItself: input.allowRootItself }
  );
  if (!lexicalContained) {
    return {
      allowed: false,
      hostRealpathVerified: false,
      canonicalRelativePath: null,
      code: "LEXICAL_ROOT_ESCAPE",
      reason: "Candidate path escapes configured project root boundary.",
    };
  }

  const hasHostRealpaths =
    typeof input.resolvedHostRealRoot === "string" &&
    input.resolvedHostRealRoot.trim().length > 0 &&
    typeof input.resolvedHostRealTarget === "string" &&
    input.resolvedHostRealTarget.trim().length > 0;

  if (!hasHostRealpaths) {
    if (input.hostVerificationRequired) {
      return {
        allowed: false,
        hostRealpathVerified: false,
        canonicalRelativePath: relCheck.canonicalRelativePath,
        code: "HOST_REALPATH_VERIFICATION_REQUIRED",
        reason: "Host filesystem execution requires verified realpath root and target containment.",
      };
    }
    return {
      allowed: true,
      hostRealpathVerified: false,
      canonicalRelativePath: relCheck.canonicalRelativePath,
      code: "PREFLIGHT_OK_REALPATH_PENDING",
      reason: "API pre-flight lexical path check passed; host realpath verification required at execution.",
    };
  }

  const realContained = isPathStrictlyContained(
    input.resolvedHostRealRoot!,
    input.resolvedHostRealTarget!,
    platform,
    { allowRootItself: input.allowRootItself }
  );

  if (!realContained) {
    return {
      allowed: false,
      hostRealpathVerified: true,
      canonicalRelativePath: null,
      code: "SYMLINK_OR_JUNCTION_ESCAPE_BLOCKED",
      reason: "Canonical realpath target resolves outside the authorized project root boundary.",
    };
  }

  return {
    allowed: true,
    hostRealpathVerified: true,
    canonicalRelativePath: relCheck.canonicalRelativePath,
    code: "REALPATH_CONTAINMENT_VERIFIED",
    reason: "Canonical realpath containment verified inside project root.",
  };
}

/**
 * Immutable denylist of sensitive files and internal system directories that no approval may bypass.
 */
export function isGitInternalMetadataPath(canonicalRelativePath: string): boolean {
  const norm = canonicalRelativePath.replaceAll("\\", "/").toLowerCase();
  return norm === ".git" || norm.startsWith(".git/");
}

export function checkImmutableSensitivePath(canonicalRelativePath: string): SensitivePathCheckResult {
  if (!canonicalRelativePath || canonicalRelativePath === ".") {
    return {
      blocked: false,
      code: "OK",
      reason: "Root reference checked.",
    };
  }

  const normalized = canonicalRelativePath.replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  const lowerSegments = segments.map((s) => s.toLowerCase());

  for (let i = 0; i < lowerSegments.length; i++) {
    const seg = lowerSegments[i]!;
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) {
      return {
        blocked: true,
        code: "IMMUTABLE_SENSITIVE_DIRECTORY",
        reason: `Access to sensitive directory '${segments[i]}' is immutably prohibited.`,
      };
    }

    if (
      seg === ".git" &&
      i + 1 < lowerSegments.length &&
      (lowerSegments[i + 1] === "hooks" || lowerSegments.slice(i + 1).includes("config"))
    ) {
      return {
        blocked: true,
        code: "IMMUTABLE_GIT_INTERNALS_BLOCKED",
        reason: `Access to '.git' configuration/hook metadata is immutably prohibited.`,
      };
    }

    if (seg === ".docker" && lowerSegments[i + 1] === "config.json") {
      return {
        blocked: true,
        code: "IMMUTABLE_SENSITIVE_FILE",
        reason: "Access to '.docker/config.json' is immutably prohibited.",
      };
    }
  }

  const fileName = lowerSegments[lowerSegments.length - 1]!;
  if (
    SENSITIVE_EXACT_FILENAMES.has(fileName) ||
    fileName.startsWith(".env.") ||
    fileName.startsWith("id_rsa") ||
    fileName.startsWith("id_ed25519") ||
    fileName.startsWith("id_ecdsa") ||
    fileName.startsWith("id_dsa") ||
    fileName.startsWith("service-account") ||
    fileName.includes("kubeconfig")
  ) {
    return {
      blocked: true,
      code: "IMMUTABLE_SENSITIVE_FILE",
      reason: `Access to credential or environment file '${segments[segments.length - 1]}' is immutably prohibited.`,
    };
  }

  const ext = path.posix.extname(fileName);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return {
      blocked: true,
      code: "IMMUTABLE_PRIVATE_KEY_EXTENSION",
      reason: `Access to private key or keystore extension '${ext}' is immutably prohibited.`,
    };
  }

  return {
    blocked: false,
    code: "OK",
    reason: "Path cleared immutable sensitive-file checks.",
  };
}

function globToRegExp(glob: string, caseInsensitive: boolean): RegExp {
  let regex = "^";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        regex += ".*";
        i += glob[i + 2] === "/" ? 3 : 2;
        continue;
      }
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    i += 1;
  }
  regex += "$";
  return new RegExp(regex, caseInsensitive ? "i" : "");
}

export function matchesAllowedPathGlobs(
  canonicalRelativePath: string,
  globs: readonly string[],
  platform: PathPlatform
): boolean {
  if (globs.length === 0) {
    return false;
  }
  const normalized = canonicalRelativePath.replaceAll("\\", "/");
  const caseInsensitive = platform === "windows";
  return globs.some((glob) => globToRegExp(glob.replaceAll("\\", "/"), caseInsensitive).test(normalized));
}
