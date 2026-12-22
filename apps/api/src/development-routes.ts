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
import { redactCommandArgsForDisplay, redactSensitiveObject, type CredentialCipher } from "@nexus/security";
import {
  ApiErrorSchema,
  ApplyDevelopmentPatchSchema,
  CreateDevelopmentPathSchema,
  CreateDevelopmentTerminalSchema,
  DeleteDevelopmentPathSchema,
  DevelopmentApprovalRequiredResponseSchema,
  DevelopmentExecRequestSchema,
  DevelopmentFileContentSchema,
  DevelopmentFileStatSchema,
  DevelopmentFileTreeSchema,
  DevelopmentSearchResponseSchema,
  DevelopmentStudioStatusSchema,
  DevelopmentTerminalSessionSchema,
  IssueWsTicketResponseSchema,
  RenameDevelopmentPathSchema,
  WriteDevelopmentFileSchema,
  type WorkspaceRole,
} from "@nexus/shared-types";
import { CompanionHubError, type CompanionHub } from "./companion-hub.js";
import {
  assertPolicyAllows,
  buildStructuredExecEnvelope,
  evaluateApiPolicy,
  executeWithApprovalGate,
  mapCompanionError,
  registerDevelopmentApprovalRoutes,
  syntheticProjectRoot,
} from "./development-approvals.js";
import { registerDevelopmentGitRoutes } from "./development-git-routes.js";
import {
  DevelopmentWsTicketCapacityError,
  type DevelopmentWsTicketStore,
} from "./development-ws-tickets.js";
import { HttpError, type SessionInfo } from "./intelligence/context.js";

const DEV_TAG = "Development Studio";
const MAX_ACTIVE_TERMINALS_PER_USER_DEVICE = 4;
const STARTING_SESSION_STALE_MS = 60_000;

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
    getCipher?: () => CredentialCipher;
  }
): void {
  const { db, requireSession, hub, wsTickets, getCipher } = deps;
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

  // 5b. Create file or directory
  typed.post(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/paths",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Create a new file or directory inside the granted workstation project root",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: CreateDevelopmentPathSchema,
        response: {
          200: z.object({
            relativePath: z.string(),
            kind: z.enum(["file", "directory"]),
            byteSize: z.number().int().min(0),
            sha256: z.string().optional(),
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

      const operation = {
        kind: "create_path" as const,
        entryKind: request.body.kind,
        relativePath: request.body.relativePath,
        content: request.body.content,
      };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: request.body.kind === "directory" ? "fs.create_dir" : "fs.write_file",
          args: operation,
          operation: {
            kind: "filesystem",
            operation: request.body.kind === "directory" ? "create_dir" : "write_file",
            candidateRelativePath: request.body.relativePath,
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
        })
      );

      let created: {
        relativePath: string;
        kind: "file" | "directory";
        byteSize: number;
        sha256?: string;
      };
      try {
        created = await hub.dispatchRpc({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: request.body.kind === "directory" ? "fs.create_dir" : "fs.write_file",
          operation,
          timeoutMs: 30_000,
        });
      } catch (err) {
        if (err instanceof CompanionHubError && err.code === "FILE_ALREADY_EXISTS") {
          throw new HttpError(409, err.code, err.message);
        }
        return mapCompanionError(err);
      }

      await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "development.path_created",
            resourceType: "project_file",
            resourceId: projectId,
            metadata: redactSensitiveObject({
              relativePath: created.relativePath,
              kind: created.kind,
              deviceId: target.deviceId,
            }),
          });
        }
      );
      return created;
    }
  );

  // 5c. Rename or move a file or directory
  typed.post(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/paths/rename",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Rename or move a file or directory within the granted workstation project root",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: RenameDevelopmentPathSchema,
        response: {
          200: z.object({
            fromRelativePath: z.string(),
            toRelativePath: z.string(),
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

      const operation = {
        kind: "rename_path" as const,
        fromRelativePath: request.body.fromRelativePath,
        toRelativePath: request.body.toRelativePath,
      };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "fs.rename_path",
          args: operation,
          operation: {
            kind: "filesystem",
            operation: "rename_path",
            candidateRelativePath: request.body.fromRelativePath,
            destinationRelativePath: request.body.toRelativePath,
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
        })
      );

      let renamed: { fromRelativePath: string; toRelativePath: string };
      try {
        renamed = await hub.dispatchRpc({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "fs.rename_path",
          operation,
          timeoutMs: 30_000,
        });
      } catch (err) {
        if (err instanceof CompanionHubError && err.code === "FILE_ALREADY_EXISTS") {
          throw new HttpError(409, err.code, err.message);
        }
        return mapCompanionError(err);
      }

      await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "development.path_renamed",
            resourceType: "project_file",
            resourceId: projectId,
            metadata: redactSensitiveObject({
              fromRelativePath: renamed.fromRelativePath,
              toRelativePath: renamed.toRelativePath,
              deviceId: target.deviceId,
            }),
          });
        }
      );
      return renamed;
    }
  );

  // 5d. Delete a file or bounded directory (requires T2 human approval)
  typed.delete(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/paths",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Delete a file or directory inside the granted project root (requires T2 human approval)",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: DeleteDevelopmentPathSchema,
        response: {
          200: z.object({
            deletedRelativePath: z.string(),
            deletedCount: z.number().int().min(1),
          }),
          202: DevelopmentApprovalRequiredResponseSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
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
      });

      const operation = {
        kind: "delete_path" as const,
        relativePath: request.body.relativePath,
        recursive: request.body.recursive,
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
          candidateRelativePath: request.body.relativePath,
          rootPath: syntheticProjectRoot(target.binding.executionMode),
        },
        summary: `Delete ${request.body.recursive ? "directory recursively" : "path"}: ${request.body.relativePath}`,
        targetLabel: request.body.relativePath,
        replayPayload: {
          actionKind: "fs_delete",
          relativePath: request.body.relativePath,
          recursive: request.body.recursive,
        },
        approvalId: request.body.approvalId,
      });

      if (gate.kind === "approval_required") {
        return reply.code(202).send({ approvalRequired: true, approval: gate.approval });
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
              approvalId: gate.consumedApprovalId ?? null,
            }),
          });
        }
      );

      return gate.result;
    }
  );

  // 5e. Bounded project substring search
  typed.get(
    "/api/v1/workspaces/:workspaceId/projects/:projectId/development/search",
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Search text files inside the granted project root (sensitive & binary files skipped)",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        querystring: z.object({
          query: z.string().min(1).max(200),
          caseSensitive: z
            .enum(["true", "false"])
            .optional()
            .transform((v) => v === "true"),
          maxResults: z.coerce.number().int().min(1).max(200).default(100),
        }),
        response: {
          200: DevelopmentSearchResponseSchema,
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
      });

      const operation = {
        kind: "search_files" as const,
        query: request.query.query,
        caseSensitive: request.query.caseSensitive,
        maxResults: request.query.maxResults,
      };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "fs.search",
          args: operation,
          operation: {
            kind: "filesystem",
            operation: "search",
            candidateRelativePath: ".",
            rootPath: syntheticProjectRoot(target.binding.executionMode),
            allowRootItself: true,
          },
        })
      );

      try {
        return await hub.dispatchRpc({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "fs.search",
          operation,
          timeoutMs: 30_000,
        });
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 6. Structured command execution (shell: false, argv only, T2/T3 durable approval gate)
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
          202: DevelopmentApprovalRequiredResponseSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
          404: ApiErrorSchema,
          409: ApiErrorSchema,
          503: ApiErrorSchema,
          504: ApiErrorSchema,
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
      });

      const body = request.body;
      const execEnvelope = buildStructuredExecEnvelope({
        executionMode: target.binding.executionMode,
        rootPath: syntheticProjectRoot(target.binding.executionMode),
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
      });

      const gate = await executeWithApprovalGate<{
        requestId: string;
        status: "completed" | "failed" | "cancelled" | "timed_out";
        exitCode: number | null;
        stdout: string;
        stderr: string;
        stdoutTruncated: boolean;
        stderrTruncated: boolean;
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
        summary: `Execute structured command: ${body.executable} ${redactCommandArgsForDisplay(body.args).slice(0, 8).join(" ")}`.trim(),
        targetLabel: body.executable,
        replayPayload: execEnvelope.replayPayload,
        approvalId: body.approvalId,
        timeoutMs: execEnvelope.timeoutMs + 10_000,
      });

      if (gate.kind === "approval_required") {
        return reply.code(202).send({ approvalRequired: true, approval: gate.approval });
      }
      const result = gate.result;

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
              args: redactCommandArgsForDisplay(body.args),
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

  registerDevelopmentApprovalRoutes(app, {
    db,
    hub,
    getCipher,
    requireSession,
    resolveTarget: resolveDevelopmentTarget,
  });
  registerDevelopmentGitRoutes(app, {
    db,
    requireSession,
    hub,
    getCipher,
    resolveTarget: resolveDevelopmentTarget,
  });
}
