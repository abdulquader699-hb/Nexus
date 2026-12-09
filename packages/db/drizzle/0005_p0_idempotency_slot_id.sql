-- Phase 2.5 P0-09: Link chat_idempotency_records to the specific active_stream_slots.id
-- Prevents a sibling request's active slot in the same conversation from blocking stale idempotency recovery.

ALTER TABLE "chat_idempotency_records"
  ADD COLUMN IF NOT EXISTS "stream_slot_id" uuid;
