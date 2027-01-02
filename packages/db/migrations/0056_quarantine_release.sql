-- CM-009A: lifting a worker's quarantine is a person's act, narrow, audited and never silent.
--
-- A quarantined worker (one that did not stop work when told to) stays out of service until an OWNER of the company releases it. The release:
--   * is checked in the database, not only in the route: only an active owner of this company may do it;
--   * names the exact quarantine the owner looked at (a case token), so a stale or replayed request cannot lift a newer quarantine;
--   * is refused while anything this worker held is still running, quarantined or has money open (that is settled first, by a person, with reconcile_exposure);
--   * needs the owner to attest that the old machine was replaced, which is recorded as 'operator_attested' evidence for every stop of this worker that had none;
--   * revokes every credential the worker had, so a stale credential cannot come back, and
--   * lets exactly ONE fresh credential be issued afterwards, which is the only way back in.
-- Add-only: one new column, one new table, two functions, one more event name.

ALTER TABLE worker_heartbeats ADD COLUMN quarantine_released_at timestamptz;     -- the app role is NOT granted UPDATE on this column: only release_worker_quarantine() sets it

CREATE TABLE worker_quarantine_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  worker_base_id text NOT NULL,
  released_by uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 500),
  case_token text NOT NULL,
  incarnations text[] NOT NULL,
  grants_revoked integer NOT NULL,
  evidence_recorded integer NOT NULL DEFAULT 0,
  released_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  replacement_grant_id uuid,
  replacement_issued_by uuid,
  replacement_issued_at timestamptz
);
ALTER TABLE worker_quarantine_releases ENABLE ROW LEVEL SECURITY; ALTER TABLE worker_quarantine_releases FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON worker_quarantine_releases USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT ON worker_quarantine_releases TO cinemind_app;                       -- read only: the two functions below are the only writers
CREATE FUNCTION worker_quarantine_release_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.replacement_grant_id IS NULL AND NEW.replacement_grant_id IS NOT NULL
     AND (to_jsonb(NEW) - 'replacement_grant_id' - 'replacement_issued_by' - 'replacement_issued_at') = (to_jsonb(OLD) - 'replacement_grant_id' - 'replacement_issued_by' - 'replacement_issued_at') THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'A quarantine release record cannot be changed or removed.';
END $$;
CREATE TRIGGER worker_quarantine_releases_frozen BEFORE UPDATE OR DELETE ON worker_quarantine_releases FOR EACH ROW EXECUTE FUNCTION worker_quarantine_release_frozen();
CREATE TRIGGER worker_quarantine_releases_no_truncate BEFORE TRUNCATE ON worker_quarantine_releases FOR EACH STATEMENT EXECUTE FUNCTION worker_quarantine_release_frozen();

ALTER TABLE inference_receipts DROP CONSTRAINT inference_receipts_event_check;
ALTER TABLE inference_receipts ADD CONSTRAINT inference_receipts_event_check CHECK (event IN ('accepted','replayed','refused','started','progress','succeeded','failed','cancelled','timed_out','requeued','quarantined','inference_suspended','inference_resumed','worker_grant_refused','upload_authorized','artifact_accepted','artifact_rejected','cancel_requested','cancel_acknowledged','worker_quarantined','upload_abandoned','worker_deregistered','late_result_rejected','termination_reported','upload_cleanup_failed','worker_quarantine_released','worker_quarantine_release_refused','worker_replacement_issued') OR event LIKE 'termination_confirmed:%');

-- The token a person sees for a quarantine: it changes whenever the worker is quarantined again, so an old one can never lift a newer quarantine.
CREATE FUNCTION worker_quarantine_case(p_base text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT to_char(max(quarantined_at) AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US') FROM worker_heartbeats WHERE base_id = p_base AND quarantined_at IS NOT NULL AND quarantine_released_at IS NULL
$$;
GRANT EXECUTE ON FUNCTION worker_quarantine_case(text) TO cinemind_app;

CREATE FUNCTION release_worker_quarantine(p_base text, p_case text, p_by uuid, p_reason text, p_machine_replaced boolean) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid; ids text[]; open_n integer; revoked integer; attested integer; rel uuid;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'NOT_YOURS'; END IF;
  IF p_by IS NULL OR NOT EXISTS (SELECT 1 FROM members WHERE tenant_id = t AND principal_id = p_by AND role = 'owner' AND status = 'active') THEN RAISE EXCEPTION 'NOT_AN_OWNER'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN RAISE EXCEPTION 'REASON_REQUIRED'; END IF;
  IF p_machine_replaced IS DISTINCT FROM true THEN RAISE EXCEPTION 'ATTESTATION_REQUIRED'; END IF;
  PERFORM 1 FROM worker_heartbeats WHERE tenant_id = t AND base_id = p_base FOR UPDATE;
  SELECT array_agg(worker_id) INTO ids FROM worker_heartbeats WHERE tenant_id = t AND base_id = p_base AND quarantined_at IS NOT NULL AND quarantine_released_at IS NULL;
  IF ids IS NULL THEN RAISE EXCEPTION 'NOT_QUARANTINED'; END IF;
  IF p_case IS DISTINCT FROM worker_quarantine_case(p_base) THEN RAISE EXCEPTION 'STALE_CASE'; END IF;
  SELECT count(*) INTO open_n FROM inference_requests r WHERE r.tenant_id = t AND (r.lease_owner = ANY(ids) OR r.cancel_worker_id = ANY(ids)) AND (r.status IN ('running','quarantined') OR r.exposure_open);
  IF open_n > 0 THEN RAISE EXCEPTION 'EXPOSURE_OPEN: % request(s) this worker held are not settled', open_n; END IF;
  -- The owner says the old machine is gone. For every stop of this worker's work that has no evidence of termination, that statement becomes the evidence.
  INSERT INTO termination_evidence(tenant_id, request_id, attempt, kind, recorded_by, detail)
    SELECT t, r.id, r.attempts, 'operator_attested', p_by::text, 'the owner released the worker after replacing its machine: ' || btrim(p_reason)
      FROM inference_requests r WHERE r.tenant_id = t AND (r.lease_owner = ANY(ids) OR r.cancel_worker_id = ANY(ids)) AND r.cancel_requested_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM termination_evidence e WHERE e.request_id = r.id AND e.attempt = r.attempts);
  GET DIAGNOSTICS attested = ROW_COUNT;
  UPDATE worker_token_grants SET revoked_at = clock_timestamp() WHERE tenant_id = t AND worker_base_id = p_base AND revoked_at IS NULL;
  GET DIAGNOSTICS revoked = ROW_COUNT;
  UPDATE worker_heartbeats SET quarantine_released_at = clock_timestamp(), superseded_at = coalesce(superseded_at, clock_timestamp()) WHERE tenant_id = t AND worker_id = ANY(ids);
  INSERT INTO worker_quarantine_releases(tenant_id, worker_base_id, released_by, reason, case_token, incarnations, grants_revoked, evidence_recorded) VALUES (t, p_base, p_by, btrim(p_reason), p_case, ids, revoked, attested) RETURNING id INTO rel;
  INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES (t, NULL, 'worker_quarantine_released', NULL, jsonb_build_object('worker', p_base, 'release', rel, 'by', p_by, 'grants_revoked', revoked, 'evidence_recorded', attested));
  RETURN rel;
END $$;
REVOKE ALL ON FUNCTION release_worker_quarantine(text, text, uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION release_worker_quarantine(text, text, uuid, text, boolean) TO cinemind_app;

-- One fresh credential per release, ever. The grant must already exist (it is inserted in the same transaction), belong to this worker, and be issued after the release.
CREATE FUNCTION claim_worker_replacement(p_release uuid, p_grant uuid, p_by uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid; r record;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'NOT_YOURS'; END IF;
  IF p_by IS NULL OR NOT EXISTS (SELECT 1 FROM members WHERE tenant_id = t AND principal_id = p_by AND role = 'owner' AND status = 'active') THEN RAISE EXCEPTION 'NOT_AN_OWNER'; END IF;
  SELECT * INTO r FROM worker_quarantine_releases WHERE id = p_release AND tenant_id = t FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NO_SUCH_RELEASE'; END IF;
  IF r.replacement_grant_id IS NOT NULL THEN RAISE EXCEPTION 'ALREADY_ISSUED'; END IF;
  IF worker_quarantine_case(r.worker_base_id) IS NOT NULL THEN RAISE EXCEPTION 'NOT_RELEASED: the worker was quarantined again after this release'; END IF;
  IF NOT EXISTS (SELECT 1 FROM worker_token_grants g WHERE g.id = p_grant AND g.tenant_id = t AND g.worker_base_id = r.worker_base_id AND g.issued_at >= r.released_at AND g.revoked_at IS NULL) THEN RAISE EXCEPTION 'GRANT_MISMATCH'; END IF;
  UPDATE worker_quarantine_releases SET replacement_grant_id = p_grant, replacement_issued_by = p_by, replacement_issued_at = clock_timestamp() WHERE id = p_release;
  INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES (t, NULL, 'worker_replacement_issued', NULL, jsonb_build_object('worker', r.worker_base_id, 'release', p_release, 'by', p_by, 'grant', p_grant));
END $$;
REVOKE ALL ON FUNCTION claim_worker_replacement(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION claim_worker_replacement(uuid, uuid, uuid) TO cinemind_app;
