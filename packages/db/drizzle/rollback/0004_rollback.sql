-- Rollback for 0004_p0_model_scope_rls.sql (restores 0002 workspace-only RLS policies)

DROP POLICY IF EXISTS "workspace_models_tenant_isolation" ON "workspace_models";
CREATE POLICY "workspace_models_tenant_isolation" ON "workspace_models"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS "ws_model_cap_ev_tenant_isolation" ON "workspace_model_capability_evidence";
CREATE POLICY "ws_model_cap_ev_tenant_isolation" ON "workspace_model_capability_evidence"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS "provider_cooldowns_tenant_isolation" ON "provider_cooldowns";
CREATE POLICY "provider_cooldowns_tenant_isolation" ON "provider_cooldowns"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS "model_routes_tenant_isolation" ON "model_routes";
CREATE POLICY "model_routes_tenant_isolation" ON "model_routes"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);

DROP POLICY IF EXISTS "model_route_fallbacks_tenant_isolation" ON "model_route_fallbacks";
CREATE POLICY "model_route_fallbacks_tenant_isolation" ON "model_route_fallbacks"
  USING ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK ("workspace_id" = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid);
