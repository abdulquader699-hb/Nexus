import { eq } from "drizzle-orm";
import { securityAuditEvents, user, type NexusDatabase } from "@nexus/db";
import { hashDeletedEntityId } from "@nexus/security";
import { HttpError } from "./intelligence/context.js";

export function parsePlatformAdminAllowlist(raw?: string): Set<string> {
  if (!raw) return new Set();
  const ids = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return new Set(ids);
}

/**
 * P25-Q1 fail-closed platform administrator predicate:
 * Requires BOTH a non-empty server-side allowlist containing `userId`
 * AND `platform_role = 'platform_admin'` in PostgreSQL.
 */
export function isPlatformAdminAuthorized(params: {
  userId: string;
  dbPlatformRole: string | null | undefined;
  allowlist: ReadonlySet<string>;
}): boolean {
  if (params.allowlist.size === 0) {
    return false;
  }
  return params.dbPlatformRole === "platform_admin" && params.allowlist.has(params.userId);
}

export async function assertPlatformAdminAndAudit(
  db: NexusDatabase,
  params: {
    userId: string;
    allowlist: ReadonlySet<string>;
    action: string;
    resourceType: string;
    resourceId?: string | null;
  }
): Promise<void> {
  const [u] = await db
    .select({ platformRole: user.platformRole })
    .from(user)
    .where(eq(user.id, params.userId))
    .limit(1);

  const authorized = isPlatformAdminAuthorized({
    userId: params.userId,
    dbPlatformRole: u?.platformRole,
    allowlist: params.allowlist,
  });

  await db
    .insert(securityAuditEvents)
    .values({
      workspaceId: null,
      actorUserId: params.userId,
      actorUserIdHash: hashDeletedEntityId("user", params.userId),
      action: authorized ? params.action : "platform_admin.access_denied",
      resourceType: params.resourceType,
      resourceId: params.resourceId ?? null,
      metadata: {
        allowlistConfigured: params.allowlist.size > 0,
        authorized,
      },
    })
    .catch(() => undefined);

  if (!authorized) {
    throw new HttpError(
      403,
      "PLATFORM_ADMIN_REQUIRED",
      "Platform administrator authorization is required."
    );
  }
}
