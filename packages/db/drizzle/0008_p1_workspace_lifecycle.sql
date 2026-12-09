-- Phase 2.5 Priority 1 Step 2: Workspace & Account Lifecycle (D-025),
-- Durable Deletion Tombstones, Security Audit Retention, and Attachment Purge Queue Extension.

-- 1. Five-stage workspace deletion lifecycle columns
ALTER TABLE "workspaces"
  ADD COLUMN IF NOT EXISTS "lifecycle_state" text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS "deletion_requested_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "grace_expires_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "deletion_requested_by_user_id" text REFERENCES "user"("id") ON DELETE SET NULL;

ALTER TABLE "workspaces" DROP CONSTRAINT IF EXISTS "workspaces_lifecycle_state_chk";
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_lifecycle_state_chk"
  CHECK ("lifecycle_state" IN ('active', 'deletion_requested', 'grace_period', 'purging', 'deleted'));

CREATE INDEX IF NOT EXISTS "workspaces_lifecycle_grace_idx"
  ON "workspaces" ("lifecycle_state", "grace_expires_at")
  WHERE "lifecycle_state" IN ('deletion_requested', 'grace_period', 'purging');

-- 2. Non-PII deletion tombstones (mirrored with external FileDeletionLedger for anti-resurrection)
CREATE TABLE IF NOT EXISTS "deletion_tombstones" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "entity_type" text NOT NULL,
  "entity_id" text NOT NULL,
  "entity_id_hash" text NOT NULL,
  "state" text NOT NULL,
  "requested_at" timestamptz,
  "purged_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "deletion_tombstones_type_chk" CHECK ("entity_type" IN ('user', 'workspace')),
  CONSTRAINT "deletion_tombstones_state_chk" CHECK ("state" IN ('purging', 'purged', 'deleted'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "deletion_tombstones_type_hash_uq"
  ON "deletion_tombstones" ("entity_type", "entity_id_hash");

GRANT SELECT, INSERT, UPDATE ON TABLE "deletion_tombstones" TO nexus_app;

-- 3. Durable security audit events (retained across workspace purge & account deletion with PII redaction)
CREATE TABLE IF NOT EXISTS "security_audit_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE SET NULL,
  "actor_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
  "actor_user_id_hash" text,
  "actor_label" text,
  "action" text NOT NULL,
  "resource_type" text NOT NULL,
  "resource_id" text,
  "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "security_audit_events_created_idx"
  ON "security_audit_events" ("created_at");

GRANT SELECT, INSERT, UPDATE ON TABLE "security_audit_events" TO nexus_app;

-- 4. Reuse existing attachment_purge_queue from P0-12 with explicit lifecycle attribution
ALTER TABLE "attachment_purge_queue"
  ADD COLUMN IF NOT EXISTS "reason" text NOT NULL DEFAULT 'conversation_purge';

ALTER TABLE "attachment_purge_queue" DROP CONSTRAINT IF EXISTS "attachment_purge_queue_reason_chk";
ALTER TABLE "attachment_purge_queue" ADD CONSTRAINT "attachment_purge_queue_reason_chk"
  CHECK ("reason" IN ('conversation_purge', 'orphan_attachment', 'user_deletion', 'workspace_deletion', 'restore_reconcile'));
