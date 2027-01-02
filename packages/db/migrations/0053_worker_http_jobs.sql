-- CM-009: a worker outside the private network never touches the database. These columns and this table let the API alone decide who may do what.

-- A stop or a cancel asks a running request to wind down. The worker is expected to acknowledge; if it does not in time, the request is
-- quarantined (its money stays committed, its GPU stays held) until a person or the provider shows the computation really ended.
ALTER TABLE inference_requests ADD COLUMN cancel_requested_at timestamptz, ADD COLUMN cancel_acked_at timestamptz;
GRANT UPDATE (cancel_requested_at, cancel_acked_at) ON inference_requests TO cinemind_app;

-- Which grant a worker identity was registered under, what it says it can do, and whether it has been put out of service.
ALTER TABLE worker_heartbeats ADD COLUMN grant_id uuid, ADD COLUMN capabilities jsonb, ADD COLUMN quarantined_at timestamptz;
GRANT UPDATE (grant_id, capabilities, quarantined_at) ON worker_heartbeats TO cinemind_app;

-- One row per upload the API has authorized for a worker. The row is the authority: an object in the bucket that has no accepted row here is nothing.
-- Bound to company, request, attempt, worker, exact type and exact size. Provenance columns can never change once written.
CREATE TABLE worker_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  request_id uuid NOT NULL,
  attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 5),
  worker_id text NOT NULL,
  mime text NOT NULL CHECK (length(mime) BETWEEN 3 AND 60),
  bytes bigint NOT NULL CHECK (bytes > 0 AND bytes <= 2147483648),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'issued' CHECK (state IN ('issued','accepted','rejected','abandoned')),
  declared_sha256 text CHECK (declared_sha256 IS NULL OR declared_sha256 ~ '^[a-f0-9]{64}$'),
  accepted_key text, accepted_at timestamptz, seconds numeric, reject_reason text,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '15 minutes'),
  CHECK ((state = 'accepted') = (accepted_key IS NOT NULL)),
  FOREIGN KEY (tenant_id, request_id) REFERENCES inference_requests(tenant_id, id)
);
ALTER TABLE worker_uploads ENABLE ROW LEVEL SECURITY; ALTER TABLE worker_uploads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON worker_uploads USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE (state, declared_sha256, accepted_key, accepted_at, seconds, reject_reason) ON worker_uploads TO cinemind_app;
CREATE FUNCTION worker_uploads_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.request_id, NEW.attempt, NEW.worker_id, NEW.mime, NEW.bytes, NEW.issued_at, NEW.expires_at) IS DISTINCT FROM (OLD.tenant_id, OLD.request_id, OLD.attempt, OLD.worker_id, OLD.mime, OLD.bytes, OLD.issued_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'An authorized upload cannot be changed, only settled.';
  END IF;
  IF OLD.state <> 'issued' THEN RAISE EXCEPTION 'An upload that has been settled cannot change again.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER worker_uploads_guard BEFORE UPDATE ON worker_uploads FOR EACH ROW EXECUTE FUNCTION worker_uploads_guard();
CREATE INDEX worker_uploads_by_request ON worker_uploads (tenant_id, request_id, attempt);

ALTER TABLE inference_receipts DROP CONSTRAINT inference_receipts_event_check;
ALTER TABLE inference_receipts ADD CONSTRAINT inference_receipts_event_check CHECK (event IN ('accepted','replayed','refused','started','progress','succeeded','failed','cancelled','timed_out','requeued','quarantined','inference_suspended','inference_resumed','worker_grant_refused','upload_authorized','artifact_accepted','artifact_rejected','cancel_requested','cancel_acknowledged','worker_quarantined','upload_abandoned','worker_deregistered') OR event LIKE 'termination_confirmed:%');
