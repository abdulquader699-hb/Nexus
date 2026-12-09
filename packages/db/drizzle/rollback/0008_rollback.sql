-- Rollback for 0008_p1_workspace_lifecycle.sql

ALTER TABLE "attachment_purge_queue"
  DROP CONSTRAINT IF EXISTS "attachment_purge_queue_reason_chk",
  DROP COLUMN IF EXISTS "reason";

DROP INDEX IF EXISTS "security_audit_events_created_idx";
DROP TABLE IF EXISTS "security_audit_events";

DROP INDEX IF EXISTS "deletion_tombstones_type_hash_uq";
DROP TABLE IF EXISTS "deletion_tombstones";

DROP INDEX IF EXISTS "workspaces_lifecycle_grace_idx";
ALTER TABLE "workspaces"
  DROP CONSTRAINT IF EXISTS "workspaces_lifecycle_state_chk",
  DROP COLUMN IF EXISTS "deletion_requested_by_user_id",
  DROP COLUMN IF EXISTS "grace_expires_at",
  DROP COLUMN IF EXISTS "deletion_requested_at",
  DROP COLUMN IF EXISTS "lifecycle_state";
