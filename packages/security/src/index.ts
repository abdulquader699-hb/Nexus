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
