import {
  boolean,
  index,
  integer,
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
