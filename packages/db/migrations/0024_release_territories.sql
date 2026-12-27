-- Where a project's finished film is meant to be shown. Rights for uses that leave the building (a private
-- export, a public release) are only counted if they cover every place named here. Each change is a new row;
-- the latest row is the declaration in force, and earlier ones stay on record. Nothing here changes existing rows.
CREATE TABLE project_release_territories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no >= 1),
  regions text[] NOT NULL CHECK (cardinality(regions) BETWEEN 1 AND 250),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  UNIQUE (tenant_id, project_id, revision_no)
);
ALTER TABLE project_release_territories ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_release_territories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_release_territories
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON project_release_territories TO cinemind_app;
