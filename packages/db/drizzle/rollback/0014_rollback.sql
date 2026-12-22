-- Rollback for 0014_p3_approval_replay_ciphertext.sql

ALTER TABLE "human_approval_requests"
  DROP CONSTRAINT IF EXISTS "human_approval_requests_terminal_replay_cleared_chk";

ALTER TABLE "human_approval_requests"
  DROP COLUMN IF EXISTS "replay_key_version",
  DROP COLUMN IF EXISTS "replay_encryption_version",
  DROP COLUMN IF EXISTS "replay_payload_enc";
