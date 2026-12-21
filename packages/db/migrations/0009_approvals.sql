-- A decision is never edited. Later changes (stale, revoked) are separate events.
CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  subject_version_id uuid NOT NULL,
  hash text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('APPROVED','REJECTED','HELD')),
  reviewer_id uuid NOT NULL,
  role text NOT NULL,
  scope text,
  constraints jsonb NOT NULL DEFAULT '{}',
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, subject_version_id) REFERENCES artifact_versions(tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX approvals_subject_idx ON approvals (tenant_id, subject_version_id);

CREATE TABLE approval_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  approval_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('STALE','REVOKED')),
  reason text NOT NULL,
  cause_version_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, approval_id) REFERENCES approvals(tenant_id, id),
  FOREIGN KEY (tenant_id, cause_version_id) REFERENCES artifact_versions(tenant_id, id)
);
CREATE INDEX approval_events_approval_idx ON approval_events (tenant_id, approval_id);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['approvals','approval_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON approvals, approval_events TO cinemind_app;
