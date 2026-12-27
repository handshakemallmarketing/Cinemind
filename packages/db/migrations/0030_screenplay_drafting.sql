-- Screenplay drafting: a person asks for a draft of the screenplay from a saved script.
-- Only a stand-in writer exists, and the database itself refuses any other provider name.
-- A company has drafting off until an owner switches it on. Drafts have their own spend
-- ledger, counted together with video jobs against the one spending ceiling the app cannot change.

CREATE TABLE tenant_features (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  screenplay_drafting boolean NOT NULL DEFAULT false,
  set_by uuid,
  set_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE script_versions ADD UNIQUE (tenant_id, id);

CREATE TABLE screenplay_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  script_version_id uuid NOT NULL,
  base_revision integer NOT NULL CHECK (base_revision >= 0),
  provider text NOT NULL CHECK (provider = 'simulated_writer'),
  scenario text NOT NULL DEFAULT 'succeed' CHECK (scenario IN ('succeed','malformed','too_big','zero_scenes','fail_once','always_fail','lose_result')),
  quote_micros bigint CHECK (quote_micros IS NULL OR quote_micros >= 0),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  dispatch_key text NOT NULL,
  request_hash text NOT NULL,
  instruction_version text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  result_revision_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, dispatch_key),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  FOREIGN KEY (tenant_id, script_version_id) REFERENCES script_versions(tenant_id, id)
);
CREATE INDEX screenplay_drafts_project ON screenplay_drafts (tenant_id, project_id, created_at);

CREATE TABLE draft_spend_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  draft_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('quote','authorization','reservation','charge','release')),
  amount_micros bigint CHECK (amount_micros IS NULL OR amount_micros >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'quote' OR amount_micros IS NOT NULL),
  UNIQUE (tenant_id, draft_id, kind),
  FOREIGN KEY (tenant_id, draft_id) REFERENCES screenplay_drafts(tenant_id, id)
);

-- Where a screenplay revision came from. Everything before this was typed by a person.
ALTER TABLE screenplay_revisions
  ADD COLUMN source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','ai_draft','imported')),
  ADD COLUMN source_meta jsonb;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_features','screenplay_drafts','draft_spend_entries'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON draft_spend_entries TO cinemind_app;
GRANT SELECT, INSERT ON screenplay_drafts TO cinemind_app;
GRANT UPDATE (status, attempts, last_error, result_revision_id, finished_at, quote_micros) ON screenplay_drafts TO cinemind_app;
GRANT SELECT, INSERT ON tenant_features TO cinemind_app;
GRANT UPDATE (screenplay_drafting, set_by, set_at) ON tenant_features TO cinemind_app;
