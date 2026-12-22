import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { user, workspaces } from "./schema.js";

export const companionPairings = pgTable(
  "companion_pairings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    sasCode: text("sas_code").notNull(),
    deviceName: text("device_name"),
    osPlatform: text("os_platform").$type<"win32" | "linux" | "darwin">(),
    companionVersion: text("companion_version"),
    publicKeyPem: text("public_key_pem"),
    keyFingerprint: text("key_fingerprint"),
    status: text("status")
      .$type<"pending" | "awaiting_confirm" | "confirmed" | "expired" | "revoked">()
      .notNull()
      .default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("companion_pairings_token_hash_uq").on(table.tokenHash),
    index("companion_pairings_ws_user_idx").on(table.workspaceId, table.userId, table.createdAt),
  ]
);

export const companionDevices = pgTable(
  "companion_devices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    deviceName: text("device_name").notNull(),
    osPlatform: text("os_platform").$type<"win32" | "linux" | "darwin">().notNull(),
    publicKeyPem: text("public_key_pem").notNull(),
    keyFingerprint: text("key_fingerprint").notNull(),
    status: text("status").$type<"active" | "revoked">().notNull().default("active"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedReason: text("revoked_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("companion_devices_ws_user_idx").on(table.workspaceId, table.userId, table.createdAt),
  ]
);

export const projectLocalBindings = pgTable(
  "project_local_bindings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    userId: text("user_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    executionMode: text("execution_mode")
      .$type<"windows_native" | "wsl2_ubuntu_2404">()
      .notNull()
      .default("windows_native"),
    wslDistro: text("wsl_distro").$type<"Ubuntu-24.04">(),
    rootPathHash: text("root_path_hash").notNull(),
    displayRootLabel: text("display_root_label").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("project_local_bindings_ws_proj_user_idx").on(
      table.workspaceId,
      table.projectId,
      table.userId
    ),
  ]
);

export const terminalSessions = pgTable(
  "terminal_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    userId: text("user_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    shellType: text("shell_type").$type<"powershell" | "wsl2_bash">().notNull().default("powershell"),
    status: text("status")
      .$type<"starting" | "active" | "closed" | "terminated" | "failed">()
      .notNull()
      .default("starting"),
    exitCode: integer("exit_code"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [
    index("terminal_sessions_ws_user_idx").on(table.workspaceId, table.userId, table.startedAt),
  ]
);

export const humanApprovalRequests = pgTable(
  "human_approval_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    userId: text("user_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    actionKind: text("action_kind")
      .$type<
        | "fs_delete"
        | "git_discard"
        | "git_reset"
        | "git_branch_delete"
        | "git_switch_discard"
        | "git_checkpoint_restore"
        | "structured_exec"
      >()
      .notNull(),
    riskTier: text("risk_tier").$type<"T2" | "T3">().notNull().default("T2"),
    payloadSha256: text("payload_sha256").notNull(),
    replayPayload: jsonb("replay_payload").$type<Record<string, unknown> | null>(),
    replayPayloadEnc: text("replay_payload_enc"),
    replayEncryptionVersion: integer("replay_encryption_version"),
    replayKeyVersion: integer("replay_key_version"),
    summary: text("summary").notNull(),
    targetLabel: text("target_label").notNull(),
    status: text("status")
      .$type<"pending" | "approved" | "executing" | "consumed" | "denied" | "expired">()
      .notNull()
      .default("pending"),
    executionOutcome: text("execution_outcome")
      .$type<"pending" | "succeeded" | "failed" | "ambiguous_disconnect">()
      .notNull()
      .default("pending"),
    executionError: text("execution_error"),
    claimToken: text("claim_token"),
    decisionReason: text("decision_reason"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("human_approval_requests_ws_proj_user_idx").on(
      table.workspaceId,
      table.projectId,
      table.userId,
      table.createdAt
    ),
  ]
);

export const gitCheckpoints = pgTable(
  "git_checkpoints",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    projectId: uuid("project_id").notNull(),
    userId: text("user_id").notNull(),
    deviceId: uuid("device_id").notNull(),
    label: text("label").notNull(),
    note: text("note"),
    gitRef: text("git_ref").notNull(),
    commitSha: text("commit_sha").notNull(),
    baseHeadSha: text("base_head_sha").notNull(),
    branchName: text("branch_name").notNull(),
    checkpointKind: text("checkpoint_kind")
      .$type<"manual" | "pre_restore_auto">()
      .notNull()
      .default("manual"),
    hasStagedChanges: boolean("has_staged_changes").notNull().default(false),
    hasUnstagedChanges: boolean("has_unstaged_changes").notNull().default(false),
    untrackedFileCount: integer("untracked_file_count").notNull().default(0),
    status: text("status").$type<"active" | "restored" | "deleted">().notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    restoredAt: timestamp("restored_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("git_checkpoints_ws_proj_user_ref_uq").on(
      table.workspaceId,
      table.projectId,
      table.userId,
      table.gitRef
    ),
    index("git_checkpoints_ws_proj_user_idx").on(
      table.workspaceId,
      table.projectId,
      table.userId,
      table.createdAt
    ),
  ]
);
