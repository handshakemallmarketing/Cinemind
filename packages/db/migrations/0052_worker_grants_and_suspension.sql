-- CM-008: a worker that runs away from the control plane's private network proves who it is with a short-lived grant, and an owner can stop
-- all dispatch for a company at once. Nothing here holds a secret: the signing key lives in the API's environment, the grant row only
-- records that a token was issued, until when, and whether it has been revoked.
CREATE TABLE worker_token_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  worker_base_id text NOT NULL CHECK (length(worker_base_id) BETWEEN 1 AND 80),
  scopes text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 8),
  issued_by text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  -- Every call carries the next number. A recorded call sent again carries an old one and is refused.
  last_seq bigint NOT NULL DEFAULT 0,
  -- The worker's own report that its network is closed except for what it needs. A report is evidence about the past; it expires.
  egress_attested_at timestamptz,
  egress_ok boolean,
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '15 minutes')
);
ALTER TABLE worker_token_grants ENABLE ROW LEVEL SECURITY; ALTER TABLE worker_token_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON worker_token_grants USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE (revoked_at, last_seq, egress_attested_at, egress_ok) ON worker_token_grants TO cinemind_app;

-- One row per company that has been stopped. Clearing it is a deliberate act that keeps the history in the receipts.
CREATE TABLE inference_halts (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
  halted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  halted_by text NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500)
);
ALTER TABLE inference_halts ENABLE ROW LEVEL SECURITY; ALTER TABLE inference_halts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inference_halts USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, DELETE ON inference_halts TO cinemind_app;

-- The database repeats the rule so a bug in a caller cannot dispatch work for a stopped company: nothing new may be accepted,
-- and nothing queued may start running.
CREATE FUNCTION refuse_when_halted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM inference_halts WHERE tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'INFERENCE_SUSPENDED: inference is stopped for this company';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inference_requests_halted_insert BEFORE INSERT ON inference_requests FOR EACH ROW EXECUTE FUNCTION refuse_when_halted();
CREATE TRIGGER inference_requests_halted_start BEFORE UPDATE OF status ON inference_requests FOR EACH ROW
  WHEN (OLD.status = 'queued' AND NEW.status = 'running') EXECUTE FUNCTION refuse_when_halted();

-- The stop and the restart of a company's inference are written to the same receipt trail as everything else.
ALTER TABLE inference_receipts DROP CONSTRAINT inference_receipts_event_check;
ALTER TABLE inference_receipts ADD CONSTRAINT inference_receipts_event_check CHECK (event IN ('accepted','replayed','refused','started','progress','succeeded','failed','cancelled','timed_out','requeued','quarantined','inference_suspended','inference_resumed','worker_grant_refused') OR event LIKE 'termination_confirmed:%');
