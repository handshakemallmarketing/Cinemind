-- CM-009A: two things the control plane needs to run on its own.
--
-- 1. A supervisor that keeps the two housekeeping jobs (close abandoned uploads, escalate a stop nobody acknowledged) running, one instance at a time,
--    and remembers when each last worked so a silent failure can be seen. These tables hold no company data: no company id, no request, no worker name.
CREATE TABLE housekeeping_jobs (
  job text PRIMARY KEY CHECK (job IN ('sweep_uploads','escalate_cancellations')),
  lease_holder text, lease_until timestamptz,
  next_run_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  interval_seconds integer NOT NULL CHECK (interval_seconds BETWEEN 5 AND 3600),
  last_started_at timestamptz, last_success_at timestamptz, last_failure_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0, last_duration_ms integer, last_error text
);
CREATE TABLE housekeeping_runs (
  id bigserial PRIMARY KEY,
  job text NOT NULL REFERENCES housekeeping_jobs(job),
  holder text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
  outcome text NOT NULL DEFAULT 'running' CHECK (outcome IN ('running','ok','failed','abandoned')),
  companies_visited integer NOT NULL DEFAULT 0, companies_failed integer NOT NULL DEFAULT 0, items_handled integer NOT NULL DEFAULT 0,
  takeover boolean NOT NULL DEFAULT false, error text
);
CREATE INDEX housekeeping_runs_recent ON housekeeping_runs (job, started_at DESC);
GRANT SELECT, INSERT, UPDATE ON housekeeping_jobs TO cinemind_app;
GRANT SELECT, INSERT, UPDATE ON housekeeping_runs TO cinemind_app;
GRANT USAGE ON SEQUENCE housekeeping_runs_id_seq TO cinemind_app;

-- The supervisor must visit every company but company rows are separated by row security. This returns company ids and nothing else, so it can be
-- used to know where to look and cannot be used to read anything. (The id is not secret to the process that holds the database; it is the key it
-- already needs. The function does not return names, members or counts.)
CREATE FUNCTION housekeeping_tenants() RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$ SELECT id FROM tenants ORDER BY id $$;
REVOKE ALL ON FUNCTION housekeeping_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION housekeeping_tenants() TO cinemind_app;

-- 2. A stop is several different facts. The API never writes "the process is dead" on its own say-so: only a worker's report of its own exit is
--    recorded, and it is recorded as that (a report), never as proof, and never as "the provider stopped billing".
ALTER TABLE inference_requests ADD COLUMN termination_reported_at timestamptz, ADD COLUMN termination_report text CHECK (termination_report IN ('exited_after_request','killed_after_grace','could_not_stop'));
ALTER TABLE inference_requests ADD COLUMN cancel_worker_id text;   -- who held the work when a stop or a cancel was asked, so only that worker can report on it
GRANT UPDATE (termination_reported_at, termination_report, cancel_worker_id) ON inference_requests TO cinemind_app;

ALTER TABLE inference_receipts DROP CONSTRAINT inference_receipts_event_check;
ALTER TABLE inference_receipts ADD CONSTRAINT inference_receipts_event_check CHECK (event IN ('accepted','replayed','refused','started','progress','succeeded','failed','cancelled','timed_out','requeued','quarantined','inference_suspended','inference_resumed','worker_grant_refused','upload_authorized','artifact_accepted','artifact_rejected','cancel_requested','cancel_acknowledged','worker_quarantined','upload_abandoned','worker_deregistered','late_result_rejected','termination_reported') OR event LIKE 'termination_confirmed:%');

-- A finished request still accepts exactly one more change besides settling money: the worker's report about its own process, once, and nothing else in
-- the row moves with it. (The rest of this function is unchanged from migration 0050.)
CREATE OR REPLACE FUNCTION inference_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('succeeded','failed','cancelled','timed_out') THEN
    IF NOT ((OLD.exposure_open AND NOT NEW.exposure_open AND coalesce(current_setting('cinemind.reconciling', true), '') = '1'
             AND (to_jsonb(NEW) - 'exposure_open' - 'settled_micros') = (to_jsonb(OLD) - 'exposure_open' - 'settled_micros'))
         OR (OLD.termination_report IS NULL AND NEW.termination_report IS NOT NULL
             AND (to_jsonb(NEW) - 'termination_report' - 'termination_reported_at') = (to_jsonb(OLD) - 'termination_report' - 'termination_reported_at'))) THEN RAISE EXCEPTION 'A finished request cannot change.'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.exposure_open AND NOT OLD.exposure_open AND NOT ((OLD.status = 'running' AND NEW.status = 'cancelled') OR (NEW.status IN ('failed','quarantined') AND (NEW.error_code = 'WORKER_LOST' OR NEW.status = 'quarantined'))) THEN
    RAISE EXCEPTION 'Money is only left open when a running request is cancelled or its worker is lost.'; END IF;
  IF OLD.status = 'quarantined' AND NEW.status <> 'quarantined' AND coalesce(current_setting('cinemind.terminated', true), '') <> '1' THEN
    RAISE EXCEPTION 'QUARANTINED: this work may still be running; it is released only by confirm_termination() with evidence'; END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'queued' AND NEW.status IN ('running','cancelled','failed'))
    OR (OLD.status = 'running' AND NEW.status IN ('succeeded','failed','cancelled','timed_out','queued','quarantined'))
    OR (OLD.status = 'quarantined' AND NEW.status IN ('queued','failed'))) THEN
    RAISE EXCEPTION 'A % request cannot become %.', OLD.status, NEW.status;
  END IF;
  IF NEW.status = 'running' AND OLD.status = 'queued' THEN
    PERFORM assert_checkpoint_usable(NEW.checkpoint_id, NEW.role, NEW.territory, NEW.intended_use, NEW.manifest_sha256, NEW.mode);
    NEW.attempts := OLD.attempts + 1; NEW.started_at := now();
  END IF;
  IF NEW.progress < OLD.progress AND NEW.status = OLD.status THEN RAISE EXCEPTION 'Progress does not go backwards.'; END IF;
  IF NEW.status IN ('succeeded','failed','cancelled','timed_out') THEN NEW.finished_at := now(); END IF;
  RETURN NEW;
END $$;
