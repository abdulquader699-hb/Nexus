import { z } from "zod";

/**
 * NEXUS Execution Trust & Risk Tiers (T0-T3).
 * T0: Read-only inspection; T1: Reversible local workspace mutation;
 * T2: Privileged local mutation / non-allowlisted exec; T3: External / irreversible side effect.
 */
export const ExecutionRiskTierSchema = z.enum(["T0", "T1", "T2", "T3"]);
export type ExecutionRiskTier = z.infer<typeof ExecutionRiskTierSchema>;

export const PolicyDecisionOutcomeSchema = z.enum(["allow", "require_approval", "deny"]);
export type PolicyDecisionOutcome = z.infer<typeof PolicyDecisionOutcomeSchema>;

export const PolicyLayerNameSchema = z.enum([
  "immutable_denylist",
  "companion_grant",
  "role",
  "profile",
  "policy",
]);
export type PolicyLayerName = z.infer<typeof PolicyLayerNameSchema>;

export const PolicyLayerVerdictSchema = z.object({
  layer: PolicyLayerNameSchema,
  outcome: PolicyDecisionOutcomeSchema,
  code: z.string(),
  reason: z.string(),
});
export type PolicyLayerVerdict = z.infer<typeof PolicyLayerVerdictSchema>;

export const PolicyEvaluationDecisionSchema = z.object({
  outcome: PolicyDecisionOutcomeSchema,
  effectiveTier: ExecutionRiskTierSchema,
  blockedByLayer: PolicyLayerNameSchema.nullable(),
  code: z.string(),
  reason: z.string(),
  immutableRestrictionViolated: z.boolean(),
  requiresHumanApproval: z.boolean(),
  auditSummary: z.string(),
  layerVerdicts: z.array(PolicyLayerVerdictSchema),
});
export type PolicyEvaluationDecision = z.infer<typeof PolicyEvaluationDecisionSchema>;

/**
 * Approved D-026 workstation runtime environments.
 */
export const CompanionExecutionModeSchema = z.enum(["windows_native", "wsl2_ubuntu_2404"]);
export type CompanionExecutionMode = z.infer<typeof CompanionExecutionModeSchema>;

export const ShellTypeSchema = z.enum(["powershell", "wsl2_bash"]);
export type ShellType = z.infer<typeof ShellTypeSchema>;

export const CompanionDeviceStatusSchema = z.enum(["active", "revoked"]);
export type CompanionDeviceStatus = z.infer<typeof CompanionDeviceStatusSchema>;

export const CompanionPairingStatusSchema = z.enum([
  "pending",
  "awaiting_confirm",
  "confirmed",
  "expired",
]);
export type CompanionPairingStatus = z.infer<typeof CompanionPairingStatusSchema>;

export const CreateCompanionPairingSchema = z.object({
  workspaceId: z.string().uuid(),
  deviceNameHint: z.string().trim().min(1).max(80).optional(),
});

export const ExchangeCompanionPairingSchema = z.object({
  pairingCode: z.string().trim().min(12).max(256),
  publicKeyPem: z.string().trim().min(32).max(4096),
  deviceName: z.string().trim().min(1).max(80),
  osPlatform: z.enum(["win32", "linux", "darwin"]),
  companionVersion: z.string().trim().min(1).max(32),
});

export const ConfirmCompanionPairingSchema = z.object({
  sasCode: z.string().trim().min(4).max(16),
});

export const CompanionDeviceSummarySchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  userId: z.string(),
  deviceName: z.string(),
  osPlatform: z.enum(["win32", "linux", "darwin"]),
  keyFingerprint: z.string(),
  status: CompanionDeviceStatusSchema,
  isConnected: z.boolean().optional(),
  lastSeenAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type CompanionDeviceSummaryDto = z.infer<typeof CompanionDeviceSummarySchema>;

export const CompanionPairingSummarySchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  userId: z.string(),
  sasCode: z.string(),
  deviceName: z.string().nullable(),
  osPlatform: z.enum(["win32", "linux", "darwin"]).nullable(),
  keyFingerprint: z.string().nullable(),
  status: z.enum(["pending", "awaiting_confirm", "confirmed", "expired", "revoked"]),
  expiresAt: z.string(),
  confirmedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type CompanionPairingSummaryDto = z.infer<typeof CompanionPairingSummarySchema>;

export const ProjectLocalBindingSummarySchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid(),
  userId: z.string(),
  deviceId: z.string().uuid(),
  executionMode: CompanionExecutionModeSchema,
  wslDistro: z.string().nullable(),
  rootPathHash: z.string().length(64),
  displayRootLabel: z.string().max(120),
  isActive: z.boolean(),
  lastVerifiedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectLocalBindingSummaryDto = z.infer<typeof ProjectLocalBindingSummarySchema>;

export const UpsertProjectLocalBindingSchema = z.object({
  deviceId: z.string().uuid(),
  executionMode: CompanionExecutionModeSchema.default("windows_native"),
  wslDistro: z.enum(["Ubuntu-24.04"]).nullable().optional(),
  rootPathHash: z.string().regex(/^[0-9a-f]{64}$/i, "rootPathHash must be a SHA-256 hex string"),
  displayRootLabel: z.string().trim().min(1).max(120),
});

export const CompanionLocalGrantSchema = z.object({
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid(),
  deviceId: z.string().uuid(),
  executionMode: CompanionExecutionModeSchema,
  rootPathHash: z.string().regex(/^[0-9a-f]{64}$/i),
  grantedLocally: z.boolean(),
  isActive: z.boolean(),
  grantedAt: z.string(),
});
export type CompanionLocalGrantDto = z.infer<typeof CompanionLocalGrantSchema>;

export const FilesystemOperationKindSchema = z.enum([
  "list_dir",
  "read_file",
  "search",
  "write_file",
  "apply_patch",
  "delete_file",
]);
export type FilesystemOperationKind = z.infer<typeof FilesystemOperationKindSchema>;

export const ProcessExecutionConstraintsSchema = z.object({
  timeoutMs: z.number().int().min(1_000).max(600_000).default(120_000),
  maxOutputBytes: z.number().int().min(1_024).max(8 * 1024 * 1024).default(2 * 1024 * 1024),
  shell: z.literal(false).default(false),
  envAllowlist: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
});
export type ProcessExecutionConstraints = z.infer<typeof ProcessExecutionConstraintsSchema>;

export const StructuredCommandRequestSchema = z.object({
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid(),
  deviceId: z.string().uuid(),
  executionMode: CompanionExecutionModeSchema,
  executable: z.string().trim().min(1).max(128),
  args: z.array(z.string().max(4_096)).max(128).default([]),
  workingDirRelative: z.string().trim().min(1).max(512).default("."),
  envOverrides: z.record(z.string().min(1).max(64), z.string().max(1_024)).default({}),
  constraints: ProcessExecutionConstraintsSchema.default({
    timeoutMs: 120_000,
    maxOutputBytes: 2 * 1024 * 1024,
    shell: false,
    envAllowlist: [],
  }),
  cancellationToken: z.string().uuid().optional(),
});
export type StructuredCommandRequestDto = z.infer<typeof StructuredCommandRequestSchema>;

export const ExecutionStatusSchema = z.enum([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "denied",
]);

export const ExecutionResultSchema = z.object({
  requestId: z.string().uuid(),
  status: ExecutionStatusSchema,
  exitCode: z.number().int().nullable(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
  durationMs: z.number().int().min(0),
  errorCode: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
});
export type ExecutionResultDto = z.infer<typeof ExecutionResultSchema>;

export const AgentApprovalModeSchema = z.enum(["strict", "balanced_read_auto"]);
export type AgentApprovalMode = z.infer<typeof AgentApprovalModeSchema>;

export const AgentToolPermissionSchema = z.object({
  toolKey: z.string().trim().min(1).max(96),
  maxTier: ExecutionRiskTierSchema,
  allowedPathGlobs: z.array(z.string().trim().min(1).max(256)).max(64).default(["**/*"]),
  allowNetwork: z.boolean().default(false),
});
export type AgentToolPermissionDto = z.infer<typeof AgentToolPermissionSchema>;

export const HumanApprovalStatusSchema = z.enum([
  "pending",
  "approved",
  "denied",
  "expired",
]);

export const HumanApprovalRequestSchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid().nullable(),
  runId: z.string().uuid(),
  stepIndex: z.number().int().min(0),
  toolKey: z.string().min(1),
  riskTier: ExecutionRiskTierSchema,
  argsSummary: z.string().max(2_000),
  argsSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  status: HumanApprovalStatusSchema,
  expiresAt: z.string(),
  createdAt: z.string(),
});
export type HumanApprovalRequestDto = z.infer<typeof HumanApprovalRequestSchema>;

export const SubmitHumanApprovalDecisionSchema = z.object({
  decision: z.enum(["approve", "deny"]),
  reason: z.string().trim().max(500).optional(),
});

export const TerminalSessionStatusSchema = z.enum([
  "starting",
  "active",
  "closed",
  "terminated",
  "failed",
]);

export const CreateTerminalSessionSchema = z.object({
  deviceId: z.string().uuid(),
  shellType: ShellTypeSchema.default("powershell"),
  cols: z.number().int().min(20).max(400).default(120),
  rows: z.number().int().min(5).max(160).default(36),
});

export const TerminalSessionSummarySchema = z.object({
  id: z.string().uuid(),
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid(),
  userId: z.string(),
  deviceId: z.string().uuid(),
  shellType: ShellTypeSchema,
  status: TerminalSessionStatusSchema,
  exitCode: z.number().int().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
});
export type TerminalSessionSummaryDto = z.infer<typeof TerminalSessionSummarySchema>;

export const IssueWsTicketResponseSchema = z.object({
  ticket: z.string().min(24),
  expiresAt: z.string(),
  wsPath: z.string().min(1),
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid(),
});
export type IssueWsTicketResponseDto = z.infer<typeof IssueWsTicketResponseSchema>;

export const CancellationRequestSchema = z.object({
  workspaceId: z.string().uuid(),
  targetKind: z.enum(["exec_run", "terminal_session", "agent_run", "index_run", "rpc_request"]),
  targetId: z.string().uuid(),
  reason: z.string().trim().max(240).optional(),
});
export type CancellationRequestDto = z.infer<typeof CancellationRequestSchema>;

export const DevelopmentWsClientEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("pty_input"),
    sessionId: z.string().uuid(),
    data: z.string().max(16_384),
  }),
  z.object({
    type: z.literal("pty_resize"),
    sessionId: z.string().uuid(),
    cols: z.number().int().min(20).max(400),
    rows: z.number().int().min(5).max(160),
  }),
  z.object({
    type: z.literal("pty_close"),
    sessionId: z.string().uuid(),
  }),
  z.object({
    type: z.literal("heartbeat"),
    timestamp: z.string(),
  }),
]);
export type DevelopmentWsClientEvent = z.infer<typeof DevelopmentWsClientEventSchema>;

export const DevelopmentWsServerEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("pty_output"),
    sessionId: z.string().uuid(),
    data: z.string(),
  }),
  z.object({
    type: z.literal("pty_exit"),
    sessionId: z.string().uuid(),
    exitCode: z.number().int().nullable(),
  }),
  z.object({
    type: z.literal("exec_output"),
    execRunId: z.string().uuid(),
    stream: z.enum(["stdout", "stderr"]),
    chunk: z.string(),
  }),
  z.object({
    type: z.literal("exec_exit"),
    execRunId: z.string().uuid(),
    status: ExecutionStatusSchema,
    exitCode: z.number().int().nullable(),
  }),
  z.object({
    type: z.literal("heartbeat"),
    timestamp: z.string(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
]);
export type DevelopmentWsServerEvent = z.infer<typeof DevelopmentWsServerEventSchema>;

/* -------------------------------------------------------------------------- */
/* Stage 3.2 Increment 1 — Development Studio (development-plane API contracts) */
/* -------------------------------------------------------------------------- */

/**
 * A single entry inside a granted project directory listing.
 * Entries are always project-relative, POSIX-separated, and never expose host paths.
 */
export const DevelopmentFileEntrySchema = z.object({
  name: z.string().min(1).max(255),
  kind: z.enum(["file", "directory"]),
  relativePath: z.string().min(1).max(512),
  byteSize: z.number().int().min(0).optional(),
  modifiedAt: z.string().optional(),
});
export type DevelopmentFileEntryDto = z.infer<typeof DevelopmentFileEntrySchema>;

export const DevelopmentFileStatSchema = z.object({
  relativePath: z.string().min(1).max(512),
  kind: z.enum(["file", "directory"]),
  byteSize: z.number().int().min(0),
  modifiedAt: z.string(),
  isReadOnly: z.boolean().optional(),
});
export type DevelopmentFileStatDto = z.infer<typeof DevelopmentFileStatSchema>;

export const DevelopmentFileTreeSchema = z.object({
  relativePath: z.string().min(1).max(512),
  entries: z.array(DevelopmentFileEntrySchema),
});
export type DevelopmentFileTreeDto = z.infer<typeof DevelopmentFileTreeSchema>;

export const DevelopmentFileContentSchema = z.object({
  relativePath: z.string().min(1).max(512),
  content: z.string(),
  byteSize: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
});
export type DevelopmentFileContentDto = z.infer<typeof DevelopmentFileContentSchema>;

/**
 * Write (create or overwrite) a single project file.
 * `expectedSha256` enables optimistic concurrency: the write fails closed with
 * FILE_MODIFIED_CONFLICT when the on-disk digest no longer matches.
 */
export const WriteDevelopmentFileSchema = z.object({
  relativePath: z.string().trim().min(1).max(512),
  content: z.string().max(2 * 1024 * 1024),
  expectedSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
});
export type WriteDevelopmentFileDto = z.infer<typeof WriteDevelopmentFileSchema>;

/**
 * Deterministic exact-match patch. Every `find` block must occur exactly once in the
 * current file content; otherwise the patch fails closed with PATCH_CONTEXT_MISMATCH.
 */
export const DevelopmentPatchHunkSchema = z.object({
  find: z.string().min(1).max(64_000),
  replace: z.string().max(64_000),
});
export type DevelopmentPatchHunkDto = z.infer<typeof DevelopmentPatchHunkSchema>;

export const ApplyDevelopmentPatchSchema = z.object({
  relativePath: z.string().trim().min(1).max(512),
  hunks: z.array(DevelopmentPatchHunkSchema).min(1).max(50),
  expectedSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
});
export type ApplyDevelopmentPatchDto = z.infer<typeof ApplyDevelopmentPatchSchema>;

/**
 * Structured (shell: false) command execution request for the development plane.
 * Workspace/project/device/execution-mode are resolved server-side from the active
 * project-local binding so clients can never target another user's workstation.
 */
export const DevelopmentExecRequestSchema = z.object({
  executable: z.string().trim().min(1).max(128),
  args: z.array(z.string().max(4_096)).max(128).default([]),
  workingDirRelative: z.string().trim().min(1).max(512).default("."),
  envOverrides: z.record(z.string().min(1).max(64), z.string().max(1_024)).default({}),
  constraints: ProcessExecutionConstraintsSchema.default({
    timeoutMs: 120_000,
    maxOutputBytes: 2 * 1024 * 1024,
    shell: false,
    envAllowlist: [],
  }),
});
export type DevelopmentExecRequestDto = z.infer<typeof DevelopmentExecRequestSchema>;

export const DevelopmentExecResultSchema = z.object({
  requestId: z.string().uuid(),
  status: ExecutionStatusSchema,
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
  durationMs: z.number().int().min(0),
});
export type DevelopmentExecResultDto = z.infer<typeof DevelopmentExecResultSchema>;

/**
 * Connection/authorization snapshot for the Development Studio UI.
 * Never exposes the absolute host root — only the user-supplied display label.
 */
export const DevelopmentStudioStatusSchema = z.object({
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid(),
  bindingId: z.string().uuid().nullable(),
  deviceId: z.string().uuid().nullable(),
  deviceName: z.string().nullable(),
  executionMode: CompanionExecutionModeSchema.nullable(),
  displayRootLabel: z.string().nullable(),
  isConnected: z.boolean(),
  lastVerifiedAt: z.string().nullable(),
  canRead: z.boolean(),
  canWrite: z.boolean(),
  canExecute: z.boolean(),
  canOpenTerminal: z.boolean(),
});
export type DevelopmentStudioStatusDto = z.infer<typeof DevelopmentStudioStatusSchema>;

export const DevelopmentTerminalSessionSchema = z.object({
  sessionId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  projectId: z.string().uuid(),
  deviceId: z.string().uuid(),
  shellType: ShellTypeSchema,
  status: TerminalSessionStatusSchema,
  startedAt: z.string(),
});
export type DevelopmentTerminalSessionDto = z.infer<typeof DevelopmentTerminalSessionSchema>;

/**
 * Terminal creation payload. The device is optional: when omitted the API resolves the
 * caller's most recently updated active project-local binding.
 */
export const CreateDevelopmentTerminalSchema = CreateTerminalSessionSchema.omit({
  deviceId: true,
}).extend({
  deviceId: z.string().uuid().optional(),
});
export type CreateDevelopmentTerminalDto = z.infer<typeof CreateDevelopmentTerminalSchema>;

export const DevelopmentCancelRequestSchema = z.object({
  targetId: z.string().uuid(),
  reason: z.string().trim().max(240).optional(),
});
export type DevelopmentCancelRequestDto = z.infer<typeof DevelopmentCancelRequestSchema>;

export const ProjectIndexStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

export const TriggerProjectIndexSchema = z.object({
  includeEmbeddings: z.boolean().default(false),
});

export const ProjectContextSearchRequestSchema = z.object({
  query: z.string().trim().min(1).max(512),
  limit: z.number().int().min(1).max(50).default(10),
  mode: z.enum(["lexical", "hybrid"]).default("lexical"),
});

export const ProjectContextCitationSchema = z.object({
  relativePath: z.string().min(1),
  lineStart: z.number().int().min(1),
  lineEnd: z.number().int().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  language: z.string(),
  score: z.number(),
  snippet: z.string(),
});
export type ProjectContextCitationDto = z.infer<typeof ProjectContextCitationSchema>;

export const ProjectContextSearchResponseSchema = z.object({
  modeUsed: z.enum(["lexical", "hybrid"]),
  items: z.array(ProjectContextCitationSchema),
  skippedSecretCount: z.number().int().min(0),
});
export type ProjectContextSearchResponseDto = z.infer<typeof ProjectContextSearchResponseSchema>;
