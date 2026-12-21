-- Every tenant table gets the same policy; the app role owns nothing and cannot bypass it.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT unnest(ARRAY['members','artifact_versions','idempotency_keys','projects','project_versions',
    'scripts','script_versions','scenes','shots','shot_versions','assets','asset_versions','upload_intents']) LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING (id = nullif(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT ON tenants TO cinemind_app;
GRANT SELECT, INSERT, UPDATE ON members, projects, upload_intents, idempotency_keys TO cinemind_app;
-- Version and registry tables are append-only for the app.
GRANT SELECT, INSERT ON artifact_versions, project_versions, scripts, script_versions, scenes, shots,
  shot_versions, assets, asset_versions TO cinemind_app;
GRANT UPDATE ON scripts TO cinemind_app;
