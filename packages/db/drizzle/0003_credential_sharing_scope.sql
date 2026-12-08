-- Stage 4 additive security hardening: distinguish personal vs workspace-shared credentials
-- Platform-owned credentials remain strictly server/env-scoped and cannot exist as user-listed DB rows.

ALTER TABLE "provider_credentials"
  ADD COLUMN IF NOT EXISTS "sharing_scope" text NOT NULL DEFAULT 'workspace';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'provider_credentials_sharing_scope_chk'
  ) THEN
    ALTER TABLE "provider_credentials"
      ADD CONSTRAINT "provider_credentials_sharing_scope_chk"
      CHECK ("sharing_scope" IN ('personal', 'workspace'));
  END IF;
END
$$;

-- Tighten RLS: personal credentials are strictly private to created_by_user_id; workspace credentials are scoped to the workspace
DROP POLICY IF EXISTS "provider_credentials_tenant_isolation" ON "provider_credentials";
CREATE POLICY "provider_credentials_tenant_isolation" ON "provider_credentials"
  USING (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND (
      "sharing_scope" = 'workspace'
      OR (
        "sharing_scope" = 'personal'
        AND "created_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
      )
    )
  )
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND "sharing_scope" IN ('personal', 'workspace')
    AND (
      "sharing_scope" = 'workspace'
      OR "created_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
    )
  );
