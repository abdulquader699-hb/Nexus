-- Rollback for 0007_p1_hardening.sql
-- Note: Re-enabling NOT NULL on FKs requires no NULL creator/user rows remain in the target tables.

ALTER TABLE "usage_events"
  DROP CONSTRAINT IF EXISTS "usage_events_latency_chk",
  DROP CONSTRAINT IF EXISTS "usage_events_status_chk";
ALTER TABLE "message_attachments" DROP CONSTRAINT IF EXISTS "message_attachments_size_chk";
ALTER TABLE "chat_idempotency_records" DROP CONSTRAINT IF EXISTS "chat_idemp_status_chk";
ALTER TABLE "messages"
  DROP CONSTRAINT IF EXISTS "messages_latency_chk",
  DROP CONSTRAINT IF EXISTS "messages_status_chk",
  DROP CONSTRAINT IF EXISTS "messages_role_chk";
ALTER TABLE "conversations"
  DROP CONSTRAINT IF EXISTS "conversations_mode_chk",
  DROP CONSTRAINT IF EXISTS "conversations_visibility_chk";
ALTER TABLE "workspace_ai_limits" DROP CONSTRAINT IF EXISTS "workspace_ai_limits_bounds_chk";
ALTER TABLE "model_route_fallbacks" DROP CONSTRAINT IF EXISTS "model_route_fallbacks_order_chk";
ALTER TABLE "model_routes"
  DROP CONSTRAINT IF EXISTS "model_routes_mode_chk",
  DROP CONSTRAINT IF EXISTS "model_routes_task_chk";
ALTER TABLE "workspace_model_capability_evidence"
  DROP CONSTRAINT IF EXISTS "ws_model_cap_ev_latency_chk",
  DROP CONSTRAINT IF EXISTS "ws_model_cap_ev_method_chk",
  DROP CONSTRAINT IF EXISTS "ws_model_cap_ev_state_chk",
  DROP CONSTRAINT IF EXISTS "ws_model_cap_ev_cap_chk";
ALTER TABLE "workspace_models"
  DROP CONSTRAINT IF EXISTS "workspace_models_ctx_chk",
  DROP CONSTRAINT IF EXISTS "workspace_models_availability_chk";
ALTER TABLE "provider_credentials"
  DROP CONSTRAINT IF EXISTS "provider_credentials_priority_chk",
  DROP CONSTRAINT IF EXISTS "provider_credentials_retention_chk",
  DROP CONSTRAINT IF EXISTS "provider_credentials_billing_chk",
  DROP CONSTRAINT IF EXISTS "provider_credentials_provider_chk",
  DROP CONSTRAINT IF EXISTS "provider_credentials_personal_owner_chk";
ALTER TABLE "workspace_settings"
  DROP CONSTRAINT IF EXISTS "workspace_settings_anim_chk",
  DROP CONSTRAINT IF EXISTS "workspace_settings_density_chk",
  DROP CONSTRAINT IF EXISTS "workspace_settings_theme_chk";
ALTER TABLE "projects" DROP CONSTRAINT IF EXISTS "projects_status_chk";
ALTER TABLE "workspace_members" DROP CONSTRAINT IF EXISTS "workspace_members_role_chk";

DROP INDEX IF EXISTS "chat_idempotency_terminal_updated_idx";
DROP INDEX IF EXISTS "verification_expires_idx";
DROP INDEX IF EXISTS "message_attachments_ws_msg_idx";
DROP INDEX IF EXISTS "active_stream_slots_ws_user_conv_exp_idx";
DROP INDEX IF EXISTS "workspace_models_ws_provider_idx";
DROP INDEX IF EXISTS "messages_ws_conv_created_idx";
DROP INDEX IF EXISTS "provider_cooldowns_ws_until_idx";
DROP INDEX IF EXISTS "usage_events_ws_user_created_idx";

ALTER TABLE "usage_events"
  DROP CONSTRAINT IF EXISTS "usage_events_user_id_fkey",
  ADD CONSTRAINT "usage_events_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "usage_events" ALTER COLUMN "user_id" SET NOT NULL;

ALTER TABLE "message_attachments"
  DROP CONSTRAINT IF EXISTS "message_attachments_uploaded_by_user_id_fkey",
  ADD CONSTRAINT "message_attachments_uploaded_by_user_id_fkey"
    FOREIGN KEY ("uploaded_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "message_attachments" ALTER COLUMN "uploaded_by_user_id" SET NOT NULL;

ALTER TABLE "conversations"
  DROP CONSTRAINT IF EXISTS "conversations_created_by_user_id_fkey",
  ADD CONSTRAINT "conversations_created_by_user_id_fkey"
    FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT;

ALTER TABLE "provider_credentials"
  DROP CONSTRAINT IF EXISTS "provider_credentials_created_by_user_id_fkey",
  ADD CONSTRAINT "provider_credentials_created_by_user_id_fkey"
    FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "provider_credentials" ALTER COLUMN "created_by_user_id" SET NOT NULL;

ALTER TABLE "projects"
  DROP CONSTRAINT IF EXISTS "projects_created_by_user_id_fkey",
  ADD CONSTRAINT "projects_created_by_user_id_fkey"
    FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "projects" ALTER COLUMN "created_by_user_id" SET NOT NULL;

ALTER TABLE "workspaces"
  DROP CONSTRAINT IF EXISTS "workspaces_created_by_user_id_fkey",
  ADD CONSTRAINT "workspaces_created_by_user_id_fkey"
    FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT;
ALTER TABLE "workspaces" ALTER COLUMN "created_by_user_id" SET NOT NULL;

ALTER TABLE "usage_events" DROP COLUMN IF EXISTS "actor_label";
ALTER TABLE "audit_events" DROP COLUMN IF EXISTS "actor_label";
ALTER TABLE "user"
  DROP CONSTRAINT IF EXISTS "user_platform_role_chk",
  DROP COLUMN IF EXISTS "platform_role";
