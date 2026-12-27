-- Durable simulated generation jobs and the spend ledger behind them.
-- Only the simulated provider exists: the database itself refuses any other
-- provider name, and the application's role can read the spend ceiling but
-- cannot change it, so no code path in the application can switch spending on.

CREATE TABLE spend_ceilings (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  ceiling_micros bigint NOT NULL DEFAULT 0 CHECK (ceiling_micros >= 0),
  set_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE takes ADD UNIQUE (tenant_id, id);

CREATE TABLE gen_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  take_id uuid NOT NULL,
  spec_id uuid NOT NULL,
  context_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider = 'simulated'),
  simulated boolean NOT NULL DEFAULT true CHECK (simulated),
  scenario text NOT NULL DEFAULT 'succeed' CHECK (scenario IN ('succeed','fail_once','always_fail','lose_result')),
  quote_micros bigint CHECK (quote_micros IS NULL OR quote_micros >= 0),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  dispatch_key text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','leased','submitted','succeeded','failed','cancelled','dead')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 5),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  fence bigint NOT NULL DEFAULT 0,
  provider_handle text,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, dispatch_key),
  CHECK (attempts <= max_attempts),
  FOREIGN KEY (tenant_id, take_id) REFERENCES takes(tenant_id, id),
  FOREIGN KEY (tenant_id, spec_id) REFERENCES shot_specs(tenant_id, id)
);
CREATE INDEX gen_jobs_pick ON gen_jobs (tenant_id, status, next_attempt_at);

-- What a job may do next. A finished job stays finished, except that a dead
-- job whose outcome was unknown can be settled once by reconciliation.
CREATE FUNCTION cm_gen_job_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.fence < OLD.fence THEN RAISE EXCEPTION 'A job fence never goes backwards' USING ERRCODE='23514'; END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status='queued' AND NEW.status IN ('leased','cancelled'))
    OR (OLD.status='leased' AND NEW.status IN ('submitted','queued','failed','dead','succeeded','cancelled'))
    OR (OLD.status='submitted' AND NEW.status IN ('succeeded','queued','failed','dead','cancelled','leased'))
    OR (OLD.status='dead' AND NEW.status IN ('succeeded','failed'))) THEN
    RAISE EXCEPTION 'A % job cannot become %', OLD.status, NEW.status USING ERRCODE='23514';
  END IF;
  IF OLD.status IN ('succeeded','failed','cancelled') AND NEW.status = OLD.status AND ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN
    RAISE EXCEPTION 'A finished job cannot change' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cm_gen_job_transition BEFORE UPDATE ON gen_jobs FOR EACH ROW EXECUTE FUNCTION cm_gen_job_transition();

-- A clear record of what happened, in order. Never edited.
CREATE TABLE job_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  job_id uuid NOT NULL,
  kind text NOT NULL,
  fence bigint,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, job_id) REFERENCES gen_jobs(tenant_id, id)
);
CREATE INDEX job_events_job ON job_events (tenant_id, job_id, seq);

-- Quote, authorization, reservation, charge and release are separate records, each at most once per job.
CREATE TABLE spend_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  job_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('quote','authorization','reservation','charge','release')),
  amount_micros bigint CHECK (amount_micros IS NULL OR amount_micros >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (kind = 'quote' OR amount_micros IS NOT NULL),
  UNIQUE (tenant_id, job_id, kind),
  FOREIGN KEY (tenant_id, job_id) REFERENCES gen_jobs(tenant_id, id)
);

-- The provider's own memory, so a restart can ask "did you already do this?" by dispatch key.
-- It stands in for an external service and is labelled simulated everywhere it is shown.
CREATE TABLE sim_provider_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  dispatch_key text NOT NULL,
  state text NOT NULL CHECK (state IN ('accepted','running','succeeded','failed','cancelled')),
  polls integer NOT NULL DEFAULT 0,
  outcome text NOT NULL CHECK (outcome IN ('succeed','fail')),
  output_hash text,
  UNIQUE (tenant_id, dispatch_key)
);

CREATE TABLE job_outputs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  job_id uuid NOT NULL,
  take_id uuid NOT NULL,
  simulated boolean NOT NULL CHECK (simulated),
  output_hash text NOT NULL,
  descriptor jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, job_id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES gen_jobs(tenant_id, id),
  FOREIGN KEY (tenant_id, take_id) REFERENCES takes(tenant_id, id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['spend_ceilings','gen_jobs','job_events','spend_entries','sim_provider_runs','job_outputs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
GRANT SELECT ON spend_ceilings TO cinemind_app;
GRANT SELECT, INSERT ON job_events, spend_entries, job_outputs TO cinemind_app;
GRANT SELECT, INSERT ON gen_jobs, sim_provider_runs TO cinemind_app;
GRANT UPDATE (status, attempts, next_attempt_at, lease_owner, lease_expires_at, heartbeat_at, fence, provider_handle, last_error, finished_at) ON gen_jobs TO cinemind_app;
GRANT UPDATE (state, polls, output_hash) ON sim_provider_runs TO cinemind_app;
GRANT USAGE ON SEQUENCE job_events_seq_seq TO cinemind_app;
