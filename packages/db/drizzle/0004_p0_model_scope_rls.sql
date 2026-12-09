-- Phase 2.5 P0-03: Tighten RLS policies on model, capability evidence, cooldown, and routing tables
-- Ensures workspace_models, workspace_model_capability_evidence, and provider_cooldowns
-- honor provider_credentials.sharing_scope ('personal' strictly private to created_by_user_id),
-- and prevents personal credentials/models from being bound to workspace-wide model_routes/fallbacks.

DROP POLICY IF EXISTS "workspace_models_tenant_isolation" ON "workspace_models";
CREATE POLICY "workspace_models_tenant_isolation" ON "workspace_models"
  USING (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (
      SELECT 1
      FROM "provider_credentials" pc
      WHERE pc."workspace_id" = "workspace_models"."workspace_id"
        AND pc."id" = "workspace_models"."credential_id"
        AND (
          pc."sharing_scope" = 'workspace'
          OR (
            pc."sharing_scope" = 'personal'
            AND pc."created_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
          )
        )
    )
  )
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (
      SELECT 1
      FROM "provider_credentials" pc
      WHERE pc."workspace_id" = "workspace_models"."workspace_id"
        AND pc."id" = "workspace_models"."credential_id"
        AND (
          pc."sharing_scope" = 'workspace'
          OR (
            pc."sharing_scope" = 'personal'
            AND pc."created_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
          )
        )
    )
  );

DROP POLICY IF EXISTS "ws_model_cap_ev_tenant_isolation" ON "workspace_model_capability_evidence";
CREATE POLICY "ws_model_cap_ev_tenant_isolation" ON "workspace_model_capability_evidence"
  USING (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (
      SELECT 1
      FROM "workspace_models" wm
      INNER JOIN "provider_credentials" pc
        ON pc."workspace_id" = wm."workspace_id"
       AND pc."id" = wm."credential_id"
      WHERE wm."workspace_id" = "workspace_model_capability_evidence"."workspace_id"
        AND wm."id" = "workspace_model_capability_evidence"."workspace_model_id"
        AND (
          pc."sharing_scope" = 'workspace'
          OR (
            pc."sharing_scope" = 'personal'
            AND pc."created_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
          )
        )
    )
  )
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (
      SELECT 1
      FROM "workspace_models" wm
      INNER JOIN "provider_credentials" pc
        ON pc."workspace_id" = wm."workspace_id"
       AND pc."id" = wm."credential_id"
      WHERE wm."workspace_id" = "workspace_model_capability_evidence"."workspace_id"
        AND wm."id" = "workspace_model_capability_evidence"."workspace_model_id"
        AND (
          pc."sharing_scope" = 'workspace'
          OR (
            pc."sharing_scope" = 'personal'
            AND pc."created_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
          )
        )
    )
  );

DROP POLICY IF EXISTS "provider_cooldowns_tenant_isolation" ON "provider_cooldowns";
CREATE POLICY "provider_cooldowns_tenant_isolation" ON "provider_cooldowns"
  USING (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (
      SELECT 1
      FROM "provider_credentials" pc
      WHERE pc."workspace_id" = "provider_cooldowns"."workspace_id"
        AND pc."id" = "provider_cooldowns"."credential_id"
        AND (
          pc."sharing_scope" = 'workspace'
          OR (
            pc."sharing_scope" = 'personal'
            AND pc."created_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
          )
        )
    )
  )
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (
      SELECT 1
      FROM "provider_credentials" pc
      WHERE pc."workspace_id" = "provider_cooldowns"."workspace_id"
        AND pc."id" = "provider_cooldowns"."credential_id"
        AND (
          pc."sharing_scope" = 'workspace'
          OR (
            pc."sharing_scope" = 'personal'
            AND pc."created_by_user_id" = NULLIF(current_setting('app.current_user_id', true), '')
          )
        )
    )
  );

DROP POLICY IF EXISTS "model_routes_tenant_isolation" ON "model_routes";
CREATE POLICY "model_routes_tenant_isolation" ON "model_routes"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND (
      "preferred_model_id" IS NULL
      OR EXISTS (
        SELECT 1
        FROM "workspace_models" wm
        INNER JOIN "provider_credentials" pc
          ON pc."workspace_id" = wm."workspace_id"
         AND pc."id" = wm."credential_id"
        WHERE wm."workspace_id" = "model_routes"."workspace_id"
          AND wm."id" = "model_routes"."preferred_model_id"
          AND pc."sharing_scope" = 'workspace'
      )
    )
  );

DROP POLICY IF EXISTS "model_route_fallbacks_tenant_isolation" ON "model_route_fallbacks";
CREATE POLICY "model_route_fallbacks_tenant_isolation" ON "model_route_fallbacks"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK (
    "workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    AND EXISTS (
      SELECT 1
      FROM "workspace_models" wm
      INNER JOIN "provider_credentials" pc
        ON pc."workspace_id" = wm."workspace_id"
       AND pc."id" = wm."credential_id"
      WHERE wm."workspace_id" = "model_route_fallbacks"."workspace_id"
        AND wm."id" = "model_route_fallbacks"."workspace_model_id"
        AND pc."sharing_scope" = 'workspace'
    )
  );
