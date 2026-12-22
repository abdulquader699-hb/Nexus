import path from "node:path";
import type { WorkspaceRole } from "@nexus/shared-types";

export * from "./crypto.js";
export * from "./deletion-ledger.js";
export * from "./ssrf.js";
export * from "./storage.js";

export const LOG_REDACT_PATHS: string[] = [
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers['set-cookie']",
  "password",
  "token",
  "apiKey",
  "secret",
  "encryptedSecret",
  "betterAuthSecret",
  "masterKey",
  "*.password",
  "*.token",
  "*.apiKey",
  "*.secret",
  "*.encryptedSecret",
  "*.betterAuthSecret",
  "*.masterKey",
  "*.*.password",
  "*.*.token",
  "*.*.apiKey",
  "*.*.secret",
  "*.*.encryptedSecret",
];

const SENSITIVE_KEY_RE = /(password|secret|token|apikey|api_key|authorization|cookie)/i;

export function redactSensitiveObject<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveObject(item)) as T;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = redactSensitiveObject(entry);
    }
  }
  return result as T;
}

const CLI_INLINE_CODE_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c"]);
const CLI_SENSITIVE_FLAG_RE = /^(-{1,2}[a-z0-9-]*(token|secret|password|passwd|pass|api[-_]?key|auth|bearer|credential|private[-_]?key|cookie)[a-z0-9-]*)(?:=(.*))?$/i;
const CLI_INLINE_SECRET_VALUE_RE = /^(bearer\s+.+|(?:sk|ghp|gho|ghu|ghs|github_pat|nvapi|xox[baprs]|AIza)[_-]?[A-Za-z0-9._-]{8,})$/i;
const CLI_URL_USERINFO_RE = /^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/i;

/**
 * Redacts inline script payloads and credential-like CLI flag values before persisting
 * human-readable approval summaries or structured execution audit metadata.
 */
export function redactCommandArgsForDisplay(args: readonly string[]): string[] {
  const sanitized: string[] = [];
  let redactNextAsInlineCode = false;
  let redactNextAsSecret = false;

  for (const arg of args) {
    if (redactNextAsInlineCode) {
      sanitized.push("[REDACTED_INLINE_CODE]");
      redactNextAsInlineCode = false;
      continue;
    }
    if (redactNextAsSecret) {
      sanitized.push("[REDACTED]");
      redactNextAsSecret = false;
      continue;
    }

    const lower = arg.toLowerCase();
    if (CLI_INLINE_CODE_FLAGS.has(lower)) {
      sanitized.push(arg);
      redactNextAsInlineCode = true;
      continue;
    }
    if (lower.startsWith("--eval=") || lower.startsWith("-e=")) {
      sanitized.push(`${arg.slice(0, arg.indexOf("=") + 1)}[REDACTED_INLINE_CODE]`);
      continue;
    }

    const flagMatch = CLI_SENSITIVE_FLAG_RE.exec(arg);
    if (flagMatch) {
      if (flagMatch[3] !== undefined) {
        sanitized.push(`${flagMatch[1]}=[REDACTED]`);
      } else {
        sanitized.push(arg);
        redactNextAsSecret = true;
      }
      continue;
    }

    if (CLI_INLINE_SECRET_VALUE_RE.test(arg)) {
      sanitized.push("[REDACTED]");
      continue;
    }

    if (CLI_URL_USERINFO_RE.test(arg)) {
      sanitized.push(arg.replace(CLI_URL_USERINFO_RE, "$1[REDACTED]@"));
      continue;
    }

    sanitized.push(arg);
  }

  return sanitized;
}

const ROLE_WEIGHT: Record<WorkspaceRole, number> = {
  viewer: 1,
  member: 2,
  admin: 3,
  owner: 4,
};

export function hasRequiredWorkspaceRole(
  actualRole: WorkspaceRole,
  minimumRole: WorkspaceRole
): boolean {
  return ROLE_WEIGHT[actualRole] >= ROLE_WEIGHT[minimumRole];
}

/**
 * Resolves a candidate relative path inside a strict root directory and blocks traversal (`..` / absolute escapes).
 */
export function resolveContainedPath(rootDir: string, candidatePath: string): string {
  const normalizedRoot = path.resolve(rootDir);
  if (!candidatePath || candidatePath.trim().length === 0 || candidatePath.includes("\0")) {
    throw new Error("Path must be a non-empty relative path inside workspace scope.");
  }
  if (path.isAbsolute(candidatePath)) {
    throw new Error("Absolute paths are not permitted inside workspace scope.");
  }
  const resolved = path.resolve(normalizedRoot, candidatePath);
  const relative = path.relative(normalizedRoot, resolved);
  if (!relative || relative === "." || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Path traversal or root directory reference outside workspace scope is blocked.");
  }
  return resolved;
}

export function slugifyIdentifier(input: string): string {
  const base = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || "item";
}
