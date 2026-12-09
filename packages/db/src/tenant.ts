import { and, eq, sql } from "drizzle-orm";
import { hasRequiredWorkspaceRole, redactSensitiveObject, slugifyIdentifier } from "@nexus/security";
import type { WorkspaceRole } from "@nexus/shared-types";
import type { NexusDatabase } from "./client.js";
import {
  auditEvents,
  workspaceMembers,
  workspacePlatformPolicies,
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
  lifecycleState: "active" | "deletion_requested" | "grace_period" | "purging" | "deleted";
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
    requireActiveWorkspace?: boolean;
  },
  fn: (ctx: TenantScopeContext) => Promise<T>
): Promise<T> {
  if (!UUID_RE.test(params.workspaceId)) {
    throw new TenantAuthorizationError("Invalid workspace identifier", 400, "INVALID_WORKSPACE_ID");
  }

  return db.transaction(async (tx) => {
    const [membership] = await tx
      .select({
        role: workspaceMembers.role,
        lifecycleState: workspaces.lifecycleState,
      })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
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

    if (
      membership.lifecycleState === "purging" ||
      membership.lifecycleState === "deleted"
    ) {
      throw new TenantAuthorizationError(
        "Workspace has been deleted and is no longer accessible.",
        404,
        "WORKSPACE_NOT_FOUND"
      );
    }

    if (params.requireActiveWorkspace && membership.lifecycleState !== "active") {
      throw new TenantAuthorizationError(
        "Workspace is frozen pending scheduled deletion; cancel deletion before modifying resources.",
        409,
        "WORKSPACE_DELETION_FROZEN"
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
      lifecycleState: membership.lifecycleState,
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

    // D-024: Every workspace defaults strictly to allow_platform_credentials = false
    await tx.insert(workspacePlatformPolicies).values({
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
