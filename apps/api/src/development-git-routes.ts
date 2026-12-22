import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { auditEvents, gitCheckpoints, withWorkspaceScope, type NexusDatabase } from "@nexus/db";
import { redactSensitiveObject, type CredentialCipher } from "@nexus/security";
import {
  ApiErrorSchema,
  CreateGitCheckpointRequestSchema,
  DevelopmentApprovalRequiredResponseSchema,
  GitBranchInfoSchema,
  GitCheckpointCompareResponseSchema,
  GitCheckpointSummarySchema,
  GitCommitRequestSchema,
  GitDiffModeSchema,
  GitDiffResponseSchema,
  GitDiscardRequestSchema,
  GitLogEntrySchema,
  GitStageRequestSchema,
  GitStatusResponseSchema,
  GitSwitchBranchRequestSchema,
  RestoreGitCheckpointRequestSchema,
  type GitCheckpointSummaryDto,
} from "@nexus/shared-types";
import { type CompanionHub } from "./companion-hub.js";
import {
  assertPolicyAllows,
  evaluateApiPolicy,
  executeWithApprovalGate,
  mapCompanionError,
  syntheticProjectRoot,
} from "./development-approvals.js";
import { type DevelopmentTarget } from "./development-routes.js";
import { HttpError, type SessionInfo } from "./intelligence/context.js";

const DEV_TAG = "Development Studio";

function toCheckpointDto(row: typeof gitCheckpoints.$inferSelect): GitCheckpointSummaryDto {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    userId: row.userId,
    deviceId: row.deviceId,
    label: row.label,
    note: row.note ?? null,
    gitRef: row.gitRef,
    commitSha: row.commitSha,
    baseHeadSha: row.baseHeadSha,
    branchName: row.branchName,
    checkpointKind: row.checkpointKind,
    hasStagedChanges: row.hasStagedChanges,
    hasUnstagedChanges: row.hasUnstagedChanges,
    untrackedFileCount: row.untrackedFileCount,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    restoredAt: row.restoredAt ? row.restoredAt.toISOString() : null,
  };
}

export function registerDevelopmentGitRoutes(
  app: FastifyInstance,
  deps: {
    db: NexusDatabase;
    requireSession: (request: FastifyRequest) => Promise<SessionInfo>;
    hub: CompanionHub;
    getCipher?: () => CredentialCipher;
    resolveTarget: (
      db: NexusDatabase,
      params: { workspaceId: string; projectId: string; userId: string; deviceId?: string | null }
    ) => Promise<DevelopmentTarget>;
  }
): void {
  const { db, requireSession, hub, getCipher, resolveTarget } = deps;
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const base = "/api/v1/workspaces/:workspaceId/projects/:projectId/development/git";

  // 1. Repository status
  typed.get(
    `${base}/status`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Inspect Git repository status (staged, unstaged, untracked, branch)",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        response: {
          200: GitStatusResponseSchema,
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
      const target = await resolveTarget(db, { workspaceId, projectId, userId: sess.user.id });

      const op = { kind: "git_status" as const };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "git.status",
          args: op,
          operation: {
            kind: "git_operation",
            subcommand: "status",
            args: [],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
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
          toolKey: "git.status",
          operation: op,
          timeoutMs: 30_000,
        });
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 2. File diff for Monaco DiffEditor
  typed.get(
    `${base}/diff`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Retrieve side-by-side original and modified UTF-8 buffers for Git or checkpoint diffs",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        querystring: z.object({
          path: z.string().trim().min(1).max(512),
          mode: GitDiffModeSchema.default("working"),
          commitSha: z.string().regex(/^[0-9a-f]{7,64}$/i).optional(),
        }),
        response: {
          200: GitDiffResponseSchema,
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
      const target = await resolveTarget(db, { workspaceId, projectId, userId: sess.user.id });

      const op = {
        kind: "git_diff" as const,
        relativePath: request.query.path,
        mode: request.query.mode,
        commitSha: request.query.commitSha,
      };
      // Enforce BOTH git read policy AND filesystem sensitive-file containment on target path
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "fs.read_file",
          args: op,
          operation: {
            kind: "filesystem",
            operation: "read_file",
            candidateRelativePath: request.query.path,
            rootPath: syntheticProjectRoot(target.binding.executionMode),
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
          toolKey: "git.diff",
          operation: op,
          timeoutMs: 30_000,
        });
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 3. Git commit history
  typed.get(
    `${base}/log`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "List recent Git commits on the current branch",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        querystring: z.object({
          limit: z.coerce.number().int().min(1).max(100).default(25),
        }),
        response: {
          200: z.object({ entries: z.array(GitLogEntrySchema) }),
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
      const target = await resolveTarget(db, { workspaceId, projectId, userId: sess.user.id });

      const op = { kind: "git_log" as const, limit: request.query.limit };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "git.log",
          args: op,
          operation: {
            kind: "git_operation",
            subcommand: "log",
            args: [],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
        })
      );

      try {
        return await hub.dispatchRpc<{ entries: Array<z.infer<typeof GitLogEntrySchema>> }>({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "git.log",
          operation: op,
          timeoutMs: 30_000,
        });
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 4. Stage paths
  typed.post(
    `${base}/stage`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Stage modified or untracked files in Git",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: GitStageRequestSchema,
        response: {
          200: z.object({ stagedAll: z.boolean(), pathCount: z.number().int().min(0) }),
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
      const target = await resolveTarget(db, { workspaceId, projectId, userId: sess.user.id });

      for (const p of request.body.paths ?? []) {
        assertPolicyAllows(
          evaluateApiPolicy({
            workspaceId,
            projectId,
            role: target.role,
            executionMode: target.binding.executionMode,
            binding: target.binding,
            toolKey: "fs.write_file",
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

      const op = { kind: "git_stage" as const, paths: request.body.paths, all: request.body.all };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "git.stage",
          args: op,
          operation: {
            kind: "git_operation",
            subcommand: "add",
            args: ["--"],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
        })
      );

      try {
        const res = await hub.dispatchRpc<{ stagedAll: boolean; pathCount: number }>({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "git.stage",
          operation: op,
          timeoutMs: 30_000,
        });
        await withWorkspaceScope(
          db,
          { workspaceId, userId: sess.user.id, minimumRole: "member" },
          async ({ tx }) => {
            await tx.insert(auditEvents).values({
              workspaceId,
              userId: sess.user.id,
              action: "development.git_staged",
              resourceType: "project_git",
              resourceId: projectId,
              metadata: redactSensitiveObject({ stagedAll: res.stagedAll, pathCount: res.pathCount }),
            });
          }
        );
        return res;
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 5. Unstage paths
  typed.post(
    `${base}/unstage`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Unstage files from the Git index",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: GitStageRequestSchema,
        response: {
          200: z.object({ unstagedAll: z.boolean(), pathCount: z.number().int().min(0) }),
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
      const target = await resolveTarget(db, { workspaceId, projectId, userId: sess.user.id });

      const op = { kind: "git_unstage" as const, paths: request.body.paths, all: request.body.all };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "git.unstage",
          args: op,
          operation: {
            kind: "git_operation",
            subcommand: "restore",
            args: ["--staged", "--"],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
        })
      );

      try {
        return await hub.dispatchRpc<{ unstagedAll: boolean; pathCount: number }>({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "git.unstage",
          operation: op,
          timeoutMs: 30_000,
        });
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 6. Create Git commit
  typed.post(
    `${base}/commit`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Create a Git commit from currently staged changes",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: GitCommitRequestSchema,
        response: {
          200: z.object({ sha: z.string(), branch: z.string() }),
          400: ApiErrorSchema,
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
      const target = await resolveTarget(db, { workspaceId, projectId, userId: sess.user.id });

      const op = {
        kind: "git_commit" as const,
        message: request.body.message,
        authorName: sess.user.name,
        authorEmail: sess.user.email,
      };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "git.commit",
          args: op,
          operation: {
            kind: "git_operation",
            subcommand: "commit",
            args: ["-m", "msg"],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
        })
      );

      try {
        const res = await hub.dispatchRpc<{ sha: string; branch: string }>({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "git.commit",
          operation: op,
          timeoutMs: 30_000,
        });
        await withWorkspaceScope(
          db,
          { workspaceId, userId: sess.user.id, minimumRole: "member" },
          async ({ tx }) => {
            await tx.insert(auditEvents).values({
              workspaceId,
              userId: sess.user.id,
              action: "development.git_committed",
              resourceType: "project_git",
              resourceId: projectId,
              metadata: redactSensitiveObject({ sha: res.sha, branch: res.branch }),
            });
          }
        );
        return res;
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 7. Branches & safe branch switch
  typed.get(
    `${base}/branches`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "List local Git branches",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        response: {
          200: z.object({ branches: z.array(GitBranchInfoSchema) }),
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
      const target = await resolveTarget(db, { workspaceId, projectId, userId: sess.user.id });

      const op = { kind: "git_branches" as const };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "git.branches",
          args: op,
          operation: {
            kind: "git_operation",
            subcommand: "branch",
            args: ["--list"],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
        })
      );

      try {
        return await hub.dispatchRpc<{ branches: Array<z.infer<typeof GitBranchInfoSchema>> }>({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "git.branches",
          operation: op,
          timeoutMs: 30_000,
        });
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  typed.post(
    `${base}/switch`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Safely switch or create a Git branch without discarding dirty changes",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: GitSwitchBranchRequestSchema,
        response: {
          200: z.object({ branch: z.string(), headSha: z.string() }),
          400: ApiErrorSchema,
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
      const target = await resolveTarget(db, { workspaceId, projectId, userId: sess.user.id });

      const op = { kind: "git_switch" as const, branch: request.body.branch, create: request.body.create };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "git.switch",
          args: op,
          operation: {
            kind: "git_operation",
            subcommand: "switch",
            args: [request.body.branch],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
        })
      );

      try {
        const res = await hub.dispatchRpc<{ branch: string; headSha: string }>({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "git.switch",
          operation: op,
          timeoutMs: 30_000,
        });
        await withWorkspaceScope(
          db,
          { workspaceId, userId: sess.user.id, minimumRole: "member" },
          async ({ tx }) => {
            await tx.insert(auditEvents).values({
              workspaceId,
              userId: sess.user.id,
              action: "development.git_branch_switched",
              resourceType: "project_git",
              resourceId: projectId,
              metadata: redactSensitiveObject({ branch: res.branch, create: request.body.create }),
            });
          }
        );
        return res;
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  // 8. T2-Gated Discard Working Tree Changes
  typed.post(
    `${base}/discard`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Discard working-tree changes for specific paths (requires T2 human approval)",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: GitDiscardRequestSchema,
        response: {
          200: z.object({ discardedCount: z.number().int().min(0) }),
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
      const target = await resolveTarget(db, { workspaceId, projectId, userId: sess.user.id });

      for (const p of request.body.paths) {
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

      const op = {
        kind: "git_discard" as const,
        paths: request.body.paths,
        includeUntracked: request.body.includeUntracked,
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
        operation: op,
        policyOperation: {
          kind: "git_operation",
          subcommand: "restore",
          args: ["--worktree", "--"],
          rootPath: syntheticProjectRoot(target.binding.executionMode),
        },
        summary: `Discard working tree changes for ${request.body.paths.length} path(s)${
          request.body.includeUntracked ? " (including untracked files)" : ""
        }`,
        targetLabel: request.body.paths.slice(0, 5).join(", "),
        replayPayload: {
          actionKind: "git_discard",
          paths: request.body.paths,
          includeUntracked: request.body.includeUntracked,
        },
        approvalId: request.body.approvalId,
      });

      if (gate.kind === "approval_required") {
        return reply.code(202).send({ approvalRequired: true, approval: gate.approval });
      }
      return gate.result;
    }
  );

  // 9. Git Checkpoints (list, create, compare, restore w/ safety checkpoint)
  typed.get(
    `${base}/checkpoints`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "List non-destructive Git checkpoints for the active project and user",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        response: {
          200: z.object({ items: z.array(GitCheckpointSummarySchema) }),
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
        async ({ tx }) =>
          tx
            .select()
            .from(gitCheckpoints)
            .where(
              and(
                eq(gitCheckpoints.workspaceId, workspaceId),
                eq(gitCheckpoints.projectId, projectId),
                eq(gitCheckpoints.userId, sess.user.id)
              )
            )
            .orderBy(desc(gitCheckpoints.createdAt))
            .limit(50)
      );

      return { items: rows.map(toCheckpointDto) };
    }
  );

  typed.post(
    `${base}/checkpoints`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Create a non-destructive Git checkpoint capturing HEAD, staged, unstaged & untracked files",
        params: z.object({ workspaceId: z.string().uuid(), projectId: z.string().uuid() }),
        body: CreateGitCheckpointRequestSchema,
        response: {
          200: z.object({ checkpoint: GitCheckpointSummarySchema }),
          400: ApiErrorSchema,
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
      const target = await resolveTarget(db, { workspaceId, projectId, userId: sess.user.id });

      const checkpointId = randomUUID();
      const op = {
        kind: "git_checkpoint_create" as const,
        checkpointId,
        label: request.body.label,
        authorName: sess.user.name,
        authorEmail: sess.user.email,
      };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "git.checkpoint.create",
          args: op,
          operation: {
            kind: "git_operation",
            subcommand: "stash",
            args: ["create"],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
        })
      );

      let created: {
        gitRef: string;
        commitSha: string;
        baseHeadSha: string;
        branchName: string;
        hasStagedChanges: boolean;
        hasUnstagedChanges: boolean;
        untrackedFileCount: number;
      };
      try {
        created = await hub.dispatchRpc({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "git.checkpoint.create",
          operation: op,
          timeoutMs: 45_000,
        });
      } catch (err) {
        return mapCompanionError(err);
      }

      const row = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          const [inserted] = await tx
            .insert(gitCheckpoints)
            .values({
              id: checkpointId,
              workspaceId,
              projectId,
              userId: sess.user.id,
              deviceId: target.deviceId,
              label: request.body.label,
              note: request.body.note ?? null,
              gitRef: created.gitRef,
              commitSha: created.commitSha,
              baseHeadSha: created.baseHeadSha,
              branchName: created.branchName,
              checkpointKind: "manual",
              hasStagedChanges: created.hasStagedChanges,
              hasUnstagedChanges: created.hasUnstagedChanges,
              untrackedFileCount: created.untrackedFileCount,
              status: "active",
            })
            .returning();

          await tx.insert(auditEvents).values({
            workspaceId,
            userId: sess.user.id,
            action: "development.git_checkpoint_created",
            resourceType: "git_checkpoint",
            resourceId: checkpointId,
            metadata: redactSensitiveObject({
              projectId,
              deviceId: target.deviceId,
              label: request.body.label,
              commitSha: created.commitSha,
              untrackedFileCount: created.untrackedFileCount,
            }),
          });
          return inserted!;
        }
      );

      return { checkpoint: toCheckpointDto(row) };
    }
  );

  typed.get(
    `${base}/checkpoints/:checkpointId/compare`,
    {
      schema: {
        tags: [DEV_TAG],
        summary: "Compare a Git checkpoint against current working tree before restoration",
        params: z.object({
          workspaceId: z.string().uuid(),
          projectId: z.string().uuid(),
          checkpointId: z.string().uuid(),
        }),
        response: {
          200: GitCheckpointCompareResponseSchema,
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
      const { workspaceId, projectId, checkpointId } = request.params;

      const ckptRow = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          const [row] = await tx
            .select()
            .from(gitCheckpoints)
            .where(
              and(
                eq(gitCheckpoints.id, checkpointId),
                eq(gitCheckpoints.workspaceId, workspaceId),
                eq(gitCheckpoints.projectId, projectId),
                eq(gitCheckpoints.userId, sess.user.id)
              )
            )
            .limit(1);
          if (!row) {
            throw new HttpError(404, "CHECKPOINT_NOT_FOUND", "Git checkpoint not found.");
          }
          return row;
        }
      );

      const target = await resolveTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
        deviceId: ckptRow.deviceId,
      });

      const op = {
        kind: "git_checkpoint_compare" as const,
        gitRef: ckptRow.gitRef,
        commitSha: ckptRow.commitSha,
        baseHeadSha: ckptRow.baseHeadSha,
      };
      assertPolicyAllows(
        evaluateApiPolicy({
          workspaceId,
          projectId,
          role: target.role,
          executionMode: target.binding.executionMode,
          binding: target.binding,
          toolKey: "git.checkpoint.compare",
          args: op,
          operation: {
            kind: "git_operation",
            subcommand: "diff",
            args: [],
            rootPath: syntheticProjectRoot(target.binding.executionMode),
          },
        })
      );

      try {
        const cmp = await hub.dispatchRpc<{
          files: Array<{ relativePath: string; changeKind: "added" | "modified" | "deleted" }>;
          newlyCreatedFiles: string[];
          conflictingFiles: string[];
          baseHeadChanged: boolean;
          currentHeadSha: string | null;
          truncated: boolean;
        }>({
          deviceId: target.deviceId,
          workspaceId,
          projectId,
          actorUserId: sess.user.id,
          actorRole: target.role,
          executionMode: target.binding.executionMode,
          toolKey: "git.checkpoint.compare",
          operation: op,
          timeoutMs: 30_000,
        });
        return {
          checkpoint: toCheckpointDto(ckptRow),
          ...cmp,
        };
      } catch (err) {
        return mapCompanionError(err);
      }
    }
  );

  typed.post(
    `${base}/checkpoints/:checkpointId/restore`,
    {
      schema: {
        tags: [DEV_TAG],
        summary:
          "Restore a Git checkpoint (requires T2 approval and creates an automatic pre-restore safety checkpoint)",
        params: z.object({
          workspaceId: z.string().uuid(),
          projectId: z.string().uuid(),
          checkpointId: z.string().uuid(),
        }),
        body: RestoreGitCheckpointRequestSchema,
        response: {
          200: z.object({
            restored: z.boolean(),
            restoredHeadSha: z.string(),
            safetyCheckpoint: GitCheckpointSummarySchema.nullable(),
            removedNewlyCreatedCount: z.number().int().min(0),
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
      const { workspaceId, projectId, checkpointId } = request.params;

      const ckptRow = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          const [row] = await tx
            .select()
            .from(gitCheckpoints)
            .where(
              and(
                eq(gitCheckpoints.id, checkpointId),
                eq(gitCheckpoints.workspaceId, workspaceId),
                eq(gitCheckpoints.projectId, projectId),
                eq(gitCheckpoints.userId, sess.user.id)
              )
            )
            .limit(1);
          if (!row) {
            throw new HttpError(404, "CHECKPOINT_NOT_FOUND", "Git checkpoint not found.");
          }
          return row;
        }
      );

      const target = await resolveTarget(db, {
        workspaceId,
        projectId,
        userId: sess.user.id,
        deviceId: ckptRow.deviceId,
      });

      // Deterministic safetyCheckpointId matches approvalId across pending creation & execution
      const effectiveApprovalId = request.body.approvalId ?? randomUUID();
      const safetyLabel = `Pre-restore safety (${ckptRow.label.slice(0, 80)})`;
      const op = {
        kind: "git_checkpoint_restore" as const,
        checkpointId: ckptRow.id,
        gitRef: ckptRow.gitRef,
        commitSha: ckptRow.commitSha,
        baseHeadSha: ckptRow.baseHeadSha,
        branchName: ckptRow.branchName,
        createSafetyCheckpoint: true as const,
        safetyCheckpointId: effectiveApprovalId,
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
        summary: `Restore checkpoint '${ckptRow.label}' (${ckptRow.commitSha.slice(0, 8)}) on branch '${ckptRow.branchName}'`,
        targetLabel: `${ckptRow.label} (${ckptRow.commitSha.slice(0, 8)})`,
        replayPayload: {
          actionKind: "git_checkpoint_restore",
          checkpointId: ckptRow.id,
        },
        approvalId: request.body.approvalId,
        prebuiltApprovalId: effectiveApprovalId,
        timeoutMs: 60_000,
      });

      if (gate.kind === "approval_required") {
        return reply.code(202).send({ approvalRequired: true, approval: gate.approval });
      }

      const restoredResult = gate.result;
      const safetyRow = await withWorkspaceScope(
        db,
        { workspaceId, userId: sess.user.id, minimumRole: "member" },
        async ({ tx }) => {
          await tx
            .update(gitCheckpoints)
            .set({ status: "restored", restoredAt: new Date() })
            .where(eq(gitCheckpoints.id, ckptRow.id));

          let createdSafetyRow: typeof gitCheckpoints.$inferSelect | null = null;
          if (restoredResult.safetyCheckpoint) {
            const [insertedSafety] = await tx
              .insert(gitCheckpoints)
              .values({
                id: effectiveApprovalId,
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
              })
              .returning();
            createdSafetyRow = insertedSafety ?? null;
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
              safetyCheckpointId: createdSafetyRow?.id ?? null,
              removedNewlyCreatedCount: restoredResult.removedNewlyCreatedCount,
            }),
          });

          return createdSafetyRow;
        }
      );

      return {
        restored: true,
        restoredHeadSha: restoredResult.restoredHeadSha,
        safetyCheckpoint: safetyRow ? toCheckpointDto(safetyRow) : null,
        removedNewlyCreatedCount: restoredResult.removedNewlyCreatedCount,
      };
    }
  );
}
