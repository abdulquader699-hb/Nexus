-- Rollback for 0013_p3_approval_replay_payload.sql

ALTER TABLE "human_approval_requests"
  DROP COLUMN IF EXISTS "replay_payload";
