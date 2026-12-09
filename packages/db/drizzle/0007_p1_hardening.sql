-- Phase 2.5 Priority 1 Step 1: Schema Alignment & Database Hardening
-- Applies P25-Q1 (platform_role), D-025 hybrid user FKs, composite performance indexes,
-- and domain CHECK constraints with explicit pre-validation (no silent data discarding).

-- 1. Explicit pre-migration data validation (fail fast with clear diagnostic)
DO $$
DECLARE
  invalid_count integer;
BEGIN
  SELECT count(*) INTO invalid_count FROM "workspace_members" WHERE "role" NOT IN ('owner', 'admin', 'member', 'viewer');
  IF invalid_count > 0 THEN RAISE EXCEPTION '0007 validation failed: % invalid workspace_members.role rows', invalid_count; END IF;

  SELECT count(*) INTO invalid_count FROM "projects" WHERE "status" NOT IN ('active', 'paused', 'archived');
  IF invalid_count > 0 THEN RAISE EXCEPTION '0007 validation failed: % invalid projects.status rows', invalid_count; END IF;

  SELECT count(*) INTO invalid_count FROM "provider_credentials" WHERE "sharing_scope" = 'personal' AND "created_by_user_id" IS NULL;
  IF invalid_count > 0 THEN RAISE EXCEPTION '0007 validation failed: % personal credentials missing owner', invalid_count; END IF;

  SELECT count(*) INTO invalid_count FROM "message_attachments" WHERE "byte_size" <= 0;
  IF invalid_count > 0 THEN RAISE EXCEPTION '0007 validation failed: % attachments with non-positive byte_size', invalid_count; END IF;

  SELECT count(*) INTO invalid_count FROM "usage_events" WHERE "latency_ms" < 0 OR "status" NOT IN ('completed', 'success', 'failed', 'cancelled', 'interrupted');
  IF invalid_count > 0 THEN RAISE EXCEPTION '0007 validation failed: % invalid usage_events rows', invalid_count; END IF;

  SELECT count(*) INTO invalid_count FROM "workspace_ai_limits"
  WHERE "requests_per_user_per_minute" <= 0
     OR "requests_per_workspace_per_minute" <= 0
     OR "max_concurrent_streams_per_user" <= 0
     OR "max_concurrent_streams_per_workspace" <= 0;
  IF invalid_count > 0 THEN RAISE EXCEPTION '0007 validation failed: % workspace_ai_limits with non-positive bounds', invalid_count; END IF;
END $$;

-- 2. Platform administrator column (P25-Q1; server env NEXUS_PLATFORM_ADMIN_USER_IDS remains mandatory gate)
ALTER TABLE "user"
  ADD COLUMN IF NOT EXISTS "platform_role" text NOT NULL DEFAULT 'user';
ALTER TABLE "user" DROP CONSTRAINT IF EXISTS "user_platform_role_chk";
ALTER TABLE "user" ADD CONSTRAINT "user_platform_role_chk"
  CHECK ("platform_role" IN ('user', 'platform_admin'));

-- 3. Non-PII deleted actor attribution columns (D-025)
ALTER TABLE "audit_events"
  ADD COLUMN IF NOT EXISTS "actor_label" text;
ALTER TABLE "usage_events"
  ADD COLUMN IF NOT EXISTS "actor_label" text;

-- 4. Replace blocking ON DELETE RESTRICT user FKs with D-025 hybrid ownership semantics
ALTER TABLE "workspaces"
  ALTER COLUMN "created_by_user_id" DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS "workspaces_created_by_user_id_fkey",
  ADD CONSTRAINT "workspaces_created_by_user_id_fkey"
    FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;

ALTER TABLE "projects"
  ALTER COLUMN "created_by_user_id" DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS "projects_created_by_user_id_fkey",
  ADD CONSTRAINT "projects_created_by_user_id_fkey"
    FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;

ALTER TABLE "provider_credentials"
  ALTER COLUMN "created_by_user_id" DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS "provider_credentials_created_by_user_id_fkey",
  ADD CONSTRAINT "provider_credentials_created_by_user_id_fkey"
    FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;
ALTER TABLE "provider_credentials" DROP CONSTRAINT IF EXISTS "provider_credentials_personal_owner_chk";
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_personal_owner_chk"
  CHECK ("sharing_scope" <> 'personal' OR "created_by_user_id" IS NOT NULL);

ALTER TABLE "conversations"
  DROP CONSTRAINT IF EXISTS "conversations_created_by_user_id_fkey",
  ADD CONSTRAINT "conversations_created_by_user_id_fkey"
    FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE CASCADE;

ALTER TABLE "message_attachments"
  ALTER COLUMN "uploaded_by_user_id" DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS "message_attachments_uploaded_by_user_id_fkey",
  ADD CONSTRAINT "message_attachments_uploaded_by_user_id_fkey"
    FOREIGN KEY ("uploaded_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;

ALTER TABLE "usage_events"
  ALTER COLUMN "user_id" DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS "usage_events_user_id_fkey",
  ADD CONSTRAINT "usage_events_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE SET NULL;

-- 5. Composite & retention performance indexes
CREATE INDEX IF NOT EXISTS "usage_events_ws_user_created_idx"
  ON "usage_events" ("workspace_id", "user_id", "created_at");
CREATE INDEX IF NOT EXISTS "provider_cooldowns_ws_until_idx"
  ON "provider_cooldowns" ("workspace_id", "cooldown_until");
CREATE INDEX IF NOT EXISTS "messages_ws_conv_created_idx"
  ON "messages" ("workspace_id", "conversation_id", "created_at");
CREATE INDEX IF NOT EXISTS "workspace_models_ws_provider_idx"
  ON "workspace_models" ("workspace_id", "provider_key");
CREATE INDEX IF NOT EXISTS "active_stream_slots_ws_user_conv_exp_idx"
  ON "active_stream_slots" ("workspace_id", "user_id", "conversation_id", "expires_at");
CREATE INDEX IF NOT EXISTS "message_attachments_ws_msg_idx"
  ON "message_attachments" ("workspace_id", "message_id");
CREATE INDEX IF NOT EXISTS "verification_expires_idx"
  ON "verification" ("expires_at");
CREATE INDEX IF NOT EXISTS "chat_idempotency_terminal_updated_idx"
  ON "chat_idempotency_records" ("status", "updated_at");

-- 6. Domain & boundary CHECK constraints
ALTER TABLE "workspace_members" DROP CONSTRAINT IF EXISTS "workspace_members_role_chk";
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_role_chk"
  CHECK ("role" IN ('owner', 'admin', 'member', 'viewer'));

ALTER TABLE "projects" DROP CONSTRAINT IF EXISTS "projects_status_chk";
ALTER TABLE "projects" ADD CONSTRAINT "projects_status_chk"
  CHECK ("status" IN ('active', 'paused', 'archived'));

ALTER TABLE "workspace_settings" DROP CONSTRAINT IF EXISTS "workspace_settings_theme_chk";
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_theme_chk"
  CHECK ("theme" IN ('dark', 'light'));
ALTER TABLE "workspace_settings" DROP CONSTRAINT IF EXISTS "workspace_settings_density_chk";
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_density_chk"
  CHECK ("density" IN ('compact', 'comfortable'));
ALTER TABLE "workspace_settings" DROP CONSTRAINT IF EXISTS "workspace_settings_anim_chk";
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_anim_chk"
  CHECK ("animation_intensity" IN ('full', 'subtle', 'none'));

ALTER TABLE "provider_credentials" DROP CONSTRAINT IF EXISTS "provider_credentials_provider_chk";
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_provider_chk"
  CHECK ("provider_key" IN ('nvidia', 'gemini', 'groq', 'openrouter', 'ollama', 'openai_compat', 'test_adapter'));
ALTER TABLE "provider_credentials" DROP CONSTRAINT IF EXISTS "provider_credentials_billing_chk";
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_billing_chk"
  CHECK ("billing_classification" IN ('free_trial', 'free_tier', 'paid', 'local_self_hosted', 'unknown'));
ALTER TABLE "provider_credentials" DROP CONSTRAINT IF EXISTS "provider_credentials_retention_chk";
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_retention_chk"
  CHECK ("data_retention_policy" IN ('zero_data_retention', 'no_training', 'may_retain_for_improvement', 'local_private', 'unknown'));
ALTER TABLE "provider_credentials" DROP CONSTRAINT IF EXISTS "provider_credentials_priority_chk";
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_priority_chk"
  CHECK ("priority" > 0);

ALTER TABLE "workspace_models" DROP CONSTRAINT IF EXISTS "workspace_models_availability_chk";
ALTER TABLE "workspace_models" ADD CONSTRAINT "workspace_models_availability_chk"
  CHECK ("availability_state" IN ('verified', 'unverified', 'deprecated', 'retired'));
ALTER TABLE "workspace_models" DROP CONSTRAINT IF EXISTS "workspace_models_ctx_chk";
ALTER TABLE "workspace_models" ADD CONSTRAINT "workspace_models_ctx_chk"
  CHECK ("context_window" IS NULL OR "context_window" > 0);

ALTER TABLE "workspace_model_capability_evidence" DROP CONSTRAINT IF EXISTS "ws_model_cap_ev_cap_chk";
ALTER TABLE "workspace_model_capability_evidence" ADD CONSTRAINT "ws_model_cap_ev_cap_chk"
  CHECK ("capability" IN ('streaming', 'tools', 'vision', 'structured_output', 'reasoning_effort'));
ALTER TABLE "workspace_model_capability_evidence" DROP CONSTRAINT IF EXISTS "ws_model_cap_ev_state_chk";
ALTER TABLE "workspace_model_capability_evidence" ADD CONSTRAINT "ws_model_cap_ev_state_chk"
  CHECK ("state" IN ('supported', 'unsupported', 'unknown'));
ALTER TABLE "workspace_model_capability_evidence" DROP CONSTRAINT IF EXISTS "ws_model_cap_ev_method_chk";
ALTER TABLE "workspace_model_capability_evidence" ADD CONSTRAINT "ws_model_cap_ev_method_chk"
  CHECK ("verification_method" IN ('live_probe', 'provider_api_metadata', 'curated_docs', 'unverified'));
ALTER TABLE "workspace_model_capability_evidence" DROP CONSTRAINT IF EXISTS "ws_model_cap_ev_latency_chk";
ALTER TABLE "workspace_model_capability_evidence" ADD CONSTRAINT "ws_model_cap_ev_latency_chk"
  CHECK ("measured_latency_ms" IS NULL OR "measured_latency_ms" >= 0);

ALTER TABLE "model_routes" DROP CONSTRAINT IF EXISTS "model_routes_task_chk";
ALTER TABLE "model_routes" ADD CONSTRAINT "model_routes_task_chk"
  CHECK ("task_category" IN ('general', 'website_building', 'planning_review', 'debugging', 'vision', 'fast_classification'));
ALTER TABLE "model_routes" DROP CONSTRAINT IF EXISTS "model_routes_mode_chk";
ALTER TABLE "model_routes" ADD CONSTRAINT "model_routes_mode_chk"
  CHECK ("router_mode" IN ('manual', 'auto', 'best_reasoning', 'coding', 'fast', 'vision', 'local_only', 'cost_optimised'));
ALTER TABLE "model_route_fallbacks" DROP CONSTRAINT IF EXISTS "model_route_fallbacks_order_chk";
ALTER TABLE "model_route_fallbacks" ADD CONSTRAINT "model_route_fallbacks_order_chk"
  CHECK ("priority_order" >= 0);

ALTER TABLE "workspace_ai_limits" DROP CONSTRAINT IF EXISTS "workspace_ai_limits_bounds_chk";
ALTER TABLE "workspace_ai_limits" ADD CONSTRAINT "workspace_ai_limits_bounds_chk"
  CHECK (
    "requests_per_user_per_minute" > 0
    AND "requests_per_workspace_per_minute" > 0
    AND "max_concurrent_streams_per_user" > 0
    AND "max_concurrent_streams_per_workspace" > 0
    AND ("max_output_tokens_cap" IS NULL OR "max_output_tokens_cap" > 0)
  );

ALTER TABLE "conversations" DROP CONSTRAINT IF EXISTS "conversations_visibility_chk";
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_visibility_chk"
  CHECK ("visibility" IN ('private'));
ALTER TABLE "conversations" DROP CONSTRAINT IF EXISTS "conversations_mode_chk";
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_mode_chk"
  CHECK ("router_mode" IN ('manual', 'auto', 'best_reasoning', 'coding', 'fast', 'vision', 'local_only', 'cost_optimised'));

ALTER TABLE "messages" DROP CONSTRAINT IF EXISTS "messages_role_chk";
ALTER TABLE "messages" ADD CONSTRAINT "messages_role_chk"
  CHECK ("role" IN ('system', 'user', 'assistant'));
ALTER TABLE "messages" DROP CONSTRAINT IF EXISTS "messages_status_chk";
ALTER TABLE "messages" ADD CONSTRAINT "messages_status_chk"
  CHECK ("status" IN ('streaming', 'completed', 'interrupted', 'cancelled', 'failed'));
ALTER TABLE "messages" DROP CONSTRAINT IF EXISTS "messages_latency_chk";
ALTER TABLE "messages" ADD CONSTRAINT "messages_latency_chk"
  CHECK ("latency_ms" IS NULL OR "latency_ms" >= 0);

ALTER TABLE "chat_idempotency_records" DROP CONSTRAINT IF EXISTS "chat_idemp_status_chk";
ALTER TABLE "chat_idempotency_records" ADD CONSTRAINT "chat_idemp_status_chk"
  CHECK ("status" IN ('in_progress', 'completed', 'failed', 'cancelled', 'interrupted'));

ALTER TABLE "message_attachments" DROP CONSTRAINT IF EXISTS "message_attachments_size_chk";
ALTER TABLE "message_attachments" ADD CONSTRAINT "message_attachments_size_chk"
  CHECK ("byte_size" > 0);

ALTER TABLE "usage_events" DROP CONSTRAINT IF EXISTS "usage_events_status_chk";
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_status_chk"
  CHECK ("status" IN ('completed', 'success', 'failed', 'cancelled', 'interrupted'));
ALTER TABLE "usage_events" DROP CONSTRAINT IF EXISTS "usage_events_latency_chk";
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_latency_chk"
  CHECK ("latency_ms" >= 0);
