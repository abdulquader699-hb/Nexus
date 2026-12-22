-- Phase 3 Stage 3.2 Increment 2 Remediation: Persist sanitized replay payload for post-reload T2/T3 execution.
-- Never stores secrets; execution always re-validates payload_sha256, live RBAC, and active bindings.

ALTER TABLE "human_approval_requests"
  ADD COLUMN IF NOT EXISTS "replay_payload" jsonb;
