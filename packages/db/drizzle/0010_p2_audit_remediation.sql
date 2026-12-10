-- Phase 2.5 Priority 2 Security Audit Remediation:
-- Allow 'reserved' status on usage_events for atomic advisory-locked D-024 pre-dispatch quota reservations.

DO $$
DECLARE
  invalid_count integer;
BEGIN
  SELECT count(*) INTO invalid_count
  FROM "usage_events"
  WHERE "status" NOT IN ('reserved', 'completed', 'success', 'failed', 'cancelled', 'interrupted');
  IF invalid_count > 0 THEN
    RAISE EXCEPTION '0010 validation failed: % invalid usage_events.status rows', invalid_count;
  END IF;
END $$;

ALTER TABLE "usage_events" DROP CONSTRAINT IF EXISTS "usage_events_status_chk";
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_status_chk"
  CHECK ("status" IN ('reserved', 'completed', 'success', 'failed', 'cancelled', 'interrupted'));
