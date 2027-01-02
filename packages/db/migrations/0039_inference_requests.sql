-- CM-OSS-003 Phase C: the inference gateway's own record of work. Only the synthetic provider exists, and the database itself
-- refuses anything else: the mode and the provider are fixed by constraints, the model is re-checked against the registry in the
-- same transaction that accepts the request and again when it is dispatched, and the company's simulated budget is checked under
-- a lock. Nothing here can start a real model, whatever the application does.

CREATE FUNCTION inference_role_ok(p_kind text, p_role text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_kind, p_role) IN (('text','draft'),('text','suggest'),('text','critique'),('image','image'),('image_edit','image_edit'),
    ('text_to_video','preview'),('text_to_video','hero'),('image_to_video','preview'),('image_to_video','hero'),('video_extension','extend'))
$$;

CREATE TABLE inference_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('text','image','image_edit','text_to_video','image_to_video','video_extension')),
  role text NOT NULL,
  checkpoint_id uuid NOT NULL REFERENCES model_checkpoints(id),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  mode text NOT NULL DEFAULT 'simulation' CHECK (mode = 'simulation'),
  provider text NOT NULL DEFAULT 'synthetic' CHECK (provider = 'synthetic'),
  territory text NOT NULL CHECK (territory ~ '^[A-Z]{2}$'),
  intended_use text NOT NULL CHECK (intended_use IN ('commercial_film_production','internal_testing','research')),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  estimate_micros bigint NOT NULL CHECK (estimate_micros >= 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled','timed_out')),
  progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  lease_owner text, lease_expires_at timestamptz,
  deadline_at timestamptz NOT NULL,
  error_code text, error_message text,
  output_sha256 text CHECK (output_sha256 IS NULL OR output_sha256 ~ '^[a-f0-9]{64}$'), output_bytes bigint CHECK (output_bytes IS NULL OR output_bytes > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz,
  CHECK (inference_role_ok(kind, role)),
  CHECK ((status = 'succeeded') = (output_sha256 IS NOT NULL)),
  UNIQUE (tenant_id, id), UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id)
);
CREATE INDEX inference_requests_pick ON inference_requests (tenant_id, status, created_at);

-- Receipts: what the gateway decided and why, including refusals that never became a request. Written once, never changed.
CREATE TABLE inference_receipts (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  request_id uuid,
  event text NOT NULL CHECK (event IN ('accepted','replayed','refused','started','progress','succeeded','failed','cancelled','timed_out','requeued')),
  code text, detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  simulated boolean NOT NULL DEFAULT true CHECK (simulated),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, request_id) REFERENCES inference_requests(tenant_id, id)
);
CREATE INDEX inference_receipts_req ON inference_receipts (tenant_id, request_id, id);
CREATE FUNCTION inference_receipt_frozen() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'A receipt cannot be changed or removed.'; END $$;
CREATE TRIGGER inference_receipts_frozen BEFORE UPDATE OR DELETE ON inference_receipts FOR EACH STATEMENT EXECUTE FUNCTION inference_receipt_frozen();
CREATE TRIGGER inference_receipts_no_truncate BEFORE TRUNCATE ON inference_receipts FOR EACH STATEMENT EXECUTE FUNCTION inference_receipt_frozen();

-- Acceptance gate. Runs for every insert, however it is made.
CREATE FUNCTION inference_accept_gate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ceiling bigint; committed bigint;
BEGIN
  IF NEW.status <> 'queued' OR NEW.attempts <> 0 OR NEW.progress <> 0 THEN RAISE EXCEPTION 'A request enters the queue untouched.'; END IF;
  PERFORM assert_checkpoint_usable(NEW.checkpoint_id, NEW.role, NEW.territory, NEW.intended_use, NEW.manifest_sha256, NEW.mode);
  PERFORM pg_advisory_xact_lock(hashtext('cinemind:inference_budget:' || NEW.tenant_id::text));
  SELECT ceiling_micros INTO ceiling FROM spend_ceilings WHERE tenant_id = NEW.tenant_id;
  SELECT coalesce(sum(estimate_micros), 0) INTO committed FROM inference_requests WHERE tenant_id = NEW.tenant_id AND status IN ('queued','running','succeeded');
  IF coalesce(ceiling, 0) < committed + NEW.estimate_micros THEN RAISE EXCEPTION 'BUDGET_EXHAUSTED'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER inference_accept_gate BEFORE INSERT ON inference_requests FOR EACH ROW EXECUTE FUNCTION inference_accept_gate();

-- What a request may do next, and the re-check at dispatch. A finished request stays finished.
CREATE FUNCTION inference_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('succeeded','failed','cancelled','timed_out') THEN RAISE EXCEPTION 'A finished request cannot change.'; END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'queued' AND NEW.status IN ('running','cancelled','failed'))
    OR (OLD.status = 'running' AND NEW.status IN ('succeeded','failed','cancelled','timed_out','queued'))) THEN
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
CREATE TRIGGER inference_transition BEFORE UPDATE ON inference_requests FOR EACH ROW EXECUTE FUNCTION inference_transition();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['inference_requests','inference_receipts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON inference_requests, inference_receipts TO cinemind_app;
GRANT UPDATE (status, progress, attempts, lease_owner, lease_expires_at, error_code, error_message, output_sha256, output_bytes, started_at, finished_at) ON inference_requests TO cinemind_app;
GRANT USAGE ON SEQUENCE inference_receipts_id_seq TO cinemind_app;
