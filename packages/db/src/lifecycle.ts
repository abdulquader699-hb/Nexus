import { and, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import {
  hashDeletedEntityId,
  type DeletionLedgerMode,
  type FileDeletionLedger,
} from "@nexus/security";
import type { NexusDatabase } from "./client.js";
import { companionDevices, companionPairings, humanApprovalRequests } from "./companion-schema.js";
import {
  attachmentPurgeQueue,
  conversations,
  messageAttachments,
  providerCredentials,
  usageEvents,
} from "./intelligence-schema.js";
import {
  account,
  auditEvents,
  deletionTombstones,
  securityAuditEvents,
  session,
  user,
  workspaceMembers,
  workspaces,
} from "./schema.js";

export const DEFAULT_WORKSPACE_GRACE_DAYS = 14;
export const DELETED_USER_ACTOR_LABEL = "[Deleted User]";

export class LifecycleError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, statusCode = 400, code = "LIFECYCLE_ERROR", details?: unknown) {
    super(message);
    this.name = "LifecycleError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface WorkspaceLifecycleStatus {
  workspaceId: string;
  lifecycleState: "active" | "deletion_requested" | "grace_period" | "purging" | "deleted";
  deletionRequestedAt: Date | null;
  graceExpiresAt: Date | null;
  deletionRequestedByUserId: string | null;
}

export async function transferWorkspaceOwnership(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    currentOwnerUserId: string;
    targetUserId: string;
    demoteCurrentOwner?: boolean;
  }
): Promise<{ workspaceId: string; previousOwnerUserId: string; newOwnerUserId: string }> {
  if (params.currentOwnerUserId === params.targetUserId) {
    throw new LifecycleError(
      "Cannot transfer ownership to the same user.",
      400,
      "INVALID_OWNERSHIP_TRANSFER"
    );
  }

  return db.transaction(async (tx) => {
    const [ws] = await tx
      .select({
        id: workspaces.id,
        lifecycleState: workspaces.lifecycleState,
      })
      .from(workspaces)
      .where(eq(workspaces.id, params.workspaceId))
      .limit(1);

    if (!ws || ws.lifecycleState === "purging" || ws.lifecycleState === "deleted") {
      throw new LifecycleError("Workspace not found.", 404, "WORKSPACE_NOT_FOUND");
    }
    if (ws.lifecycleState !== "active") {
      throw new LifecycleError(
        "Workspace is frozen pending deletion; cancel deletion before transferring ownership.",
        409,
        "WORKSPACE_DELETION_FROZEN"
      );
    }

    const members = await tx
      .select({
        id: workspaceMembers.id,
        userId: workspaceMembers.userId,
        role: workspaceMembers.role,
      })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, params.workspaceId),
          inArray(workspaceMembers.userId, [params.currentOwnerUserId, params.targetUserId])
        )
      );

    const currentOwner = members.find((m) => m.userId === params.currentOwnerUserId);
    if (!currentOwner || currentOwner.role !== "owner") {
      throw new LifecycleError(
        "Only a workspace owner can transfer ownership.",
        403,
        "INSUFFICIENT_ROLE"
      );
    }

    const targetMember = members.find((m) => m.userId === params.targetUserId);
    if (!targetMember) {
      throw new LifecycleError(
        "Target user must already be a member of this workspace.",
        404,
        "MEMBER_NOT_FOUND"
      );
    }

    await tx
      .update(workspaceMembers)
      .set({ role: "owner" })
      .where(eq(workspaceMembers.id, targetMember.id));

    if (params.demoteCurrentOwner !== false) {
      await tx
        .update(workspaceMembers)
        .set({ role: "admin" })
        .where(eq(workspaceMembers.id, currentOwner.id));
    }

    await tx.execute(
      sql`SELECT set_config('app.current_workspace_id', ${params.workspaceId}, true), set_config('app.current_user_id', ${params.currentOwnerUserId}, true)`
    );

    await tx.insert(auditEvents).values({
      workspaceId: params.workspaceId,
      userId: params.currentOwnerUserId,
      action: "workspace.ownership_transferred",
      resourceType: "workspace",
      resourceId: params.workspaceId,
      metadata: {
        newOwnerUserIdHash: hashDeletedEntityId("user", params.targetUserId),
      },
    });

    await tx.insert(securityAuditEvents).values({
      workspaceId: params.workspaceId,
      actorUserId: params.currentOwnerUserId,
      actorUserIdHash: hashDeletedEntityId("user", params.currentOwnerUserId),
      action: "workspace.ownership_transferred",
      resourceType: "workspace",
      resourceId: params.workspaceId,
      metadata: {
        targetUserIdHash: hashDeletedEntityId("user", params.targetUserId),
        demotedPreviousOwner: params.demoteCurrentOwner !== false,
      },
    });

    return {
      workspaceId: params.workspaceId,
      previousOwnerUserId: params.currentOwnerUserId,
      newOwnerUserId: params.targetUserId,
    };
  });
}

export async function removeWorkspaceMember(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    actorUserId: string;
    targetUserId: string;
    now?: Date;
  }
): Promise<{
  removed: boolean;
  blobsEnqueued: number;
  personalCredentialsRemoved: number;
  privateConversationsRemoved: number;
}> {
  const now = params.now ?? new Date();
  if (params.actorUserId === params.targetUserId) {
    throw new LifecycleError(
      "Use DELETE /api/v1/me to delete your own account rather than removing yourself as a member.",
      409,
      "CANNOT_REMOVE_SELF"
    );
  }

  return db.transaction(async (tx) => {
    const [ws] = await tx
      .select({ lifecycleState: workspaces.lifecycleState })
      .from(workspaces)
      .where(eq(workspaces.id, params.workspaceId))
      .limit(1);

    if (!ws || ws.lifecycleState === "deleted" || ws.lifecycleState === "purging") {
      throw new LifecycleError("Workspace not found.", 404, "WORKSPACE_NOT_FOUND");
    }
    if (ws.lifecycleState !== "active") {
      throw new LifecycleError(
        "Workspace is frozen pending deletion; cancel deletion before modifying members.",
        409,
        "WORKSPACE_DELETION_FROZEN"
      );
    }

    const [actor] = await tx
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, params.workspaceId),
          eq(workspaceMembers.userId, params.actorUserId)
        )
      )
      .limit(1);

    if (!actor || (actor.role !== "owner" && actor.role !== "admin")) {
      throw new LifecycleError(
        "Only workspace owners or admins may remove members.",
        403,
        "INSUFFICIENT_ROLE"
      );
    }

    const [target] = await tx
      .select({ id: workspaceMembers.id, role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, params.workspaceId),
          eq(workspaceMembers.userId, params.targetUserId)
        )
      )
      .limit(1);

    if (!target) {
      throw new LifecycleError("Workspace member not found.", 404, "MEMBER_NOT_FOUND");
    }
    if (target.role === "owner") {
      throw new LifecycleError(
        "Workspace owners cannot be removed; transfer ownership first.",
        409,
        "OWNER_REMOVAL_FORBIDDEN"
      );
    }
    if (target.role === "admin" && actor.role !== "owner") {
      throw new LifecycleError(
        "Only a workspace owner may remove an administrator.",
        403,
        "INSUFFICIENT_ROLE"
      );
    }

    // Scope RLS to targetUserId inside this workspace to clean personal artifacts only
    await tx.execute(
      sql`SELECT set_config('app.current_workspace_id', ${params.workspaceId}, true), set_config('app.current_user_id', ${params.targetUserId}, true)`
    );

    const ownedConvs = await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.workspaceId, params.workspaceId),
          eq(conversations.createdByUserId, params.targetUserId)
        )
      );

    const seenAtt = new Set<string>();
    let blobsEnqueued = 0;

    if (ownedConvs.length > 0) {
      const convAtts = await tx
        .select({ id: messageAttachments.id, storageKey: messageAttachments.storageKey })
        .from(messageAttachments)
        .where(
          and(
            eq(messageAttachments.workspaceId, params.workspaceId),
            inArray(
              messageAttachments.conversationId,
              ownedConvs.map((c) => c.id)
            )
          )
        );
      for (const att of convAtts) {
        if (seenAtt.has(att.id)) continue;
        seenAtt.add(att.id);
        await tx.insert(attachmentPurgeQueue).values({
          workspaceId: params.workspaceId,
          attachmentId: att.id,
          storageKey: att.storageKey,
          reason: "user_deletion",
          attempts: 0,
          nextAttemptAt: now,
        });
        blobsEnqueued += 1;
      }
    }

    const uploadedAtts = await tx
      .select({ id: messageAttachments.id, storageKey: messageAttachments.storageKey })
      .from(messageAttachments)
      .where(
        and(
          eq(messageAttachments.workspaceId, params.workspaceId),
          eq(messageAttachments.uploadedByUserId, params.targetUserId)
        )
      );
    for (const att of uploadedAtts) {
      if (seenAtt.has(att.id)) continue;
      seenAtt.add(att.id);
      await tx.insert(attachmentPurgeQueue).values({
        workspaceId: params.workspaceId,
        attachmentId: att.id,
        storageKey: att.storageKey,
        reason: "user_deletion",
        attempts: 0,
        nextAttemptAt: now,
      });
      blobsEnqueued += 1;
    }

    const deletedConvs = await tx
      .delete(conversations)
      .where(
        and(
          eq(conversations.workspaceId, params.workspaceId),
          eq(conversations.createdByUserId, params.targetUserId)
        )
      )
      .returning({ id: conversations.id });

    const deletedPersonalCreds = await tx
      .delete(providerCredentials)
      .where(
        and(
          eq(providerCredentials.workspaceId, params.workspaceId),
          eq(providerCredentials.sharingScope, "personal"),
          eq(providerCredentials.createdByUserId, params.targetUserId)
        )
      )
      .returning({ id: providerCredentials.id });

    // Clean personal approvals, Companion pairings & devices owned by removed member in this workspace
    await tx
      .delete(humanApprovalRequests)
      .where(
        and(
          eq(humanApprovalRequests.workspaceId, params.workspaceId),
          eq(humanApprovalRequests.userId, params.targetUserId)
        )
      );
    await tx
      .delete(companionPairings)
      .where(
        and(
          eq(companionPairings.workspaceId, params.workspaceId),
          eq(companionPairings.userId, params.targetUserId)
        )
      );
    await tx
      .delete(companionDevices)
      .where(
        and(
          eq(companionDevices.workspaceId, params.workspaceId),
          eq(companionDevices.userId, params.targetUserId)
        )
      );

    // Remove membership row and log audit under actorUserId scope
    await tx.delete(workspaceMembers).where(eq(workspaceMembers.id, target.id));

    await tx.execute(
      sql`SELECT set_config('app.current_workspace_id', ${params.workspaceId}, true), set_config('app.current_user_id', ${params.actorUserId}, true)`
    );

    await tx.insert(auditEvents).values({
      workspaceId: params.workspaceId,
      userId: params.actorUserId,
      action: "member.removed",
      resourceType: "workspace_member",
      resourceId: params.targetUserId,
      metadata: {
        previousRole: target.role,
        personalCredentialsRemoved: deletedPersonalCreds.length,
        privateConversationsRemoved: deletedConvs.length,
        blobsEnqueued,
      },
    });

    await tx.insert(securityAuditEvents).values({
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      actorUserIdHash: hashDeletedEntityId("user", params.actorUserId),
      action: "member.removed",
      resourceType: "workspace_member",
      resourceId: hashDeletedEntityId("user", params.targetUserId),
      metadata: {
        previousRole: target.role,
        personalCredentialsRemoved: deletedPersonalCreds.length,
        privateConversationsRemoved: deletedConvs.length,
      },
    });

    return {
      removed: true,
      blobsEnqueued,
      personalCredentialsRemoved: deletedPersonalCreds.length,
      privateConversationsRemoved: deletedConvs.length,
    };
  });
}

export async function requestWorkspaceDeletion(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    actorUserId: string;
    graceDays?: number;
    now?: Date;
  }
): Promise<WorkspaceLifecycleStatus> {
  const graceDays = params.graceDays ?? DEFAULT_WORKSPACE_GRACE_DAYS;
  const now = params.now ?? new Date();
  const graceExpiresAt = new Date(now.getTime() + graceDays * 24 * 60 * 60 * 1000);

  return db.transaction(async (tx) => {
    const [member] = await tx
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, params.workspaceId),
          eq(workspaceMembers.userId, params.actorUserId)
        )
      )
      .limit(1);

    if (!member) {
      throw new LifecycleError("Workspace not found or access denied.", 403, "WORKSPACE_ACCESS_DENIED");
    }
    if (member.role !== "owner") {
      throw new LifecycleError(
        "Only a workspace owner may request workspace deletion.",
        403,
        "INSUFFICIENT_ROLE"
      );
    }

    const [ws] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, params.workspaceId))
      .limit(1);

    if (!ws || ws.lifecycleState === "deleted" || ws.lifecycleState === "purging") {
      throw new LifecycleError("Workspace not found.", 404, "WORKSPACE_NOT_FOUND");
    }
    if (ws.lifecycleState !== "active") {
      throw new LifecycleError(
        "Workspace deletion has already been requested.",
        409,
        "WORKSPACE_ALREADY_IN_DELETION"
      );
    }

    const [updated] = await tx
      .update(workspaces)
      .set({
        lifecycleState: "grace_period",
        deletionRequestedAt: now,
        graceExpiresAt,
        deletionRequestedByUserId: params.actorUserId,
        updatedAt: now,
      })
      .where(eq(workspaces.id, params.workspaceId))
      .returning();

    await tx.execute(
      sql`SELECT set_config('app.current_workspace_id', ${params.workspaceId}, true), set_config('app.current_user_id', ${params.actorUserId}, true)`
    );

    await tx.insert(auditEvents).values({
      workspaceId: params.workspaceId,
      userId: params.actorUserId,
      action: "workspace.deletion_requested",
      resourceType: "workspace",
      resourceId: params.workspaceId,
      metadata: {
        graceDays,
        graceExpiresAt: graceExpiresAt.toISOString(),
      },
    });

    await tx.insert(securityAuditEvents).values({
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      actorUserIdHash: hashDeletedEntityId("user", params.actorUserId),
      action: "workspace.deletion_requested",
      resourceType: "workspace",
      resourceId: params.workspaceId,
      metadata: {
        graceDays,
        graceExpiresAt: graceExpiresAt.toISOString(),
      },
    });

    return {
      workspaceId: updated!.id,
      lifecycleState: updated!.lifecycleState,
      deletionRequestedAt: updated!.deletionRequestedAt,
      graceExpiresAt: updated!.graceExpiresAt,
      deletionRequestedByUserId: updated!.deletionRequestedByUserId,
    };
  });
}

export async function cancelWorkspaceDeletion(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    actorUserId: string;
    now?: Date;
  }
): Promise<WorkspaceLifecycleStatus> {
  const now = params.now ?? new Date();

  return db.transaction(async (tx) => {
    const [member] = await tx
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, params.workspaceId),
          eq(workspaceMembers.userId, params.actorUserId)
        )
      )
      .limit(1);

    if (!member) {
      throw new LifecycleError("Workspace not found or access denied.", 403, "WORKSPACE_ACCESS_DENIED");
    }
    if (member.role !== "owner") {
      throw new LifecycleError(
        "Only a workspace owner may cancel workspace deletion.",
        403,
        "INSUFFICIENT_ROLE"
      );
    }

    const [ws] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, params.workspaceId))
      .limit(1);

    if (!ws || ws.lifecycleState === "purging" || ws.lifecycleState === "deleted") {
      throw new LifecycleError(
        "Workspace deletion can no longer be cancelled.",
        409,
        "WORKSPACE_NOT_RECOVERABLE"
      );
    }
    if (ws.lifecycleState === "active") {
      throw new LifecycleError("Workspace is already active.", 409, "WORKSPACE_ALREADY_ACTIVE");
    }

    const [updated] = await tx
      .update(workspaces)
      .set({
        lifecycleState: "active",
        deletionRequestedAt: null,
        graceExpiresAt: null,
        deletionRequestedByUserId: null,
        updatedAt: now,
      })
      .where(eq(workspaces.id, params.workspaceId))
      .returning();

    await tx.execute(
      sql`SELECT set_config('app.current_workspace_id', ${params.workspaceId}, true), set_config('app.current_user_id', ${params.actorUserId}, true)`
    );

    await tx.insert(auditEvents).values({
      workspaceId: params.workspaceId,
      userId: params.actorUserId,
      action: "workspace.deletion_cancelled",
      resourceType: "workspace",
      resourceId: params.workspaceId,
      metadata: {},
    });

    await tx.insert(securityAuditEvents).values({
      workspaceId: params.workspaceId,
      actorUserId: params.actorUserId,
      actorUserIdHash: hashDeletedEntityId("user", params.actorUserId),
      action: "workspace.deletion_cancelled",
      resourceType: "workspace",
      resourceId: params.workspaceId,
      metadata: {},
    });

    return {
      workspaceId: updated!.id,
      lifecycleState: updated!.lifecycleState,
      deletionRequestedAt: null,
      graceExpiresAt: null,
      deletionRequestedByUserId: null,
    };
  });
}

async function enqueueAllWorkspaceAttachmentsForPurge(
  tx: Parameters<Parameters<NexusDatabase["transaction"]>[0]>[0],
  params: {
    workspaceId: string;
    reason: "workspace_deletion" | "restore_reconcile";
    now: Date;
  }
): Promise<number> {
  // Conversations RLS requires matching app.current_user_id per conversation owner
  const owners = await tx
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, params.workspaceId));

  const seenIds = new Set<string>();
  let enqueued = 0;

  for (const owner of owners) {
    await tx.execute(
      sql`SELECT set_config('app.current_workspace_id', ${params.workspaceId}, true), set_config('app.current_user_id', ${owner.userId}, true)`
    );
    const rows = await tx
      .select({
        id: messageAttachments.id,
        storageKey: messageAttachments.storageKey,
      })
      .from(messageAttachments)
      .where(eq(messageAttachments.workspaceId, params.workspaceId));

    for (const att of rows) {
      if (seenIds.has(att.id)) continue;
      seenIds.add(att.id);
      await tx.insert(attachmentPurgeQueue).values({
        workspaceId: params.workspaceId,
        attachmentId: att.id,
        storageKey: att.storageKey,
        reason: params.reason,
        attempts: 0,
        nextAttemptAt: params.now,
      });
      enqueued += 1;
    }
  }

  return enqueued;
}

export async function purgeSingleWorkspace(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    deletionLedger?: FileDeletionLedger | null;
    reason?: "workspace_deletion" | "restore_reconcile";
    now?: Date;
  }
): Promise<{ purged: boolean; blobsEnqueued: number }> {
  const now = params.now ?? new Date();
  const reason = params.reason ?? "workspace_deletion";

  return db.transaction(async (tx) => {
    const [ws] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, params.workspaceId))
      .limit(1);

    if (!ws) {
      return { purged: false, blobsEnqueued: 0 };
    }

    await tx
      .update(workspaces)
      .set({ lifecycleState: "purging", updatedAt: now })
      .where(eq(workspaces.id, params.workspaceId));

    const blobsEnqueued = await enqueueAllWorkspaceAttachmentsForPurge(tx, {
      workspaceId: params.workspaceId,
      reason,
      now,
    });

    const entityIdHash = hashDeletedEntityId("workspace", params.workspaceId);
    await tx
      .insert(deletionTombstones)
      .values({
        entityType: "workspace",
        entityId: params.workspaceId,
        entityIdHash,
        state: "deleted",
        requestedAt: ws.deletionRequestedAt ?? now,
        purgedAt: now,
      })
      .onConflictDoUpdate({
        target: [deletionTombstones.entityType, deletionTombstones.entityIdHash],
        set: { state: "deleted", purgedAt: now },
      });

    await tx.insert(securityAuditEvents).values({
      workspaceId: null,
      actorUserId: ws.deletionRequestedByUserId,
      actorUserIdHash: ws.deletionRequestedByUserId
        ? hashDeletedEntityId("user", ws.deletionRequestedByUserId)
        : null,
      actorLabel: ws.deletionRequestedByUserId ? null : "[System]",
      action: "workspace.purged",
      resourceType: "workspace",
      resourceId: params.workspaceId,
      metadata: {
        entityIdHash,
        blobsEnqueued,
        reason,
      },
    });

    // Append to independently persisted ledger BEFORE dropping workspace rows so failure aborts tx
    if (params.deletionLedger) {
      await params.deletionLedger.append({
        entityType: "workspace",
        entityId: params.workspaceId,
        state: "deleted",
        requestedAt: ws.deletionRequestedAt ?? now,
        purgedAt: now,
      });
    }

    await tx.delete(workspaces).where(eq(workspaces.id, params.workspaceId));

    return { purged: true, blobsEnqueued };
  });
}

export async function purgeExpiredWorkspaces(
  db: NexusDatabase,
  params: {
    deletionLedger?: FileDeletionLedger | null;
    workspaceId?: string;
    batchSize?: number;
    now?: Date;
  } = {}
): Promise<{ workspacesPurged: number; blobsEnqueued: number }> {
  const now = params.now ?? new Date();
  const limit = Math.max(1, Math.min(50, params.batchSize ?? 20));

  const due = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(
      and(
        params.workspaceId ? eq(workspaces.id, params.workspaceId) : undefined,
        or(
          eq(workspaces.lifecycleState, "purging"),
          and(
            eq(workspaces.lifecycleState, "grace_period"),
            or(isNull(workspaces.graceExpiresAt), lte(workspaces.graceExpiresAt, now))
          )
        )
      )
    )
    .limit(limit);

  let workspacesPurged = 0;
  let blobsEnqueued = 0;

  for (const row of due) {
    const res = await purgeSingleWorkspace(db, {
      workspaceId: row.id,
      deletionLedger: params.deletionLedger,
      reason: "workspace_deletion",
      now,
    });
    if (res.purged) workspacesPurged += 1;
    blobsEnqueued += res.blobsEnqueued;
  }

  return { workspacesPurged, blobsEnqueued };
}

export async function deleteUserAccount(
  db: NexusDatabase,
  params: {
    userId: string;
    deletionLedger?: FileDeletionLedger | null;
    skipSoleOwnerCheck?: boolean;
    reason?: "user_deletion" | "restore_reconcile";
    now?: Date;
  }
): Promise<{ deleted: boolean; blobsEnqueued: number; personalCredentialsRemoved: number }> {
  const now = params.now ?? new Date();
  const reason = params.reason ?? "user_deletion";

  return db.transaction(async (tx) => {
    const [targetUser] = await tx
      .select({ id: user.id })
      .from(user)
      .where(eq(user.id, params.userId))
      .limit(1);

    if (!targetUser) {
      return { deleted: false, blobsEnqueued: 0, personalCredentialsRemoved: 0 };
    }

    if (!params.skipSoleOwnerCheck) {
      const memberships = await tx
        .select({
          workspaceId: workspaces.id,
          workspaceName: workspaces.name,
          role: workspaceMembers.role,
          lifecycleState: workspaces.lifecycleState,
        })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
        .where(
          and(
            eq(workspaceMembers.userId, params.userId),
            eq(workspaceMembers.role, "owner"),
            ne(workspaces.lifecycleState, "deleted")
          )
        );

      const blocking: Array<{ workspaceId: string; workspaceName: string }> = [];
      for (const m of memberships) {
        const otherOwners = await tx
          .select({ id: workspaceMembers.id })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, m.workspaceId),
              eq(workspaceMembers.role, "owner"),
              ne(workspaceMembers.userId, params.userId)
            )
          )
          .limit(1);
        if (otherOwners.length === 0) {
          blocking.push({ workspaceId: m.workspaceId, workspaceName: m.workspaceName });
        }
      }

      if (blocking.length > 0) {
        throw new LifecycleError(
          "Sole workspace owners must transfer ownership or delete their workspace before deleting their account.",
          409,
          "SOLE_OWNER_REQUIRES_TRANSFER_OR_DELETION",
          { blockingWorkspaces: blocking }
        );
      }
    }

    const userWorkspaces = await tx
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, params.userId));

    let blobsEnqueued = 0;
    let personalCredentialsRemoved = 0;

    for (const ws of userWorkspaces) {
      await tx.execute(
        sql`SELECT set_config('app.current_workspace_id', ${ws.workspaceId}, true), set_config('app.current_user_id', ${params.userId}, true)`
      );

      // 1. Snapshot user's private conversation attachments into attachment_purge_queue BEFORE cascading conversations
      const ownedAttachments = await tx
        .select({
          id: messageAttachments.id,
          storageKey: messageAttachments.storageKey,
        })
        .from(messageAttachments)
        .where(
          and(
            eq(messageAttachments.workspaceId, ws.workspaceId),
            eq(messageAttachments.uploadedByUserId, params.userId)
          )
        );

      // Also catch any attachments inside conversations owned by userId regardless of uploadedByUserId
      const ownedConvs = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(
          and(
            eq(conversations.workspaceId, ws.workspaceId),
            eq(conversations.createdByUserId, params.userId)
          )
        );
      const convAtts =
        ownedConvs.length > 0
          ? await tx
              .select({
                id: messageAttachments.id,
                storageKey: messageAttachments.storageKey,
              })
              .from(messageAttachments)
              .where(
                and(
                  eq(messageAttachments.workspaceId, ws.workspaceId),
                  inArray(
                    messageAttachments.conversationId,
                    ownedConvs.map((c) => c.id)
                  )
                )
              )
          : [];

      const seenAtt = new Set<string>();
      for (const att of [...ownedAttachments, ...convAtts]) {
        if (seenAtt.has(att.id)) continue;
        seenAtt.add(att.id);
        await tx.insert(attachmentPurgeQueue).values({
          workspaceId: ws.workspaceId,
          attachmentId: att.id,
          storageKey: att.storageKey,
          reason,
          attempts: 0,
          nextAttemptAt: now,
        });
        blobsEnqueued += 1;
      }

      // 2. Hard-delete personal credentials inside this workspace (workspace-shared keys survive!)
      const deletedPersonal = await tx
        .delete(providerCredentials)
        .where(
          and(
            eq(providerCredentials.workspaceId, ws.workspaceId),
            eq(providerCredentials.sharingScope, "personal"),
            eq(providerCredentials.createdByUserId, params.userId)
          )
        )
        .returning({ id: providerCredentials.id });
      personalCredentialsRemoved += deletedPersonal.length;

      // 3. Pseudonymize workspace audit & usage rows prior to FK ON DELETE SET NULL
      await tx
        .update(auditEvents)
        .set({ actorLabel: DELETED_USER_ACTOR_LABEL })
        .where(
          and(
            eq(auditEvents.workspaceId, ws.workspaceId),
            eq(auditEvents.userId, params.userId)
          )
        );

      await tx
        .update(usageEvents)
        .set({ actorLabel: DELETED_USER_ACTOR_LABEL })
        .where(
          and(
            eq(usageEvents.workspaceId, ws.workspaceId),
            eq(usageEvents.userId, params.userId)
          )
        );
    }

    const userIdHash = hashDeletedEntityId("user", params.userId);

    // Pseudonymize prior security audit events and append non-PII deletion audit record
    await tx
      .update(securityAuditEvents)
      .set({ actorLabel: DELETED_USER_ACTOR_LABEL, actorUserId: null })
      .where(eq(securityAuditEvents.actorUserId, params.userId));

    await tx.insert(securityAuditEvents).values({
      workspaceId: null,
      actorUserId: null,
      actorUserIdHash: userIdHash,
      actorLabel: DELETED_USER_ACTOR_LABEL,
      action: "account.deleted",
      resourceType: "user",
      resourceId: userIdHash,
      metadata: {
        entityIdHash: userIdHash,
        blobsEnqueued,
        personalCredentialsRemoved,
        reason,
      },
    });

    await tx
      .insert(deletionTombstones)
      .values({
        entityType: "user",
        entityId: params.userId,
        entityIdHash: userIdHash,
        state: "purged",
        requestedAt: now,
        purgedAt: now,
      })
      .onConflictDoUpdate({
        target: [deletionTombstones.entityType, deletionTombstones.entityIdHash],
        set: { state: "purged", purgedAt: now },
      });

    if (params.deletionLedger) {
      await params.deletionLedger.append({
        entityType: "user",
        entityId: params.userId,
        state: "purged",
        requestedAt: now,
        purgedAt: now,
      });
    }

    // Delete auth tokens and user row (cascades conversations, workspace_members; SET NULL preserves shared projects, workspace creds, usage)
    await tx.delete(session).where(eq(session.userId, params.userId));
    await tx.delete(account).where(eq(account.userId, params.userId));
    await tx.delete(user).where(eq(user.id, params.userId));

    return { deleted: true, blobsEnqueued, personalCredentialsRemoved };
  });
}

export async function reconcileDeletionTombstones(
  db: NexusDatabase,
  params: {
    deletionLedger: FileDeletionLedger;
    ledgerMode?: DeletionLedgerMode;
    now?: Date;
  }
): Promise<{
  verifiedLedgerEntries: number;
  workspacesRePurged: number;
  usersRePurged: number;
  blobsEnqueued: number;
}> {
  const now = params.now ?? new Date();
  const ledgerEntries = await params.deletionLedger.verifyAndReadAll({
    mode: params.ledgerMode ?? params.deletionLedger.mode,
  });
  const dbEntries = await db.select().from(deletionTombstones);

  const combinedWorkspaces = new Set<string>();
  const combinedUsers = new Set<string>();

  for (const e of ledgerEntries) {
    if (e.entityType === "workspace") combinedWorkspaces.add(e.entityId);
    else if (e.entityType === "user") combinedUsers.add(e.entityId);
  }
  for (const r of dbEntries) {
    if (r.entityType === "workspace") combinedWorkspaces.add(r.entityId);
    else if (r.entityType === "user") combinedUsers.add(r.entityId);
  }

  let workspacesRePurged = 0;
  let usersRePurged = 0;
  let blobsEnqueued = 0;

  for (const wsId of combinedWorkspaces) {
    const res = await purgeSingleWorkspace(db, {
      workspaceId: wsId,
      deletionLedger: params.deletionLedger,
      reason: "restore_reconcile",
      now,
    });
    if (res.purged) workspacesRePurged += 1;
    blobsEnqueued += res.blobsEnqueued;
  }

  for (const uid of combinedUsers) {
    const res = await deleteUserAccount(db, {
      userId: uid,
      deletionLedger: params.deletionLedger,
      skipSoleOwnerCheck: true,
      reason: "restore_reconcile",
      now,
    });
    if (res.deleted) usersRePurged += 1;
    blobsEnqueued += res.blobsEnqueued;
  }

  // Ensure every verified ledger tombstone exists in DB deletion_tombstones too
  for (const entry of ledgerEntries) {
    await db
      .insert(deletionTombstones)
      .values({
        entityType: entry.entityType,
        entityId: entry.entityId,
        entityIdHash: entry.entityIdHash,
        state: entry.state,
        requestedAt: entry.requestedAt ? new Date(entry.requestedAt) : null,
        purgedAt: new Date(entry.purgedAt),
      })
      .onConflictDoNothing();
  }

  return {
    verifiedLedgerEntries: ledgerEntries.length,
    workspacesRePurged,
    usersRePurged,
    blobsEnqueued,
  };
}
