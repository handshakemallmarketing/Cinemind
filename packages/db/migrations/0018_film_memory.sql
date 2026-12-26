-- Film Memory. Four orderings are kept apart: screenplay order (scenes.position),
-- narrative chronology (story_time), editorial order (edit_position), and
-- production order (not built). A scene's timing is a history, never edited in place.
-- Facts say what is true of a character, prop or place from a point in story time.
-- Nothing is updated: decisions, withdrawals and snapshots are new rows.

CREATE TABLE scene_timing (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  scene_id uuid NOT NULL,
  story_time integer NOT NULL CHECK (story_time BETWEEN -1000000 AND 1000000),
  edit_position integer CHECK (edit_position IS NULL OR edit_position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  FOREIGN KEY (tenant_id, scene_id) REFERENCES scenes(tenant_id, id)
);
CREATE INDEX scene_timing_scene ON scene_timing (tenant_id, scene_id, seq DESC);

CREATE TABLE continuity_facts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  subject_kind text NOT NULL CHECK (subject_kind IN ('character','prop','location','project')),
  subject_ref text NOT NULL CHECK (length(subject_ref) BETWEEN 1 AND 120),
  attribute text NOT NULL CHECK (attribute IN ('appearance','wardrobe_condition','location','position','knowledge','emotional_objective','prop_owner','environment','weather','lighting','historical_context','story_event')),
  value text NOT NULL CHECK (length(value) BETWEEN 1 AND 500),
  story_time integer NOT NULL CHECK (story_time BETWEEN -1000000 AND 1000000),
  origin text NOT NULL CHECK (origin IN ('human_authored','ai_proposed')),
  supersedes_fact_id uuid,
  note text CHECK (note IS NULL OR length(note) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  FOREIGN KEY (tenant_id, supersedes_fact_id) REFERENCES continuity_facts(tenant_id, id)
);
CREATE INDEX continuity_facts_key ON continuity_facts (tenant_id, project_id, subject_kind, subject_ref, attribute);

-- A person's decision on a fact. Latest decision wins; a fact with none is only proposed.
CREATE TABLE continuity_fact_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  fact_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('APPROVED','REJECTED','WITHDRAWN')),
  reason text CHECK (reason IS NULL OR length(reason) <= 500),
  decided_by uuid NOT NULL,
  role text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, fact_id) REFERENCES continuity_facts(tenant_id, id)
);
CREATE INDEX continuity_fact_decisions_fact ON continuity_fact_decisions (tenant_id, fact_id, seq DESC);

-- "This scene should show X". Checked against approved chronology; never changes it.
CREATE TABLE continuity_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  scene_id uuid NOT NULL,
  subject_kind text NOT NULL CHECK (subject_kind IN ('character','prop','location','project')),
  subject_ref text NOT NULL CHECK (length(subject_ref) BETWEEN 1 AND 120),
  attribute text NOT NULL CHECK (attribute IN ('appearance','wardrobe_condition','location','position','knowledge','emotional_objective','prop_owner','environment','weather','lighting','historical_context','story_event')),
  value text NOT NULL CHECK (length(value) BETWEEN 1 AND 500),
  origin text NOT NULL CHECK (origin IN ('human_authored','ai_proposed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, scene_id) REFERENCES scenes(tenant_id, id)
);
CREATE TABLE continuity_request_withdrawals (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  request_id uuid NOT NULL,
  reason text CHECK (reason IS NULL OR length(reason) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  PRIMARY KEY (tenant_id, request_id),
  FOREIGN KEY (tenant_id, request_id) REFERENCES continuity_requests(tenant_id, id)
);

-- What was true at one scene's moment in story time, frozen. Whether it is still
-- current is worked out by resolving again, so a snapshot never changes.
CREATE TABLE continuity_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  scene_id uuid NOT NULL,
  story_time integer NOT NULL,
  state jsonb NOT NULL,
  fact_ids uuid[] NOT NULL,
  hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, scene_id) REFERENCES scenes(tenant_id, id)
);
CREATE INDEX continuity_snapshots_scene ON continuity_snapshots (tenant_id, scene_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['scene_timing','continuity_facts','continuity_fact_decisions','continuity_requests','continuity_request_withdrawals','continuity_snapshots'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO cinemind_app', t);
  END LOOP;
END $$;
GRANT USAGE ON SEQUENCE scene_timing_seq_seq, continuity_facts_seq_seq, continuity_fact_decisions_seq_seq TO cinemind_app;
