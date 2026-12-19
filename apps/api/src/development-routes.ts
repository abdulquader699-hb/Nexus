import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  auditEvents,
  companionDevices,
  projectLocalBindings,
  terminalSessions,
  withWorkspaceScope,
  type NexusDatabase,
} from "@nexus/db";
import {
  computeCanonicalArgsSha256,
  evaluateExecutionPolicy,
  type PolicyOperationKind,
} from "@nexus/execution-policy";
import { redactSensitiveObject } from "@nexus/security";
import {
  ApiErrorSchema,
  ApplyDevelopmentPatchSchema,
  CreateDevelopmentTerminalSchema,
  DevelopmentExecRequestSchema,
  DevelopmentFileContentSchema,
  DevelopmentFileStatSchema,
  DevelopmentFileTreeSchema,
  DevelopmentStudioStatusSchema,
  DevelopmentTerminalSessionSchema,
  IssueWsTicketResponseSchema,
  WriteDevelopmentFileSchema,
  type CompanionExecutionMode,
  type CompanionLocalGrantDto,
  type PolicyEvaluationDecision,
  type WorkspaceRole,
} from "@nexus/shared-types";
import { type CompanionHub, CompanionHubError } from "./companion-hub.js";
import {
  DevelopmentWsTicketCapacityError,
  type DevelopmentWsTicketStore,
} from "./development-ws-tickets.js";
import { HttpError, type SessionInfo } from "./intelligence/context.js";

const DEV_TAG = "Development Studio";
const MAX_ACTIVE_TERMINALS_PER_USER_DEVICE = 4;
const STARTING_SESSION_STALE_MS = 60_000;

/**
 * The API never learns the absolute host root of a workstation project (only the
 * operator-supplied display label and a SHA-256 root fingerprint). Filesystem policy
 * pre-flight therefore runs against a synthetic, non-existent project root: it proves
 * lexical containment and the immutable sensitive-file denylist, while the Companion
 * independently proves realpath/symlink containment against the real local grant.
 */
function syntheticProjectRoot(executionMode: CompanionExecutionMode): string {
  return executionMode === "windows_native" ? "C:\\nexus-project-root" : "/nexus-project-root";
}

function mapCompanionError(err: unknown): never {
  if (err instanceof CompanionHubError) {
    throw new HttpError(err.statusCode, err.code, err.message);
  }
  throw err;
}

export interface DevelopmentTarget {
  binding: typeof projectLocalBindings.$inferSelect;
  device: typeof companionDevices.$inferSelect;
  deviceId: string;
  role: WorkspaceRole;
}

export async function resolveDevelopmentTarget(
  db: NexusDatabase,
  params: {
    workspaceId: string;
    projectId: string;
    userId: string;
    deviceId?: string | null;
  }
): Promise<DevelopmentTarget> {
  return withWorkspaceScope(
    db,
    { workspaceId: params.workspaceId, userId: params.userId, minimumRole: "viewer" },
    async ({ tx, role }) => {
      const conditions = [
        eq(projectLocalBindings.workspaceId, params.workspaceId),
        eq(projectLocalBindings.projectId, params.projectId),
        eq(projectLocalBindings.userId, params.userId),
        eq(projectLocalBindings.isActive, true),
      ];
      if (params.deviceId) {
        conditions.push(eq(projectLocalBindings.deviceId, params.deviceId));
      }

      const [binding] = await tx
        .select()
        .from(projectLocalBindings)
        .where(and(...conditions))
        .orderBy(desc(projectLocalBindings.updatedAt))
        .limit(1);

      if (!binding) {
        throw new HttpError(
          404,
          "NO_ACTIVE_PROJECT_BINDING",
          "No active project-local Companion binding exists for this project. Register one from the Companion page."
        );
      }

      const [device] = await tx
        .select()
        .from(companionDevices)
        .where(
          and(
            eq(companionDevices.id, binding.deviceId),
            eq(companionDevices.workspaceId, params.workspaceId),
            eq(companionDevices.userId, params.userId)
          )
        )
        .limit(1);

      if (!device) {
        throw new HttpError(
          404,
          "COMPANION_DEVICE_NOT_FOUND",
          "The paired Companion workstation for this project is no longer registered."
        );
      }
      if (device.status !== "active") {
        throw new HttpError(
          409,
          "COMPANION_DEVICE_REVOKED",
          "The paired Companion workstation has been revoked."
        );
      }

      return { binding, device, deviceId: binding.deviceId, role };
    }
  );
}

/**
 * Boundary 1 — API-side execution policy evaluation.
 *
 * The grant DTO below mirrors the operator-registered project-local binding. It can
 * never widen workstation access: the Companion re-verifies the real OS-confirmed
 * grant and the real host realpath for every single task before touching the disk.
 */
function evaluateApiPolicy(params: {
  workspaceId: string;
  projectId: string;
  role: WorkspaceRole;
  executionMode: CompanionExecutionMode;
  binding: typeof projectLocalBindings.$inferSelect;
  toolKey: string;
  args: unknown;
  operation: PolicyOperationKind;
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
  });
}

function assertPolicyAllows(decision: PolicyEvaluationDecision): void {
  if (decision.outcome === "deny") {
    throw new HttpError(403, decision.code, decision.reason);
  }
  if (decision.outcome === "require_approval") {
    throw new HttpError(
      403,
      decision.code,
      `${decision.reason} Explicit human approval is not enabled in Stage 3.2 Increment 1.`
    );
  }
}

function toTerminalSessionDto(
  row: typeof terminalSessions.$inferSelect
): {
  sessionId: string;
  workspaceId: string;
  projectId: string;
  deviceId: string;
  shellType: "powershell" | "wsl2_bash";
  status: "starting" | "active" | "closed" | "terminated" | "failed";
  startedAt: string;
} {
  return {
    sessionId: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    deviceId: row.deviceId,
    shellType: row.shellType,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
  };
}

export function registerDevelopmentRoutes(
  app: FastifyInstance,
  deps: {
    db: NexusDatabase;
    requireSession: (request: FastifyRequest) => Promise<SessionInfo>;
    hub: CompanionHub;
    wsTickets: DevelopmentWsTicketStore;
  }
): void {
  const { db, requireSession, hub, wsTickets } = deps;
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // 1. Development Studio connection / capability snapshot
  typed.get(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/status",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Development Studio binding, Companion connection and capability snapshot",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        querystring: z.object({ deviceId: z.string().uuid().optional() }),
        response: {
          200: DevelopmentStudioStatusSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId } = request.params;

      const target = await resolveDevelopmentTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
        deviceId: request.query.deviceId ?? null,
      });

      const canMutate = target.role !== "viewer";
      return {
        workspaceId,
        projectId,
        bindingId: target.binding.id,
        deviceId: target.deviceId,
        deviceName: target.device.deviceName,
        executionMode: target.binding.executionMode,
        displayRootLabel: target.binding.displayRootLabel,
        isConnected: hub.isDeviceConnected(target.deviceId),
        lastVerifiedAt: target.binding.lastVerifiedAt
          ? target.binding.lastVerifiedAt.toISOString()
          : null,
        canRead: true,
        canWrite: canMutate,
        canExecute: canMutate,
        canOpenTerminal: canMutate,
      };
    }
  );

  // 2. Directory listing inside the granted project root
  typed.get(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/tree",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "List a directory inside the granted workstation project root",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        querystring: z.object({
          path: z.string().trim().min(1).max(512).default("."),
          deviceId: z.string().uuid().optional(),
        }),
        response: {
          200: DevelopmentFileTreeSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          503: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId } = request.params;
      const target = await resolveDevelopmentTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
        deviceId: request.query.deviceId ?? null,
      });

      const relativePath = request.query.path;
      const operation = { kind: "list_dir" as const, relativePath };
      const decision = evaluateApiPolicy({
        workspaceId,
        projectId,
        role: target.role,
        executionMode: target.binding.executionMode,
        binding: target.binding,
        toolKey: "fs.list_dir",
        args: operation,
        operation: {
          kind: "filesystem",
          operation: "list_dir",
          candidateRelativePath: relativePath,
          rootPath: syntheticProjectRoot(target.binding.executionMode),
          allowRootItself: true,
        },
      });
      assertPolicyAllows(decision);

      try {
        const result = await hub.dispatchRpc<{
          entries: Array<{
            name: string;
            kind: "file" | "directory";
            relativePath: string;
            byteSize?: number;
            modifiedAt?: string;
          }>;
        }>({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "fs.list_dir",
          operation,
          timeoutMs: 30_000,
        });
        return { relativePath, entries: result.entries };
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 2b. Retrieve file/directory metadata inside the granted project root
  typed.get(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/file/stat",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Retrieve metadata for a file or directory inside the granted workstation project root",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        querystring: z.object({
          path: z.string().trim().min(1).max(512).default("."),
          deviceId: z.string().uuid().optional(),
        }),
        response: {
          200: DevelopmentFileStatSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          503: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId } = request.params;
      const target = await resolveDevelopmentTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
        deviceId: request.query.deviceId ?? null,
      });

      const relativePath = request.query.path;
      const operation = { kind: "stat_file" as const, relativePath };
      const decision = evaluateApiPolicy({
        workspaceId,
        projectId,
        role: target.role,
        executionMode: target.binding.executionMode,
        binding: target.binding,
        toolKey: "fs.read_file",
        args: operation,
        operation: {
          kind: "filesystem",
          operation: "read_file",
          candidateRelativePath: relativePath,
          rootPath: syntheticProjectRoot(target.binding.executionMode),
          allowRootItself: true,
        },
      });
      assertPolicyAllows(decision);

      try {
        return await hub.dispatchRpc<{
          relativePath: string;
          kind: "file" | "directory";
          byteSize: number;
          modifiedAt: string;
          isReadOnly: boolean;
        }>({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "fs.read_file",
          operation,
          timeoutMs: 30_000,
        });
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 3. Read a single file inside the granted project root
  typed.get(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/file",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Read a project file from the paired workstation",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        querystring: z.object({
          path: z.string().trim().min(1).max(512),
          deviceId: z.string().uuid().optional(),
        }),
        response: {
          200: DevelopmentFileContentSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          503: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId } = request.params;
      const target = await resolveDevelopmentTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
        deviceId: request.query.deviceId ?? null,
      });

      const relativePath = request.query.path;
      const operation = { kind: "read_file" as const, relativePath };
      const decision = evaluateApiPolicy({
        workspaceId,
        projectId,
        role: target.role,
        executionMode: target.binding.executionMode,
        binding: target.binding,
        toolKey: "fs.read_file",
        args: operation,
        operation: {
          kind: "filesystem",
          operation: "read_file",
          candidateRelativePath: relativePath,
          rootPath: syntheticProjectRoot(target.binding.executionMode),
        },
      });
      assertPolicyAllows(decision);

      try {
        const file = await hub.dispatchRpc<{
          relativePath: string;
          content: string;
          byteSize: number;
          sha256: string;
        }>({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "fs.read_file",
          operation,
          timeoutMs: 30_000,
        });
        return file;
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 4. Create or overwrite a project file (T1 reversible workspace mutation)
  typed.post(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/file",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Create or overwrite a project file on the paired workstation",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: WriteDevelopmentFileSchema,
        response: {
          200: z.object({
            relativePath: z.string(),
            byteSize: z.number().int(),
            sha256: z.string(),
            created: z.boolean(),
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
      const { workspaceId, projectId } = request.params;
      const target = await resolveDevelopmentTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
      });

      const { relativePath, content, expectedSha256 } = request.body;
      const operation = {
        kind: "write_file" as const,
        relativePath,
        content,
        expectedSha256: expectedSha256 ?? null,
      };
      const decision = evaluateApiPolicy({
        workspaceId,
        projectId,
        role: target.role,
        executionMode: target.binding.executionMode,
        binding: target.binding,
        toolKey: "fs.write_file",
        args: operation,
        operation: {
          kind: "filesystem",
          operation: "write_file",
          candidateRelativePath: relativePath,
          rootPath: syntheticProjectRoot(target.binding.executionMode),
        },
      });
      assertPolicyAllows(decision);

      let result: {
        relativePath: string;
        byteSize: number;
        sha256: string;
        created: boolean;
      };
      try {
        result = await hub.dispatchRpc({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "fs.write_file",
          operation,
          timeoutMs: 60_000,
        });
      } catch (err) {
        if (
          err instanceof CompanionHubError &&
          err.code === "FILE_MODIFIED_CONFLICT"
        ) {
          throw new HttpError(409, err.code, err.message);
        }
        return mapCompanionError(err);
      }

      await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx }) => {
          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "development.file_written",
            resourceType: "project_file",
            resourceId: projectId,
            metadata: redactSensitiveObject({
              relativePath: result.relativePath,
              byteSize: result.byteSize,
              sha256: result.sha256,
              created: result.created,
              deviceId: target.deviceId,
              expectedSha256: expectedSha256 ?? null,
            }),
          });
        }
      );

      return result;
    }
  );

  // 5. Apply an exact-match patch to a project file
  typed.post(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/file/patch",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Apply a deterministic exact-match patch to a project file",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: ApplyDevelopmentPatchSchema,
        response: {
          200: z.object({
            relativePath: z.string(),
            byteSize: z.number().int(),
            sha256: z.string(),
            appliedHunks: z.number().int(),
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
      const { workspaceId, projectId } = request.params;
      const target = await resolveDevelopmentTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
      });

      const { relativePath, hunks, expectedSha256 } = request.body;
      const operation = {
        kind: "apply_patch" as const,
        relativePath,
        hunks,
        expectedSha256: expectedSha256 ?? null,
      };
      const decision = evaluateApiPolicy({
        workspaceId,
        projectId,
        role: target.role,
        executionMode: target.binding.executionMode,
        binding: target.binding,
        toolKey: "fs.apply_patch",
        args: operation,
        operation: {
          kind: "filesystem",
          operation: "apply_patch",
          candidateRelativePath: relativePath,
          rootPath: syntheticProjectRoot(target.binding.executionMode),
        },
      });
      assertPolicyAllows(decision);

      let result: {
        relativePath: string;
        byteSize: number;
        sha256: string;
        appliedHunks: number;
      };
      try {
        result = await hub.dispatchRpc({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "fs.apply_patch",
          operation,
          timeoutMs: 60_000,
        });
      } catch (err) {
        if (
          err instanceof CompanionHubError &&
          (err.code === "PATCH_CONTEXT_MISMATCH" || err.code === "FILE_MODIFIED_CONFLICT")
        ) {
          throw new HttpError(409, err.code, err.message);
        }
        return mapCompanionError(err);
      }

      await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx }) => {
          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "development.file_patched",
            resourceType: "project_file",
            resourceId: projectId,
            metadata: redactSensitiveObject({
              relativePath: result.relativePath,
              appliedHunks: result.appliedHunks,
              sha256: result.sha256,
              deviceId: target.deviceId,
              expectedSha256: expectedSha256 ?? null,
            }),
          });
        }
      );

      return result;
    }
  );

  // 6. Structured command execution (shell: false, argv only)
  typed.post(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/exec",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Run an allowlisted structured command on the paired workstation",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: DevelopmentExecRequestSchema,
        response: {
          200: z.object({
            requestId: z.string().uuid(),
            status: z.enum(["completed", "failed", "cancelled", "timed_out", "denied"]),
            exitCode: z.number().int().nullable(),
            stdout: z.string(),
            stderr: z.string(),
            stdoutTruncated: z.boolean(),
            stderrTruncated: z.boolean(),
            durationMs: z.number().int().min(0),
          }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          503: ApiErrorSchema,
          504: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId } = request.params;
      const target = await resolveDevelopmentTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
      });

      const body = request.body;
      const operation = {
        kind: "exec_structured" as const,
        executable: body.executable,
        args: body.args,
        workingDirRelative: body.workingDirRelative,
        envOverrides: body.envOverrides,
        timeoutMs: body.constraints.timeoutMs,
        maxOutputBytes: body.constraints.maxOutputBytes,
      };
      const decision = evaluateApiPolicy({
        workspaceId,
        projectId,
        role: target.role,
        executionMode: target.binding.executionMode,
        binding: target.binding,
        toolKey: "exec.structured",
        args: operation,
        operation: {
          kind: "structured_command",
          rootPath: syntheticProjectRoot(target.binding.executionMode),
          command: {
            executionMode: target.binding.executionMode,
            executable: body.executable,
            args: body.args,
            workingDirRelative: body.workingDirRelative,
            envOverrides: body.envOverrides,
            constraints: {
              shell: false,
              timeoutMs: body.constraints.timeoutMs,
              maxOutputBytes: body.constraints.maxOutputBytes,
              envAllowlist: body.constraints.envAllowlist,
            },
          },
        },
      });
      assertPolicyAllows(decision);

      let result: {
        requestId: string;
        status: "completed" | "failed" | "cancelled" | "timed_out";
        exitCode: number | null;
        stdout: string;
        stderr: string;
        stdoutTruncated: boolean;
        stderrTruncated: boolean;
        durationMs: number;
      };
      try {
        result = await hub.dispatchRpc({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "exec.structured",
          operation,
          timeoutMs: body.constraints.timeoutMs + 10_000,
        });
      } catch (err) {
        return mapCompanionError(err);
      }

      await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx }) => {
          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "development.exec_completed",
            resourceType: "project_exec",
            resourceId: projectId,
            metadata: redactSensitiveObject({
              executable: body.executable,
              args: body.args,
              workingDirRelative: body.workingDirRelative,
              status: result.status,
              exitCode: result.exitCode,
              durationMs: result.durationMs,
              deviceId: target.deviceId,
            }),
          });
        }
      );

      return result;
    }
  );

  // 7. Open an interactive terminal session on the paired workstation
  typed.post(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/terminals",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Open an interactive terminal session on the paired workstation",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: CreateDevelopmentTerminalSchema,
        response: {
          201: DevelopmentTerminalSessionSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
          429: ApiErrorSchema,
          503: ApiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId } = request.params;
      const target = await resolveDevelopmentTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
        deviceId: request.body.deviceId ?? null,
      });

      const sessionId = randomUUID();
      const operation = {
        kind: "pty_open" as const,
        sessionId,
        shellType: request.body.shellType,
        cols: request.body.cols,
        rows: request.body.rows,
        workingDirRelative: ".",
      };
      const decision = evaluateApiPolicy({
        workspaceId,
        projectId,
        role: target.role,
        executionMode: target.binding.executionMode,
        binding: target.binding,
        toolKey: "terminal.pty",
        args: operation,
        operation: { kind: "terminal_pty", sessionId },
      });
      assertPolicyAllows(decision);

      const expectedShellType =
        target.binding.executionMode === "windows_native" ? "powershell" : "wsl2_bash";
      if (request.body.shellType !== expectedShellType) {
        throw new HttpError(
          409,
          "PTY_SHELL_MODE_MISMATCH",
          "Requested shell type does not match the bound project execution mode."
        );
      }

      await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx }) => {
          // Serialize per-(workspace, user, device) terminal slot allocation to prevent races.
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${`dev-pty:${workspaceId}:${sess.user.id}:${target.deviceId}`}, 0))`
          );

          const staleCutoff = new Date(Date.now() - STARTING_SESSION_STALE_MS);
          await tx
            .update(terminalSessions)
            .set({ status: "failed", endedAt: new Date() })
            .where(
              and(
                eq(terminalSessions.workspaceId, workspaceId),
                eq(terminalSessions.userId, sess.user.id),
                eq(terminalSessions.deviceId, target.deviceId),
                eq(terminalSessions.status, "starting"),
                lt(terminalSessions.startedAt, staleCutoff)
              )
            );

          const activeRows = await tx
            .select({ id: terminalSessions.id })
            .from(terminalSessions)
            .where(
              and(
                eq(terminalSessions.workspaceId, workspaceId),
                eq(terminalSessions.userId, sess.user.id),
                eq(terminalSessions.deviceId, target.deviceId),
                inArray(terminalSessions.status, ["starting", "active"])
              )
            );

          if (activeRows.length >= MAX_ACTIVE_TERMINALS_PER_USER_DEVICE) {
            throw new HttpError(
              429,
              "TERMINAL_SESSION_LIMIT_EXCEEDED",
              `Maximum active terminal sessions (${MAX_ACTIVE_TERMINALS_PER_USER_DEVICE}) reached for this device.`
            );
          }

          await tx.insert(terminalSessions).values({
            id: sessionId,
            workspaceId,
            projectId,
            userId: sess.user.id,
            deviceId: target.deviceId,
            shellType: request.body.shellType,
            status: "starting",
          });
        }
      );

      try {
        await hub.dispatchRpc({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "terminal.pty",
          operation,
          timeoutMs: 30_000,
        });
      } catch (err) {
        await withWorkspaceScope(
          db,
          { workspaceId, userId: sess.user.id, minimumRole: "viewer" },
          async ({ tx }) => {
            await tx
              .update(terminalSessions)
              .set({ status: "failed", endedAt: new Date() })
              .where(eq(terminalSessions.id, sessionId));
          }
        ).catch(() => undefined);
        return mapCompanionError(err);
      }

      const [row] = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx }) =>
          tx
            .update(terminalSessions)
            .set({ status: "active" })
            .where(eq(terminalSessions.id, sessionId))
            .returning()
      );

      if (!row) {
        throw new HttpError(500, "TERMINAL_SESSION_PERSIST_FAILED", "Terminal session record missing.");
      }

      await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx }) => {
          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "development.terminal_opened",
            resourceType: "terminal_session",
            resourceId: sessionId,
            metadata: {
              projectId,
              deviceId: target.deviceId,
              shellType: request.body.shellType,
              executionMode: target.binding.executionMode,
            },
          });
        }
      );

      return reply.status(201).send(toTerminalSessionDto(row));
    }
  );

  // 8. Close an interactive terminal session
  typed.delete(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/terminals/:sessionId",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Close an interactive terminal session and terminate its host shell",
        params: z.object({
          workspaceId: z.string().uuid(),
          projectId: z.string().uuid(),
          sessionId: z.string().uuid(),
        }),
        response: {
          200: z.object({ closed: z.boolean(), sessionId: z.string().uuid() }),
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId, sessionId } = request.params;

      const row = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx }) => {
          const [existing] = await tx
            .select()
            .from(terminalSessions)
            .where(
              and(
                eq(terminalSessions.id, sessionId),
                eq(terminalSessions.workspaceId, workspaceId),
                eq(terminalSessions.projectId, projectId),
                eq(terminalSessions.userId, sess.user.id)
              )
            )
            .limit(1);
          return existing;
        }
      );

      if (!row) {
        throw new HttpError(404, "TERMINAL_SESSION_NOT_FOUND", "Terminal session not found.");
      }
      if (row.status === "closed" || row.status === "terminated") {
        return { closed: true, sessionId };
      }

      const target = await resolveDevelopmentTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
        deviceId: row.deviceId,
      });

      await hub
        .dispatchRpc({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "terminal.pty",
          operation: { kind: "pty_close", sessionId },
          timeoutMs: 15_000,
        })
        .catch((err: unknown) => {
          // An offline Companion must not strand the session record; the host shell is
          // already terminated by the Companion whenever its tunnel drops.
          if (!(err instanceof CompanionHubError)) {
            throw err;
          }
        });

      await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "viewer" },
        async ({ tx }) => {
          await tx
            .update(terminalSessions)
            .set({ status: "closed", endedAt: new Date() })
            .where(eq(terminalSessions.id, sessionId));
          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "development.terminal_closed",
            resourceType: "terminal_session",
            resourceId: sessionId,
            metadata: { projectId, deviceId: row.deviceId },
          });
        }
      );

      return { closed: true, sessionId };
    }
  );

  // 9. Issue a single-use, 30 second WebSocket ticket for the interactive terminal channel
  typed.post(
    "/api/v1/development/ws-ticket",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Issue a single-use short-lived ticket for the Development Studio WebSocket",
        body: z.object({
          workspaceId: z.string().uuid(),
          projectId: z.string().uuid(),
          deviceId: z.string().uuid().optional(),
        }),
        response: {
          200: IssueWsTicketResponseSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          429: ApiErrorSchema,
          503: ApiErrorSchema,
        },
      },
    },
    async (request) => {
      const sess = await requireSession(request);
      const { workspaceId, projectId } = request.body;

      const target = await resolveDevelopmentTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
        deviceId: request.body.deviceId ?? null,
      });

      const decision = evaluateApiPolicy({
        workspaceId,
        projectId,
        role: target.role,
        executionMode: target.binding.executionMode,
        binding: target.binding,
        toolKey: "terminal.pty",
        // The ticket authorises the interactive terminal channel for this scope only.
        // It grants no execution capability by itself: every PTY operation is still
        // re-authorised and re-evaluated per request on both API and Companion sides.
        args: { kind: "ws_ticket", workspaceId, projectId, deviceId: target.deviceId },
        operation: { kind: "terminal_pty", sessionId: "ws-ticket" },
      });
      assertPolicyAllows(decision);

      if (!hub.isDeviceConnected(target.deviceId)) {
        throw new HttpError(
          503,
          "COMPANION_OFFLINE",
          "The paired Companion workstation is not currently connected."
        );
      }

      let issued: { ticket: string; expiresAt: string };
      try {
        issued = wsTickets.issue({
          userId: sess.user.id,
          workspaceId,
          projectId,
          deviceId: target.deviceId,
          executionMode: target.binding.executionMode,
          role: target.role,
        });
      } catch (err) {
        if (err instanceof DevelopmentWsTicketCapacityError) {
          throw new HttpError(err.statusCode, err.code, err.message);
        }
        throw err;
      }

      return {
        ticket: issued.ticket,
        expiresAt: issued.expiresAt,
        wsPath: "/api/v1/development/ws",
        workspaceId,
        projectId,
      };
    }
  );
}
