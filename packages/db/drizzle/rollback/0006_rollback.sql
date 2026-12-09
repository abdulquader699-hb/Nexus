-- Rollback for 0006_p0_temp_chat_ttl.sql

DROP TABLE IF EXISTS "attachment_purge_queue";

DROP INDEX IF EXISTS "conversations_terminated_idx";
DROP INDEX IF EXISTS "conversations_temp_exp_idx";

ALTER TABLE "conversations"
  DROP COLUMN IF EXISTS "terminated_at",
  DROP COLUMN IF EXISTS "temporary_expires_at";
