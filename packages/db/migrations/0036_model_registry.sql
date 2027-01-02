-- CM-OSS-002 phase B: a versioned registry of open-weight model checkpoints and the one switch that keeps live inference off.
-- Add-only. The registry belongs to the platform, not to a company, so it has no company column; the app can only read it.
-- Nothing here loads a model, calls a service or spends anything. Every checkpoint starts as "discovered" with every unverified
-- fact left empty: an unknown license, revision or checksum is NULL, never a guess, and the database refuses to advance a model past a
-- step until the facts that step needs are filled in.

CREATE TABLE model_checkpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  publisher_id text NOT NULL UNIQUE CHECK (length(publisher_id) BETWEEN 3 AND 200),
  family text NOT NULL CHECK (family IN ('qwen','deepseek','qwen_image','wan','hunyuan','skyreels')),
  role text NOT NULL CHECK (role IN ('draft','suggest','critique','image','image_edit','preview','hero','extend')),
  lifecycle text NOT NULL DEFAULT 'discovered' CHECK (lifecycle IN
    ('discovered','license_review','technical_review','simulation_approved','benchmark_approved','qualified','production_approved','suspended','retired')),
  artifact_revision text,                       -- immutable publisher revision (a commit id), not a branch name
  artifact_checksum text,                       -- sha256 of the artifact set, as recorded by the person who verified it
  license_name text,
  license_version text,
  commercial_use text NOT NULL DEFAULT 'unverified' CHECK (commercial_use IN ('unverified','allowed','restricted','forbidden')),
  usage_restrictions text,                      -- geographic and usage limits, in the license's own terms
  min_vram_gb integer CHECK (min_vram_gb IS NULL OR min_vram_gb > 0),
  engines text[] NOT NULL DEFAULT '{}',
  precisions text[] NOT NULL DEFAULT '{}',
  modes text[] NOT NULL DEFAULT '{}',
  max_resolution text,
  max_seconds integer CHECK (max_seconds IS NULL OR max_seconds > 0),
  benchmark_status text NOT NULL DEFAULT 'none' CHECK (benchmark_status IN ('none','planned','passed','failed')),
  known_limitations text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (artifact_checksum IS NULL OR artifact_checksum ~ '^[a-f0-9]{64}$'),
  CHECK (artifact_revision IS NULL OR artifact_revision ~ '^[a-f0-9]{40}$')
);

CREATE TABLE model_lifecycle_events (
  id bigserial PRIMARY KEY,
  checkpoint_id uuid NOT NULL REFERENCES model_checkpoints(id),
  from_state text NOT NULL,
  to_state text NOT NULL,
  evidence text NOT NULL CHECK (length(evidence) BETWEEN 10 AND 2000),
  actor text NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  at timestamptz NOT NULL DEFAULT now()
);

-- The step order. Suspended and retired sit outside it.
CREATE FUNCTION model_rank(s text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE s WHEN 'discovered' THEN 1 WHEN 'license_review' THEN 2 WHEN 'technical_review' THEN 3 WHEN 'simulation_approved' THEN 4
    WHEN 'benchmark_approved' THEN 5 WHEN 'qualified' THEN 6 WHEN 'production_approved' THEN 7 ELSE NULL END
$$;

CREATE FUNCTION model_checkpoints_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ev text := nullif(current_setting('cinemind.model_evidence', true), ''); who text := nullif(current_setting('cinemind.model_actor', true), '');
BEGIN
  IF model_rank(OLD.lifecycle) >= 4 AND (NEW.artifact_revision IS DISTINCT FROM OLD.artifact_revision OR NEW.artifact_checksum IS DISTINCT FROM OLD.artifact_checksum
     OR NEW.license_name IS DISTINCT FROM OLD.license_name OR NEW.license_version IS DISTINCT FROM OLD.license_version OR NEW.commercial_use IS DISTINCT FROM OLD.commercial_use) THEN
    RAISE EXCEPTION 'A model that has been approved for simulation cannot have its revision, checksum or license facts changed. Suspend it and review it again.';
  END IF;
  IF NEW.lifecycle IS DISTINCT FROM OLD.lifecycle THEN
    IF ev IS NULL OR who IS NULL THEN RAISE EXCEPTION 'A model step needs written evidence and a named person: use advance_model.'; END IF;
    IF OLD.lifecycle = 'retired' THEN RAISE EXCEPTION 'A retired model cannot come back.'; END IF;
    IF NEW.lifecycle = 'retired' OR NEW.lifecycle = 'suspended' THEN NULL;
    ELSIF OLD.lifecycle = 'suspended' THEN
      IF NEW.lifecycle <> 'license_review' THEN RAISE EXCEPTION 'A suspended model can only go back to license review.'; END IF;
    ELSIF model_rank(NEW.lifecycle) IS DISTINCT FROM model_rank(OLD.lifecycle) + 1 THEN
      RAISE EXCEPTION 'A model moves one step at a time, forward: % to % is not allowed.', OLD.lifecycle, NEW.lifecycle;
    END IF;
    IF NEW.lifecycle = 'technical_review' AND (NEW.license_name IS NULL OR NEW.license_version IS NULL OR NEW.commercial_use = 'unverified') THEN
      RAISE EXCEPTION 'The license name, version and commercial-use finding must be recorded before technical review.'; END IF;
    IF NEW.lifecycle = 'simulation_approved' AND (NEW.commercial_use <> 'allowed' OR NEW.artifact_revision IS NULL OR NEW.artifact_checksum IS NULL) THEN
      RAISE EXCEPTION 'A model needs an allowed commercial-use finding, a pinned revision and a checksum before it is approved for simulation.'; END IF;
    IF NEW.lifecycle = 'benchmark_approved' AND NEW.benchmark_status <> 'planned' THEN RAISE EXCEPTION 'A benchmark must be planned first.'; END IF;
    IF NEW.lifecycle = 'qualified' AND NEW.benchmark_status <> 'passed' THEN RAISE EXCEPTION 'A model is qualified only after a passed benchmark.'; END IF;
    INSERT INTO model_lifecycle_events(checkpoint_id, from_state, to_state, evidence, actor) VALUES (OLD.id, OLD.lifecycle, NEW.lifecycle, ev, who);
    PERFORM set_config('cinemind.model_evidence', '', true); PERFORM set_config('cinemind.model_actor', '', true);
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER model_checkpoints_guard BEFORE UPDATE ON model_checkpoints FOR EACH ROW EXECUTE FUNCTION model_checkpoints_guard();

-- The only way to change a model's step. Not granted to the app: only the platform's owner connection can call it.
CREATE FUNCTION advance_model(p_id uuid, p_to text, p_evidence text, p_actor text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('cinemind.model_evidence', p_evidence, true); PERFORM set_config('cinemind.model_actor', p_actor, true);
  UPDATE model_checkpoints SET lifecycle = p_to WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'No such model.'; END IF;
END $$;
REVOKE ALL ON FUNCTION advance_model(uuid, text, text, text) FROM PUBLIC;

-- Events cannot be changed or removed.
CREATE FUNCTION model_events_frozen() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'The model history cannot be changed.'; END $$;
CREATE TRIGGER model_events_frozen BEFORE UPDATE OR DELETE ON model_lifecycle_events FOR EACH ROW EXECUTE FUNCTION model_events_frozen();

-- The one switch for live inference. The check makes "on" impossible to store: turning it on needs a new migration, reviewed on its own.
CREATE TABLE inference_gate (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  live_inference boolean NOT NULL DEFAULT false CHECK (live_inference = false),
  note text NOT NULL DEFAULT 'Live inference is not authorized. Everything runs as a simulation.'
);
INSERT INTO inference_gate DEFAULT VALUES;

GRANT SELECT ON model_checkpoints, model_lifecycle_events, inference_gate TO cinemind_app;

INSERT INTO model_checkpoints(publisher_id, family, role) VALUES
  ('Qwen/Qwen3.5-9B', 'qwen', 'draft'),
  ('deepseek-ai/DeepSeek-R1-Distill-Qwen-14B', 'deepseek', 'critique'),
  ('Qwen/Qwen-Image-2512', 'qwen_image', 'image'),
  ('Qwen/Qwen-Image-Edit-2511', 'qwen_image', 'image_edit'),
  ('Wan-AI/Wan2.2-TI2V-5B', 'wan', 'preview'),
  ('Wan-AI/Wan2.2-I2V-A14B', 'wan', 'hero'),
  ('tencent/HunyuanVideo-1.5', 'hunyuan', 'hero'),
  ('Skywork/SkyReels-V2-DF-14B-720P', 'skyreels', 'extend'),
  ('Skywork/SkyReels-V3-R2V-14B', 'skyreels', 'hero');
