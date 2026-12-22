import { createHash } from "node:crypto";
import type {
  AgentApprovalMode,
  AgentToolPermissionDto,
  CompanionExecutionMode,
  CompanionLocalGrantDto,
  ExecutionRiskTier,
  PolicyDecisionOutcome,
  PolicyEvaluationDecision,
  PolicyLayerVerdict,
  WorkspaceRole,
} from "@nexus/shared-types";
import { inspectShellCommandGuards, validateStructuredCommand, type StructuredCommandPolicyInput } from "./commands.js";
import {
  checkImmutableSensitivePath,
  evaluateSymlinkContainmentContract,
  isGitInternalMetadataPath,
  matchesAllowedPathGlobs,
  platformForExecutionMode,
  resolveCanonicalTargetRelativePath,
} from "./paths.js";

export type PolicyOperationKind =
  | {
      kind: "filesystem";
      operation:
        | "list_dir"
        | "read_file"
        | "search"
        | "write_file"
        | "apply_patch"
        | "create_dir"
        | "rename_path"
        | "delete_file";
      candidateRelativePath: string;
      rootPath: string;
      resolvedHostRealRoot?: string | null;
      resolvedHostRealTarget?: string | null;
      destinationRelativePath?: string;
      resolvedHostRealDestination?: string | null;
      allowRootItself?: boolean;
    }
  | {
      kind: "structured_command";
      command: StructuredCommandPolicyInput;
      rootPath: string;
      resolvedHostRealRoot?: string | null;
      resolvedHostRealCwd?: string | null;
    }
  | {
      kind: "git_operation";
      subcommand: string;
      args: readonly string[];
      rootPath: string;
    }
  | {
      kind: "shell_command";
      rawCommand: string;
    }
  | {
      kind: "terminal_pty";
      sessionId: string;
    }
  | {
      kind: "external_side_effect";
      description: string;
    };

export interface VerifiedApprovalContext {
  id: string;
  toolKey: string;
  riskTier: ExecutionRiskTier;
  argsSha256: string;
  status: "pending" | "approved" | "executing" | "consumed" | "denied" | "expired";
  expiresAt: string;
}

export interface AgentProfilePolicyContext {
  approvalMode: AgentApprovalMode;
  toolPermissions: readonly AgentToolPermissionDto[];
}

export interface PolicyEvaluationRequest {
  workspaceId: string;
  projectId: string;
  actorType: "human_user" | "agent";
  actorRole: WorkspaceRole | null | undefined;
  toolKey: string;
  argsSha256: string;
  executionMode: CompanionExecutionMode;
  companionGrant: CompanionLocalGrantDto | null | undefined;
  hostVerificationRequired: boolean;
  operation: PolicyOperationKind;
  agentProfile?: AgentProfilePolicyContext | null;
  approval?: VerifiedApprovalContext | null;
  now?: Date;
}

const TIER_RANK: Record<ExecutionRiskTier, number> = {
  T0: 0,
  T1: 1,
  T2: 2,
  T3: 3,
};

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableCanonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableCanonicalJson(v)}`).join(",")}}`;
}

export function computeCanonicalArgsSha256(toolKey: string, args: unknown): string {
  return createHash("sha256")
    .update(stableCanonicalJson({ toolKey, args }))
    .digest("hex");
}

export function computeApprovalPayloadSha256(actionKind: string, payload: unknown): string {
  return createHash("sha256")
    .update(stableCanonicalJson({ actionKind, payload }))
    .digest("hex");
}

function classifyBaselineTier(op: PolicyOperationKind): {
  tier: ExecutionRiskTier;
  pathToCheck: string | null;
} {
  switch (op.kind) {
    case "filesystem": {
      if (op.operation === "list_dir" || op.operation === "read_file" || op.operation === "search") {
        return { tier: "T0", pathToCheck: op.candidateRelativePath };
      }
      if (
        op.operation === "write_file" ||
        op.operation === "apply_patch" ||
        op.operation === "create_dir" ||
        op.operation === "rename_path"
      ) {
        return { tier: "T1", pathToCheck: op.candidateRelativePath };
      }
      return { tier: "T2", pathToCheck: op.candidateRelativePath };
    }
    case "structured_command": {
      const cmdCheck = validateStructuredCommand(op.command);
      return {
        tier: cmdCheck.classifiedTier,
        pathToCheck: op.command.workingDirRelative,
      };
    }
    case "git_operation": {
      const cmdCheck = validateStructuredCommand({
        executionMode: "windows_native",
        executable: "git",
        args: [op.subcommand, ...op.args],
        workingDirRelative: ".",
        constraints: { shell: false },
      });
      return { tier: cmdCheck.classifiedTier, pathToCheck: null };
    }
    case "shell_command":
      return { tier: "T2", pathToCheck: null };
    case "terminal_pty":
      // Human interactive terminal is permitted only for interactive users, never autonomous agents.
      return { tier: "T1", pathToCheck: null };
    case "external_side_effect":
      return { tier: "T3", pathToCheck: null };
  }
}

function checkImmutableLayer(
  request: PolicyEvaluationRequest
): { verdict: PolicyLayerVerdict; canonicalPath: string | null } {
  const op = request.operation;
  if (op.kind === "filesystem") {
    const containment = evaluateSymlinkContainmentContract({
      executionMode: request.executionMode,
      rootPath: op.rootPath,
      candidateRelativePath: op.candidateRelativePath,
      resolvedHostRealRoot: op.resolvedHostRealRoot,
      resolvedHostRealTarget: op.resolvedHostRealTarget,
      allowRootItself: op.allowRootItself ?? op.operation === "list_dir",
      hostVerificationRequired: request.hostVerificationRequired,
    });
    if (!containment.allowed || !containment.canonicalRelativePath) {
      return {
        verdict: {
          layer: "immutable_denylist",
          outcome: "deny",
          code: containment.code,
          reason: containment.reason,
        },
        canonicalPath: containment.canonicalRelativePath,
      };
    }

    const isMutatingFsOp = op.operation !== "read_file" && op.operation !== "list_dir";
    const sensitive = checkImmutableSensitivePath(containment.canonicalRelativePath);
    if (sensitive.blocked) {
      return {
        verdict: {
          layer: "immutable_denylist",
          outcome: "deny",
          code: sensitive.code,
          reason: sensitive.reason,
        },
        canonicalPath: containment.canonicalRelativePath,
      };
    }
    if (isMutatingFsOp && isGitInternalMetadataPath(containment.canonicalRelativePath)) {
      return {
        verdict: {
          layer: "immutable_denylist",
          outcome: "deny",
          code: "IMMUTABLE_GIT_METADATA_BLOCKED",
          reason: "Direct modification of internal .git metadata is immutably prohibited.",
        },
        canonicalPath: containment.canonicalRelativePath,
      };
    }

    if (op.resolvedHostRealRoot && op.resolvedHostRealTarget) {
      const resolvedRel = resolveCanonicalTargetRelativePath(
        op.resolvedHostRealRoot,
        op.resolvedHostRealTarget,
        platformForExecutionMode(request.executionMode)
      );
      if (!resolvedRel) {
        return {
          verdict: {
            layer: "immutable_denylist",
            outcome: "deny",
            code: "SYMLINK_OR_JUNCTION_ESCAPE_BLOCKED",
            reason: "Canonical realpath target resolves outside the authorized project root boundary.",
          },
          canonicalPath: null,
        };
      }
      const realSensitive = checkImmutableSensitivePath(resolvedRel);
      if (realSensitive.blocked) {
        return {
          verdict: {
            layer: "immutable_denylist",
            outcome: "deny",
            code: realSensitive.code,
            reason: realSensitive.reason,
          },
          canonicalPath: resolvedRel,
        };
      }
      if (isMutatingFsOp && isGitInternalMetadataPath(resolvedRel)) {
        return {
          verdict: {
            layer: "immutable_denylist",
            outcome: "deny",
            code: "IMMUTABLE_GIT_METADATA_BLOCKED",
            reason: "Canonical target resolves inside internal .git metadata, which is immutably prohibited.",
          },
          canonicalPath: resolvedRel,
        };
      }
    }

    if (op.destinationRelativePath) {
      const destContainment = evaluateSymlinkContainmentContract({
        executionMode: request.executionMode,
        rootPath: op.rootPath,
        candidateRelativePath: op.destinationRelativePath,
        resolvedHostRealRoot: op.resolvedHostRealRoot,
        resolvedHostRealTarget: op.resolvedHostRealDestination,
        allowRootItself: false,
        hostVerificationRequired: request.hostVerificationRequired,
      });
      if (!destContainment.allowed || !destContainment.canonicalRelativePath) {
        return {
          verdict: {
            layer: "immutable_denylist",
            outcome: "deny",
            code: destContainment.code,
            reason: destContainment.reason,
          },
          canonicalPath: destContainment.canonicalRelativePath,
        };
      }
      const destSensitive = checkImmutableSensitivePath(destContainment.canonicalRelativePath);
      if (destSensitive.blocked) {
        return {
          verdict: {
            layer: "immutable_denylist",
            outcome: "deny",
            code: destSensitive.code,
            reason: destSensitive.reason,
          },
          canonicalPath: destContainment.canonicalRelativePath,
        };
      }
      if (isMutatingFsOp && isGitInternalMetadataPath(destContainment.canonicalRelativePath)) {
        return {
          verdict: {
            layer: "immutable_denylist",
            outcome: "deny",
            code: "IMMUTABLE_GIT_METADATA_BLOCKED",
            reason: "Direct modification of internal .git metadata is immutably prohibited.",
          },
          canonicalPath: destContainment.canonicalRelativePath,
        };
      }
      if (op.resolvedHostRealRoot && op.resolvedHostRealDestination) {
        const destResolvedRel = resolveCanonicalTargetRelativePath(
          op.resolvedHostRealRoot,
          op.resolvedHostRealDestination,
          platformForExecutionMode(request.executionMode)
        );
        if (!destResolvedRel) {
          return {
            verdict: {
              layer: "immutable_denylist",
              outcome: "deny",
              code: "SYMLINK_OR_JUNCTION_ESCAPE_BLOCKED",
              reason: "Canonical destination target resolves outside the authorized project root boundary.",
            },
            canonicalPath: null,
          };
        }
        const destRealSensitive = checkImmutableSensitivePath(destResolvedRel);
        if (destRealSensitive.blocked) {
          return {
            verdict: {
              layer: "immutable_denylist",
              outcome: "deny",
              code: destRealSensitive.code,
              reason: destRealSensitive.reason,
            },
            canonicalPath: destResolvedRel,
          };
        }
        if (isMutatingFsOp && isGitInternalMetadataPath(destResolvedRel)) {
          return {
            verdict: {
              layer: "immutable_denylist",
              outcome: "deny",
              code: "IMMUTABLE_GIT_METADATA_BLOCKED",
              reason: "Canonical destination target resolves inside internal .git metadata.",
            },
            canonicalPath: destResolvedRel,
          };
        }
      }
    }

    return {
      verdict: {
        layer: "immutable_denylist",
        outcome: "allow",
        code: "OK",
        reason: "Filesystem path passes containment and immutable secret checks.",
      },
      canonicalPath: containment.canonicalRelativePath,
    };
  }

  if (op.kind === "structured_command") {
    const cwdContainment = evaluateSymlinkContainmentContract({
      executionMode: request.executionMode,
      rootPath: op.rootPath,
      candidateRelativePath: op.command.workingDirRelative,
      resolvedHostRealRoot: op.resolvedHostRealRoot,
      resolvedHostRealTarget: op.resolvedHostRealCwd,
      allowRootItself: true,
      hostVerificationRequired: request.hostVerificationRequired,
    });
    if (!cwdContainment.allowed) {
      return {
        verdict: {
          layer: "immutable_denylist",
          outcome: "deny",
          code: cwdContainment.code,
          reason: cwdContainment.reason,
        },
        canonicalPath: cwdContainment.canonicalRelativePath,
      };
    }

    if (op.resolvedHostRealRoot && op.resolvedHostRealCwd) {
      const resolvedCwdRel = resolveCanonicalTargetRelativePath(
        op.resolvedHostRealRoot,
        op.resolvedHostRealCwd,
        platformForExecutionMode(request.executionMode)
      );
      if (!resolvedCwdRel) {
        return {
          verdict: {
            layer: "immutable_denylist",
            outcome: "deny",
            code: "SYMLINK_OR_JUNCTION_ESCAPE_BLOCKED",
            reason: "Canonical working directory resolves outside the authorized project root boundary.",
          },
          canonicalPath: null,
        };
      }
      const sensitiveCwd = checkImmutableSensitivePath(resolvedCwdRel);
      if (sensitiveCwd.blocked) {
        return {
          verdict: {
            layer: "immutable_denylist",
            outcome: "deny",
            code: sensitiveCwd.code,
            reason: sensitiveCwd.reason,
          },
          canonicalPath: resolvedCwdRel,
        };
      }
    }

    const cmdCheck = validateStructuredCommand(op.command);
    if (!cmdCheck.allowed) {
      return {
        verdict: {
          layer: "immutable_denylist",
          outcome: "deny",
          code: cmdCheck.code,
          reason: cmdCheck.reason,
        },
        canonicalPath: cwdContainment.canonicalRelativePath,
      };
    }

    return {
      verdict: {
        layer: "immutable_denylist",
        outcome: "allow",
        code: "OK",
        reason: "Structured command passes immutable execution restrictions.",
      },
      canonicalPath: cwdContainment.canonicalRelativePath,
    };
  }

  if (op.kind === "git_operation") {
    const cmdCheck = validateStructuredCommand({
      executionMode: request.executionMode,
      executable: "git",
      args: [op.subcommand, ...op.args],
      workingDirRelative: ".",
      constraints: { shell: false },
    });
    if (!cmdCheck.allowed && cmdCheck.immutableViolation) {
      return {
        verdict: {
          layer: "immutable_denylist",
          outcome: "deny",
          code: cmdCheck.code,
          reason: cmdCheck.reason,
        },
        canonicalPath: null,
      };
    }
    return {
      verdict: {
        layer: "immutable_denylist",
        outcome: "allow",
        code: "OK",
        reason: "Git operation cleared immutable flags check.",
      },
      canonicalPath: null,
    };
  }

  if (op.kind === "shell_command") {
    const shellCheck = inspectShellCommandGuards(op.rawCommand, request.executionMode);
    if (shellCheck.blocked) {
      return {
        verdict: {
          layer: "immutable_denylist",
          outcome: "deny",
          code: shellCheck.code,
          reason: shellCheck.reason,
        },
        canonicalPath: null,
      };
    }
  }

  if (op.kind === "terminal_pty" && request.actorType === "agent") {
    return {
      verdict: {
        layer: "immutable_denylist",
        outcome: "deny",
        code: "IMMUTABLE_AGENT_PTY_FORBIDDEN",
        reason: "Autonomous agents cannot write to or control interactive human terminal PTYs.",
      },
      canonicalPath: null,
    };
  }

  return {
    verdict: {
      layer: "immutable_denylist",
      outcome: "allow",
      code: "OK",
      reason: "Operation cleared immutable restrictions.",
    },
    canonicalPath: null,
  };
}

function checkCompanionGrantLayer(request: PolicyEvaluationRequest): PolicyLayerVerdict {
  const grant = request.companionGrant;
  if (!grant) {
    return {
      layer: "companion_grant",
      outcome: "deny",
      code: "COMPANION_GRANT_REQUIRED",
      reason: "Local Companion execution requires an explicit active project grant.",
    };
  }
  if (!grant.isActive || !grant.grantedLocally) {
    return {
      layer: "companion_grant",
      outcome: "deny",
      code: "COMPANION_GRANT_INACTIVE",
      reason: "Local OS-confirmed Companion project grant is revoked or unconfirmed.",
    };
  }
  if (
    grant.workspaceId !== request.workspaceId ||
    grant.projectId !== request.projectId ||
    grant.executionMode !== request.executionMode
  ) {
    return {
      layer: "companion_grant",
      outcome: "deny",
      code: "COMPANION_GRANT_SCOPE_MISMATCH",
      reason: "Companion grant does not match target workspace, project, or execution mode.",
    };
  }
  return {
    layer: "companion_grant",
    outcome: "allow",
    code: "OK",
    reason: "Active OS-confirmed project grant matches request scope.",
  };
}

function checkRoleLayer(
  request: PolicyEvaluationRequest,
  effectiveTier: ExecutionRiskTier
): PolicyLayerVerdict {
  const role = request.actorRole;
  if (!role || !["owner", "admin", "member", "viewer"].includes(role)) {
    return {
      layer: "role",
      outcome: "deny",
      code: "MISSING_OR_INVALID_ROLE",
      reason: "Workspace role context is missing or invalid; failing closed.",
    };
  }
  if (role === "viewer") {
    return {
      layer: "role",
      outcome: "deny",
      code: "VIEWER_EXECUTION_FORBIDDEN",
      reason: `Workspace role 'viewer' is read-only and denied workstation/execution tier ${effectiveTier}.`,
    };
  }
  return {
    layer: "role",
    outcome: "allow",
    code: "OK",
    reason: `Workspace role '${role}' permitted subject to policy and grant checks.`,
  };
}

function checkProfileLayer(
  request: PolicyEvaluationRequest,
  effectiveTier: ExecutionRiskTier,
  canonicalPath: string | null
): PolicyLayerVerdict {
  if (request.actorType === "human_user") {
    return {
      layer: "profile",
      outcome: "allow",
      code: "OK",
      reason: "Interactive user session bypasses autonomous agent profile tool narrowing.",
    };
  }

  const profile = request.agentProfile;
  if (!profile) {
    return {
      layer: "profile",
      outcome: "deny",
      code: "AGENT_PROFILE_REQUIRED",
      reason: "Agent execution requires an explicit agent profile tool permission set.",
    };
  }

  const binding = profile.toolPermissions.find((p) => p.toolKey === request.toolKey);
  if (!binding) {
    return {
      layer: "profile",
      outcome: "deny",
      code: "TOOL_NOT_BOUND_TO_PROFILE",
      reason: `Tool '${request.toolKey}' is not bound to this agent profile.`,
    };
  }

  if (TIER_RANK[effectiveTier] > TIER_RANK[binding.maxTier]) {
    return {
      layer: "profile",
      outcome: "deny",
      code: "PROFILE_TIER_EXCEEDED",
      reason: `Operation tier ${effectiveTier} exceeds agent profile binding maxTier (${binding.maxTier}).`,
    };
  }

  if (canonicalPath && canonicalPath !== ".") {
    const platform = platformForExecutionMode(request.executionMode);
    if (!matchesAllowedPathGlobs(canonicalPath, binding.allowedPathGlobs, platform)) {
      return {
        layer: "profile",
        outcome: "deny",
        code: "PROFILE_PATH_GLOB_DENIED",
        reason: `Path '${canonicalPath}' is outside agent profile allowedPathGlobs.`,
      };
    }
  }

  return {
    layer: "profile",
    outcome: "allow",
    code: "OK",
    reason: `Agent profile permits '${request.toolKey}' up to ${binding.maxTier}.`,
  };
}

function checkPolicyTierAndApprovalLayer(
  request: PolicyEvaluationRequest,
  effectiveTier: ExecutionRiskTier
): PolicyLayerVerdict {
  const approval = request.approval;
  const now = request.now ?? new Date();

  if (approval) {
    if (approval.status === "denied") {
      return {
        layer: "policy",
        outcome: "deny",
        code: "HUMAN_APPROVAL_DENIED",
        reason: "Human approver explicitly denied this execution request.",
      };
    }
    if (approval.status === "expired" || Date.parse(approval.expiresAt) <= now.getTime()) {
      return {
        layer: "policy",
        outcome: "deny",
        code: "HUMAN_APPROVAL_EXPIRED",
        reason: "Approval grant has expired.",
      };
    }
    if (approval.toolKey !== request.toolKey || approval.argsSha256 !== request.argsSha256) {
      return {
        layer: "policy",
        outcome: "deny",
        code: "HUMAN_APPROVAL_ARGS_MISMATCH",
        reason: "Approval token does not match requested toolKey or canonical argument hash.",
      };
    }
    if (TIER_RANK[approval.riskTier] < TIER_RANK[effectiveTier]) {
      return {
        layer: "policy",
        outcome: "deny",
        code: "HUMAN_APPROVAL_TIER_MISMATCH",
        reason: `Approval tier ${approval.riskTier} is insufficient for ${effectiveTier}.`,
      };
    }
    if (approval.status === "consumed") {
      return {
        layer: "policy",
        outcome: "deny",
        code: "HUMAN_APPROVAL_ALREADY_CONSUMED",
        reason: "Approval has already been consumed and cannot be replayed.",
      };
    }
    if (approval.status === "approved" || approval.status === "executing") {
      return {
        layer: "policy",
        outcome: "allow",
        code: "APPROVED_BY_HUMAN",
        reason: `Explicit human ${effectiveTier} approval verified.`,
      };
    }
  }

  if (effectiveTier === "T0") {
    return {
      layer: "policy",
      outcome: "allow",
      code: "T0_READ_AUTO_ALLOWED",
      reason: "T0 read-only operation auto-allowed under intersection.",
    };
  }

  if (effectiveTier === "T1") {
    if (request.actorType === "agent" && request.agentProfile?.approvalMode === "strict") {
      return {
        layer: "policy",
        outcome: "require_approval",
        code: "T1_STRICT_PROFILE_APPROVAL_REQUIRED",
        reason: "Agent profile is set to strict mode and requires human approval before T1 write.",
      };
    }
    return {
      layer: "policy",
      outcome: "allow",
      code: "T1_REVERSIBLE_ALLOWED",
      reason: "T1 reversible workspace operation allowed (requires pre-step Git checkpoint for agent runs).",
    };
  }

  return {
    layer: "policy",
    outcome: "require_approval",
    code: effectiveTier === "T3" ? "T3_MANDATORY_APPROVAL_REQUIRED" : "T2_APPROVAL_REQUIRED",
    reason: `Operation tier ${effectiveTier} requires explicit signed human approval.`,
  };
}

/**
 * Evaluates `Profile ∩ Policy ∩ Role ∩ CompanionGrant ∩ ImmutableDenylist`.
 * Restrictive decisions always win; no human approval may override immutable restrictions.
 */
export function evaluateExecutionPolicy(
  request: PolicyEvaluationRequest
): PolicyEvaluationDecision {
  const baseline = classifyBaselineTier(request.operation);
  const { verdict: immutableVerdict, canonicalPath } = checkImmutableLayer(request);
  const grantVerdict = checkCompanionGrantLayer(request);
  const roleVerdict = checkRoleLayer(request, baseline.tier);
  const profileVerdict = checkProfileLayer(request, baseline.tier, canonicalPath);
  const policyVerdict = checkPolicyTierAndApprovalLayer(request, baseline.tier);

  const layerVerdicts: PolicyLayerVerdict[] = [
    immutableVerdict,
    grantVerdict,
    roleVerdict,
    profileVerdict,
    policyVerdict,
  ];

  // Strict intersection priority: deny > require_approval > allow
  const firstDeny = layerVerdicts.find((v) => v.outcome === "deny");
  const firstApproval = layerVerdicts.find((v) => v.outcome === "require_approval");
  const immutableViolation = immutableVerdict.outcome === "deny";

  let outcome: PolicyDecisionOutcome = "allow";
  let blockingVerdict: PolicyLayerVerdict = policyVerdict;

  if (firstDeny) {
    outcome = "deny";
    blockingVerdict = firstDeny;
  } else if (firstApproval) {
    outcome = "require_approval";
    blockingVerdict = firstApproval;
  }

  const blockedByLayer = outcome === "allow" ? null : blockingVerdict.layer;

  return {
    outcome,
    effectiveTier: baseline.tier,
    blockedByLayer,
    code: blockingVerdict.code,
    reason: blockingVerdict.reason,
    immutableRestrictionViolated: immutableViolation,
    requiresHumanApproval: outcome === "require_approval",
    auditSummary: `tool=${request.toolKey} tier=${baseline.tier} outcome=${outcome} layer=${blockingVerdict.layer} code=${blockingVerdict.code}`,
    layerVerdicts,
  };
}
