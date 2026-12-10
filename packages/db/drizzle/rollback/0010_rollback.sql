-- Rollback for 0010_p2_audit_remediation.sql

UPDATE "usage_events"
SET "status" = 'interrupted'
WHERE "status" = 'reserved';

ALTER TABLE "usage_events" DROP CONSTRAINT IF EXISTS "usage_events_status_chk";
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_status_chk"
  CHECK ("status" IN ('completed', 'success', 'failed', 'cancelled', 'interrupted'));
