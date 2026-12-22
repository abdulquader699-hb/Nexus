import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  auditEvents,
  type companionDevices,
  gitCheckpoints,
  humanApprovalRequests,
  type projectLocalBindings,
  withWorkspaceScope,
  type NexusDatabase,
} from "@nexus/db";
import {
  computeCanonicalArgsSha256,
  evaluateExecutionPolicy,
  type PolicyOperationKind,
  type VerifiedApprovalContext,
} from "@nexus/execution-policy";
import {
  redactSensitiveObject,
  type CredentialCipher,
  type CredentialEncryptionContext,
} from "@nexus/security";
import {
  ApiErrorSchema,
  DevelopmentApprovalRequestSchema,
  ProcessExecutionConstraintsSchema,
  SubmitHumanApprovalDecisionSchema,
  type CompanionExecutionMode,
  type CompanionLocalGrantDto,
  type DevelopmentApprovalActionKind,
  type DevelopmentApprovalRequestDto,
  type PolicyEvaluationDecision,
  type WorkspaceRole,
} from "@nexus/shared-types";
import { type CompanionHub, CompanionHubError, type CompanionRpcOperation } from "./companion-hub.js";
import { HttpError, type SessionInfo } from "./intelligence/context.js";

const APPROVAL_TTL_MS = 10 * 60 * 1000;

const CLEARED_REPLAY_FIELDS = {
  replayPayload: null,
  replayPayloadEnc: null,
  replayEncryptionVersion: null,
  replayKeyVersion: null,
} as const;

function requireApprovalCipher(getCipher?: () => CredentialCipher): CredentialCipher {
  if (!getCipher) {
    throw new HttpError(
      503,
      "MASTER_KEY_UNCONFIGURED",
      "Server master encryption key is not configured for approval replay storage."
    );
  }
  return getCipher();
}

export function buildApprovalReplayCipherContext(params: {
  workspaceId: string;
  projectId: string;
  userId: string;
  deviceId: string;
  approvalId: string;
  actionKind: DevelopmentApprovalActionKind;
}): CredentialEncryptionContext {
  return {
    workspaceId: params.workspaceId,
    credentialId: params.approvalId,
    providerKey: `dev_approval_v1:${params.projectId}:${params.userId}:${params.deviceId}:${params.actionKind}`,
  };
}

export function buildStructuredExecEnvelope(params: {
  executionMode: CompanionExecutionMode;
  rootPath: string;
  executable: string;
  args: string[];
  workingDirRelative: string;
  envOverrides?: Record<string, string>;
  constraints: {
    shell?: boolean;
    timeoutMs: number;
    maxOutputBytes: number;
    envAllowlist?: string[];
  };
}): {
  operation: Extract<CompanionRpcOperation, { kind: "exec_structured" }>;
  policyOperation: Extract<PolicyOperationKind, { kind: "structured_command" }>;
  replayPayload: Extract<PersistedApprovalReplayPayload, { actionKind: "structured_exec" }>;
  timeoutMs: number;
} {
  const normalizedConstraints = {
    shell: false as const,
    timeoutMs: params.constraints.timeoutMs,
    maxOutputBytes: params.constraints.maxOutputBytes,
    envAllowlist: params.constraints.envAllowlist ?? [],
  };
  const operation = {
    kind: "exec_structured" as const,
    executable: params.executable,
    args: params.args,
    workingDirRelative: params.workingDirRelative,
    envOverrides: params.envOverrides,
    timeoutMs: normalizedConstraints.timeoutMs,
    maxOutputBytes: normalizedConstraints.maxOutputBytes,
  };
  const policyOperation: Extract<PolicyOperationKind, { kind: "structured_command" }> = {
    kind: "structured_command",
    rootPath: params.rootPath,
    command: {
      executionMode: params.executionMode,
      executable: params.executable,
      args: params.args,
      workingDirRelative: params.workingDirRelative,
      envOverrides: params.envOverrides,
      constraints: normalizedConstraints,
    },
  };
  const replayPayload: Extract<PersistedApprovalReplayPayload, { actionKind: "structured_exec" }> = {
    actionKind: "structured_exec",
    executable: params.executable,
    args: params.args,
    workingDirRelative: params.workingDirRelative,
    envOverrides: params.envOverrides,
    constraints: normalizedConstraints,
  };
  return {
    operation,
    policyOperation,
    replayPayload,
    timeoutMs: normalizedConstraints.timeoutMs,
  };
}

export const PersistedApprovalReplayPayloadSchema = z.discriminatedUnion("actionKind", [
  z.object({
    actionKind: z.literal("fs_delete"),
    relativePath: z.string().min(1).max(512),
    recursive: z.boolean(),
  }),
  z.object({
    actionKind: z.literal("git_discard"),
    paths: z.array(z.string().min(1).max(512)).min(1).max(200),
    includeUntracked: z.boolean(),
  }),
  z.object({
    actionKind: z.literal("git_checkpoint_restore"),
    checkpointId: z.string().uuid(),
  }),
  z.object({
    actionKind: z.literal("structured_exec"),
    executable: z.string().min(1).max(64),
    args: z.array(z.string().max(1_024)).max(100),
    workingDirRelative: z.string().min(1).max(512),
    envOverrides: z.record(z.string(), z.string()).optional(),
    constraints: ProcessExecutionConstraintsSchema,
  }),
]);
export type PersistedApprovalReplayPayload = z.infer<typeof PersistedApprovalReplayPayloadSchema>;

export function syntheticProjectRoot(executionMode: CompanionExecutionMode): string {
  return executionMode === "windows_native" ? "C:\\nexus-project-root" : "/nexus-project-root";
}

export function mapCompanionError(err: unknown): never {
  if (err instanceof CompanionHubError) {
    throw new HttpError(err.statusCode, err.code, err.message);
  }
  throw err;
}

export function evaluateApiPolicy(params: {
  workspaceId: string;
  projectId: string;
  role: WorkspaceRole;
  executionMode: CompanionExecutionMode;
  binding: typeof projectLocalBindings.$inferSelect;
  toolKey: string;
  args: unknown;
  operation: PolicyOperationKind;
  approval?: VerifiedApprovalContext | null;
}): PolicyEvaluationDecision {
  const grantDto: CompanionLocalGrantDto = {
    workspaceId: params.binding.workspaceId,
    projectId: params.binding.projectId,
    deviceId: params.binding.deviceId,
    executionMode: params.binding.executionMode,
    rootPathHash: params.binding.rootPathHash,
    grantedLocally: true,
    isActive: params.binding.isActive,
    grantedAt: params.binding.createdAt.toISOString(),
  };

  return evaluateExecutionPolicy({
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    actorType: "human_user",
    actorRole: params.role,
    toolKey: params.toolKey,
    argsSha256: computeCanonicalArgsSha256(params.toolKey, params.args),
    executionMode: params.executionMode,
    companionGrant: grantDto,
    hostVerificationRequired: false,
    operation: params.operation,
    approval: params.approval,
  });
}

export function assertPolicyAllows(decision: PolicyEvaluationDecision): void {
  if (decision.outcome === "deny") {
    throw new HttpError(403, decision.code, decision.reason);
  }
  if (decision.outcome === "require_approval") {
    throw new HttpError(403, decision.code, decision.reason);
  }
}

export function toApprovalDto(
  row: typeof humanApprovalRequests.$inferSelect
): DevelopmentApprovalRequestDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    userId: row.userId,
    deviceId: row.deviceId,
    actionKind: row.actionKind,
    riskTier: row.riskTier,
    payloadSha256: row.payloadSha256,
    summary: row.summary,
    targetLabel: row.targetLabel,
    status: row.status,
    executionOutcome: row.executionOutcome,
    executionError: row.executionError ?? null,
    decisionReason: row.decisionReason ?? null,
    canReplay: Boolean(
      (row.replayPayloadEnc || row.replayPayload) &&
        (row.status === "pending" || row.status === "approved")
    ),
    expiresAt: row.expiresAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    consumedAt: row.consumedAt ? row.consumedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Enforces the durable, disconnect-safe, non-replayable T2/T3 approval lifecycle:
 * 1. Policy pre-flight (never allows viewer or immutable denylist overrides).
 * 2. When `T2`/`T3` and no `approvalId`: creates a `pending` row bound to exact canonical `payloadSha256` & `deviceId`.
 * 3. When `approvalId` is provided: verifies exact `(workspaceId, projectId, userId, deviceId, actionKind, payloadSha256)`
 *    and atomically transitions `approved -> executing` with a unique `claimToken`.
 * 4. Dispatches Companion RPC with signed `approval` context so Companion independently verifies policy & digest.
 * 5. Finalizes outcome:
 *    - Pre-dispatch offline/transport failure -> cleanly releases `executing -> approved` so transient disconnects don't burn valid approvals.
 *    - Mid-flight disconnect/timeout after dispatch -> marks `consumed` (`ambiguous_disconnect`) to forbid unsafe silent replay.
 *    - Success / deterministic execution error -> marks `consumed` (`succeeded` | `failed`) and writes audit trail.
 */
export async function executeWithApprovalGate<T>(params: {
  db: NexusDatabase;
  hub: CompanionHub;
  getCipher?: () => CredentialCipher;
  workspaceId: string;
  projectId: string;
  userId: string;
  role: WorkspaceRole;
  binding: typeof projectLocalBindings.$inferSelect;
  deviceId: string;
  actionKind: DevelopmentApprovalActionKind;
  toolKey: string;
  operation: CompanionRpcOperation;
  policyOperation: PolicyOperationKind;
  summary: string;
  targetLabel: string;
  replayPayload?: PersistedApprovalReplayPayload | null;
  approvalId?: string | null;
  prebuiltApprovalId?: string;
  timeoutMs?: number;
}): Promise<
  | { kind: "executed"; result: T; consumedApprovalId?: string }
  | { kind: "approval_required"; approval: DevelopmentApprovalRequestDto }
> {
  const payloadSha256 = computeCanonicalArgsSha256(params.toolKey, params.operation);

  const baselineDecision = evaluateApiPolicy({
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    role: params.role,
    executionMode: params.binding.executionMode,
    binding: params.binding,
    toolKey: params.toolKey,
    args: params.operation,
    operation: params.policyOperation,
  });

  if (baselineDecision.outcome === "deny") {
    throw new HttpError(403, baselineDecision.code, baselineDecision.reason);
  }

  // If operation is T0/T1 and requires no approval, execute directly.
  if (baselineDecision.outcome === "allow") {
    try {
      const result = await params.hub.dispatchRpc<T>({
        deviceId: params.deviceId,
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        actorUserId: params.userId,
        actorRole: params.role,
        executionMode: params.binding.executionMode,
        toolKey: params.toolKey,
        operation: params.operation,
        timeoutMs: params.timeoutMs ?? 30_000,
      });
      return { kind: "executed", result };
    } catch (err) {
      return mapCompanionError(err);
    }
  }

  const effectiveTier = baselineDecision.effectiveTier === "T3" ? "T3" : "T2";

  // Request #1 without approvalId: persist durable pending approval and return HTTP 202 payload
  if (!params.approvalId) {
    const newId = params.prebuiltApprovalId ?? randomUUID();
    const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS);
    let encryptedReplay: {
      replayPayloadEnc: string;
      replayEncryptionVersion: number;
      replayKeyVersion: number;
    } | null = null;
    if (params.replayPayload) {
      const cipher = requireApprovalCipher(params.getCipher);
      const sealed = cipher.encrypt(
        JSON.stringify(params.replayPayload),
        buildApprovalReplayCipherContext({
          workspaceId: params.workspaceId,
          projectId: params.projectId,
          userId: params.userId,
          deviceId: params.deviceId,
          approvalId: newId,
          actionKind: params.actionKind,
        })
      );
      encryptedReplay = {
        replayPayloadEnc: sealed.encryptedSecret,
        replayEncryptionVersion: sealed.encryptionVersion,
        replayKeyVersion: sealed.keyVersion,
      };
    }

    const inserted = await withWorkspaceScope(
      params.db,
      { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
      async ({ tx }) => {
        const [row] = await tx
          .insert(humanApprovalRequests)
          .values({
            id: newId,
            workspaceId: params.workspaceId,
            projectId: params.projectId,
            userId: params.userId,
            deviceId: params.deviceId,
            actionKind: params.actionKind,
            riskTier: effectiveTier,
            payloadSha256,
            replayPayload: null,
            replayPayloadEnc: encryptedReplay?.replayPayloadEnc ?? null,
            replayEncryptionVersion: encryptedReplay?.replayEncryptionVersion ?? null,
            replayKeyVersion: encryptedReplay?.replayKeyVersion ?? null,
            summary: params.summary.slice(0, 2_000),
            targetLabel: params.targetLabel.slice(0, 512),
            status: "pending",
            executionOutcome: "pending",
            expiresAt,
          })
          .returning();

        await tx.insert(auditEvents).values({
          workspaceId: params.workspaceId,
          userId: params.userId,
          action: "development.approval_requested",
          resourceType: "human_approval_request",
          resourceId: row!.id,
          metadata: redactSensitiveObject({
            projectId: params.projectId,
            deviceId: params.deviceId,
            actionKind: params.actionKind,
            riskTier: effectiveTier,
            targetLabel: params.targetLabel,
          }),
        });

        return row!;
      }
    );

    return { kind: "approval_required", approval: toApprovalDto(inserted) };
  }

  // Request #2 with approvalId: atomically verify scope, payload hash, expiry and claim `approved -> executing`
  if (!params.hub.isDeviceConnected(params.deviceId)) {
    throw new HttpError(
      503,
      "COMPANION_OFFLINE",
      "Target Companion workstation is not currently connected. Approval remains intact for retry."
    );
  }

  const claimToken = randomUUID();
  const claimedRow = await withWorkspaceScope(
    params.db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "member" },
    async ({ tx }) => {
      const [existing] = await tx
        .select()
        .from(humanApprovalRequests)
        .where(
          and(
            eq(humanApprovalRequests.id, params.approvalId!),
            eq(humanApprovalRequests.workspaceId, params.workspaceId),
            eq(humanApprovalRequests.projectId, params.projectId),
            eq(humanApprovalRequests.userId, params.userId)
          )
        )
        .limit(1);

      if (!existing) {
        throw new HttpError(404, "APPROVAL_NOT_FOUND", "Approval request not found in this project scope.");
      }
      if (existing.deviceId !== params.deviceId) {
        throw new HttpError(
          403,
          "APPROVAL_DEVICE_MISMATCH",
          "Approval is bound to a different workstation device."
        );
      }
      if (existing.actionKind !== params.actionKind || existing.payloadSha256 !== payloadSha256) {
        throw new HttpError(
          403,
          "HUMAN_APPROVAL_ARGS_MISMATCH",
          "Approval payload digest does not match the requested operation or arguments."
        );
      }
      if (existing.status === "denied") {
        throw new HttpError(403, "HUMAN_APPROVAL_DENIED", "Approval request was denied.");
      }
      if (existing.status === "pending") {
        throw new HttpError(409, "APPROVAL_STILL_PENDING", "Approval request has not been approved yet.");
      }
      if (existing.status === "executing") {
        throw new HttpError(409, "APPROVAL_IN_PROGRESS", "Approval is already executing another request.");
      }
      if (existing.status === "consumed") {
        throw new HttpError(
          409,
          "HUMAN_APPROVAL_ALREADY_CONSUMED",
          "Approval has already been consumed and cannot be replayed."
        );
      }
      if (existing.status === "expired" || existing.expiresAt.getTime() <= Date.now()) {
        if (existing.status === "approved") {
          await tx
            .update(humanApprovalRequests)
            .set({ status: "expired", ...CLEARED_REPLAY_FIELDS })
            .where(
              and(
                eq(humanApprovalRequests.id, existing.id),
                inArray(humanApprovalRequests.status, ["pending", "approved"])
              )
            );
        }
        throw new HttpError(403, "HUMAN_APPROVAL_EXPIRED", "Approval grant has expired.");
      }

      const [claimed] = await tx
        .update(humanApprovalRequests)
        .set({
          status: "executing",
          claimToken,
          claimedAt: new Date(),
        })
        .where(
          and(
            eq(humanApprovalRequests.id, existing.id),
            eq(humanApprovalRequests.workspaceId, params.workspaceId),
            eq(humanApprovalRequests.projectId, params.projectId),
            eq(humanApprovalRequests.userId, params.userId),
            eq(humanApprovalRequests.deviceId, params.deviceId),
            eq(humanApprovalRequests.actionKind, params.actionKind),
            eq(humanApprovalRequests.payloadSha256, payloadSha256),
            eq(humanApprovalRequests.status, "approved"),
            gt(humanApprovalRequests.expiresAt, sql`now()`)
          )
        )
        .returning();

      if (!claimed) {
        throw new HttpError(
          409,
          "APPROVAL_CLAIM_CONFLICT",
          "Approval state changed concurrently and could not be claimed."
        );
      }
      return claimed;
    }
  );

  const approvalContext: VerifiedApprovalContext = {
    id: claimedRow.id,
    toolKey: params.toolKey,
    riskTier: claimedRow.riskTier,
    argsSha256: claimedRow.payloadSha256,
    status: "executing",
    expiresAt: claimedRow.expiresAt.toISOString(),
  };

  // Re-verify complete 5-layer policy intersection with the claimed approval token
  const approvedDecision = evaluateApiPolicy({
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    role: params.role,
    executionMode: params.binding.executionMode,
    binding: params.binding,
    toolKey: params.toolKey,
    args: params.operation,
    operation: params.policyOperation,
    approval: approvalContext,
  });
  if (approvedDecision.outcome !== "allow") {
    await withWorkspaceScope(
      params.db,
      { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "viewer" },
      async ({ tx }) => {
        await tx
          .update(humanApprovalRequests)
          .set({
            status: "consumed",
            executionOutcome: "failed",
            executionError: approvedDecision.reason,
            consumedAt: new Date(),
            claimToken: null,
            ...CLEARED_REPLAY_FIELDS,
          })
          .where(
            and(
              eq(humanApprovalRequests.id, claimedRow.id),
              eq(humanApprovalRequests.claimToken, claimToken)
            )
          );
      }
    );
    throw new HttpError(403, approvedDecision.code, approvedDecision.reason);
  }

  try {
    const result = await params.hub.dispatchRpc<T>({
      deviceId: params.deviceId,
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      actorUserId: params.userId,
      actorRole: params.role,
      executionMode: params.binding.executionMode,
      toolKey: params.toolKey,
      operation: params.operation,
      approval: approvalContext,
      timeoutMs: params.timeoutMs ?? 30_000,
    });

    await withWorkspaceScope(
      params.db,
      { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "viewer" },
      async ({ tx }) => {
        await tx
          .update(humanApprovalRequests)
          .set({
            status: "consumed",
            executionOutcome: "succeeded",
            consumedAt: new Date(),
            claimToken: null,
            ...CLEARED_REPLAY_FIELDS,
          })
          .where(
            and(
              eq(humanApprovalRequests.id, claimedRow.id),
              eq(humanApprovalRequests.claimToken, claimToken)
            )
          );

        await tx.insert(auditEvents).values({
          workspaceId: params.workspaceId,
          userId: params.userId,
          action: "development.approval_consumed",
          resourceType: "human_approval_request",
          resourceId: claimedRow.id,
          metadata: redactSensitiveObject({
            projectId: params.projectId,
            deviceId: params.deviceId,
            actionKind: params.actionKind,
            outcome: "succeeded",
          }),
        });
      }
    );

    return { kind: "executed", result, consumedApprovalId: claimedRow.id };
  } catch (err) {
    if (err instanceof CompanionHubError && err.preDispatch) {
      // Transient offline / pre-dispatch error: release claim back to approved cleanly
      await withWorkspaceScope(
        params.db,
        { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "viewer" },
        async ({ tx }) => {
          await tx
            .update(humanApprovalRequests)
            .set({
              status: "approved",
              claimToken: null,
              claimedAt: null,
            })
            .where(
              and(
                eq(humanApprovalRequests.id, claimedRow.id),
                eq(humanApprovalRequests.claimToken, claimToken),
                eq(humanApprovalRequests.status, "executing")
              )
            );
          await tx.insert(auditEvents).values({
            workspaceId: params.workspaceId,
            userId: params.userId,
            action: "development.approval_released_pre_dispatch",
            resourceType: "human_approval_request",
            resourceId: claimedRow.id,
            metadata: redactSensitiveObject({
              projectId: params.projectId,
              deviceId: params.deviceId,
              code: err.code,
            }),
          });
        }
      );
      return mapCompanionError(err);
    }

    const isAmbiguousDisconnect =
      err instanceof CompanionHubError &&
      (err.code === "COMPANION_DISCONNECTED" ||
        err.code === "COMPANION_TIMEOUT" ||
        err.code === "COMPANION_DEVICE_REVOKED" ||
        err.code === "VIEWER_EXECUTION_FORBIDDEN");
    const outcome = isAmbiguousDisconnect ? "ambiguous_disconnect" : "failed";
    const errMsg = err instanceof Error ? err.message : "Execution failed.";

    await withWorkspaceScope(
      params.db,
      { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "viewer" },
      async ({ tx }) => {
        await tx
          .update(humanApprovalRequests)
          .set({
            status: "consumed",
            executionOutcome: outcome,
            executionError: errMsg.slice(0, 500),
            consumedAt: new Date(),
            claimToken: null,
            ...CLEARED_REPLAY_FIELDS,
          })
          .where(
            and(
              eq(humanApprovalRequests.id, claimedRow.id),
              eq(humanApprovalRequests.claimToken, claimToken)
            )
          );
        await tx.insert(auditEvents).values({
          workspaceId: params.workspaceId,
          userId: params.userId,
          action:
            outcome === "ambiguous_disconnect"
              ? "development.approval_ambiguous_disconnect"
              : "development.approval_failed",
          resourceType: "human_approval_request",
          resourceId: claimedRow.id,
          metadata: redactSensitiveObject({
            projectId: params.projectId,
            deviceId: params.deviceId,
            outcome,
            error: errMsg.slice(0, 240),
          }),
        });
      }
    );

    return mapCompanionError(err);
  }
}

export function registerDevelopmentApprovalRoutes(
  app: FastifyInstance,
  deps: {
    db: NexusDatabase;
    hub: CompanionHub;
    getCipher?: () => CredentialCipher;
    requireSession: (request: FastifyRequest) => Promise<SessionInfo>;
    resolveTarget: (
      db: NexusDatabase,
      params: { workspaceId: string; projectId: string; userId: string; deviceId?: string | null }
    ) => Promise<{
      binding: typeof projectLocalBindings.$inferSelect;
      device: typeof companionDevices.$inferSelect;
      deviceId: string;
      role: WorkspaceRole;
    }>;
  }
): void {
  const { db, hub, getCipher, requireSession, resolveTarget } = deps;
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const DEV_TAG = "Development Studio";

  typed.get(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/approvals",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "List durable T2/T3 Development Studio approval requests for the caller",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(DevelopmentApprovalRequestSchema) }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId } = request.params;

      const rows = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          // Lazily expire stale pending/approved approvals and clear their replay payloads inside caller scope
          await tx
            .update(humanApprovalRequests)
            .set({ status: "expired", ...CLEARED_REPLAY_FIELDS })
            .where(
              and(
                eq(humanApprovalRequests.workspaceId, workspaceId),
                eq(humanApprovalRequests.projectId, projectId),
                eq(humanApprovalRequests.userId, sess.user.id),
                sql`${humanApprovalRequests.status} IN ('pending', 'approved')`,
                sql`${humanApprovalRequests.expiresAt} <= now()`
              )
            );

          const list = await tx
            .select()
            .from(humanApprovalRequests)
            .where(
              and(
                eq(humanApprovalRequests.workspaceId, workspaceId),
                eq(humanApprovalRequests.projectId, projectId),
                eq(humanApprovalRequests.userId, sess.user.id)
              )
            )
            .orderBy(desc(humanApprovalRequests.createdAt))
            .limit(50);

          // Safely upgrade any legacy pre-0014 pending/approved plaintext row to ciphertext in-place
          for (let i = 0; i < list.length; i++) {
            const item = list[i]!;
            if (!item.replayPayload || item.replayPayloadEnc) continue;
            if (item.status !== "pending" && item.status !== "approved") {
              await tx
                .update(humanApprovalRequests)
                .set({ ...CLEARED_REPLAY_FIELDS })
                .where(eq(humanApprovalRequests.id, item.id));
              list[i] = { ...item, ...CLEARED_REPLAY_FIELDS };
              continue;
            }
            const parsedLegacy = PersistedApprovalReplayPayloadSchema.safeParse(item.replayPayload);
            if (!parsedLegacy.success || parsedLegacy.data.actionKind !== item.actionKind) {
              await tx
                .update(humanApprovalRequests)
                .set({ ...CLEARED_REPLAY_FIELDS })
                .where(eq(humanApprovalRequests.id, item.id));
              list[i] = { ...item, ...CLEARED_REPLAY_FIELDS };
              continue;
            }
            const cipher = requireApprovalCipher(getCipher);
            const sealed = cipher.encrypt(
              JSON.stringify(parsedLegacy.data),
              buildApprovalReplayCipherContext({
                workspaceId: item.workspaceId,
                projectId: item.projectId,
                userId: item.userId,
                deviceId: item.deviceId,
                approvalId: item.id,
                actionKind: item.actionKind,
              })
            );
            await tx
              .update(humanApprovalRequests)
              .set({
                replayPayload: null,
                replayPayloadEnc: sealed.encryptedSecret,
                replayEncryptionVersion: sealed.encryptionVersion,
                replayKeyVersion: sealed.keyVersion,
              })
              .where(eq(humanApprovalRequests.id, item.id));
            list[i] = {
              ...item,
              replayPayload: null,
              replayPayloadEnc: sealed.encryptedSecret,
              replayEncryptionVersion: sealed.encryptionVersion,
              replayKeyVersion: sealed.keyVersion,
            };
          }

          return list;
        }
      );

      return { items: rows.map(toApprovalDto) };
    }
  );

  typed.post(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/approvals/:approvalId/decision",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Approve or deny a pending T2/T3 Development Studio request",
        params: z.object({
          workspaceId: z.string().uuid(),
          projectId: z.string().uuid(),
          approvalId: z.string().uuid(),
        }),
        body: SubmitHumanApprovalDecisionSchema,
        response: {
          200: z.object({ approval: DevelopmentApprovalRequestSchema }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId, approvalId } = request.params;
      const { decision, reason } = request.body;

      const updated = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          const [existing] = await tx
            .select()
            .from(humanApprovalRequests)
            .where(
              and(
                eq(humanApprovalRequests.id, approvalId),
                eq(humanApprovalRequests.workspaceId, workspaceId),
                eq(humanApprovalRequests.projectId, projectId),
                eq(humanApprovalRequests.userId, sess.user.id)
              )
            )
            .limit(1);

          if (!existing) {
            throw new HttpError(404, "APPROVAL_NOT_FOUND", "Approval request not found.");
          }
          // Check status BEFORE expiry so terminal states ('consumed', 'denied', 'executing') are never overwritten.
          if (existing.status !== "pending") {
            throw new HttpError(
              409,
              "APPROVAL_NOT_PENDING",
              `Approval request is already '${existing.status}' and cannot be re-decided.`
            );
          }
          if (existing.expiresAt.getTime() <= Date.now()) {
            await tx
              .update(humanApprovalRequests)
              .set({ status: "expired", ...CLEARED_REPLAY_FIELDS })
              .where(
                and(
                  eq(humanApprovalRequests.id, existing.id),
                  inArray(humanApprovalRequests.status, ["pending", "approved"])
                )
              );
            throw new HttpError(403, "HUMAN_APPROVAL_EXPIRED", "Approval request has expired.");
          }

          const nextStatus = decision === "approve" ? "approved" : "denied";
          let legacyUpgradeFields:
            | {
                replayPayload: null;
                replayPayloadEnc: string;
                replayEncryptionVersion: number;
                replayKeyVersion: number;
              }
            | Record<string, never> = {};
          if (nextStatus === "approved" && existing.replayPayload && !existing.replayPayloadEnc) {
            const parsedLegacy = PersistedApprovalReplayPayloadSchema.safeParse(existing.replayPayload);
            if (parsedLegacy.success && parsedLegacy.data.actionKind === existing.actionKind) {
              const cipher = requireApprovalCipher(getCipher);
              const sealed = cipher.encrypt(
                JSON.stringify(parsedLegacy.data),
                buildApprovalReplayCipherContext({
                  workspaceId: existing.workspaceId,
                  projectId: existing.projectId,
                  userId: existing.userId,
                  deviceId: existing.deviceId,
                  approvalId: existing.id,
                  actionKind: existing.actionKind,
                })
              );
              legacyUpgradeFields = {
                replayPayload: null,
                replayPayloadEnc: sealed.encryptedSecret,
                replayEncryptionVersion: sealed.encryptionVersion,
                replayKeyVersion: sealed.keyVersion,
              };
            }
          }

          const [saved] = await tx
            .update(humanApprovalRequests)
            .set({
              status: nextStatus,
              decisionReason: reason ?? null,
              decidedAt: new Date(),
              ...(nextStatus === "denied" ? CLEARED_REPLAY_FIELDS : legacyUpgradeFields),
            })
            .where(
              and(
                eq(humanApprovalRequests.id, existing.id),
                eq(humanApprovalRequests.status, "pending")
              )
            )
            .returning();

          if (!saved) {
            throw new HttpError(409, "APPROVAL_CONFLICT", "Approval state updated concurrently.");
          }

          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action:
              nextStatus === "approved"
                ? "development.approval_granted"
                : "development.approval_denied",
            resourceType: "human_approval_request",
            resourceId: saved.id,
            metadata: redactSensitiveObject({
              projectId,
              deviceId: saved.deviceId,
              actionKind: saved.actionKind,
              riskTier: saved.riskTier,
              reason: reason ?? null,
            }),
          });

          return saved;
        }
      );

      return { approval: toApprovalDto(updated) };
    }
  );

  // Execute an already-approved durable T2/T3 approval after a page reload or reconnect.
  typed.post(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/approvals/:approvalId/execute",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Execute a pre-approved durable T2/T3 workstation action using its bound replay payload",
        params: z.object({
          workspaceId: z.string().uuid(),
          projectId: z.string().uuid(),
          approvalId: z.string().uuid(),
        }),
        response: {
          200: z.object({
            executed: z.literal(true),
            approvalId: z.string().uuid(),
            actionKind: z.string(),
            message: z.string(),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
          503: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId, approvalId } = request.params;

      const row = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          const [existing] = await tx
            .select()
            .from(humanApprovalRequests)
            .where(
              and(
                eq(humanApprovalRequests.id, approvalId),
                eq(humanApprovalRequests.workspaceId, workspaceId),
                eq(humanApprovalRequests.projectId, projectId),
                eq(humanApprovalRequests.userId, sess.user.id)
              )
            )
            .limit(1);

          if (!existing) {
            throw new HttpError(404, "APPROVAL_NOT_FOUND", "Approval request not found.");
          }
          if (existing.status === "pending") {
            throw new HttpError(
              403,
              "HUMAN_APPROVAL_NOT_APPROVED",
              "Approval request is still pending explicit human decision."
            );
          }
          if (existing.status === "denied") {
            throw new HttpError(403, "HUMAN_APPROVAL_DENIED", "Approval request was denied.");
          }
          if (existing.status === "executing" || existing.status === "consumed") {
            throw new HttpError(
              409,
              "HUMAN_APPROVAL_ALREADY_CONSUMED",
              `Approval request is already '${existing.status}' and cannot be replayed.`
            );
          }
          if (existing.status === "expired" || existing.expiresAt.getTime() <= Date.now()) {
            await tx
              .update(humanApprovalRequests)
              .set({ status: "expired", ...CLEARED_REPLAY_FIELDS })
              .where(
                and(
                  eq(humanApprovalRequests.id, existing.id),
                  inArray(humanApprovalRequests.status, ["pending", "approved"])
                )
              );
            throw new HttpError(403, "HUMAN_APPROVAL_EXPIRED", "Approval request has expired.");
          }
          return existing;
        }
      );

      const target = await resolveTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
        deviceId: row.deviceId,
      });

      let rawReplayCandidate: unknown = null;
      if (row.replayPayloadEnc) {
        const cipher = requireApprovalCipher(getCipher);
        try {
          const decryptedJson = cipher.decrypt(
            row.replayPayloadEnc,
            buildApprovalReplayCipherContext({
              workspaceId: row.workspaceId,
              projectId: row.projectId,
              userId: row.userId,
              deviceId: row.deviceId,
              approvalId: row.id,
              actionKind: row.actionKind,
            })
          );
          rawReplayCandidate = JSON.parse(decryptedJson) as unknown;
        } catch {
          throw new HttpError(
            403,
            "APPROVAL_REPLAY_INTEGRITY_FAILED",
            "Approval replay payload failed cryptographic integrity or context verification."
          );
        }
      } else if (row.replayPayload) {
        // Legacy pre-0014 plaintext row upgrade (never leaves unencrypted jsonb in place)
        const parsedLegacy = PersistedApprovalReplayPayloadSchema.safeParse(row.replayPayload);
        if (parsedLegacy.success && parsedLegacy.data.actionKind === row.actionKind) {
          const cipher = requireApprovalCipher(getCipher);
          const sealed = cipher.encrypt(
            JSON.stringify(parsedLegacy.data),
            buildApprovalReplayCipherContext({
              workspaceId: row.workspaceId,
              projectId: row.projectId,
              userId: row.userId,
              deviceId: row.deviceId,
              approvalId: row.id,
              actionKind: row.actionKind,
            })
          );
          await withWorkspaceScope(
            db,
            { workspaceId, userId: sess.user.id, minimumRole: "member" },
            async ({ tx }) => {
              await tx
                .update(humanApprovalRequests)
                .set({
                  replayPayload: null,
                  replayPayloadEnc: sealed.encryptedSecret,
                  replayEncryptionVersion: sealed.encryptionVersion,
                  replayKeyVersion: sealed.keyVersion,
                })
                .where(
                  and(
                    eq(humanApprovalRequests.id, row.id),
                    inArray(humanApprovalRequests.status, ["pending", "approved"])
                  )
                );
            }
          );
          rawReplayCandidate = parsedLegacy.data;
        }
      }

      const parsedReplay = PersistedApprovalReplayPayloadSchema.safeParse(rawReplayCandidate);
      if (!parsedReplay.success || parsedReplay.data.actionKind !== row.actionKind) {
        throw new HttpError(
          409,
          "APPROVAL_NOT_REPLAYABLE",
          "Approval record has no valid replay descriptor; re-issue the action."
        );
      }

      const replay = parsedReplay.data;
      if (replay.actionKind === "fs_delete") {
        const operation = {
          kind: "delete_path" as const,
          relativePath: replay.relativePath,
          recursive: replay.recursive,
        };
        const gate = await executeWithApprovalGate<{
          deletedRelativePath: string;
          deletedCount: number;
        }>({
          db,
          hub,
          getCipher,
          workspaceId,
          projectId,
          userId: sess.user.id,
          role: target.role,
          binding: target.binding,
          deviceId: target.deviceId,
          actionKind: "fs_delete",
          toolKey: "fs.delete_file",
          operation,
          policyOperation: {
            kind: "filesystem",
            operation: "delete_file",
            candidateRelativePath: replay.relativePath,
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
          summary: row.summary,
          targetLabel: row.targetLabel,
          approvalId: row.id,
        });
        if (gate.kind === "approval_required") {
          throw new HttpError(409, "APPROVAL_NOT_REPLAYABLE", "Operation still requires approval.");
        }
        await withWorkspaceScope(
          db,
          { workspaceId, userId: sess.user.id, minimumRole: "member" },
          async ({ tx }) => {
            await tx.insert(auditEvents).values({
              workspaceId,
              userId: sess.user.id,
              action: "development.path_deleted",
              resourceType: "project_file",
              resourceId: projectId,
              metadata: redactSensitiveObject({
                deletedRelativePath: gate.result.deletedRelativePath,
                deletedCount: gate.result.deletedCount,
                deviceId: target.deviceId,
                approvalId: row.id,
              }),
            });
          }
        );
        return {
          executed: true as const,
          approvalId: row.id,
          actionKind: row.actionKind,
          message: `Deleted ${gate.result.deletedRelativePath} (${gate.result.deletedCount} item(s)).`,
        };
      }

      if (replay.actionKind === "git_discard") {
        for (const p of replay.paths) {
          assertPolicyAllows(
            evaluateApiPolicy({
              workspaceId,
              projectId,
              role: target.role,
              executionMode: target.binding.executionMode,
              binding: target.binding,
              toolKey: "fs.read_file",
              args: { path: p },
              operation: {
                kind: "filesystem",
                operation: "read_file",
                candidateRelativePath: p,
                rootPath: syntheticProjectRoot(target.binding.executionMode),
              },
            })
          );
        }
        const operation = {
          kind: "git_discard" as const,
          paths: replay.paths,
          includeUntracked: replay.includeUntracked,
        };
        const gate = await executeWithApprovalGate<{ discardedCount: number }>({
          db,
          hub,
          getCipher,
          workspaceId,
          projectId,
          userId: sess.user.id,
          role: target.role,
          binding: target.binding,
          deviceId: target.deviceId,
          actionKind: "git_discard",
          toolKey: "git.discard",
          operation,
          policyOperation: {
            kind: "git_operation",
            subcommand: "restore",
            args: ["--worktree", "--"],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
          summary: row.summary,
          targetLabel: row.targetLabel,
          approvalId: row.id,
        });
        if (gate.kind === "approval_required") {
          throw new HttpError(409, "APPROVAL_NOT_REPLAYABLE", "Operation still requires approval.");
        }
        return {
          executed: true as const,
          approvalId: row.id,
          actionKind: row.actionKind,
          message: `Discarded changes across ${gate.result.discardedCount} file(s).`,
        };
      }

      if (replay.actionKind === "git_checkpoint_restore") {
        const [ckptRow] = await withWorkspaceScope(
          db,
          { workspaceId, userId: sess.user.id, minimumRole: "member" },
          async ({ tx }) =>
            tx
              .select()
              .from(gitCheckpoints)
              .where(
                and(
                  eq(gitCheckpoints.id, replay.checkpointId),
                  eq(gitCheckpoints.workspaceId, workspaceId),
                  eq(gitCheckpoints.projectId, projectId),
                  eq(gitCheckpoints.userId, sess.user.id)
                )
              )
              .limit(1)
        );
        if (!ckptRow || ckptRow.deviceId !== target.deviceId) {
          throw new HttpError(404, "CHECKPOINT_NOT_FOUND", "Target Git checkpoint no longer exists.");
        }
        const safetyLabel = `Pre-restore safety (${ckptRow.label.slice(0, 80)})`;
        const op = {
          kind: "git_checkpoint_restore" as const,
          checkpointId: ckptRow.id,
          gitRef: ckptRow.gitRef,
          commitSha: ckptRow.commitSha,
          baseHeadSha: ckptRow.baseHeadSha,
          branchName: ckptRow.branchName,
          createSafetyCheckpoint: true as const,
          safetyCheckpointId: row.id,
          safetyLabel,
          authorName: sess.user.name,
          authorEmail: sess.user.email,
        };
        const gate = await executeWithApprovalGate<{
          restored: boolean;
          restoredHeadSha: string;
          safetyCheckpoint: {
            gitRef: string;
            commitSha: string;
            baseHeadSha: string;
            branchName: string;
            hasStagedChanges: boolean;
            hasUnstagedChanges: boolean;
            untrackedFileCount: number;
          } | null;
          removedNewlyCreatedCount: number;
        }>({
          db,
          hub,
          getCipher,
          workspaceId,
          projectId,
          userId: sess.user.id,
          role: target.role,
          binding: target.binding,
          deviceId: target.deviceId,
          actionKind: "git_checkpoint_restore",
          toolKey: "git.checkpoint.restore",
          operation: op,
          policyOperation: {
            kind: "git_operation",
            subcommand: "reset",
            args: ["--hard"],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
          summary: row.summary,
          targetLabel: row.targetLabel,
          approvalId: row.id,
          timeoutMs: 60_000,
        });
        if (gate.kind === "approval_required") {
          throw new HttpError(409, "APPROVAL_NOT_REPLAYABLE", "Operation still requires approval.");
        }
        const restoredResult = gate.result;
        await withWorkspaceScope(
          db,
          { workspaceId, userId: sess.user.id, minimumRole: "member" },
          async ({ tx }) => {
            await tx
              .update(gitCheckpoints)
              .set({ status: "restored", restoredAt: new Date() })
              .where(eq(gitCheckpoints.id, ckptRow.id));

            if (restoredResult.safetyCheckpoint) {
              await tx.insert(gitCheckpoints).values({
                id: row.id,
                workspaceId,
                projectId,
                userId: sess.user.id,
                deviceId: target.deviceId,
                label: safetyLabel,
                note: `Automatic safety snapshot created before restoring '${ckptRow.label}'`,
                gitRef: restoredResult.safetyCheckpoint.gitRef,
                commitSha: restoredResult.safetyCheckpoint.commitSha,
                baseHeadSha: restoredResult.safetyCheckpoint.baseHeadSha,
                branchName: restoredResult.safetyCheckpoint.branchName,
                checkpointKind: "pre_restore_auto",
                hasStagedChanges: restoredResult.safetyCheckpoint.hasStagedChanges,
                hasUnstagedChanges: restoredResult.safetyCheckpoint.hasUnstagedChanges,
                untrackedFileCount: restoredResult.safetyCheckpoint.untrackedFileCount,
                status: "active",
              });
            }
            await tx.insert(auditEvents).values({
              workspaceId,
              userId: sess.user.id,
              action: "development.git_checkpoint_restored",
              resourceType: "git_checkpoint",
              resourceId: ckptRow.id,
              metadata: redactSensitiveObject({
                projectId,
                deviceId: target.deviceId,
                safetyCheckpointId: restoredResult.safetyCheckpoint ? row.id : null,
                removedNewlyCreatedCount: restoredResult.removedNewlyCreatedCount,
              }),
            });
          }
        );
        return {
          executed: true as const,
          approvalId: row.id,
          actionKind: row.actionKind,
          message: `Checkpoint '${ckptRow.label}' restored cleanly.`,
        };
      }

      // replay.actionKind === "structured_exec"
      const execEnvelope = buildStructuredExecEnvelope({
        executionMode: target.binding.executionMode,
        rootPath: syntheticProjectRoot(target.binding.executionMode),
        executable: replay.executable,
        args: replay.args,
        workingDirRelative: replay.workingDirRelative,
        envOverrides: replay.envOverrides,
        constraints: replay.constraints,
      });
      const gate = await executeWithApprovalGate<{
        status: string;
        exitCode: number | null;
        durationMs: number;
      }>({
        db,
        hub,
        getCipher,
        workspaceId,
        projectId,
        userId: sess.user.id,
        role: target.role,
        binding: target.binding,
        deviceId: target.deviceId,
        actionKind: "structured_exec",
        toolKey: "exec.structured",
        operation: execEnvelope.operation,
        policyOperation: execEnvelope.policyOperation,
        summary: row.summary,
        targetLabel: row.targetLabel,
        approvalId: row.id,
        timeoutMs: execEnvelope.timeoutMs + 10_000,
      });
      if (gate.kind === "approval_required") {
        throw new HttpError(409, "APPROVAL_NOT_REPLAYABLE", "Operation still requires approval.");
      }
      return {
        executed: true as const,
        approvalId: row.id,
        actionKind: row.actionKind,
        message: `Executed '${replay.executable}' (${gate.result.status}, exit=${gate.result.exitCode ?? "null"}).`,
      };
    }
  );
}
