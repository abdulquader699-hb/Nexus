-- Phase 3 Stage 3.2 Increment 2 P1 Remediation:
-- Encrypt approval replay payloads at rest using AES-256-GCM (enc:v1:k...)
-- and enforce terminal-state erasure via database CHECK constraint.

ALTER TABLE "human_approval_requests"
  ADD COLUMN IF NOT EXISTS "replay_payload_enc" text;

ALTER TABLE "human_approval_requests"
  ADD COLUMN IF NOT EXISTS "replay_encryption_version" integer;

ALTER TABLE "human_approval_requests"
  ADD COLUMN IF NOT EXISTS "replay_key_version" integer;

-- Scrub stale or already-terminal legacy plaintext replay payloads safely
-- while preserving active non-expired pending/approved approval records.
UPDATE "human_approval_requests"
  SET
    "replay_payload" = NULL,
    "replay_payload_enc" = NULL,
    "replay_encryption_version" = NULL,
    "replay_key_version" = NULL
  WHERE
    "status" NOT IN ('pending', 'approved', 'executing')
    OR ("status" IN ('pending', 'approved') AND "expires_at" <= now());

ALTER TABLE "human_approval_requests"
  DROP CONSTRAINT IF EXISTS "human_approval_requests_terminal_replay_cleared_chk";

ALTER TABLE "human_approval_requests"
  ADD CONSTRAINT "human_approval_requests_terminal_replay_cleared_chk"
  CHECK (
    "status" IN ('pending', 'approved', 'executing')
    OR (
      "replay_payload" IS NULL
      AND "replay_payload_enc" IS NULL
      AND "replay_encryption_version" IS NULL
      AND "replay_key_version" IS NULL
    )
  );
