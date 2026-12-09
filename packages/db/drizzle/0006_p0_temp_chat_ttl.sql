-- Phase 2.5 P0-12: Temporary conversation 24h inactivity TTL, immediate End Session revocation,
-- and durable retryable attachment blob purge queue.

ALTER TABLE "conversations"
  ADD COLUMN IF NOT EXISTS "temporary_expires_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "terminated_at" timestamptz;

UPDATE "conversations"
SET "temporary_expires_at" = COALESCE("temporary_expires_at", "updated_at" + interval '24 hours')
WHERE "is_temporary" = true AND "temporary_expires_at" IS NULL;

CREATE INDEX IF NOT EXISTS "conversations_temp_exp_idx"
  ON "conversations" ("is_temporary", "temporary_expires_at")
  WHERE "is_temporary" = true;

CREATE INDEX IF NOT EXISTS "conversations_terminated_idx"
  ON "conversations" ("terminated_at")
  WHERE "terminated_at" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "attachment_purge_queue" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "attachment_id" uuid NOT NULL,
  "storage_key" text NOT NULL,
  "attempts" integer NOT NULL DEFAULT 0,
  "next_attempt_at" timestamptz NOT NULL DEFAULT now(),
  "last_error" text,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "attachment_purge_queue_next_idx"
  ON "attachment_purge_queue" ("next_attempt_at", "attempts");

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "attachment_purge_queue" TO nexus_app;
