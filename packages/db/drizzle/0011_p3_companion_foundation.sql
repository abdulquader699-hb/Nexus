-- Phase 3 Stage 3.1: Local Companion Foundation
-- Pairings, private per-user Ed25519 devices (D-030), per-user project-local bindings,
-- and foundational terminal session tracking with FORCE RLS under nexus_app.

CREATE TABLE IF NOT EXISTS "companion_pairings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "token_hash" text NOT NULL,
  "sas_code" text NOT NULL,
  "device_name" text,
  "os_platform" text,
  "companion_version" text,
  "public_key_pem" text,
  "key_fingerprint" text,
  "status" text NOT NULL DEFAULT 'pending',
  "expires_at" timestamptz NOT NULL,
  "confirmed_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "companion_pairings_os_chk" CHECK ("os_platform" IS NULL OR "os_platform" IN ('win32', 'linux', 'darwin')),
  CONSTRAINT "companion_pairings_status_chk" CHECK ("status" IN ('pending', 'awaiting_confirm', 'confirmed', 'expired', 'revoked'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "companion_pairings_token_hash_uq"
  ON "companion_pairings" ("token_hash");

CREATE INDEX IF NOT EXISTS "companion_pairings_ws_user_idx"
  ON "companion_pairings" ("workspace_id", "user_id", "created_at");

ALTER TABLE "companion_pairings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "companion_pairings" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "companion_pairings_select_policy" ON "companion_pairings";
CREATE POLICY "companion_pairings_select_policy" ON "companion_pairings"
  FOR SELECT
  USING (
    (
      "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
      AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR "token_hash" = NULLIF(current_setting('app.current_pairing_token_hash', true), '')
  );

DROP POLICY IF EXISTS "companion_pairings_insert_policy" ON "companion_pairings";
CREATE POLICY "companion_pairings_insert_policy" ON "companion_pairings"
  FOR INSERT
  WITH CHECK (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

DROP POLICY IF EXISTS "companion_pairings_update_policy" ON "companion_pairings";
CREATE POLICY "companion_pairings_update_policy" ON "companion_pairings"
  FOR UPDATE
  USING (
    (
      "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
      AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR "token_hash" = NULLIF(current_setting('app.current_pairing_token_hash', true), '')
  )
  WITH CHECK (
    (
      "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
      AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR "token_hash" = NULLIF(current_setting('app.current_pairing_token_hash', true), '')
  );

DROP POLICY IF EXISTS "companion_pairings_delete_policy" ON "companion_pairings";
CREATE POLICY "companion_pairings_delete_policy" ON "companion_pairings"
  FOR DELETE
  USING (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "companion_pairings" TO nexus_app;

-- Private per-user paired Companion devices (D-030: owner-scoped under FORCE RLS)
CREATE TABLE IF NOT EXISTS "companion_devices" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "device_name" text NOT NULL,
  "os_platform" text NOT NULL,
  "public_key_pem" text NOT NULL,
  "key_fingerprint" text NOT NULL,
  "status" text NOT NULL DEFAULT 'active',
  "last_seen_at" timestamptz,
  "revoked_at" timestamptz,
  "revoked_reason" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "companion_devices_os_chk" CHECK ("os_platform" IN ('win32', 'linux', 'darwin')),
  CONSTRAINT "companion_devices_status_chk" CHECK ("status" IN ('active', 'revoked')),
  CONSTRAINT "companion_devices_ws_user_id_uq" UNIQUE ("workspace_id", "user_id", "id")
);

CREATE INDEX IF NOT EXISTS "companion_devices_ws_user_idx"
  ON "companion_devices" ("workspace_id", "user_id", "created_at");

ALTER TABLE "companion_devices" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "companion_devices" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "companion_devices_select_policy" ON "companion_devices";
CREATE POLICY "companion_devices_select_policy" ON "companion_devices"
  FOR SELECT
  USING (
    (
      "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
      AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR (
      "id"::text = NULLIF(current_setting('app.companion_auth_device_id', true), '')
      AND "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    )
  );

DROP POLICY IF EXISTS "companion_devices_insert_policy" ON "companion_devices";
CREATE POLICY "companion_devices_insert_policy" ON "companion_devices"
  FOR INSERT
  WITH CHECK (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

DROP POLICY IF EXISTS "companion_devices_update_policy" ON "companion_devices";
CREATE POLICY "companion_devices_update_policy" ON "companion_devices"
  FOR UPDATE
  USING (
    (
      "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
      AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR (
      "id"::text = NULLIF(current_setting('app.companion_auth_device_id', true), '')
      AND "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    )
  )
  WITH CHECK (
    (
      "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
      AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
    )
    OR (
      "id"::text = NULLIF(current_setting('app.companion_auth_device_id', true), '')
      AND "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    )
  );

DROP POLICY IF EXISTS "companion_devices_delete_policy" ON "companion_devices";
CREATE POLICY "companion_devices_delete_policy" ON "companion_devices"
  FOR DELETE
  USING (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "companion_devices" TO nexus_app;

-- Private per-user, per-project local workstation bindings (D-026, D-030)
CREATE TABLE IF NOT EXISTS "project_local_bindings" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "project_id" uuid NOT NULL,
  "user_id" text NOT NULL,
  "device_id" uuid NOT NULL,
  "execution_mode" text NOT NULL DEFAULT 'windows_native',
  "wsl_distro" text,
  "root_path_hash" text NOT NULL,
  "display_root_label" text NOT NULL,
  "is_active" boolean NOT NULL DEFAULT true,
  "last_verified_at" timestamptz,
  "revoked_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "project_local_bindings_mode_chk" CHECK ("execution_mode" IN ('windows_native', 'wsl2_ubuntu_2404')),
  CONSTRAINT "project_local_bindings_distro_chk" CHECK ("wsl_distro" IS NULL OR "wsl_distro" IN ('Ubuntu-24.04')),
  CONSTRAINT "project_local_bindings_hash_len_chk" CHECK (char_length("root_path_hash") = 64),
  CONSTRAINT "project_local_bindings_project_fk"
    FOREIGN KEY ("workspace_id", "project_id")
    REFERENCES "projects" ("workspace_id", "id") ON DELETE CASCADE,
  CONSTRAINT "project_local_bindings_device_fk"
    FOREIGN KEY ("workspace_id", "user_id", "device_id")
    REFERENCES "companion_devices" ("workspace_id", "user_id", "id") ON DELETE CASCADE,
  CONSTRAINT "project_local_bindings_unique_uq"
    UNIQUE ("workspace_id", "project_id", "user_id", "device_id")
);

CREATE INDEX IF NOT EXISTS "project_local_bindings_ws_proj_user_idx"
  ON "project_local_bindings" ("workspace_id", "project_id", "user_id");

ALTER TABLE "project_local_bindings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "project_local_bindings" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "project_local_bindings_tenant_user_policy" ON "project_local_bindings";
CREATE POLICY "project_local_bindings_tenant_user_policy" ON "project_local_bindings"
  USING (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  )
  WITH CHECK (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "project_local_bindings" TO nexus_app;

-- Foundational terminal/PTY session registry (full terminal UI in Stage 3.2)
CREATE TABLE IF NOT EXISTS "terminal_sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL,
  "project_id" uuid NOT NULL,
  "user_id" text NOT NULL,
  "device_id" uuid NOT NULL,
  "shell_type" text NOT NULL DEFAULT 'powershell',
  "status" text NOT NULL DEFAULT 'starting',
  "exit_code" integer,
  "started_at" timestamptz NOT NULL DEFAULT now(),
  "ended_at" timestamptz,
  CONSTRAINT "terminal_sessions_shell_chk" CHECK ("shell_type" IN ('powershell', 'wsl2_bash')),
  CONSTRAINT "terminal_sessions_status_chk" CHECK ("status" IN ('starting', 'active', 'closed', 'terminated', 'failed')),
  CONSTRAINT "terminal_sessions_project_fk"
    FOREIGN KEY ("workspace_id", "project_id")
    REFERENCES "projects" ("workspace_id", "id") ON DELETE CASCADE,
  CONSTRAINT "terminal_sessions_device_fk"
    FOREIGN KEY ("workspace_id", "user_id", "device_id")
    REFERENCES "companion_devices" ("workspace_id", "user_id", "id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "terminal_sessions_ws_user_idx"
  ON "terminal_sessions" ("workspace_id", "user_id", "started_at");

ALTER TABLE "terminal_sessions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "terminal_sessions" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "terminal_sessions_tenant_user_policy" ON "terminal_sessions";
CREATE POLICY "terminal_sessions_tenant_user_policy" ON "terminal_sessions"
  USING (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  )
  WITH CHECK (
    "workspace_id"::text = NULLIF(current_setting('app.current_workspace_id', true), '')
    AND "user_id" = NULLIF(current_setting('app.current_user_id', true), '')
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "terminal_sessions" TO nexus_app;
