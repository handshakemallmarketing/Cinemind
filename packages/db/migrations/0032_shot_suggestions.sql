-- Suggested shots: a person asks a writer to propose shots for scenes that have none.
-- Only the stand-in writer exists, and the database itself refuses any other provider name.
-- A company has it off until an owner switches it on. Suggestions have their own spend ledger, counted together
-- with video jobs and drafts against the one spending ceiling the app cannot change.

ALTER TABLE tenant_features ADD COLUMN shot_suggestions boolean NOT NULL DEFAULT false;
GRANT UPDATE (shot_suggestions) ON tenant_features TO cinemind_app;

ALTER TABLE shots ADD UNIQUE (tenant_id, id);

CREATE TABLE shot_suggestions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider = 'simulated_writer'),
  scenario text NOT NULL DEFAULT 'succeed' CHECK (scenario IN ('succeed','malformed','too_big','zero_shots','fail_once','always_fail','lose_result')),
  -- The scenes that were sent. Fixed at the start, so the quote, the request and what is saved all talk about the same scenes.
  scene_ids uuid[] NOT NULL,
  quote_micros bigint CHECK (quote_micros IS NULL OR quote_micros >= 0),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  dispatch_key text NOT NULL,
  request_hash text NOT NULL,
  instruction_version text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, dispatch_key),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id)
);
CREATE INDEX shot_suggestions_project ON shot_suggestions (tenant_id, project_id, created_at);

CREATE TABLE suggestion_spend_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  suggestion_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('quote','authorization','reservation','charge','release')),
  amount_micros bigint CHECK (amount_micros IS NULL OR amount_micros >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'quote' OR amount_micros IS NOT NULL),
  UNIQUE (tenant_id, suggestion_id, kind),
  FOREIGN KEY (tenant_id, suggestion_id) REFERENCES shot_suggestions(tenant_id, id)
);

-- Which shots a suggestion made. A shot is marked suggested while it is here and has only its first version.
CREATE TABLE suggested_shots (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  suggestion_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, shot_id),
  FOREIGN KEY (tenant_id, suggestion_id) REFERENCES shot_suggestions(tenant_id, id),
  FOREIGN KEY (tenant_id, shot_id) REFERENCES shots(tenant_id, id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shot_suggestions','suggestion_spend_entries','suggested_shots'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON suggestion_spend_entries TO cinemind_app;
GRANT SELECT, INSERT ON shot_suggestions TO cinemind_app;
GRANT UPDATE (status, attempts, last_error, finished_at, quote_micros) ON shot_suggestions TO cinemind_app;
GRANT SELECT, INSERT ON suggested_shots TO cinemind_app;
