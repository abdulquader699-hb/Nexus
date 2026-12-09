-- Phase 2.5 Priority 2: Workspace Membership Invitations, Per-Member Platform Permissions,
-- D-024 Opt-In Workspace Platform Policies, Usage Credential Ownership Attribution & Conversation Defaults.

-- 1. Per-member permission to use workspace-allocated platform credentials (D-024)
ALTER TABLE "workspace_members"
  ADD COLUMN IF NOT EXISTS "can_use_platform_credentials" boolean NOT NULL DEFAULT true;

-- 2. Single-use hashed-token workspace invitations
CREATE TABLE IF NOT EXISTS "workspace_invitations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "email" text NOT NULL,
  "role" text NOT NULL DEFAULT 'member',
  "token_hash" text NOT NULL,
  "invited_by_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
  "expires_at" timestamptz NOT NULL,
  "accepted_at" timestamptz,
  "accepted_by_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
  "revoked_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "workspace_invitations_role_chk" CHECK ("role" IN ('admin', 'member', 'viewer'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "workspace_invitations_token_hash_uq"
  ON "workspace_invitations" ("token_hash");

CREATE INDEX IF NOT EXISTS "workspace_invitations_ws_email_idx"
  ON "workspace_invitations" ("workspace_id", lower("email"));

ALTER TABLE "workspace_invitations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workspace_invitations" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "workspace_invitations_select_policy" ON "workspace_invitations";
CREATE POLICY "workspace_invitations_select_policy" ON "workspace_invitations"
  FOR SELECT
  USING (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    OR (
      lower("email") = lower(NULLIF(current_setting('app.current_user_email', true), ''))
      AND "token_hash" = NULLIF(current_setting('app.current_invite_token_hash', true), '')
    )
  );

DROP POLICY IF EXISTS "workspace_invitations_insert_policy" ON "workspace_invitations";
CREATE POLICY "workspace_invitations_insert_policy" ON "workspace_invitations"
  FOR INSERT
  WITH CHECK ("workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), ''));

DROP POLICY IF EXISTS "workspace_invitations_update_policy" ON "workspace_invitations";
CREATE POLICY "workspace_invitations_update_policy" ON "workspace_invitations"
  FOR UPDATE
  USING (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    OR (
      lower("email") = lower(NULLIF(current_setting('app.current_user_email', true), ''))
      AND "token_hash" = NULLIF(current_setting('app.current_invite_token_hash', true), '')
    )
  )
  WITH CHECK (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    OR (
      lower("email") = lower(NULLIF(current_setting('app.current_user_email', true), ''))
      AND "token_hash" = NULLIF(current_setting('app.current_invite_token_hash', true), '')
    )
  );

DROP POLICY IF EXISTS "workspace_invitations_delete_policy" ON "workspace_invitations";
CREATE POLICY "workspace_invitations_delete_policy" ON "workspace_invitations"
  FOR DELETE
  USING ("workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "workspace_invitations" TO nexus_app;

-- 3. D-024 Platform-Managed Credential Governance Policies (default allow_platform_credentials = false)
CREATE TABLE IF NOT EXISTS "workspace_platform_policies" (
  "workspace_id" uuid PRIMARY KEY REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "allow_platform_credentials" boolean NOT NULL DEFAULT false,
  "workspace_opt_out" boolean NOT NULL DEFAULT false,
  "is_suspended" boolean NOT NULL DEFAULT false,
  "suspension_reason" text,
  "suspended_at" timestamptz,
  "allowed_provider_keys" text[],
  "allowed_external_model_ids" text[],
  "daily_request_limit" integer NOT NULL DEFAULT 50,
  "monthly_request_limit" integer NOT NULL DEFAULT 1000,
  "monthly_token_limit" bigint,
  "monthly_spend_cap_usd" numeric(12, 6),
  "per_user_daily_request_limit" integer NOT NULL DEFAULT 25,
  "granted_by_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
  "granted_at" timestamptz,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "ws_platform_pol_daily_req_chk" CHECK ("daily_request_limit" >= 1 AND "daily_request_limit" <= 100000),
  CONSTRAINT "ws_platform_pol_monthly_req_chk" CHECK ("monthly_request_limit" >= 1 AND "monthly_request_limit" <= 5000000),
  CONSTRAINT "ws_platform_pol_monthly_tok_chk" CHECK ("monthly_token_limit" IS NULL OR "monthly_token_limit" >= 1),
  CONSTRAINT "ws_platform_pol_spend_cap_chk" CHECK ("monthly_spend_cap_usd" IS NULL OR "monthly_spend_cap_usd" >= 0),
  CONSTRAINT "ws_platform_pol_user_daily_chk" CHECK ("per_user_daily_request_limit" >= 1 AND "per_user_daily_request_limit" <= 50000)
);

-- Seed conservative disabled-by-default rows for all existing workspaces
INSERT INTO "workspace_platform_policies" ("workspace_id")
SELECT "id" FROM "workspaces"
ON CONFLICT ("workspace_id") DO NOTHING;

ALTER TABLE "workspace_platform_policies" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "workspace_platform_policies" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "workspace_platform_policies_tenant_isolation" ON "workspace_platform_policies";
CREATE POLICY "workspace_platform_policies_tenant_isolation" ON "workspace_platform_policies"
  USING ("workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), ''))
  WITH CHECK ("workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), ''));

GRANT SELECT, INSERT, UPDATE ON TABLE "workspace_platform_policies" TO nexus_app;

-- Enforce D-024 strict separation between workspace admins and platform admins at the DB layer
CREATE OR REPLACE FUNCTION "enforce_workspace_platform_policy_guard"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_setting('app.platform_admin_write', true) = 'true' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.allow_platform_credentials IS TRUE
       OR NEW.is_suspended IS TRUE
       OR NEW.granted_by_user_id IS NOT NULL
       OR NEW.granted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Workspace roles cannot grant platform credentials or override platform policy defaults (D-024).'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF current_setting('app.platform_quota_suspend', true) = 'true'
       AND NEW.allow_platform_credentials IS NOT DISTINCT FROM OLD.allow_platform_credentials
       AND NEW.workspace_opt_out IS NOT DISTINCT FROM OLD.workspace_opt_out
       AND NEW.allowed_provider_keys IS NOT DISTINCT FROM OLD.allowed_provider_keys
       AND NEW.allowed_external_model_ids IS NOT DISTINCT FROM OLD.allowed_external_model_ids
       AND NEW.daily_request_limit IS NOT DISTINCT FROM OLD.daily_request_limit
       AND NEW.monthly_request_limit IS NOT DISTINCT FROM OLD.monthly_request_limit
       AND NEW.monthly_token_limit IS NOT DISTINCT FROM OLD.monthly_token_limit
       AND NEW.monthly_spend_cap_usd IS NOT DISTINCT FROM OLD.monthly_spend_cap_usd
       AND NEW.per_user_daily_request_limit IS NOT DISTINCT FROM OLD.per_user_daily_request_limit
       AND NEW.granted_by_user_id IS NOT DISTINCT FROM OLD.granted_by_user_id
       AND NEW.granted_at IS NOT DISTINCT FROM OLD.granted_at THEN
      RETURN NEW;
    END IF;

    IF NEW.allow_platform_credentials IS DISTINCT FROM OLD.allow_platform_credentials
       OR NEW.is_suspended IS DISTINCT FROM OLD.is_suspended
       OR NEW.suspension_reason IS DISTINCT FROM OLD.suspension_reason
       OR NEW.suspended_at IS DISTINCT FROM OLD.suspended_at
       OR NEW.allowed_provider_keys IS DISTINCT FROM OLD.allowed_provider_keys
       OR NEW.allowed_external_model_ids IS DISTINCT FROM OLD.allowed_external_model_ids
       OR NEW.daily_request_limit IS DISTINCT FROM OLD.daily_request_limit
       OR NEW.monthly_request_limit IS DISTINCT FROM OLD.monthly_request_limit
       OR NEW.monthly_token_limit IS DISTINCT FROM OLD.monthly_token_limit
       OR NEW.monthly_spend_cap_usd IS DISTINCT FROM OLD.monthly_spend_cap_usd
       OR NEW.per_user_daily_request_limit IS DISTINCT FROM OLD.per_user_daily_request_limit
       OR NEW.granted_by_user_id IS DISTINCT FROM OLD.granted_by_user_id
       OR NEW.granted_at IS DISTINCT FROM OLD.granted_at THEN
      RAISE EXCEPTION 'Only authorized platform administrators may grant platform credentials or modify quotas (D-024).'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "trg_enforce_workspace_platform_policy_guard" ON "workspace_platform_policies";
CREATE TRIGGER "trg_enforce_workspace_platform_policy_guard"
  BEFORE INSERT OR UPDATE ON "workspace_platform_policies"
  FOR EACH ROW EXECUTE FUNCTION "enforce_workspace_platform_policy_guard"();

-- 4. Track credential ownership ('workspace', 'personal', 'platform') on usage_events for D-024 budget metering
ALTER TABLE "usage_events"
  ADD COLUMN IF NOT EXISTS "credential_ownership" text NOT NULL DEFAULT 'workspace';

ALTER TABLE "usage_events" DROP CONSTRAINT IF EXISTS "usage_events_cred_ownership_chk";
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_cred_ownership_chk"
  CHECK ("credential_ownership" IN ('workspace', 'personal', 'platform'));

CREATE INDEX IF NOT EXISTS "usage_events_ws_own_created_idx"
  ON "usage_events" ("workspace_id", "credential_ownership", "created_at");

-- 5. Persist per-conversation inference parameter defaults
ALTER TABLE "conversations"
  ADD COLUMN IF NOT EXISTS "default_parameters" jsonb;
