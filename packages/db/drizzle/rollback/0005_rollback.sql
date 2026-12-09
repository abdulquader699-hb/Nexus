-- Rollback for 0005_p0_idempotency_slot_id.sql

ALTER TABLE "chat_idempotency_records"
  DROP COLUMN IF EXISTS "stream_slot_id";
