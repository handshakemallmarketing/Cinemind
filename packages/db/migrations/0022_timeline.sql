-- The private timeline: an edit decision list saved as immutable revisions.
-- A clip names a source asset version and a frame range; the media itself is never
-- changed. Each revision keeps a frozen record of the exact media it cited (checksum,
-- size, verification evidence), so a cut can be rebuilt later from stored facts alone,
-- without asking any generation provider and without trusting that the media is unchanged.
CREATE TABLE timeline_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no > 0),
  edl jsonb NOT NULL,
  edl_hash text NOT NULL CHECK (edl_hash ~ '^[0-9a-f]{64}$'),
  duration_frames integer NOT NULL CHECK (duration_frames >= 0),
  sources jsonb NOT NULL CHECK (jsonb_typeof(sources) = 'array'),
  warnings jsonb NOT NULL CHECK (jsonb_typeof(warnings) = 'array'),
  policy_evaluation_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, project_id, revision_no),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  FOREIGN KEY (tenant_id, policy_evaluation_id) REFERENCES policy_evaluations(tenant_id, id)
);
ALTER TABLE timeline_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE timeline_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON timeline_revisions
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON timeline_revisions TO cinemind_app;
