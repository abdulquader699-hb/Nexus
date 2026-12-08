import { and, eq, sql } from "drizzle-orm";
import { hasRequiredWorkspaceRole, redactSensitiveObject, slugifyIdentifier } from "@nexus/security";
import type { WorkspaceRole } from "@nexus/shared-types";
import type { NexusDatabase } from "./client.js";
import {
  auditEvents,
  workspaceMembers,
  workspaces,
  workspaceSettings,
} from "./schema.js";

export class TenantAuthorizationError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(message: string, statusCode = 403, code = "FORBIDDEN") {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface TenantScopeContext {
  tx: Parameters<Parameters<NexusDatabase["transaction"]>[0]>[0];
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Enforces workspace membership & role at both application and PostgreSQL RLS layers
 * using parameterized set_config() calls (never SQL string interpolation).
 */
export async function withWorkspaceScope<T>(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    userId: string;
    minimumRole?: WorkspaceRole;
  },
  fn: (ctx: TenantScopeContext) => Promise<T>
): Promise<T> {
  if (!UUID_RE.test(params.workspaceId)) {
    throw new TenantAuthorizationError("Invalid workspace identifier", 400, "INVALID_WORKSPACE_ID");
  }

  return db.transaction(async (tx) => {
    const [membership] = await tx
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, params.workspaceId),
          eq(workspaceMembers.userId, params.userId)
        )
      )
      .limit(1);

    if (!membership) {
      throw new TenantAuthorizationError(
        "Workspace not found or access denied.",
        403,
        "WORKSPACE_ACCESS_DENIED"
      );
    }

    const minimumRole = params.minimumRole ?? "viewer";
    if (!hasRequiredWorkspaceRole(membership.role, minimumRole)) {
      throw new TenantAuthorizationError(
        `Insufficient workspace permissions; requires ${minimumRole}.`,
        403,
        "INSUFFICIENT_ROLE"
      );
    }

    await tx.execute(
      sql`SELECT set_config('app.current_workspace_id', ${params.workspaceId}, true), set_config('app.current_user_id', ${params.userId}, true)`
    );

    return fn({
      tx,
      workspaceId: params.workspaceId,
      userId: params.userId,
      role: membership.role,
    });
  });
}

export async function createWorkspaceWithDefaults(
  db: NexusDatabase,
  params: {
    name: string;
    ownerUserId: string;
  }
) {
  return db.transaction(async (tx) => {
    const baseSlug = slugifyIdentifier(params.name);
    const suffix = Math.random().toString(36).slice(2, 7);
    const slug = `${baseSlug}-${suffix}`;

    const [created] = await tx
      .insert(workspaces)
      .values({
        name: params.name,
        slug,
        createdByUserId: params.ownerUserId,
      })
      .returning();

    if (!created) {
      throw new Error("Failed to insert workspace");
    }

    await tx.insert(workspaceMembers).values({
      workspaceId: created.id,
      userId: params.ownerUserId,
      role: "owner",
    });

    await tx.execute(
      sql`SELECT set_config('app.current_workspace_id', ${created.id}, true), set_config('app.current_user_id', ${params.ownerUserId}, true)`
    );

    await tx.insert(workspaceSettings).values({
      workspaceId: created.id,
    });

    await tx.insert(auditEvents).values({
      workspaceId: created.id,
      userId: params.ownerUserId,
      action: "workspace.created",
      resourceType: "workspace",
      resourceId: created.id,
      metadata: redactSensitiveObject({ name: created.name, slug: created.slug }),
    });

    return {
      ...created,
      role: "owner" as const,
    };
  });
}
