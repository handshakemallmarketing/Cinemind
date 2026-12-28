-- CM-007 R32/R33: a worker process is identified by its incarnation, and losing contact with a worker is not proof that its computation stopped.
-- (1) Every start of a worker is a new identity "<name>#<incarnation>". Starting one supersedes the earlier incarnations of the same name; a
--     superseded process can no longer refresh a heartbeat, and its lease owner string differs from its replacement's so it cannot take over its work.
ALTER TABLE worker_heartbeats ADD COLUMN base_id text, ADD COLUMN superseded_at timestamptz;
GRANT UPDATE (superseded_at) ON worker_heartbeats TO cinemind_app;

ALTER TABLE inference_receipts DROP CONSTRAINT inference_receipts_event_check;
ALTER TABLE inference_receipts ADD CONSTRAINT inference_receipts_event_check CHECK (event IN ('accepted','replayed','refused','started','progress','succeeded','failed','cancelled','timed_out','requeued','quarantined') OR event LIKE 'termination_confirmed:%');
-- (2) Work whose worker went silent is "quarantined", not released: its GPU stays held and its money stays committed until termination is evidenced.
ALTER TABLE inference_requests DROP CONSTRAINT inference_requests_status_check;
ALTER TABLE inference_requests ADD CONSTRAINT inference_requests_status_check CHECK (status IN ('queued','running','quarantined','succeeded','failed','cancelled','timed_out'));
CREATE TABLE termination_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  request_id uuid NOT NULL,
  attempt integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('synthetic_fenced','provider_cancel_confirmed','node_destroyed','operator_attested')),
  recorded_by text NOT NULL,
  detail text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, request_id, attempt),
  FOREIGN KEY (tenant_id, request_id) REFERENCES inference_requests(tenant_id, id)
);
ALTER TABLE termination_evidence ENABLE ROW LEVEL SECURITY; ALTER TABLE termination_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON termination_evidence USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON termination_evidence TO cinemind_app;
CREATE TRIGGER termination_evidence_immutable BEFORE UPDATE OR DELETE ON termination_evidence FOR EACH ROW EXECUTE FUNCTION production_decision_immutable();
-- "synthetic_fenced" is only honest for synthetic work: it has no computation outside the worker, and the attempt fence rejects any late result.
CREATE FUNCTION termination_evidence_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'synthetic_fenced' AND (SELECT provider FROM inference_requests WHERE id = NEW.request_id) <> 'synthetic' THEN
    RAISE EXCEPTION 'EVIDENCE_REFUSED: only synthetic work can be treated as terminated by fencing alone'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER termination_evidence_check BEFORE INSERT ON termination_evidence FOR EACH ROW EXECUTE FUNCTION termination_evidence_check();

CREATE OR REPLACE FUNCTION inference_accept_gate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ceiling bigint; committed bigint;
BEGIN
  IF NEW.status <> 'queued' OR NEW.attempts <> 0 OR NEW.progress <> 0 OR NEW.exposure_open THEN RAISE EXCEPTION 'A request enters the queue untouched.'; END IF;
  PERFORM assert_checkpoint_usable(NEW.checkpoint_id, NEW.role, NEW.territory, NEW.intended_use, NEW.manifest_sha256, NEW.mode);
  PERFORM pg_advisory_xact_lock(hashtext('cinemind:inference_budget:' || NEW.tenant_id::text));
  SELECT ceiling_micros INTO ceiling FROM spend_ceilings WHERE tenant_id = NEW.tenant_id;
  SELECT coalesce(sum(CASE WHEN exposure_open THEN estimate_micros WHEN settled_micros IS NOT NULL THEN settled_micros
                           WHEN status IN ('queued','running','quarantined','succeeded') THEN estimate_micros ELSE 0 END), 0) INTO committed FROM inference_requests WHERE tenant_id = NEW.tenant_id;
  IF coalesce(ceiling, 0) < committed + NEW.estimate_micros THEN RAISE EXCEPTION 'BUDGET_EXHAUSTED'; END IF;
  RETURN NEW;
END $$;


CREATE OR REPLACE FUNCTION inference_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('succeeded','failed','cancelled','timed_out') THEN
    -- The only change a finished request accepts is settling its open exposure, and only through reconcile_exposure().
    IF NOT (OLD.exposure_open AND NOT NEW.exposure_open AND coalesce(current_setting('cinemind.reconciling', true), '') = '1'
            AND (to_jsonb(NEW) - 'exposure_open' - 'settled_micros') = (to_jsonb(OLD) - 'exposure_open' - 'settled_micros')) THEN RAISE EXCEPTION 'A finished request cannot change.'; END IF;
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

-- The only way out of quarantine. Records the evidence, then releases the capacity and either requeues or fails the work (leaving money open).
CREATE FUNCTION confirm_termination(p_request uuid, p_kind text, p_by text, p_detail text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid; r record;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'GPU_NOT_YOURS'; END IF;
  SELECT id, status, attempts INTO r FROM inference_requests WHERE id = p_request AND tenant_id = t FOR UPDATE;
  IF NOT FOUND OR r.status <> 'quarantined' THEN RAISE EXCEPTION 'NOT_QUARANTINED'; END IF;
  IF p_kind = 'synthetic_fenced' THEN RAISE EXCEPTION 'EVIDENCE_REFUSED: a person or a provider must confirm this'; END IF;
  INSERT INTO termination_evidence(tenant_id, request_id, attempt, kind, recorded_by, detail) VALUES (t, p_request, r.attempts, p_kind, p_by, coalesce(p_detail, ''));
  PERFORM set_config('cinemind.terminated', '1', true);
  UPDATE gpu_reservations SET state = 'released', ended_at = now() WHERE request_id = p_request AND tenant_id = t AND state = 'held';
  IF r.attempts >= 5 THEN
    UPDATE inference_requests SET status = 'failed', error_code = 'WORKER_LOST', error_message = 'The worker kept disappearing.', exposure_open = true WHERE id = p_request;
    RETURN 'failed';
  END IF;
  UPDATE inference_requests SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL WHERE id = p_request;
  RETURN 'queued';
END $$;
REVOKE ALL ON FUNCTION confirm_termination(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION confirm_termination(uuid, text, text, text) TO cinemind_app;
