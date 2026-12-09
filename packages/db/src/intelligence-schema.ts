import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { projects, user, workspaces } from "./schema.js";

// Global read-only reference catalog (no workspace_id; REVOKE writes from nexus_app)
export const globalModelCatalog = pgTable(
  "global_model_catalog",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    providerKey: text("provider_key").notNull(),
    externalModelId: text("external_model_id").notNull(),
    displayName: text("display_name").notNull(),
    version: text("version"),
    modelLicenseType: text("model_license_type").notNull().default("unknown"),
    licenseName: text("license_name"),
    commercialUseAllowed: boolean("commercial_use_allowed"),
    inferenceHosting: text("inference_hosting").notNull(),
    defaultBillingClassification: text("default_billing_classification")
      .notNull()
      .default("unknown"),
    defaultRetentionPolicy: text("default_retention_policy").notNull().default("unknown"),
    officialLimitsUrl: text("official_limits_url"),
    termsVerifiedAt: timestamp("terms_verified_at", { withTimezone: true }),
    termsEvidenceSource: text("terms_evidence_source"),
    contextWindow: integer("context_window"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("global_model_catalog_provider_model_uq").on(
      table.providerKey,
      table.externalModelId
    ),
  ]
);

export const providerCredentials = pgTable(
  "provider_credentials",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    providerKey: text("provider_key").notNull(),
    nickname: text("nickname").notNull(),
    sharingScope: text("sharing_scope").notNull().default("workspace"),
    baseUrl: text("base_url"),
    encryptedSecret: text("encrypted_secret"),
    encryptionVersion: integer("encryption_version").notNull().default(1),
    keyVersion: integer("key_version").notNull().default(1),
    keyFingerprint: text("key_fingerprint").notNull(),
    isEnabled: boolean("is_enabled").notNull().default(true),
    priority: integer("priority").notNull().default(100),
    billingClassification: text("billing_classification").notNull().default("unknown"),
    dataRetentionPolicy: text("data_retention_policy").notNull().default("unknown"),
    termsVerifiedAt: timestamp("terms_verified_at", { withTimezone: true }),
    termsEvidenceSource: text("terms_evidence_source"),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    rateLimitSnapshot: jsonb("rate_limit_snapshot").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("provider_credentials_ws_id_uq").on(table.workspaceId, table.id),
    index("provider_credentials_ws_provider_idx").on(table.workspaceId, table.providerKey),
  ]
);

export const workspaceModels = pgTable(
  "workspace_models",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    credentialId: uuid("credential_id").notNull(),
    globalCatalogId: uuid("global_catalog_id").references(() => globalModelCatalog.id, {
      onDelete: "set null",
    }),
    providerKey: text("provider_key").notNull(),
    externalModelId: text("external_model_id").notNull(),
    displayName: text("display_name").notNull(),
    version: text("version"),
    availabilityState: text("availability_state").notNull().default("unverified"),
    contextWindow: integer("context_window"),
    pricingMetadata: jsonb("pricing_metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("workspace_models_ws_id_uq").on(table.workspaceId, table.id),
    uniqueIndex("workspace_models_ws_cred_model_uq").on(
      table.workspaceId,
      table.credentialId,
      table.externalModelId
    ),
    index("workspace_models_ws_provider_idx").on(table.workspaceId, table.providerKey),
  ]
);

export const workspaceModelCapabilityEvidence = pgTable(
  "workspace_model_capability_evidence",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    workspaceModelId: uuid("workspace_model_id").notNull(),
    capability: text("capability").notNull(),
    state: text("state").notNull().default("unknown"),
    verificationMethod: text("verification_method").notNull().default("unverified"),
    evidenceSummary: text("evidence_summary").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    measuredLatencyMs: integer("measured_latency_ms"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("ws_model_cap_ev_ws_model_cap_uq").on(
      table.workspaceId,
      table.workspaceModelId,
      table.capability
    ),
  ]
);

export const providerCooldowns = pgTable(
  "provider_cooldowns",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    credentialId: uuid("credential_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    reasonCode: text("reason_code").notNull(),
    cooldownUntil: timestamp("cooldown_until", { withTimezone: true }).notNull(),
    retryAfterSeconds: integer("retry_after_seconds"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("provider_cooldowns_ws_cred_scope_uq").on(
      table.workspaceId,
      table.credentialId,
      table.scopeKey
    ),
    index("provider_cooldowns_ws_until_idx").on(table.workspaceId, table.cooldownUntil),
  ]
);

export const modelRoutes = pgTable(
  "model_routes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    taskCategory: text("task_category").notNull(),
    routerMode: text("router_mode").notNull().default("auto"),
    preferredModelId: uuid("preferred_model_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("model_routes_ws_id_uq").on(table.workspaceId, table.id),
    uniqueIndex("model_routes_ws_task_uq").on(table.workspaceId, table.taskCategory),
  ]
);

export const modelRouteFallbacks = pgTable(
  "model_route_fallbacks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    routeId: uuid("route_id").notNull(),
    workspaceModelId: uuid("workspace_model_id").notNull(),
    priorityOrder: integer("priority_order").notNull(),
  },
  (table) => [
    uniqueIndex("model_route_fallbacks_ws_route_model_uq").on(
      table.workspaceId,
      table.routeId,
      table.workspaceModelId
    ),
    uniqueIndex("model_route_fallbacks_ws_route_order_uq").on(
      table.workspaceId,
      table.routeId,
      table.priorityOrder
    ),
  ]
);

export const workspaceAiLimits = pgTable("workspace_ai_limits", {
  workspaceId: uuid("workspace_id")
    .primaryKey()
    .references(() => workspaces.id, { onDelete: "cascade" }),
  requestsPerUserPerMinute: integer("requests_per_user_per_minute").notNull().default(30),
  requestsPerWorkspacePerMinute: integer("requests_per_workspace_per_minute").notNull().default(120),
  maxConcurrentStreamsPerUser: integer("max_concurrent_streams_per_user").notNull().default(2),
  maxConcurrentStreamsPerWorkspace: integer("max_concurrent_streams_per_workspace")
    .notNull()
    .default(5),
  maxOutputTokensCap: integer("max_output_tokens_cap"),
  allowFreeTrialProviders: boolean("allow_free_trial_providers").notNull().default(true),
  allowedProviderKeys: text("allowed_provider_keys").array(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    visibility: text("visibility").notNull().default("private"),
    title: text("title").notNull().default("New conversation"),
    folderName: text("folder_name"),
    isPinned: boolean("is_pinned").notNull().default(false),
    isTemporary: boolean("is_temporary").notNull().default(false),
    temporaryExpiresAt: timestamp("temporary_expires_at", { withTimezone: true }),
    terminatedAt: timestamp("terminated_at", { withTimezone: true }),
    systemInstruction: text("system_instruction"),
    selectedModelId: uuid("selected_model_id"),
    routerMode: text("router_mode").notNull().default("auto"),
    defaultParameters: jsonb("default_parameters").$type<Record<string, unknown>>(),
    activeLeafMessageId: uuid("active_leaf_message_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("conversations_ws_id_uq").on(table.workspaceId, table.id),
    uniqueIndex("conversations_ws_owner_id_uq").on(
      table.workspaceId,
      table.createdByUserId,
      table.id
    ),
    index("conversations_ws_owner_updated_idx").on(
      table.workspaceId,
      table.createdByUserId,
      table.updatedAt
    ),
  ]
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    parentMessageId: uuid("parent_message_id"),
    siblingIndex: integer("sibling_index").notNull().default(0),
    role: text("role").notNull(),
    status: text("status").notNull().default("completed"),
    content: text("content").notNull(),
    modelUsed: text("model_used"),
    providerUsed: text("provider_used"),
    routeReason: text("route_reason"),
    parameters: jsonb("parameters").$type<Record<string, unknown>>(),
    tokenUsage: jsonb("token_usage").$type<Record<string, unknown>>(),
    latencyMs: integer("latency_ms"),
    failureCode: text("failure_code"),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("messages_ws_conv_id_uq").on(table.workspaceId, table.conversationId, table.id),
    index("messages_ws_conv_parent_idx").on(
      table.workspaceId,
      table.conversationId,
      table.parentMessageId
    ),
    index("messages_ws_conv_created_idx").on(
      table.workspaceId,
      table.conversationId,
      table.createdAt
    ),
  ]
);

export const activeStreamSlots = pgTable(
  "active_stream_slots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("active_stream_slots_ws_exp_idx").on(table.workspaceId, table.expiresAt),
    index("active_stream_slots_ws_user_idx").on(table.workspaceId, table.userId),
    index("active_stream_slots_ws_user_conv_exp_idx").on(
      table.workspaceId,
      table.userId,
      table.conversationId,
      table.expiresAt
    ),
  ]
);

export const chatIdempotencyRecords = pgTable(
  "chat_idempotency_records",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    clientRequestId: uuid("client_request_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    status: text("status").notNull(),
    streamSlotId: uuid("stream_slot_id"),
    userMessageId: uuid("user_message_id"),
    assistantMessageId: uuid("assistant_message_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("chat_idemp_ws_conv_req_uq").on(
      table.workspaceId,
      table.conversationId,
      table.clientRequestId
    ),
    index("chat_idempotency_terminal_updated_idx").on(table.status, table.updatedAt),
  ]
);

export const messageAttachments = pgTable(
  "message_attachments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    messageId: uuid("message_id"),
    uploadedByUserId: text("uploaded_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("message_attachments_ws_conv_idx").on(table.workspaceId, table.conversationId),
    index("message_attachments_ws_msg_idx").on(table.workspaceId, table.messageId),
  ]
);

export const attachmentPurgeQueue = pgTable(
  "attachment_purge_queue",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id").notNull(),
    attachmentId: uuid("attachment_id").notNull(),
    storageKey: text("storage_key").notNull(),
    reason: text("reason")
      .$type<
        | "conversation_purge"
        | "orphan_attachment"
        | "user_deletion"
        | "workspace_deletion"
        | "restore_reconcile"
      >()
      .notNull()
      .default("conversation_purge"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("attachment_purge_queue_next_idx").on(table.nextAttemptAt, table.attempts),
  ]
);

export const usageEvents = pgTable(
  "usage_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    actorLabel: text("actor_label"),
    projectId: uuid("project_id"),
    credentialId: uuid("credential_id"),
    workspaceModelId: uuid("workspace_model_id"),
    providerKey: text("provider_key").notNull(),
    externalModelId: text("external_model_id").notNull(),
    credentialOwnership: text("credential_ownership")
      .$type<"workspace" | "personal" | "platform">()
      .notNull()
      .default("workspace"),
    status: text("status").notNull(),
    httpStatus: integer("http_status"),
    latencyMs: integer("latency_ms").notNull(),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    reportedCostUsd: numeric("reported_cost_usd", { precision: 12, scale: 6 }),
    routeReason: text("route_reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("usage_events_ws_created_idx").on(table.workspaceId, table.createdAt),
    index("usage_events_ws_user_created_idx").on(table.workspaceId, table.userId, table.createdAt),
    index("usage_events_ws_own_created_idx").on(
      table.workspaceId,
      table.credentialOwnership,
      table.createdAt
    ),
  ]
);
