-- Approvals that bind to one exact, frozen production context. The existing
-- approvals table binds a decision to one artifact version; these bind a
-- decision of a named scope to the whole manifest (shot version, exact input
-- versions and their hashes) through the context hash. Rows are never edited:
-- revocation is a separate event, and whether a decision is still current is
-- worked out when it is read, from the current state of the inputs and rights.
CREATE TABLE context_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  shot_id uuid NOT NULL,
  context_id uuid NOT NULL,
  context_hash text NOT NULL CHECK (context_hash ~ '^[0-9a-f]{64}$'),
  scope text NOT NULL CHECK (scope IN ('creative_review','generation_authorization','take_selection','final_export')),
  decision text NOT NULL CHECK (decision IN ('APPROVED','REJECTED','HELD')),
  approver_id uuid NOT NULL,
  role text NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, shot_id, context_id) REFERENCES production_contexts(tenant_id, shot_id, id)
);
CREATE INDEX context_approvals_context ON context_approvals (tenant_id, context_id, scope);

CREATE TABLE context_approval_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  approval_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('REVOKED')),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, approval_id) REFERENCES context_approvals(tenant_id, id)
);

-- The stored hash must be the context's own hash; a caller cannot bind a decision to a different manifest.
CREATE FUNCTION cm_context_approval_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE h text;
BEGIN
  SELECT context_hash INTO h FROM production_contexts WHERE tenant_id=NEW.tenant_id AND id=NEW.context_id;
  IF h IS DISTINCT FROM NEW.context_hash THEN RAISE EXCEPTION 'Context approval hash does not match the production context' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cm_context_approval_binding BEFORE INSERT ON context_approvals FOR EACH ROW EXECUTE FUNCTION cm_context_approval_binding();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['context_approvals','context_approval_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON context_approvals, context_approval_events TO cinemind_app;
