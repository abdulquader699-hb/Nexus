-- NEXUS Phase 2 Stage 1 Migration: Intelligence Core
-- Requires PostgreSQL 15+ (verified on PostgreSQL 17) for column-specific ON DELETE SET NULL (col).

-- 0. Ensure projects has composite unique constraint (workspace_id, id) for tenant-safe FKs
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'projects_ws_id_uq'
  ) THEN
    ALTER TABLE "projects" ADD CONSTRAINT "projects_ws_id_uq" UNIQUE ("workspace_id", "id");
  END IF;
END
$$;

-- 1. Global read-only reference catalog (no workspace_id; runtime nexus_app gets SELECT only)
CREATE TABLE IF NOT EXISTS "global_model_catalog" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "provider_key" text NOT NULL,
  "external_model_id" text NOT NULL,
  "display_name" text NOT NULL,
  "version" text,
  "model_license_type" text NOT NULL DEFAULT 'unknown',
  "license_name" text,
  "commercial_use_allowed" boolean,
  "inference_hosting" text NOT NULL,
  "default_billing_classification" text NOT NULL DEFAULT 'unknown',
  "default_retention_policy" text NOT NULL DEFAULT 'unknown',
  "official_limits_url" text,
  "terms_verified_at" timestamptz,
  "terms_evidence_source" text,
  "context_window" integer,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "global_model_catalog_provider_model_uq"
  ON "global_model_catalog" ("provider_key", "external_model_id");

-- 2. Provider credentials (write-only secret + AES-256-GCM AAD + credential-tier governance)
CREATE TABLE IF NOT EXISTS "provider_credentials" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "created_by_user_id" text NOT NULL REFERENCES "user"("id") ON DELETE RESTRICT,
  "provider_key" text NOT NULL,
  "nickname" text NOT NULL,
  "base_url" text,
  "encrypted_secret" text,
  "encryption_version" integer NOT NULL DEFAULT 1,
  "key_version" integer NOT NULL DEFAULT 1,
  "key_fingerprint" text NOT NULL,
  "is_enabled" boolean NOT NULL DEFAULT true,
  "priority" integer NOT NULL DEFAULT 100,
  "billing_classification" text NOT NULL DEFAULT 'unknown',
  "data_retention_policy" text NOT NULL DEFAULT 'unknown',
  "terms_verified_at" timestamptz,
  "terms_evidence_source" text,
  "last_success_at" timestamptz,
  "last_error_code" text,
  "last_error_message" text,
  "rate_limit_snapshot" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "provider_credentials_ws_id_uq" UNIQUE ("workspace_id", "id")
);
CREATE INDEX IF NOT EXISTS "provider_credentials_ws_provider_idx"
  ON "provider_credentials" ("workspace_id", "provider_key");

-- 3. Workspace-discovered models
CREATE TABLE IF NOT EXISTS "workspace_models" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "credential_id" uuid NOT NULL,
  "global_catalog_id" uuid REFERENCES "global_model_catalog"("id") ON DELETE SET NULL,
  "provider_key" text NOT NULL,
  "external_model_id" text NOT NULL,
  "display_name" text NOT NULL,
  "version" text,
  "availability_state" text NOT NULL DEFAULT 'unverified',
  "context_window" integer,
  "pricing_metadata" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "workspace_models_ws_id_uq" UNIQUE ("workspace_id", "id"),
  CONSTRAINT "workspace_models_ws_cred_fk"
    FOREIGN KEY ("workspace_id", "credential_id")
    REFERENCES "provider_credentials"("workspace_id", "id")
    ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "workspace_models_ws_cred_model_uq"
  ON "workspace_models" ("workspace_id", "credential_id", "external_model_id");

-- 4. Per-capability evidence rows (no inferred support from unverified catalog rows)
CREATE TABLE IF NOT EXISTS "workspace_model_capability_evidence" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "workspace_model_id" uuid NOT NULL,
  "capability" text NOT NULL,
  "state" text NOT NULL DEFAULT 'unknown',
  "verification_method" text NOT NULL DEFAULT 'unverified',
  "evidence_summary" text NOT NULL,
  "verified_at" timestamptz,
  "measured_latency_ms" integer,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "ws_model_cap_ev_model_fk"
    FOREIGN KEY ("workspace_id", "workspace_model_id")
    REFERENCES "workspace_models"("workspace_id", "id")
    ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "ws_model_cap_ev_ws_model_cap_uq"
  ON "workspace_model_capability_evidence" ("workspace_id", "workspace_model_id", "capability");

-- 5. Scoped rate-limit cooldowns (__credential__ or model:<external_model_id>)
CREATE TABLE IF NOT EXISTS "provider_cooldowns" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "credential_id" uuid NOT NULL,
  "scope_key" text NOT NULL,
  "reason_code" text NOT NULL,
  "cooldown_until" timestamptz NOT NULL,
  "retry_after_seconds" integer,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "provider_cooldowns_cred_fk"
    FOREIGN KEY ("workspace_id", "credential_id")
    REFERENCES "provider_credentials"("workspace_id", "id")
    ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "provider_cooldowns_ws_cred_scope_uq"
  ON "provider_cooldowns" ("workspace_id", "credential_id", "scope_key");

-- 6. Routing policies & normalized ordered fallbacks (column-specific ON DELETE SET NULL)
CREATE TABLE IF NOT EXISTS "model_routes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "task_category" text NOT NULL,
  "router_mode" text NOT NULL DEFAULT 'auto',
  "preferred_model_id" uuid,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "model_routes_ws_id_uq" UNIQUE ("workspace_id", "id"),
  CONSTRAINT "model_routes_pref_model_fk"
    FOREIGN KEY ("workspace_id", "preferred_model_id")
    REFERENCES "workspace_models"("workspace_id", "id")
    ON DELETE SET NULL (preferred_model_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS "model_routes_ws_task_uq"
  ON "model_routes" ("workspace_id", "task_category");

CREATE TABLE IF NOT EXISTS "model_route_fallbacks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "route_id" uuid NOT NULL,
  "workspace_model_id" uuid NOT NULL,
  "priority_order" integer NOT NULL,
  CONSTRAINT "model_route_fallbacks_route_fk"
    FOREIGN KEY ("workspace_id", "route_id")
    REFERENCES "model_routes"("workspace_id", "id")
    ON DELETE CASCADE,
  CONSTRAINT "model_route_fallbacks_model_fk"
    FOREIGN KEY ("workspace_id", "workspace_model_id")
    REFERENCES "workspace_models"("workspace_id", "id")
    ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "model_route_fallbacks_ws_route_model_uq"
  ON "model_route_fallbacks" ("workspace_id", "route_id", "workspace_model_id");
CREATE UNIQUE INDEX IF NOT EXISTS "model_route_fallbacks_ws_route_order_uq"
  ON "model_route_fallbacks" ("workspace_id", "route_id", "priority_order");

-- 7. Workspace AI abuse & concurrency limits
CREATE TABLE IF NOT EXISTS "workspace_ai_limits" (
  "workspace_id" uuid PRIMARY KEY NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "requests_per_user_per_minute" integer NOT NULL DEFAULT 30,
  "requests_per_workspace_per_minute" integer NOT NULL DEFAULT 120,
  "max_concurrent_streams_per_user" integer NOT NULL DEFAULT 2,
  "max_concurrent_streams_per_workspace" integer NOT NULL DEFAULT 5,
  "max_output_tokens_cap" integer,
  "allow_free_trial_providers" boolean NOT NULL DEFAULT true,
  "allowed_provider_keys" text[],
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

-- 8. Private conversations (created_by_user_id private by default)
CREATE TABLE IF NOT EXISTS "conversations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "project_id" uuid,
  "created_by_user_id" text NOT NULL REFERENCES "user"("id") ON DELETE RESTRICT,
  "visibility" text NOT NULL DEFAULT 'private',
  "title" text NOT NULL DEFAULT 'New conversation',
  "folder_name" text,
  "is_pinned" boolean NOT NULL DEFAULT false,
  "is_temporary" boolean NOT NULL DEFAULT false,
  "system_instruction" text,
  "selected_model_id" uuid,
  "router_mode" text NOT NULL DEFAULT 'auto',
  "active_leaf_message_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "conversations_ws_id_uq" UNIQUE ("workspace_id", "id"),
  CONSTRAINT "conversations_ws_owner_id_uq" UNIQUE ("workspace_id", "created_by_user_id", "id"),
  CONSTRAINT "conversations_project_fk"
    FOREIGN KEY ("workspace_id", "project_id")
    REFERENCES "projects"("workspace_id", "id")
    ON DELETE SET NULL (project_id),
  CONSTRAINT "conversations_model_fk"
    FOREIGN KEY ("workspace_id", "selected_model_id")
    REFERENCES "workspace_models"("workspace_id", "id")
    ON DELETE SET NULL (selected_model_id)
);
CREATE INDEX IF NOT EXISTS "conversations_ws_owner_updated_idx"
  ON "conversations" ("workspace_id", "created_by_user_id", "updated_at");

-- 9. Branching messages (3-column self-FK with column-specific ON DELETE SET NULL)
CREATE TABLE IF NOT EXISTS "messages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "conversation_id" uuid NOT NULL,
  "parent_message_id" uuid,
  "sibling_index" integer NOT NULL DEFAULT 0,
  "role" text NOT NULL,
  "status" text NOT NULL DEFAULT 'completed',
  "content" text NOT NULL,
  "model_used" text,
  "provider_used" text,
  "route_reason" text,
  "parameters" jsonb,
  "token_usage" jsonb,
  "latency_ms" integer,
  "failure_code" text,
  "failure_reason" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "messages_ws_conv_id_uq" UNIQUE ("workspace_id", "conversation_id", "id"),
  CONSTRAINT "messages_conversation_fk"
    FOREIGN KEY ("workspace_id", "conversation_id")
    REFERENCES "conversations"("workspace_id", "id")
    ON DELETE CASCADE,
  CONSTRAINT "messages_parent_fk"
    FOREIGN KEY ("workspace_id", "conversation_id", "parent_message_id")
    REFERENCES "messages"("workspace_id", "conversation_id", "id")
    ON DELETE SET NULL (parent_message_id)
);
CREATE INDEX IF NOT EXISTS "messages_ws_conv_parent_idx"
  ON "messages" ("workspace_id", "conversation_id", "parent_message_id");

-- Deferred circular FK so conversations.active_leaf_message_id enforces same-conversation membership safely
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'conversations_active_leaf_fk'
  ) THEN
    ALTER TABLE "conversations"
      ADD CONSTRAINT "conversations_active_leaf_fk"
      FOREIGN KEY ("workspace_id", "id", "active_leaf_message_id")
      REFERENCES "messages"("workspace_id", "conversation_id", "id")
      ON DELETE SET NULL (active_leaf_message_id)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END
$$;

-- 10. Atomic active stream slots (composite FK to owned conversation)
CREATE TABLE IF NOT EXISTS "active_stream_slots" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "conversation_id" uuid NOT NULL,
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "expires_at" timestamptz NOT NULL,
  CONSTRAINT "active_stream_slots_conv_owner_fk"
    FOREIGN KEY ("workspace_id", "user_id", "conversation_id")
    REFERENCES "conversations"("workspace_id", "created_by_user_id", "id")
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "active_stream_slots_ws_exp_idx"
  ON "active_stream_slots" ("workspace_id", "expires_at");
CREATE INDEX IF NOT EXISTS "active_stream_slots_ws_user_idx"
  ON "active_stream_slots" ("workspace_id", "user_id");

-- 11. Idempotency records (clientRequestId + payloadHash)
CREATE TABLE IF NOT EXISTS "chat_idempotency_records" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "conversation_id" uuid NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "client_request_id" uuid NOT NULL,
  "payload_hash" text NOT NULL,
  "status" text NOT NULL,
  "user_message_id" uuid,
  "assistant_message_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "chat_idemp_conv_fk"
    FOREIGN KEY ("workspace_id", "conversation_id")
    REFERENCES "conversations"("workspace_id", "id")
    ON DELETE CASCADE,
  CONSTRAINT "chat_idemp_user_msg_fk"
    FOREIGN KEY ("workspace_id", "conversation_id", "user_message_id")
    REFERENCES "messages"("workspace_id", "conversation_id", "id")
    ON DELETE SET NULL (user_message_id),
  CONSTRAINT "chat_idemp_asst_msg_fk"
    FOREIGN KEY ("workspace_id", "conversation_id", "assistant_message_id")
    REFERENCES "messages"("workspace_id", "conversation_id", "id")
    ON DELETE SET NULL (assistant_message_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS "chat_idemp_ws_conv_req_uq"
  ON "chat_idempotency_records" ("workspace_id", "conversation_id", "client_request_id");

-- 12. Message attachments (storage_key outside public/)
CREATE TABLE IF NOT EXISTS "message_attachments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "conversation_id" uuid NOT NULL,
  "message_id" uuid,
  "uploaded_by_user_id" text NOT NULL REFERENCES "user"("id") ON DELETE RESTRICT,
  "filename" text NOT NULL,
  "mime_type" text NOT NULL,
  "byte_size" integer NOT NULL,
  "sha256" text NOT NULL,
  "storage_key" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "msg_att_conv_fk"
    FOREIGN KEY ("workspace_id", "conversation_id")
    REFERENCES "conversations"("workspace_id", "id")
    ON DELETE CASCADE,
  CONSTRAINT "msg_att_msg_fk"
    FOREIGN KEY ("workspace_id", "conversation_id", "message_id")
    REFERENCES "messages"("workspace_id", "conversation_id", "id")
    ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "message_attachments_ws_conv_idx"
  ON "message_attachments" ("workspace_id", "conversation_id");

-- 13. Usage events (tenant-scoped composite FKs with column-specific ON DELETE SET NULL)
CREATE TABLE IF NOT EXISTS "usage_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE RESTRICT,
  "project_id" uuid,
  "credential_id" uuid,
  "workspace_model_id" uuid,
  "provider_key" text NOT NULL,
  "external_model_id" text NOT NULL,
  "status" text NOT NULL,
  "http_status" integer,
  "latency_ms" integer NOT NULL,
  "prompt_tokens" integer,
  "completion_tokens" integer,
  "reported_cost_usd" numeric(12, 6),
  "route_reason" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "usage_events_project_fk"
    FOREIGN KEY ("workspace_id", "project_id")
    REFERENCES "projects"("workspace_id", "id")
    ON DELETE SET NULL (project_id),
  CONSTRAINT "usage_events_cred_fk"
    FOREIGN KEY ("workspace_id", "credential_id")
    REFERENCES "provider_credentials"("workspace_id", "id")
    ON DELETE SET NULL (credential_id),
  CONSTRAINT "usage_events_model_fk"
    FOREIGN KEY ("workspace_id", "workspace_model_id")
    REFERENCES "workspace_models"("workspace_id", "id")
    ON DELETE SET NULL (workspace_model_id)
);
CREATE INDEX IF NOT EXISTS "usage_events_ws_created_idx"
  ON "usage_events" ("workspace_id", "created_at");

-- 14. Grant runtime privileges and lock global_model_catalog to read-only for nexus_app
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO nexus_app;
REVOKE INSERT, UPDATE, DELETE ON TABLE "global_model_catalog" FROM nexus_app;
GRANT SELECT ON TABLE "global_model_catalog" TO nexus_app;

-- 15. PostgreSQL Row-Level Security (Workspace + Private Conversation Isolation)
ALTER TABLE "provider_credentials" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "provider_credentials" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "provider_credentials_tenant_isolation" ON "provider_credentials";
CREATE POLICY "provider_credentials_tenant_isolation" ON "provider_credentials"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

ALTER TABLE "workspace_models" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workspace_models" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "workspace_models_tenant_isolation" ON "workspace_models";
CREATE POLICY "workspace_models_tenant_isolation" ON "workspace_models"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

ALTER TABLE "workspace_model_capability_evidence" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workspace_model_capability_evidence" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "ws_model_cap_ev_tenant_isolation" ON "workspace_model_capability_evidence";
CREATE POLICY "ws_model_cap_ev_tenant_isolation" ON "workspace_model_capability_evidence"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

ALTER TABLE "provider_cooldowns" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "provider_cooldowns" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "provider_cooldowns_tenant_isolation" ON "provider_cooldowns";
CREATE POLICY "provider_cooldowns_tenant_isolation" ON "provider_cooldowns"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

ALTER TABLE "model_routes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "model_routes" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "model_routes_tenant_isolation" ON "model_routes";
CREATE POLICY "model_routes_tenant_isolation" ON "model_routes"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

ALTER TABLE "model_route_fallbacks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "model_route_fallbacks" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "model_route_fallbacks_tenant_isolation" ON "model_route_fallbacks";
CREATE POLICY "model_route_fallbacks_tenant_isolation" ON "model_route_fallbacks"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

ALTER TABLE "workspace_ai_limits" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workspace_ai_limits" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "workspace_ai_limits_tenant_isolation" ON "workspace_ai_limits";
CREATE POLICY "workspace_ai_limits_tenant_isolation" ON "workspace_ai_limits"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

-- active_stream_slots uses workspace-level RLS so workspace capacity & expired-slot cleanup apply across users
ALTER TABLE "active_stream_slots" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "active_stream_slots" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "active_stream_slots_tenant_isolation" ON "active_stream_slots";
CREATE POLICY "active_stream_slots_tenant_isolation" ON "active_stream_slots"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

-- Private conversations: enforces BOTH workspace_id AND owner created_by_user_id
ALTER TABLE "conversations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "conversations" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "conversations_private_isolation" ON "conversations";
CREATE POLICY "conversations_private_isolation" ON "conversations"
  USING (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND "created_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  )
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND "created_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

-- Messages: accessible only through an owned conversation in the current workspace
ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "messages" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "messages_private_isolation" ON "messages";
CREATE POLICY "messages_private_isolation" ON "messages"
  USING (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM "conversations" c
      WHERE c.workspace_id = "messages"."workspace_id"
        AND c.id = "messages"."conversation_id"
        AND c.created_by_user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
  )
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM "conversations" c
      WHERE c.workspace_id = "messages"."workspace_id"
        AND c.id = "messages"."conversation_id"
        AND c.created_by_user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
  );

ALTER TABLE "chat_idempotency_records" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "chat_idempotency_records" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "chat_idemp_private_isolation" ON "chat_idempotency_records";
CREATE POLICY "chat_idemp_private_isolation" ON "chat_idempotency_records"
  USING (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  )
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

ALTER TABLE "message_attachments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "message_attachments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "message_attachments_private_isolation" ON "message_attachments";
CREATE POLICY "message_attachments_private_isolation" ON "message_attachments"
  USING (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (
      SELECT 1 FROM "conversations" c
      WHERE c.workspace_id = "message_attachments"."workspace_id"
        AND c.id = "message_attachments"."conversation_id"
        AND c.created_by_user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
  )
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND "uploaded_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
    AND EXISTS (
      SELECT 1 FROM "conversations" c
      WHERE c.workspace_id = "message_attachments"."workspace_id"
        AND c.id = "message_attachments"."conversation_id"
        AND c.created_by_user_id = NULLIF(current_setting('app.current_user_id', true), '')
    )
  );

ALTER TABLE "usage_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "usage_events" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "usage_events_tenant_isolation" ON "usage_events";
CREATE POLICY "usage_events_tenant_isolation" ON "usage_events"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);
