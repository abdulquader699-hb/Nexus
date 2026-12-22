-- Phase 3 Stage 3.2 Increment 2: Durable T2/T3 Approval Queue & Non-Destructive Git Checkpoints
-- Enforces composite tenant-scoped foreign keys and FORCE ROW LEVEL SECURITY for nexus_app.

CREATE TABLE IF NOT EXISTS "human_approval_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "project_id" uuid NOT NULL,
  "user_id" text NOT NULL,
  "device_id" uuid NOT NULL,
  "action_kind" text NOT NULL,
  "risk_tier" text NOT NULL DEFAULT 'T2',
  "payload_sha256" text NOT NULL,
  "summary" text NOT NULL,
  "target_label" text NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "execution_outcome" text NOT NULL DEFAULT 'pending',
  "execution_error" text,
  "claim_token" text,
  "decision_reason" text,
  "expires_at" timestamptz NOT NULL,
  "decided_at" timestamptz,
  "claimed_at" timestamptz,
  "consumed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "human_approval_requests_kind_chk" CHECK ("action_kind" IN (
    'fs_delete',
    'git_discard',
    'git_reset',
    'git_branch_delete',
    'git_switch_discard',
    'git_checkpoint_restore',
    'structured_exec'
  )),
  CONSTRAINT "human_approval_requests_tier_chk" CHECK ("risk_tier" IN ('T2', 'T3')),
  CONSTRAINT "human_approval_requests_sha_len_chk" CHECK (char_length("payload_sha256") = 64),
  CONSTRAINT "human_approval_requests_status_chk" CHECK ("status" IN (
    'pending',
    'approved',
    'executing',
    'consumed',
    'denied',
    'expired'
  )),
  CONSTRAINT "human_approval_requests_outcome_chk" CHECK ("execution_outcome" IN (
    'pending',
    'succeeded',
    'failed',
    'ambiguous_disconnect'
  )),
  CONSTRAINT "human_approval_requests_project_fk"
    FOREIGN KEY ("workspace_id", "project_id")
    REFERENCES "projects" ("workspace_id", "id") ON DELETE CASCADE,
  CONSTRAINT "human_approval_requests_device_fk"
    FOREIGN KEY ("workspace_id", "user_id", "device_id")
    REFERENCES "companion_devices" ("workspace_id", "user_id", "id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "human_approval_requests_ws_proj_user_idx"
  ON "human_approval_requests" ("workspace_id", "project_id", "user_id", "created_at");

ALTER TABLE "human_approval_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "human_approval_requests" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "human_approval_requests_tenant_user_policy" ON "human_approval_requests";
CREATE POLICY "human_approval_requests_tenant_user_policy" ON "human_approval_requests"
  USING (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  )
  WITH CHECK (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "human_approval_requests" TO nexus_app;

-- Non-destructive workstation Git checkpoints tracked per (workspace, project, user, device)
CREATE TABLE IF NOT EXISTS "git_checkpoints" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "project_id" uuid NOT NULL,
  "user_id" text NOT NULL,
  "device_id" uuid NOT NULL,
  "label" text NOT NULL,
  "note" text,
  "git_ref" text NOT NULL,
  "commit_sha" text NOT NULL,
  "base_head_sha" text NOT NULL,
  "branch_name" text NOT NULL,
  "checkpoint_kind" text NOT NULL DEFAULT 'manual',
  "has_staged_changes" boolean NOT NULL DEFAULT false,
  "has_unstaged_changes" boolean NOT NULL DEFAULT false,
  "untracked_file_count" integer NOT NULL DEFAULT 0,
  "status" text NOT NULL DEFAULT 'active',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "restored_at" timestamptz,
  CONSTRAINT "git_checkpoints_kind_chk" CHECK ("checkpoint_kind" IN ('manual', 'pre_restore_auto')),
  CONSTRAINT "git_checkpoints_status_chk" CHECK ("status" IN ('active', 'restored', 'deleted')),
  CONSTRAINT "git_checkpoints_commit_sha_len_chk" CHECK (char_length("commit_sha") BETWEEN 40 AND 64),
  CONSTRAINT "git_checkpoints_head_sha_len_chk" CHECK (char_length("base_head_sha") BETWEEN 40 AND 64),
  CONSTRAINT "git_checkpoints_untracked_chk" CHECK ("untracked_file_count" >= 0),
  CONSTRAINT "git_checkpoints_project_fk"
    FOREIGN KEY ("workspace_id", "project_id")
    REFERENCES "projects" ("workspace_id", "id") ON DELETE CASCADE,
  CONSTRAINT "git_checkpoints_device_fk"
    FOREIGN KEY ("workspace_id", "user_id", "device_id")
    REFERENCES "companion_devices" ("workspace_id", "user_id", "id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "git_checkpoints_ws_proj_user_ref_uq"
  ON "git_checkpoints" ("workspace_id", "project_id", "user_id", "git_ref");

CREATE INDEX IF NOT EXISTS "git_checkpoints_ws_proj_user_idx"
  ON "git_checkpoints" ("workspace_id", "project_id", "user_id", "created_at");

ALTER TABLE "git_checkpoints" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "git_checkpoints" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "git_checkpoints_tenant_user_policy" ON "git_checkpoints";
CREATE POLICY "git_checkpoints_tenant_user_policy" ON "git_checkpoints"
  USING (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  )
  WITH CHECK (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "git_checkpoints" TO nexus_app;
