-- Project-level access. Existing members keep access to every project
-- ('all'), so nothing changes until an owner narrows someone. A member limited
-- to 'assigned' projects reaches only those, and nothing tenant-wide. Owners
-- always have 'all'. Assignments are never deleted: removing access sets
-- revoked_at, so who could reach what, and when, stays on record.
ALTER TABLE members ADD COLUMN project_scope text NOT NULL DEFAULT 'all' CHECK (project_scope IN ('all','assigned'));
ALTER TABLE members ADD CONSTRAINT members_owner_all_projects CHECK (role <> 'owner' OR project_scope = 'all');

CREATE TABLE project_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid,
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  FOREIGN KEY (tenant_id, principal_id) REFERENCES members(tenant_id, principal_id)
);
CREATE UNIQUE INDEX project_assignments_active ON project_assignments (tenant_id, project_id, principal_id) WHERE revoked_at IS NULL;
CREATE INDEX project_assignments_principal ON project_assignments (tenant_id, principal_id) WHERE revoked_at IS NULL;

ALTER TABLE project_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_assignments
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE ON project_assignments TO cinemind_app;
