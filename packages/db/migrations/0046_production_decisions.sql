-- CM-005: two decisions the pipeline used to assume. A person authorizes rendering of an exact timeline revision, and a person approves an
-- exact finished film. Both are append-only, name the exact hash they were given, can expire, and are taken back only by a revocation row.
CREATE TABLE production_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('render_authorization','film_approval')),
  subject_id uuid NOT NULL,                       -- the timeline revision, or the render
  subject_hash text NOT NULL CHECK (subject_hash ~ '^[0-9a-f]{64}$'),  -- the edit's hash, or the finished film's checksum
  decided_by uuid NOT NULL,
  role text NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id)
);
CREATE TABLE production_decision_revocations (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  decision_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  revoked_by uuid NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, decision_id),
  FOREIGN KEY (tenant_id, decision_id) REFERENCES production_decisions(tenant_id, id)
);
DO $$ DECLARE t text; BEGIN FOREACH t IN ARRAY ARRAY['production_decisions','production_decision_revocations'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  EXECUTE format($p$CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  EXECUTE format('GRANT SELECT, INSERT ON %I TO cinemind_app', t);
END LOOP; END $$;
