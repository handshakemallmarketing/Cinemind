-- One policy layer decides whether an action may happen, and writes down what it
-- looked at. A context approval cannot exist unless an eligible evaluation of the
-- same context, same manifest hash and same action sits behind it, so the
-- database refuses an approval that skipped the policy even if a route forgot it.
CREATE TABLE policy_evaluations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('draft_editing','creative_approval','storyboard_approval','generation_readiness','take_selection','timeline_assembly','private_export')),
  subject_kind text NOT NULL CHECK (subject_kind IN ('production_context','project')),
  subject_id uuid NOT NULL,
  policy_version text NOT NULL,
  eligible boolean NOT NULL,
  failed jsonb NOT NULL CHECK (jsonb_typeof(failed) = 'array'),
  evaluated jsonb NOT NULL,
  evaluated_by uuid NOT NULL,
  role text NOT NULL,
  evaluated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  CHECK (eligible = (jsonb_array_length(failed) = 0)),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id)
);
CREATE INDEX policy_evaluations_subject ON policy_evaluations (tenant_id, subject_id, evaluated_at DESC);
ALTER TABLE policy_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_evaluations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_evaluations
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON policy_evaluations TO cinemind_app;

ALTER TABLE context_approvals ADD COLUMN policy_evaluation_id uuid;
ALTER TABLE context_approvals ADD FOREIGN KEY (tenant_id, policy_evaluation_id) REFERENCES policy_evaluations(tenant_id, id);

-- Named so it fires after the hash-binding trigger.
CREATE FUNCTION cm_context_approval_policy() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE wanted text;
BEGIN
  IF NEW.decision <> 'APPROVED' THEN RETURN NEW; END IF;
  wanted := CASE NEW.scope WHEN 'creative_review' THEN 'creative_approval' WHEN 'generation_authorization' THEN 'generation_readiness'
                           WHEN 'take_selection' THEN 'take_selection' ELSE 'private_export' END;
  IF NOT EXISTS (
    SELECT 1 FROM policy_evaluations e
    WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.policy_evaluation_id AND e.eligible
      AND e.action = wanted AND e.subject_kind = 'production_context' AND e.subject_id = NEW.context_id
      AND e.evaluated->>'context_hash' = NEW.context_hash
      AND e.evaluated_at >= now() - interval '2 minutes')
  THEN RAISE EXCEPTION 'An approval needs a recent eligible policy evaluation of the same context' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cm_context_approval_policy BEFORE INSERT ON context_approvals FOR EACH ROW EXECUTE FUNCTION cm_context_approval_policy();
