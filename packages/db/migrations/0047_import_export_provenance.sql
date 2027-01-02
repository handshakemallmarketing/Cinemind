-- CM-005: which shot version a render was made for (written by the server after checking the shot, never read from the request body),
-- the receipt of importing a result as media, and private exports as one more kind of production decision.
CREATE TABLE inference_shot_bindings (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  request_id uuid NOT NULL,
  project_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  shot_version_id uuid NOT NULL REFERENCES artifact_versions(id),
  bound_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, request_id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES inference_requests(tenant_id, id)
);
CREATE TABLE media_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  request_id uuid NOT NULL,
  asset_version_id uuid NOT NULL REFERENCES asset_versions(id),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  checkpoint_id uuid,
  attempts integer NOT NULL,
  synthetic boolean NOT NULL CHECK (synthetic),   -- there is no live output to import; the column makes the classification part of the record
  imported_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, request_id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES inference_requests(tenant_id, id)
);
ALTER TABLE production_decisions DROP CONSTRAINT production_decisions_kind_check;
ALTER TABLE production_decisions ADD CONSTRAINT production_decisions_kind_check CHECK (kind IN ('render_authorization','film_approval','private_export'));
CREATE UNIQUE INDEX one_live_export_per_film ON production_decisions (tenant_id, subject_id, subject_hash) WHERE kind = 'private_export';
CREATE FUNCTION production_decision_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'PRODUCTION_DECISION_IMMUTABLE: decisions are only taken back by a revocation'; END $$;
CREATE TRIGGER production_decisions_immutable BEFORE UPDATE OR DELETE ON production_decisions FOR EACH ROW EXECUTE FUNCTION production_decision_immutable();
CREATE TRIGGER production_revocations_immutable BEFORE UPDATE OR DELETE ON production_decision_revocations FOR EACH ROW EXECUTE FUNCTION production_decision_immutable();
CREATE TRIGGER media_imports_immutable BEFORE UPDATE OR DELETE ON media_imports FOR EACH ROW EXECUTE FUNCTION production_decision_immutable();
CREATE TRIGGER shot_bindings_immutable BEFORE UPDATE OR DELETE ON inference_shot_bindings FOR EACH ROW EXECUTE FUNCTION production_decision_immutable();
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['inference_shot_bindings','media_imports'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format($p$CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  EXECUTE format('GRANT SELECT, INSERT ON %I TO cinemind_app', t);
END LOOP; END $$;
