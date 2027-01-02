-- CM-OSS-003 registry closure. Add-only for data; the two old change functions that took a typed-in actor name are replaced,
-- because a name someone types is not an identity. Findings closed here: OSS-R02 (model and revision separated), OSS-R03 (rules
-- structured and frozen), OSS-R04 (benchmark plans and runs as evidence), OSS-R05 (identity from a verified session), OSS-R07
-- (re-check inside the transaction), OSS-R08 (roles, hash chain, integrity check), OSS-R09 (manifest of every file).
-- Trust boundary, stated plainly: a database superuser can still disable a trigger or rewrite a table. registry_integrity_check()
-- and the hash chain make that detectable, not impossible. Everything below that line is enforced against every other role.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cinemind_registry') THEN CREATE ROLE cinemind_registry NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF;
END $$;

-- Who may change the registry, and at what level. The first administrator is added by the database owner; everyone after that is
-- added by an administrator, through a function, with the grant recorded.
CREATE TABLE registry_reviewers (
  principal_id uuid PRIMARY KEY REFERENCES person_identities(principal_id),
  role text NOT NULL CHECK (role IN ('reviewer','administrator')),
  granted_by uuid,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

-- Models (who published what) are separate from checkpoints (one exact revision, governed on its own).
CREATE TABLE models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  publisher_id text NOT NULL UNIQUE CHECK (length(publisher_id) BETWEEN 3 AND 200),
  family text NOT NULL,
  is_synthetic boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO models(publisher_id, family) SELECT publisher_id, family FROM model_checkpoints;
ALTER TABLE model_checkpoints ADD COLUMN model_id uuid REFERENCES models(id);
UPDATE model_checkpoints c SET model_id = m.id FROM models m WHERE m.publisher_id = c.publisher_id;
ALTER TABLE model_checkpoints ALTER COLUMN model_id SET NOT NULL;
ALTER TABLE model_checkpoints DROP CONSTRAINT model_checkpoints_publisher_id_key;
ALTER TABLE model_checkpoints ADD COLUMN revision_label text NOT NULL DEFAULT 'initial' CHECK (revision_label ~ '^[A-Za-z0-9._-]{1,60}$');
ALTER TABLE model_checkpoints ADD UNIQUE (model_id, revision_label);
CREATE UNIQUE INDEX model_checkpoints_one_revision ON model_checkpoints(model_id, artifact_revision) WHERE artifact_revision IS NOT NULL;
ALTER TABLE model_checkpoints ADD COLUMN version bigint NOT NULL DEFAULT 1;
-- Structured license rules. Free text is for people; only these columns decide eligibility. Unknown or ambiguous fails closed.
ALTER TABLE model_checkpoints ADD COLUMN rules_status text NOT NULL DEFAULT 'unreviewed' CHECK (rules_status IN ('unreviewed','structured','ambiguous'));
ALTER TABLE model_checkpoints ADD COLUMN excluded_territories text[] NOT NULL DEFAULT '{}';
ALTER TABLE model_checkpoints ADD COLUMN permitted_uses text[] NOT NULL DEFAULT '{}';
ALTER TABLE model_checkpoints ADD COLUMN prohibited_uses text[] NOT NULL DEFAULT '{}';
ALTER TABLE model_checkpoints ADD COLUMN source_repo text CHECK (source_repo IS NULL OR length(source_repo) BETWEEN 3 AND 300);
ALTER TABLE model_checkpoints ADD COLUMN manifest_runtime jsonb;
ALTER TABLE model_checkpoints ADD COLUMN manifest_sealed_at timestamptz;
CREATE FUNCTION all_match(a text[], re text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT NOT EXISTS (SELECT 1 FROM unnest(a) x WHERE x !~ re) $$;
ALTER TABLE model_checkpoints ADD CONSTRAINT territories_are_codes CHECK (all_match(excluded_territories, '^[A-Z]{2}$'));
ALTER TABLE model_checkpoints ADD CONSTRAINT uses_are_known CHECK (permitted_uses <@ ARRAY['commercial_film_production','internal_testing','research']::text[] AND prohibited_uses <@ ARRAY['commercial_film_production','internal_testing','research']::text[]);
ALTER TABLE model_checkpoints ADD CONSTRAINT uses_do_not_overlap CHECK (NOT (permitted_uses && prohibited_uses));

-- Every file the model needs, each with its own hash and where it came from.
CREATE TABLE manifest_files (
  checkpoint_id uuid NOT NULL REFERENCES model_checkpoints(id),
  kind text NOT NULL CHECK (kind IN ('weights','config','tokenizer','text_encoder','adapter','code','other')),
  path text NOT NULL CHECK (length(path) BETWEEN 1 AND 300 AND path ~ '^[A-Za-z0-9._/-]+$' AND path !~ '(^/|\.\.)'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  bytes bigint NOT NULL CHECK (bytes > 0),
  source_repo text NOT NULL CHECK (length(source_repo) BETWEEN 3 AND 300),
  source_revision text NOT NULL CHECK (source_revision ~ '^[a-f0-9]{40}$'),
  PRIMARY KEY (checkpoint_id, kind, path)
);

-- A benchmark is planned, with its pass thresholds, before anything runs; a run then records measured results against that plan.
CREATE TABLE benchmark_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  checkpoint_id uuid NOT NULL REFERENCES model_checkpoints(id),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  workflow_version text NOT NULL CHECK (length(workflow_version) BETWEEN 1 AND 100),
  dataset_id text NOT NULL CHECK (length(dataset_id) BETWEEN 1 AND 200),
  dataset_sha256 text NOT NULL CHECK (dataset_sha256 ~ '^[a-f0-9]{64}$'),
  thresholds jsonb NOT NULL CHECK (jsonb_typeof(thresholds) = 'object' AND thresholds <> '{}'::jsonb),
  synthetic boolean NOT NULL,
  principal_id uuid NOT NULL REFERENCES person_identities(principal_id),
  session_id uuid NOT NULL REFERENCES person_sessions(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE benchmark_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_id uuid NOT NULL UNIQUE REFERENCES benchmark_plans(id),
  checkpoint_id uuid NOT NULL REFERENCES model_checkpoints(id),
  manifest_sha256 text NOT NULL,
  gpu_config jsonb NOT NULL CHECK (jsonb_typeof(gpu_config) = 'object' AND gpu_config <> '{}'::jsonb),
  runtime_env jsonb NOT NULL CHECK (jsonb_typeof(runtime_env) = 'object' AND runtime_env <> '{}'::jsonb),
  results jsonb NOT NULL CHECK (jsonb_typeof(results) = 'object' AND results <> '{}'::jsonb),
  outcome text NOT NULL CHECK (outcome IN ('passed','failed')),
  synthetic boolean NOT NULL,
  evidence text NOT NULL CHECK (length(evidence) BETWEEN 10 AND 2000),
  principal_id uuid NOT NULL REFERENCES person_identities(principal_id),
  session_id uuid NOT NULL REFERENCES person_sessions(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION frozen_row() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'This record cannot be changed or removed.'; END $$;
CREATE TRIGGER benchmark_plans_frozen BEFORE UPDATE OR DELETE ON benchmark_plans FOR EACH STATEMENT EXECUTE FUNCTION frozen_row();
CREATE TRIGGER benchmark_runs_frozen BEFORE UPDATE OR DELETE ON benchmark_runs FOR EACH STATEMENT EXECUTE FUNCTION frozen_row();
CREATE TRIGGER benchmark_plans_no_truncate BEFORE TRUNCATE ON benchmark_plans FOR EACH STATEMENT EXECUTE FUNCTION frozen_row();
CREATE TRIGGER benchmark_runs_no_truncate BEFORE TRUNCATE ON benchmark_runs FOR EACH STATEMENT EXECUTE FUNCTION frozen_row();
CREATE TRIGGER models_no_delete BEFORE DELETE ON models FOR EACH ROW EXECUTE FUNCTION model_registry_no_delete();
CREATE TRIGGER models_no_truncate BEFORE TRUNCATE ON models FOR EACH STATEMENT EXECUTE FUNCTION model_registry_no_delete();
CREATE TRIGGER manifest_files_no_truncate BEFORE TRUNCATE ON manifest_files FOR EACH STATEMENT EXECUTE FUNCTION model_registry_no_delete();

-- History: who (a verified person and session), what, and a chain so that editing or removing a row in the middle shows.
ALTER TABLE model_lifecycle_events ADD COLUMN principal_id uuid REFERENCES person_identities(principal_id);
ALTER TABLE model_lifecycle_events ADD COLUMN session_id uuid REFERENCES person_sessions(id);
ALTER TABLE model_lifecycle_events ADD COLUMN prev_hash text;
ALTER TABLE model_lifecycle_events ADD COLUMN row_hash text;
ALTER TABLE model_lifecycle_events DROP CONSTRAINT model_lifecycle_events_kind_check;
ALTER TABLE model_lifecycle_events ADD CONSTRAINT model_lifecycle_events_kind_check CHECK (kind IN ('step','facts','manifest','benchmark','access'));
CREATE FUNCTION event_hash(e model_lifecycle_events) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(concat_ws('|', coalesce(e.prev_hash,''), e.checkpoint_id, e.kind, e.from_state, e.to_state, e.evidence, e.actor,
    coalesce(e.principal_id::text,''), coalesce(e.session_id::text,''), coalesce(e.changes::text,''), to_char(e.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US')), 'UTF8')), 'hex')
$$;
CREATE FUNCTION model_events_chain() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('cinemind.registry_writer', true) IS DISTINCT FROM 'on' THEN RAISE EXCEPTION 'History is written only by the registry functions.'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('cinemind:model_events'));
  NEW.prev_hash := (SELECT row_hash FROM model_lifecycle_events ORDER BY id DESC LIMIT 1);
  NEW.at := clock_timestamp();
  NEW.row_hash := event_hash(NEW);
  RETURN NEW;
END $$;
CREATE TRIGGER model_events_chain BEFORE INSERT ON model_lifecycle_events FOR EACH ROW EXECUTE FUNCTION model_events_chain();

-- The identity behind a call: a live, second-factor session of a person who is an active reviewer (or administrator when asked).
-- The caller passes the session secret's hash, which only the signed-in person's browser could produce.
CREATE FUNCTION registry_actor(p_secret text, p_need text, OUT principal uuid, OUT session uuid) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r text;
BEGIN
  IF p_secret IS NULL OR p_secret !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'A signed-in session is required.'; END IF;
  SELECT s.principal_id, s.id INTO principal, session FROM person_sessions s
    WHERE s.secret_hash = p_secret AND s.revoked_at IS NULL AND s.expires_at > now() AND s.mfa;
  IF principal IS NULL THEN RAISE EXCEPTION 'That session is not signed in with a second step, or has ended.'; END IF;
  SELECT role INTO r FROM registry_reviewers WHERE principal_id = principal AND revoked_at IS NULL;
  IF r IS NULL OR (p_need = 'administrator' AND r <> 'administrator') THEN RAISE EXCEPTION 'This person is not allowed to do that to the registry.'; END IF;
  PERFORM set_config('cinemind.registry_writer', 'on', true);
  PERFORM set_config('cinemind.reg_principal', principal::text, true); PERFORM set_config('cinemind.reg_session', session::text, true);
END $$;
CREATE FUNCTION registry_log(p_checkpoint uuid, p_kind text, p_from text, p_to text, p_evidence text, p_changes jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO model_lifecycle_events(checkpoint_id, kind, from_state, to_state, evidence, actor, principal_id, session_id, changes)
  VALUES (p_checkpoint, p_kind, p_from, p_to, p_evidence, 'principal:' || current_setting('cinemind.reg_principal'),
    current_setting('cinemind.reg_principal')::uuid, current_setting('cinemind.reg_session')::uuid, p_changes);
END $$;

DROP FUNCTION advance_model(uuid, text, text, text);
DROP FUNCTION record_model_facts(uuid, text, text, jsonb);

-- Replaces the guard from 0037. Any column not on the short free list is governed, so a column added later is protected by default.
CREATE OR REPLACE FUNCTION model_checkpoints_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  on_ boolean := current_setting('cinemind.registry_writer', true) IS NOT DISTINCT FROM 'on';
  ev text := nullif(current_setting('cinemind.reg_evidence', true), '');
  gov_old jsonb := to_jsonb(OLD) - ARRAY['updated_at','version','lifecycle','benchmark_status','known_limitations'];
  gov_new jsonb := to_jsonb(NEW) - ARRAY['updated_at','version','lifecycle','benchmark_status','known_limitations'];
  gov_changed boolean; step_changed boolean := NEW.lifecycle IS DISTINCT FROM OLD.lifecycle; ch jsonb; lim_changed boolean := NEW.known_limitations IS DISTINCT FROM OLD.known_limitations;
  sealing boolean := current_setting('cinemind.sealing', true) IS NOT DISTINCT FROM 'on';
  benching boolean := current_setting('cinemind.benching', true) IS NOT DISTINCT FROM 'on';
  last_susp timestamptz;
BEGIN
  gov_changed := gov_new IS DISTINCT FROM gov_old;
  IF NOT (gov_changed OR step_changed OR lim_changed OR NEW.benchmark_status IS DISTINCT FROM OLD.benchmark_status) THEN NEW.updated_at := now(); RETURN NEW; END IF;
  IF NOT on_ OR ev IS NULL THEN RAISE EXCEPTION 'A change to a model needs written evidence and a verified person: use the registry functions.'; END IF;
  IF OLD.lifecycle = 'retired' THEN RAISE EXCEPTION 'A retired model cannot come back or be changed.'; END IF;
  IF NEW.benchmark_status IS DISTINCT FROM OLD.benchmark_status AND NOT benching AND NOT (step_changed AND OLD.lifecycle = 'suspended') THEN
    RAISE EXCEPTION 'A benchmark result is recorded only by a benchmark run, never typed in.'; END IF;
  IF (NEW.artifact_checksum IS DISTINCT FROM OLD.artifact_checksum OR NEW.manifest_sealed_at IS DISTINCT FROM OLD.manifest_sealed_at) AND NOT sealing THEN
    RAISE EXCEPTION 'The checksum is the hash of the sealed manifest and is set only by sealing it.'; END IF;
  IF gov_changed AND model_rank(OLD.lifecycle) >= 4 THEN
    RAISE EXCEPTION 'A model that has been approved for simulation cannot have its revision, manifest, license, rules or capability facts changed. Suspend it and review it again.';
  END IF;
  IF OLD.manifest_sealed_at IS NOT NULL AND NOT sealing AND (NEW.artifact_revision IS DISTINCT FROM OLD.artifact_revision OR NEW.source_repo IS DISTINCT FROM OLD.source_repo OR NEW.manifest_runtime IS DISTINCT FROM OLD.manifest_runtime) THEN
    RAISE EXCEPTION 'A sealed manifest cannot have its revision, repository or runtime changed. Suspend the model and review it again.';
  END IF;
  IF step_changed THEN
    IF NEW.lifecycle = 'retired' OR NEW.lifecycle = 'suspended' THEN NULL;
    ELSIF OLD.lifecycle = 'suspended' THEN
      IF NEW.lifecycle <> 'license_review' THEN RAISE EXCEPTION 'A suspended model can only go back to license review.'; END IF;
      NEW.benchmark_status := 'none';
    ELSIF model_rank(NEW.lifecycle) IS DISTINCT FROM model_rank(OLD.lifecycle) + 1 THEN
      RAISE EXCEPTION 'A model moves one step at a time, forward: % to % is not allowed.', OLD.lifecycle, NEW.lifecycle;
    END IF;
    SELECT max(at) INTO last_susp FROM model_lifecycle_events WHERE checkpoint_id = OLD.id AND to_state = 'suspended' AND kind = 'step';
    IF NEW.lifecycle = 'technical_review' AND (NEW.license_name IS NULL OR NEW.license_version IS NULL OR NEW.commercial_use = 'unverified') THEN
      RAISE EXCEPTION 'The license name, version and commercial-use finding must be recorded before technical review.'; END IF;
    IF NEW.lifecycle = 'simulation_approved' AND (NEW.commercial_use <> 'allowed' OR NEW.rules_status <> 'structured' OR cardinality(NEW.permitted_uses) = 0
         OR NEW.artifact_revision IS NULL OR NEW.manifest_sealed_at IS NULL OR NEW.usage_restrictions IS NULL OR NEW.source_repo IS NULL) THEN
      RAISE EXCEPTION 'A model needs an allowed commercial-use finding, structured license rules, a pinned revision, a sealed manifest and its usage limits written down before it is approved for simulation.'; END IF;
    IF NEW.lifecycle = 'benchmark_approved' AND NOT EXISTS (SELECT 1 FROM benchmark_plans p WHERE p.checkpoint_id = OLD.id AND p.manifest_sha256 = NEW.artifact_checksum AND (last_susp IS NULL OR p.created_at > last_susp)) THEN
      RAISE EXCEPTION 'A benchmark must be planned, with its thresholds, for the current manifest first.'; END IF;
    IF NEW.lifecycle = 'qualified' AND NOT EXISTS (SELECT 1 FROM benchmark_runs r WHERE r.checkpoint_id = OLD.id AND r.outcome = 'passed' AND r.manifest_sha256 = NEW.artifact_checksum AND (last_susp IS NULL OR r.created_at > last_susp)) THEN
      RAISE EXCEPTION 'A model is qualified only after a passed benchmark run recorded for its current manifest.'; END IF;
    PERFORM registry_log(OLD.id, 'step', OLD.lifecycle, NEW.lifecycle, ev, NULL);
  END IF;
  IF gov_changed OR lim_changed THEN
    SELECT jsonb_object_agg(key, value) INTO ch FROM jsonb_each(to_jsonb(NEW)) WHERE to_jsonb(OLD) -> key IS DISTINCT FROM value AND key NOT IN ('updated_at','version','lifecycle','benchmark_status');
    PERFORM registry_log(OLD.id, CASE WHEN sealing THEN 'manifest' ELSE 'facts' END, OLD.lifecycle, NEW.lifecycle, ev, ch);
  END IF;
  PERFORM set_config('cinemind.reg_evidence', '', true);
  NEW.version := OLD.version + 1; NEW.updated_at := now();
  RETURN NEW;
END $$;

-- Rows enter bare; a model's own identity columns must match its checkpoint's.
CREATE OR REPLACE FUNCTION model_checkpoints_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lifecycle <> 'discovered' OR NEW.benchmark_status <> 'none' OR NEW.commercial_use <> 'unverified' OR NEW.artifact_revision IS NOT NULL
     OR NEW.artifact_checksum IS NOT NULL OR NEW.license_name IS NOT NULL OR NEW.license_version IS NOT NULL OR NEW.usage_restrictions IS NOT NULL
     OR NEW.rules_status <> 'unreviewed' OR NEW.manifest_sealed_at IS NOT NULL OR cardinality(NEW.permitted_uses) > 0 OR cardinality(NEW.excluded_territories) > 0
     OR NEW.source_repo IS NOT NULL OR NEW.manifest_runtime IS NOT NULL OR NEW.version <> 1 THEN
    RAISE EXCEPTION 'A model enters the registry as discovered with nothing verified. Record facts and steps afterwards, with evidence.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM models m WHERE m.id = NEW.model_id AND m.publisher_id = NEW.publisher_id AND m.family = NEW.family) THEN
    RAISE EXCEPTION 'A checkpoint must carry the same publisher and family as its model.'; END IF;
  RETURN NEW;
END $$;

-- The manifest cannot be edited once sealed, and only registry functions add to it.
CREATE FUNCTION manifest_files_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cid uuid := CASE WHEN TG_OP = 'INSERT' THEN NEW.checkpoint_id ELSE OLD.checkpoint_id END;
BEGIN
  IF current_setting('cinemind.registry_writer', true) IS DISTINCT FROM 'on' THEN RAISE EXCEPTION 'Manifest files are added only by the registry functions.'; END IF;
  IF EXISTS (SELECT 1 FROM model_checkpoints WHERE id = cid AND (manifest_sealed_at IS NOT NULL OR lifecycle IN ('retired'))) THEN RAISE EXCEPTION 'A sealed manifest cannot be changed.'; END IF;
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'A manifest file is replaced by removing and adding it before sealing, never edited in place.'; END IF;
  RETURN CASE WHEN TG_OP = 'INSERT' THEN NEW ELSE OLD END;
END $$;
CREATE TRIGGER manifest_files_guard BEFORE INSERT OR UPDATE OR DELETE ON manifest_files FOR EACH ROW EXECUTE FUNCTION manifest_files_guard();

-- The one definition of the manifest hash. TypeScript repeats it (packages/domain/src/model-manifest.ts) and a test proves they agree.
CREATE FUNCTION manifest_hash(p_checkpoint uuid) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(
    concat_ws(E'\n', 'cm.manifest.v1', 'repo=' || c.source_repo, 'revision=' || c.artifact_revision,
      'engine=' || (c.manifest_runtime->>'engine'), 'engine_version=' || (c.manifest_runtime->>'engine_version'), 'precision=' || (c.manifest_runtime->>'precision'),
      (SELECT string_agg(concat_ws('|', 'file', f.kind, f.path, f.sha256, f.bytes::text, f.source_repo, f.source_revision), E'\n' ORDER BY f.kind COLLATE "C", f.path COLLATE "C")
         FROM manifest_files f WHERE f.checkpoint_id = c.id)) || E'\n', 'UTF8')), 'hex')
  FROM model_checkpoints c WHERE c.id = p_checkpoint
$$;

-- ---- The registry functions. Each one proves who is asking before it does anything. ----
CREATE FUNCTION advance_model(p_secret text, p_id uuid, p_to text, p_evidence text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record;
BEGIN
  SELECT * INTO a FROM registry_actor(p_secret, CASE WHEN p_to IN ('production_approved','retired') THEN 'administrator' ELSE 'reviewer' END);
  IF p_evidence IS NULL OR length(p_evidence) < 10 THEN RAISE EXCEPTION 'Written evidence is required.'; END IF;
  PERFORM set_config('cinemind.reg_evidence', p_evidence, true);
  UPDATE model_checkpoints SET lifecycle = p_to WHERE id = p_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'No such model.'; END IF;
END $$;

CREATE FUNCTION record_model_facts(p_secret text, p_id uuid, p_evidence text, p_changes jsonb) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record; allowed text[] := ARRAY['artifact_revision','license_name','license_version','commercial_use','usage_restrictions','rules_status','excluded_territories','permitted_uses','prohibited_uses',
  'min_vram_gb','engines','precisions','modes','max_resolution','max_seconds','known_limitations','source_repo','manifest_runtime','role','also_roles'];
  cols text; n integer;
BEGIN
  SELECT * INTO a FROM registry_actor(p_secret, 'reviewer');
  IF p_evidence IS NULL OR length(p_evidence) < 10 THEN RAISE EXCEPTION 'Written evidence is required.'; END IF;
  IF p_changes IS NULL OR jsonb_typeof(p_changes) <> 'object' OR p_changes = '{}'::jsonb THEN RAISE EXCEPTION 'Name at least one fact to record.'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_object_keys(p_changes) k WHERE k <> ALL (allowed)) THEN RAISE EXCEPTION 'That is not a fact a reviewer can record.'; END IF;
  SELECT string_agg(quote_ident(k), ',') INTO cols FROM jsonb_object_keys(p_changes) k;
  PERFORM set_config('cinemind.reg_evidence', p_evidence, true);
  EXECUTE format('UPDATE model_checkpoints SET (%1$s) = (SELECT %1$s FROM jsonb_populate_record(NULL::model_checkpoints, $1)) WHERE id = $2', cols) USING p_changes, p_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n = 0 THEN RAISE EXCEPTION 'No such model.'; END IF;
END $$;

CREATE FUNCTION register_model(p_secret text, p_publisher text, p_family text, p_role text, p_synthetic boolean, p_evidence text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record; mid uuid; cid uuid;
BEGIN
  SELECT * INTO a FROM registry_actor(p_secret, 'reviewer');
  IF p_evidence IS NULL OR length(p_evidence) < 10 THEN RAISE EXCEPTION 'Written evidence is required.'; END IF;
  INSERT INTO models(publisher_id, family, is_synthetic) VALUES (p_publisher, p_family, p_synthetic) RETURNING id INTO mid;
  INSERT INTO model_checkpoints(model_id, publisher_id, family, role) VALUES (mid, p_publisher, p_family, p_role) RETURNING id INTO cid;
  PERFORM registry_log(cid, 'access', 'discovered', 'discovered', p_evidence, jsonb_build_object('registered', p_publisher, 'synthetic', p_synthetic));
  RETURN cid;
END $$;

CREATE FUNCTION add_checkpoint(p_secret text, p_model uuid, p_label text, p_evidence text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record; m models; cid uuid; r text;
BEGIN
  SELECT * INTO a FROM registry_actor(p_secret, 'reviewer');
  IF p_evidence IS NULL OR length(p_evidence) < 10 THEN RAISE EXCEPTION 'Written evidence is required.'; END IF;
  SELECT * INTO m FROM models WHERE id = p_model; IF NOT FOUND THEN RAISE EXCEPTION 'No such model.'; END IF;
  SELECT role INTO r FROM model_checkpoints WHERE model_id = p_model ORDER BY created_at LIMIT 1;
  INSERT INTO model_checkpoints(model_id, publisher_id, family, role, revision_label) VALUES (m.id, m.publisher_id, m.family, r, p_label) RETURNING id INTO cid;
  PERFORM registry_log(cid, 'access', 'discovered', 'discovered', p_evidence, jsonb_build_object('new_revision_label', p_label));
  RETURN cid;
END $$;

CREATE FUNCTION add_manifest_file(p_secret text, p_checkpoint uuid, p_kind text, p_path text, p_sha text, p_bytes bigint, p_repo text, p_rev text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record;
BEGIN
  SELECT * INTO a FROM registry_actor(p_secret, 'reviewer');
  INSERT INTO manifest_files(checkpoint_id, kind, path, sha256, bytes, source_repo, source_revision) VALUES (p_checkpoint, p_kind, p_path, p_sha, p_bytes, p_repo, p_rev);
END $$;

CREATE FUNCTION seal_manifest(p_secret text, p_checkpoint uuid, p_evidence text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record; c model_checkpoints; h text;
BEGIN
  SELECT * INTO a FROM registry_actor(p_secret, 'reviewer');
  IF p_evidence IS NULL OR length(p_evidence) < 10 THEN RAISE EXCEPTION 'Written evidence is required.'; END IF;
  SELECT * INTO c FROM model_checkpoints WHERE id = p_checkpoint; IF NOT FOUND THEN RAISE EXCEPTION 'No such model.'; END IF;
  IF c.manifest_sealed_at IS NOT NULL THEN RAISE EXCEPTION 'That manifest is already sealed.'; END IF;
  IF c.source_repo IS NULL OR c.artifact_revision IS NULL OR c.manifest_runtime IS NULL THEN RAISE EXCEPTION 'The repository, the pinned revision and the runtime must be recorded before sealing.'; END IF;
  IF NOT (c.manifest_runtime ? 'engine' AND c.manifest_runtime ? 'engine_version' AND c.manifest_runtime ? 'precision') THEN RAISE EXCEPTION 'The runtime must name the engine, its version and the precision.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM manifest_files WHERE checkpoint_id = p_checkpoint AND kind = 'weights') OR NOT EXISTS (SELECT 1 FROM manifest_files WHERE checkpoint_id = p_checkpoint AND kind = 'config') THEN
    RAISE EXCEPTION 'A manifest needs at least one weights file and one configuration file.'; END IF;
  h := manifest_hash(p_checkpoint);
  PERFORM set_config('cinemind.reg_evidence', p_evidence, true); PERFORM set_config('cinemind.sealing', 'on', true);
  UPDATE model_checkpoints SET artifact_checksum = h, manifest_sealed_at = now() WHERE id = p_checkpoint;
  PERFORM set_config('cinemind.sealing', 'off', true);
  RETURN h;
END $$;

CREATE FUNCTION plan_benchmark(p_secret text, p_checkpoint uuid, p_workflow text, p_dataset text, p_dataset_sha text, p_thresholds jsonb, p_evidence text) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record; c model_checkpoints; syn boolean; pid uuid; k text; v jsonb;
BEGIN
  SELECT * INTO a FROM registry_actor(p_secret, 'reviewer');
  IF p_evidence IS NULL OR length(p_evidence) < 10 THEN RAISE EXCEPTION 'Written evidence is required.'; END IF;
  SELECT * INTO c FROM model_checkpoints WHERE id = p_checkpoint; IF NOT FOUND THEN RAISE EXCEPTION 'No such model.'; END IF;
  IF c.lifecycle NOT IN ('simulation_approved','benchmark_approved') OR c.manifest_sealed_at IS NULL THEN RAISE EXCEPTION 'A benchmark is planned for a simulation-approved model with a sealed manifest.'; END IF;
  IF jsonb_typeof(p_thresholds) <> 'object' OR p_thresholds = '{}'::jsonb THEN RAISE EXCEPTION 'A benchmark plan needs its pass thresholds.'; END IF;
  FOR k, v IN SELECT * FROM jsonb_each(p_thresholds) LOOP
    IF jsonb_typeof(v) <> 'object' OR NOT (v ? 'min' OR v ? 'max') OR (v ? 'min' AND jsonb_typeof(v->'min') <> 'number') OR (v ? 'max' AND jsonb_typeof(v->'max') <> 'number') THEN
      RAISE EXCEPTION 'Each threshold needs a numeric min or max.'; END IF;
  END LOOP;
  SELECT m.is_synthetic INTO syn FROM models m WHERE m.id = c.model_id;
  INSERT INTO benchmark_plans(checkpoint_id, manifest_sha256, workflow_version, dataset_id, dataset_sha256, thresholds, synthetic, principal_id, session_id)
  VALUES (p_checkpoint, c.artifact_checksum, p_workflow, p_dataset, p_dataset_sha, p_thresholds, syn, a.principal, a.session) RETURNING id INTO pid;
  PERFORM registry_log(p_checkpoint, 'benchmark', c.lifecycle, c.lifecycle, p_evidence, jsonb_build_object('plan', pid, 'thresholds', p_thresholds));
  PERFORM set_config('cinemind.reg_evidence', p_evidence, true); PERFORM set_config('cinemind.benching', 'on', true);
  UPDATE model_checkpoints SET benchmark_status = 'planned' WHERE id = p_checkpoint;
  PERFORM set_config('cinemind.benching', 'off', true);
  RETURN pid;
END $$;

CREATE FUNCTION record_benchmark(p_secret text, p_plan uuid, p_gpu jsonb, p_env jsonb, p_results jsonb, p_evidence text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record; p benchmark_plans; c model_checkpoints; ok boolean := true; k text; v jsonb; x numeric; out text;
BEGIN
  SELECT * INTO a FROM registry_actor(p_secret, 'reviewer');
  IF p_evidence IS NULL OR length(p_evidence) < 10 THEN RAISE EXCEPTION 'Written evidence is required.'; END IF;
  SELECT * INTO p FROM benchmark_plans WHERE id = p_plan; IF NOT FOUND THEN RAISE EXCEPTION 'No such plan.'; END IF;
  SELECT * INTO c FROM model_checkpoints WHERE id = p.checkpoint_id;
  IF c.lifecycle <> 'benchmark_approved' OR c.artifact_checksum IS DISTINCT FROM p.manifest_sha256 THEN RAISE EXCEPTION 'A run is recorded only for a benchmark-approved model whose manifest is the one that was planned.'; END IF;
  IF p_gpu IS NULL OR jsonb_typeof(p_gpu) <> 'object' OR p_gpu = '{}'::jsonb OR p_env IS NULL OR jsonb_typeof(p_env) <> 'object' OR p_env = '{}'::jsonb OR p_results IS NULL OR jsonb_typeof(p_results) <> 'object' OR p_results = '{}'::jsonb THEN RAISE EXCEPTION 'A run needs its GPU configuration, runtime and results.'; END IF;
  FOR k, v IN SELECT * FROM jsonb_each(p.thresholds) LOOP
    IF NOT (p_results ? k) OR jsonb_typeof(p_results->k) <> 'number' THEN ok := false; CONTINUE; END IF;
    x := (p_results->>k)::numeric;
    IF (v ? 'min' AND x < (v->>'min')::numeric) OR (v ? 'max' AND x > (v->>'max')::numeric) THEN ok := false; END IF;
  END LOOP;
  out := CASE WHEN ok THEN 'passed' ELSE 'failed' END;
  INSERT INTO benchmark_runs(plan_id, checkpoint_id, manifest_sha256, gpu_config, runtime_env, results, outcome, synthetic, evidence, principal_id, session_id)
  VALUES (p_plan, p.checkpoint_id, p.manifest_sha256, p_gpu, p_env, p_results, out, p.synthetic, p_evidence, a.principal, a.session);
  PERFORM registry_log(p.checkpoint_id, 'benchmark', c.lifecycle, c.lifecycle, p_evidence, jsonb_build_object('plan', p_plan, 'outcome', out, 'results', p_results));
  PERFORM set_config('cinemind.reg_evidence', p_evidence, true); PERFORM set_config('cinemind.benching', 'on', true);
  UPDATE model_checkpoints SET benchmark_status = out WHERE id = p.checkpoint_id;
  PERFORM set_config('cinemind.benching', 'off', true);
  RETURN out;
END $$;

CREATE FUNCTION grant_registry_role(p_secret text, p_principal uuid, p_role text, p_evidence text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record;
BEGIN
  SELECT * INTO a FROM registry_actor(p_secret, 'administrator');
  IF p_role NOT IN ('reviewer','administrator') OR p_evidence IS NULL OR length(p_evidence) < 10 THEN RAISE EXCEPTION 'A role and written evidence are required.'; END IF;
  IF p_principal = a.principal THEN RAISE EXCEPTION 'Nobody grants themselves access.'; END IF;
  INSERT INTO registry_reviewers(principal_id, role, granted_by) VALUES (p_principal, p_role, a.principal)
    ON CONFLICT (principal_id) DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, granted_at = now(), revoked_at = NULL;
END $$;
CREATE FUNCTION revoke_registry_role(p_secret text, p_principal uuid, p_evidence text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record;
BEGIN
  SELECT * INTO a FROM registry_actor(p_secret, 'administrator');
  IF p_evidence IS NULL OR length(p_evidence) < 10 THEN RAISE EXCEPTION 'Written evidence is required.'; END IF;
  UPDATE registry_reviewers SET revoked_at = now() WHERE principal_id = p_principal AND revoked_at IS NULL;
END $$;

-- The check made inside the transaction that accepts or dispatches work. It takes a shared lock on the checkpoint, so a suspension
-- either lands first (and this refuses) or waits until this transaction ends. Messages are the stable codes the gateway maps.
CREATE FUNCTION assert_checkpoint_usable(p_checkpoint uuid, p_role text, p_territory text, p_use text, p_expected_manifest text, p_mode text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE c model_checkpoints; live boolean;
BEGIN
  SELECT live_inference INTO live FROM inference_gate;
  IF p_mode IS DISTINCT FROM 'simulation' OR live IS DISTINCT FROM false THEN RAISE EXCEPTION 'LIVE_INFERENCE_DISABLED'; END IF;
  SELECT * INTO c FROM model_checkpoints WHERE id = p_checkpoint FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'MODEL_UNKNOWN'; END IF;
  IF c.lifecycle NOT IN ('simulation_approved','benchmark_approved','qualified','production_approved') THEN RAISE EXCEPTION 'MODEL_NOT_APPROVED'; END IF;
  IF c.commercial_use <> 'allowed' OR c.rules_status <> 'structured' THEN RAISE EXCEPTION 'MODEL_LICENSE_HELD'; END IF;
  IF p_territory IS NULL OR p_territory !~ '^[A-Z]{2}$' OR p_territory = ANY (c.excluded_territories) THEN RAISE EXCEPTION 'MODEL_TERRITORY'; END IF;
  IF p_use IS NULL OR NOT (p_use = ANY (c.permitted_uses)) OR p_use = ANY (c.prohibited_uses) THEN RAISE EXCEPTION 'MODEL_USE'; END IF;
  IF c.manifest_sealed_at IS NULL OR c.artifact_checksum IS NULL OR c.artifact_revision IS NULL THEN RAISE EXCEPTION 'MODEL_NOT_PINNED'; END IF;
  IF p_expected_manifest IS NOT NULL AND p_expected_manifest <> c.artifact_checksum THEN RAISE EXCEPTION 'MODEL_MANIFEST_CHANGED'; END IF;
  IF c.role <> p_role AND NOT (p_role = ANY (c.also_roles)) THEN RAISE EXCEPTION 'MODEL_ROLE'; END IF;
END $$;

-- The newest hash in the chain. Removing the last few events leaves a chain that still checks out, so this value is meant to be
-- written down somewhere the database cannot reach (the release record); a smaller or different head later is the proof of removal.
CREATE FUNCTION registry_chain_head() RETURNS TABLE(events bigint, head text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT count(*), (SELECT row_hash FROM model_lifecycle_events WHERE row_hash IS NOT NULL ORDER BY id DESC LIMIT 1) FROM model_lifecycle_events WHERE row_hash IS NOT NULL
$$;
GRANT EXECUTE ON FUNCTION registry_chain_head() TO cinemind_app, cinemind_registry;

-- Verifies what a superuser could have tampered with. Returns one row per problem, none when sound.
CREATE FUNCTION registry_integrity_check() RETURNS TABLE(problem text) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t record; prev text := NULL; e model_lifecycle_events; expected text[] := ARRAY['model_checkpoints_guard','model_checkpoints_insert_guard','model_checkpoints_no_delete','model_checkpoints_no_truncate',
  'model_events_frozen','model_events_no_truncate','model_events_chain','inference_gate_no_delete','inference_gate_no_truncate','manifest_files_guard','benchmark_plans_frozen','benchmark_runs_frozen'];
  n text; en "char"; gate boolean; c record;
BEGIN
  FOREACH n IN ARRAY expected LOOP
    SELECT tgenabled INTO en FROM pg_trigger WHERE tgname = n AND NOT tgisinternal LIMIT 1;
    IF en IS NULL THEN problem := 'Missing protection: ' || n; RETURN NEXT; ELSIF en <> 'O' THEN problem := 'Protection switched off: ' || n; RETURN NEXT; END IF;
  END LOOP;
  FOR e IN SELECT * FROM model_lifecycle_events WHERE row_hash IS NOT NULL ORDER BY id LOOP
    IF e.prev_hash IS DISTINCT FROM prev THEN problem := 'History chain broken before event ' || e.id; RETURN NEXT; END IF;
    IF event_hash(e) <> e.row_hash THEN problem := 'History event ' || e.id || ' was altered'; RETURN NEXT; END IF;
    prev := e.row_hash;
  END LOOP;
  SELECT live_inference INTO gate FROM inference_gate;
  IF gate IS DISTINCT FROM false THEN problem := 'The live inference switch is not off'; RETURN NEXT; END IF;
  FOR c IN SELECT id, artifact_checksum FROM model_checkpoints WHERE manifest_sealed_at IS NOT NULL LOOP
    IF manifest_hash(c.id) IS DISTINCT FROM c.artifact_checksum THEN problem := 'A sealed manifest no longer matches its hash: ' || c.id; RETURN NEXT; END IF;
  END LOOP;
  IF has_table_privilege('cinemind_app', 'model_checkpoints', 'INSERT,UPDATE,DELETE,TRUNCATE') OR has_table_privilege('cinemind_registry', 'model_checkpoints', 'INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('cinemind_app', 'model_lifecycle_events', 'INSERT,UPDATE,DELETE,TRUNCATE') THEN problem := 'A runtime or registry role can write to the registry tables directly'; RETURN NEXT; END IF;
  RETURN;
END $$;

-- Privileges: the runtime reads and asks the re-check; only the registry role can change anything, and only through the functions.
REVOKE ALL ON models, model_checkpoints, model_lifecycle_events, manifest_files, benchmark_plans, benchmark_runs, registry_reviewers, inference_gate FROM PUBLIC, cinemind_app, cinemind_registry;
GRANT SELECT ON models, model_checkpoints, model_lifecycle_events, manifest_files, benchmark_plans, benchmark_runs, inference_gate TO cinemind_app, cinemind_registry;
REVOKE ALL ON FUNCTION registry_actor(text, text), registry_log(uuid, text, text, text, text, jsonb), advance_model(text, uuid, text, text), record_model_facts(text, uuid, text, jsonb),
  register_model(text, text, text, text, boolean, text), add_checkpoint(text, uuid, text, text), add_manifest_file(text, uuid, text, text, text, bigint, text, text), seal_manifest(text, uuid, text),
  plan_benchmark(text, uuid, text, text, text, jsonb, text), record_benchmark(text, uuid, jsonb, jsonb, jsonb, text), grant_registry_role(text, uuid, text, text), revoke_registry_role(text, uuid, text),
  assert_checkpoint_usable(uuid, text, text, text, text, text), registry_integrity_check() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advance_model(text, uuid, text, text), record_model_facts(text, uuid, text, jsonb), register_model(text, text, text, text, boolean, text), add_checkpoint(text, uuid, text, text),
  add_manifest_file(text, uuid, text, text, text, bigint, text, text), seal_manifest(text, uuid, text), plan_benchmark(text, uuid, text, text, text, jsonb, text), record_benchmark(text, uuid, jsonb, jsonb, jsonb, text),
  grant_registry_role(text, uuid, text, text), revoke_registry_role(text, uuid, text) TO cinemind_registry;
GRANT EXECUTE ON FUNCTION assert_checkpoint_usable(uuid, text, text, text, text, text), registry_integrity_check() TO cinemind_app, cinemind_registry;
