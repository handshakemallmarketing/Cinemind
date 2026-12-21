-- "to" depends on "from": a change to "from" can make "to" stale.
CREATE TABLE dependencies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  from_version_id uuid NOT NULL,
  to_version_id uuid NOT NULL,
  edge_type text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, from_version_id) REFERENCES artifact_versions(tenant_id, id),
  FOREIGN KEY (tenant_id, to_version_id) REFERENCES artifact_versions(tenant_id, id),
  CHECK (from_version_id <> to_version_id),
  UNIQUE (tenant_id, from_version_id, to_version_id, edge_type)
);
CREATE INDEX dependencies_from_idx ON dependencies (tenant_id, from_version_id);
ALTER TABLE dependencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE dependencies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dependencies
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON dependencies TO cinemind_app;
