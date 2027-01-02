-- CM-009A review round 3 (Codex on c029d9a). Add-only: functions are replaced in place with the same signatures, one column and one trigger are added.
--
-- 1. The quarantine case and the release function looked at worker names across EVERY company when they ran with the migration owner's rights, so a newer
--    quarantine of a same-named worker in another company could make this company's release stale, or block its replacement credential. Both now name the
--    session's company explicitly instead of relying on row-level security, which does not apply to the owner.
-- 2. A release looked only at the quarantined incarnation's work. A worker that registered again while an earlier incarnation still held work left that work
--    out of the check. The check, and the evidence the owner's statement becomes, now cover every incarnation of the worker.
-- 3. The application role could clear a quarantine directly (UPDATE worker_heartbeats SET quarantined_at = NULL). A quarantine can now only be started by the
--    application; once set it can neither be cleared nor moved by anyone. It is lifted by release_worker_quarantine(), which sets quarantine_released_at.
-- 4. The isolation report and the worker shared one replay counter on a shared credential, so a report made the worker's next call a replay. A report has its own.

CREATE FUNCTION worker_heartbeats_quarantine_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.quarantined_at IS NOT NULL AND NEW.quarantined_at IS DISTINCT FROM OLD.quarantined_at THEN
    RAISE EXCEPTION 'A quarantine cannot be cleared or moved. An owner of the company lifts it with release_worker_quarantine().';
  END IF;
  IF OLD.quarantine_released_at IS NOT NULL AND NEW.quarantine_released_at IS DISTINCT FROM OLD.quarantine_released_at THEN
    RAISE EXCEPTION 'A quarantine release cannot be changed.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER worker_heartbeats_quarantine_guard BEFORE UPDATE ON worker_heartbeats FOR EACH ROW EXECUTE FUNCTION worker_heartbeats_quarantine_guard();

CREATE OR REPLACE FUNCTION worker_quarantine_case(p_base text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT to_char(max(quarantined_at) AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISS.US') FROM worker_heartbeats
   WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND base_id = p_base AND quarantined_at IS NOT NULL AND quarantine_released_at IS NULL
$$;

CREATE OR REPLACE FUNCTION release_worker_quarantine(p_base text, p_case text, p_by uuid, p_reason text, p_machine_replaced boolean) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid; ids text[]; every text[]; open_n integer; revoked integer; attested integer; rel uuid;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'NOT_YOURS'; END IF;
  IF p_by IS NULL OR NOT EXISTS (SELECT 1 FROM members WHERE tenant_id = t AND principal_id = p_by AND role = 'owner' AND status = 'active') THEN RAISE EXCEPTION 'NOT_AN_OWNER'; END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 10 THEN RAISE EXCEPTION 'REASON_REQUIRED'; END IF;
  IF p_machine_replaced IS DISTINCT FROM true THEN RAISE EXCEPTION 'ATTESTATION_REQUIRED'; END IF;
  PERFORM 1 FROM worker_heartbeats WHERE tenant_id = t AND base_id = p_base FOR UPDATE;
  SELECT array_agg(worker_id) INTO ids FROM worker_heartbeats WHERE tenant_id = t AND base_id = p_base AND quarantined_at IS NOT NULL AND quarantine_released_at IS NULL;
  IF ids IS NULL THEN RAISE EXCEPTION 'NOT_QUARANTINED'; END IF;
  IF p_case IS DISTINCT FROM worker_quarantine_case(p_base) THEN RAISE EXCEPTION 'STALE_CASE'; END IF;
  -- Work belongs to the incarnation that held it, and a later incarnation does not settle it: every incarnation of this worker counts, not only the quarantined one.
  SELECT array_agg(worker_id) INTO every FROM worker_heartbeats WHERE tenant_id = t AND base_id = p_base;
  SELECT count(*) INTO open_n FROM inference_requests r WHERE r.tenant_id = t AND (r.lease_owner = ANY(every) OR r.cancel_worker_id = ANY(every)) AND (r.status IN ('running','quarantined') OR r.exposure_open);
  IF open_n > 0 THEN RAISE EXCEPTION 'EXPOSURE_OPEN: % request(s) this worker held are not settled', open_n; END IF;
  INSERT INTO termination_evidence(tenant_id, request_id, attempt, kind, recorded_by, detail)
    SELECT t, r.id, r.attempts, 'operator_attested', p_by::text, 'the owner released the worker after replacing its machine: ' || btrim(p_reason)
      FROM inference_requests r WHERE r.tenant_id = t AND (r.lease_owner = ANY(every) OR r.cancel_worker_id = ANY(every)) AND r.cancel_requested_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM termination_evidence e WHERE e.request_id = r.id AND e.attempt = r.attempts);
  GET DIAGNOSTICS attested = ROW_COUNT;
  UPDATE worker_token_grants SET revoked_at = clock_timestamp() WHERE tenant_id = t AND worker_base_id = p_base AND revoked_at IS NULL;
  GET DIAGNOSTICS revoked = ROW_COUNT;
  UPDATE worker_heartbeats SET quarantine_released_at = clock_timestamp(), superseded_at = coalesce(superseded_at, clock_timestamp()) WHERE tenant_id = t AND worker_id = ANY(ids);
  INSERT INTO worker_quarantine_releases(tenant_id, worker_base_id, released_by, reason, case_token, incarnations, grants_revoked, evidence_recorded) VALUES (t, p_base, p_by, btrim(p_reason), p_case, ids, revoked, attested) RETURNING id INTO rel;
  INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES (t, NULL, 'worker_quarantine_released', NULL, jsonb_build_object('worker', p_base, 'release', rel, 'by', p_by, 'grants_revoked', revoked, 'evidence_recorded', attested));
  RETURN rel;
END $$;

-- The report has its own call counter: it and the worker may share one credential without either making the other's next call look like a replay.
ALTER TABLE worker_token_grants ADD COLUMN last_attest_seq bigint NOT NULL DEFAULT 0;
GRANT UPDATE (last_attest_seq) ON worker_token_grants TO cinemind_app;
