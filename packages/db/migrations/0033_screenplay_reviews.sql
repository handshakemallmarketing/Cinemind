-- "I have checked every scene": a person's own statement that an AI draft or a pasted screenplay has been read.
-- It is separate from approvals and is never carried over to anything else. A revision is reviewed at most once.
CREATE TABLE screenplay_reviews (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  reviewed_by uuid NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, revision_id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  FOREIGN KEY (tenant_id, revision_id) REFERENCES screenplay_revisions(tenant_id, id)
);
ALTER TABLE screenplay_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE screenplay_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON screenplay_reviews USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
-- Append-only: a statement of review is never changed or taken back.
GRANT SELECT, INSERT ON screenplay_reviews TO cinemind_app;
