-- Rollback for 0009_p2_invites_and_platform_policies.sql

ALTER TABLE "conversations" DROP COLUMN IF EXISTS "default_parameters";

DROP INDEX IF EXISTS "usage_events_ws_own_created_idx";
ALTER TABLE "usage_events" DROP CONSTRAINT IF EXISTS "usage_events_cred_ownership_chk";
ALTER TABLE "usage_events" DROP COLUMN IF EXISTS "credential_ownership";

DROP TRIGGER IF EXISTS "trg_enforce_workspace_platform_policy_guard" ON "workspace_platform_policies";
DROP FUNCTION IF EXISTS "enforce_workspace_platform_policy_guard"();
DROP TABLE IF EXISTS "workspace_platform_policies";

DROP TABLE IF EXISTS "workspace_invitations";

ALTER TABLE "workspace_members" DROP COLUMN IF EXISTS "can_use_platform_credentials";
