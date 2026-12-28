-- CM-OSS-T05, T07, T14, T15: money that may already have been spent stays counted until someone confirms what it was.
--  * A request cancelled while a worker was running it, or failed because its worker kept disappearing, keeps its estimate counted against
--    the ceiling ("open exposure") until a billing report settles it.
--  * A billing report is accepted once per request. A second report that disagrees is refused; the same report again changes nothing.
--  * A GPU node with no known price cannot be provisioned.
ALTER TABLE inference_requests ADD COLUMN exposure_open boolean NOT NULL DEFAULT false, ADD COLUMN settled_micros bigint CHECK (settled_micros IS NULL OR settled_micros >= 0);
GRANT UPDATE (exposure_open) ON inference_requests TO cinemind_app;

CREATE TABLE inference_billing_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  request_id uuid NOT NULL,
  source text NOT NULL CHECK (length(source) BETWEEN 1 AND 100),
  amount_micros bigint NOT NULL CHECK (amount_micros >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES inference_requests(tenant_id, id)
);
ALTER TABLE inference_billing_reports ENABLE ROW LEVEL SECURITY; ALTER TABLE inference_billing_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inference_billing_reports USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT ON inference_billing_reports TO cinemind_app;
CREATE FUNCTION inference_billing_frozen() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'A billing report cannot be changed or removed.'; END $$;
CREATE TRIGGER inference_billing_frozen BEFORE UPDATE OR DELETE ON inference_billing_reports FOR EACH STATEMENT EXECUTE FUNCTION inference_billing_frozen();
CREATE TRIGGER inference_billing_no_truncate BEFORE TRUNCATE ON inference_billing_reports FOR EACH STATEMENT EXECUTE FUNCTION inference_billing_frozen();

CREATE OR REPLACE FUNCTION inference_accept_gate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ceiling bigint; committed bigint;
BEGIN
  IF NEW.status <> 'queued' OR NEW.attempts <> 0 OR NEW.progress <> 0 OR NEW.exposure_open THEN RAISE EXCEPTION 'A request enters the queue untouched.'; END IF;
  PERFORM assert_checkpoint_usable(NEW.checkpoint_id, NEW.role, NEW.territory, NEW.intended_use, NEW.manifest_sha256, NEW.mode);
  PERFORM pg_advisory_xact_lock(hashtext('cinemind:inference_budget:' || NEW.tenant_id::text));
  SELECT ceiling_micros INTO ceiling FROM spend_ceilings WHERE tenant_id = NEW.tenant_id;
  SELECT coalesce(sum(CASE WHEN exposure_open THEN estimate_micros WHEN settled_micros IS NOT NULL THEN settled_micros
                           WHEN status IN ('queued','running','succeeded') THEN estimate_micros ELSE 0 END), 0) INTO committed FROM inference_requests WHERE tenant_id = NEW.tenant_id;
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
  IF NEW.exposure_open AND NOT OLD.exposure_open AND NOT ((OLD.status = 'running' AND NEW.status = 'cancelled') OR (NEW.status = 'failed' AND NEW.error_code = 'WORKER_LOST')) THEN
    RAISE EXCEPTION 'Money is only left open when a running request is cancelled or its worker is lost.'; END IF;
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

-- Settles open exposure with the provider's own figure. The first report wins; a different one later is a conflict, not an update.
CREATE FUNCTION reconcile_exposure(p_request uuid, p_source text, p_amount bigint) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid; r inference_requests; prior bigint;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'BILLING_NOT_YOURS'; END IF;
  SELECT * INTO r FROM inference_requests WHERE id = p_request AND tenant_id = t FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BILLING_NOT_YOURS'; END IF;
  IF p_amount IS NULL OR p_amount < 0 THEN RAISE EXCEPTION 'BILLING_INVALID'; END IF;
  SELECT amount_micros INTO prior FROM inference_billing_reports WHERE request_id = p_request;
  IF FOUND THEN
    IF prior <> p_amount THEN RAISE EXCEPTION 'BILLING_CONFLICT'; END IF;
    RETURN prior;                                                    -- the same report again: nothing changes
  END IF;
  IF NOT r.exposure_open THEN RAISE EXCEPTION 'BILLING_NOTHING_OPEN'; END IF;
  IF p_amount > r.estimate_micros THEN RAISE EXCEPTION 'BILLING_EXCEEDS_ESTIMATE'; END IF;
  INSERT INTO inference_billing_reports(tenant_id, request_id, source, amount_micros) VALUES (t, p_request, p_source, p_amount);
  PERFORM set_config('cinemind.reconciling', '1', true);
  UPDATE inference_requests SET exposure_open = false, settled_micros = p_amount WHERE id = p_request;
  PERFORM set_config('cinemind.reconciling', '0', true);
  RETURN p_amount;
END $$;
REVOKE ALL ON FUNCTION reconcile_exposure(uuid, text, bigint) FROM PUBLIC; GRANT EXECUTE ON FUNCTION reconcile_exposure(uuid, text, bigint) TO cinemind_app;

-- T05: a node whose price is unknown, zero or missing cannot be provisioned, because nothing could be budgeted against it.
CREATE OR REPLACE FUNCTION provision_simulated_node(p_label text, p_model text, p_vram integer, p_hourly bigint) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE n uuid;
BEGIN
  IF p_hourly IS NULL OR p_hourly <= 0 THEN RAISE EXCEPTION 'GPU_COST_UNKNOWN'; END IF;
  INSERT INTO gpu_nodes(label, gpu_model, vram_gb, hourly_micros) VALUES (p_label, p_model, p_vram, p_hourly) RETURNING id INTO n;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION provision_simulated_node(text, text, integer, bigint) FROM PUBLIC, cinemind_app;
