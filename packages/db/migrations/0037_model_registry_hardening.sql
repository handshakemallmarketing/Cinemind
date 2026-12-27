-- CM-OSS-002 registry hardening, from an adversarial review of migration 0036. Add-only.
-- Weaknesses found and closed here:
--  1. A row could be INSERTed straight in at "production_approved" with a made-up license. Rows now enter bare, as "discovered".
--  2. Rows and history could be DELETEd or TRUNCATEd. Both are now refused (retire a model instead).
--  3. License facts, revision, checksum and the benchmark result could be written with no evidence and no record. Every change now
--     needs evidence and a named person and is written to the history.
--  4. A suspended model's facts were silently unprotected, and a retired model's too. Facts may change only before simulation approval
--     or while suspended for re-review, and never once retired.
--  5. "Passed benchmark" could be set at any time, and kept across a suspension. It can now only follow "planned" at the right step,
--     and leaving suspension clears it.
--  6. "Allowed" never said where. Simulation approval now needs the usage and territory limits written down (even if the entry is "none").
--  7. A model had one role only, so a model that serves two (drafting and suggesting) could not be used for the second.

ALTER TABLE model_lifecycle_events ADD COLUMN kind text NOT NULL DEFAULT 'step' CHECK (kind IN ('step','facts'));
ALTER TABLE model_lifecycle_events ADD COLUMN changes jsonb;
ALTER TABLE model_checkpoints ADD COLUMN also_roles text[] NOT NULL DEFAULT '{}'
  CHECK (also_roles <@ ARRAY['draft','suggest','critique','image','image_edit','preview','hero','extend']::text[]);
UPDATE model_checkpoints SET also_roles = '{suggest}' WHERE publisher_id = 'Qwen/Qwen3.5-9B';

CREATE OR REPLACE FUNCTION model_checkpoints_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ev text := nullif(current_setting('cinemind.model_evidence', true), ''); who text := nullif(current_setting('cinemind.model_actor', true), '');
  identity_changed boolean; bench_changed boolean; step_changed boolean; ch jsonb := '{}'::jsonb;
BEGIN
  identity_changed := (NEW.artifact_revision, NEW.artifact_checksum, NEW.license_name, NEW.license_version, NEW.commercial_use, NEW.usage_restrictions)
    IS DISTINCT FROM (OLD.artifact_revision, OLD.artifact_checksum, OLD.license_name, OLD.license_version, OLD.commercial_use, OLD.usage_restrictions);
  bench_changed := NEW.benchmark_status IS DISTINCT FROM OLD.benchmark_status;
  step_changed := NEW.lifecycle IS DISTINCT FROM OLD.lifecycle;
  IF NOT (identity_changed OR bench_changed OR step_changed) THEN NEW.updated_at := now(); RETURN NEW; END IF;

  IF OLD.lifecycle = 'retired' THEN RAISE EXCEPTION 'A retired model cannot come back or be changed.'; END IF;
  IF ev IS NULL OR who IS NULL THEN RAISE EXCEPTION 'A change to a model needs written evidence and a named person: use advance_model or record_model_facts.'; END IF;

  IF identity_changed AND model_rank(OLD.lifecycle) >= 4 THEN
    RAISE EXCEPTION 'A model that has been approved for simulation cannot have its revision, checksum or license facts changed. Suspend it and review it again.';
  END IF;
  IF bench_changed AND NOT (
       (NEW.benchmark_status = 'planned' AND OLD.benchmark_status IN ('none','failed') AND OLD.lifecycle = 'simulation_approved')
    OR (NEW.benchmark_status IN ('passed','failed') AND OLD.benchmark_status = 'planned' AND OLD.lifecycle = 'benchmark_approved')) THEN
    RAISE EXCEPTION 'A benchmark result can only be recorded in order: planned after simulation approval, then passed or failed once benchmark-approved.';
  END IF;

  IF step_changed THEN
    IF NEW.lifecycle = 'retired' OR NEW.lifecycle = 'suspended' THEN NULL;
    ELSIF OLD.lifecycle = 'suspended' THEN
      IF NEW.lifecycle <> 'license_review' THEN RAISE EXCEPTION 'A suspended model can only go back to license review.'; END IF;
      NEW.benchmark_status := 'none';
    ELSIF model_rank(NEW.lifecycle) IS DISTINCT FROM model_rank(OLD.lifecycle) + 1 THEN
      RAISE EXCEPTION 'A model moves one step at a time, forward: % to % is not allowed.', OLD.lifecycle, NEW.lifecycle;
    END IF;
    IF NEW.lifecycle = 'technical_review' AND (NEW.license_name IS NULL OR NEW.license_version IS NULL OR NEW.commercial_use = 'unverified') THEN
      RAISE EXCEPTION 'The license name, version and commercial-use finding must be recorded before technical review.'; END IF;
    IF NEW.lifecycle = 'simulation_approved' AND (NEW.commercial_use <> 'allowed' OR NEW.artifact_revision IS NULL OR NEW.artifact_checksum IS NULL OR NEW.usage_restrictions IS NULL) THEN
      RAISE EXCEPTION 'A model needs an allowed commercial-use finding, a pinned revision, a checksum and its usage and territory limits written down before it is approved for simulation.'; END IF;
    IF NEW.lifecycle = 'benchmark_approved' AND NEW.benchmark_status <> 'planned' THEN RAISE EXCEPTION 'A benchmark must be planned first.'; END IF;
    IF NEW.lifecycle = 'qualified' AND NEW.benchmark_status <> 'passed' THEN RAISE EXCEPTION 'A model is qualified only after a passed benchmark.'; END IF;
    INSERT INTO model_lifecycle_events(checkpoint_id, from_state, to_state, evidence, actor, kind) VALUES (OLD.id, OLD.lifecycle, NEW.lifecycle, ev, who, 'step');
  END IF;
  IF identity_changed OR bench_changed THEN
    IF NEW.artifact_revision IS DISTINCT FROM OLD.artifact_revision THEN ch := ch || jsonb_build_object('artifact_revision', NEW.artifact_revision); END IF;
    IF NEW.artifact_checksum IS DISTINCT FROM OLD.artifact_checksum THEN ch := ch || jsonb_build_object('artifact_checksum', NEW.artifact_checksum); END IF;
    IF NEW.license_name IS DISTINCT FROM OLD.license_name THEN ch := ch || jsonb_build_object('license_name', NEW.license_name); END IF;
    IF NEW.license_version IS DISTINCT FROM OLD.license_version THEN ch := ch || jsonb_build_object('license_version', NEW.license_version); END IF;
    IF NEW.commercial_use IS DISTINCT FROM OLD.commercial_use THEN ch := ch || jsonb_build_object('commercial_use', NEW.commercial_use); END IF;
    IF NEW.usage_restrictions IS DISTINCT FROM OLD.usage_restrictions THEN ch := ch || jsonb_build_object('usage_restrictions', NEW.usage_restrictions); END IF;
    IF NEW.benchmark_status IS DISTINCT FROM OLD.benchmark_status THEN ch := ch || jsonb_build_object('benchmark_status', NEW.benchmark_status); END IF;
    INSERT INTO model_lifecycle_events(checkpoint_id, from_state, to_state, evidence, actor, kind, changes) VALUES (OLD.id, OLD.lifecycle, NEW.lifecycle, ev, who, 'facts', ch);
  END IF;
  PERFORM set_config('cinemind.model_evidence', '', true); PERFORM set_config('cinemind.model_actor', '', true);
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- Recording facts: the second and last way to change a model. Any key left out is left as it was.
CREATE FUNCTION record_model_facts(p_id uuid, p_evidence text, p_actor text, p_changes jsonb) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_changes IS NULL OR jsonb_typeof(p_changes) <> 'object' OR p_changes = '{}'::jsonb THEN RAISE EXCEPTION 'Name at least one fact to record.'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_changes) k WHERE k NOT IN ('artifact_revision','artifact_checksum','license_name','license_version','commercial_use','usage_restrictions','benchmark_status')) THEN
    RAISE EXCEPTION 'That is not a fact a model carries.'; END IF;
  PERFORM set_config('cinemind.model_evidence', p_evidence, true); PERFORM set_config('cinemind.model_actor', p_actor, true);
  UPDATE model_checkpoints SET
    artifact_revision = CASE WHEN p_changes ? 'artifact_revision' THEN p_changes->>'artifact_revision' ELSE artifact_revision END,
    artifact_checksum = CASE WHEN p_changes ? 'artifact_checksum' THEN p_changes->>'artifact_checksum' ELSE artifact_checksum END,
    license_name = CASE WHEN p_changes ? 'license_name' THEN p_changes->>'license_name' ELSE license_name END,
    license_version = CASE WHEN p_changes ? 'license_version' THEN p_changes->>'license_version' ELSE license_version END,
    commercial_use = CASE WHEN p_changes ? 'commercial_use' THEN p_changes->>'commercial_use' ELSE commercial_use END,
    usage_restrictions = CASE WHEN p_changes ? 'usage_restrictions' THEN p_changes->>'usage_restrictions' ELSE usage_restrictions END,
    benchmark_status = CASE WHEN p_changes ? 'benchmark_status' THEN p_changes->>'benchmark_status' ELSE benchmark_status END
  WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'No such model.'; END IF;
END $$;
REVOKE ALL ON FUNCTION record_model_facts(uuid, text, text, jsonb) FROM PUBLIC;

-- Rows enter bare. Nothing can be approved by how it was inserted.
CREATE FUNCTION model_checkpoints_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lifecycle <> 'discovered' OR NEW.benchmark_status <> 'none' OR NEW.commercial_use <> 'unverified' OR NEW.artifact_revision IS NOT NULL
     OR NEW.artifact_checksum IS NOT NULL OR NEW.license_name IS NOT NULL OR NEW.license_version IS NOT NULL OR NEW.usage_restrictions IS NOT NULL THEN
    RAISE EXCEPTION 'A model enters the registry as discovered with nothing verified. Record facts and steps afterwards, with evidence.';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER model_checkpoints_insert_guard BEFORE INSERT ON model_checkpoints FOR EACH ROW EXECUTE FUNCTION model_checkpoints_insert_guard();

-- Nothing is deleted or emptied: a model that should not be used is suspended or retired.
CREATE FUNCTION model_registry_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'The model registry is never deleted from or emptied. Retire a model instead.'; END $$;
CREATE TRIGGER model_checkpoints_no_delete BEFORE DELETE ON model_checkpoints FOR EACH ROW EXECUTE FUNCTION model_registry_no_delete();
CREATE TRIGGER model_checkpoints_no_truncate BEFORE TRUNCATE ON model_checkpoints FOR EACH STATEMENT EXECUTE FUNCTION model_registry_no_delete();
CREATE TRIGGER model_events_no_truncate BEFORE TRUNCATE ON model_lifecycle_events FOR EACH STATEMENT EXECUTE FUNCTION model_registry_no_delete();
CREATE TRIGGER inference_gate_no_delete BEFORE DELETE ON inference_gate FOR EACH ROW EXECUTE FUNCTION model_registry_no_delete();
CREATE TRIGGER inference_gate_no_truncate BEFORE TRUNCATE ON inference_gate FOR EACH STATEMENT EXECUTE FUNCTION model_registry_no_delete();
