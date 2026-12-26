-- The registry now also tracks character DNA versions.
ALTER TABLE artifact_versions DROP CONSTRAINT artifact_versions_kind_check;
ALTER TABLE artifact_versions ADD CONSTRAINT artifact_versions_kind_check CHECK (kind IN ('project','script','shot','character_dna'));

CREATE TABLE identity_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  kind text NOT NULL CHECK (kind = 'character_dna'),
  character_id uuid NOT NULL,
  version_no int NOT NULL,
  parent_version_id uuid,
  manifest jsonb NOT NULL,
  artifact_version_id uuid NOT NULL,
  hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, character_id) REFERENCES characters(tenant_id, id),
  FOREIGN KEY (tenant_id, artifact_version_id) REFERENCES artifact_versions(tenant_id, id),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, character_id, version_no),
  UNIQUE (tenant_id, artifact_version_id),
  FOREIGN KEY (tenant_id, parent_version_id) REFERENCES identity_versions(tenant_id, id)
);

CREATE TABLE identity_version_refs (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  identity_version_id uuid NOT NULL,
  asset_version_id uuid NOT NULL,
  PRIMARY KEY (identity_version_id, asset_version_id),
  FOREIGN KEY (tenant_id, identity_version_id) REFERENCES identity_versions(tenant_id, id),
  FOREIGN KEY (tenant_id, asset_version_id) REFERENCES asset_versions(tenant_id, id)
);
CREATE INDEX identity_refs_asset_idx ON identity_version_refs (tenant_id, asset_version_id);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['identity_versions','identity_version_refs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO cinemind_app', t);
  END LOOP;
END $$;
