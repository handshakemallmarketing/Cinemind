-- Structured screenplay: Project -> revision -> Scene -> Beat -> Dialogue line,
-- then Shot (existing), shot specification, and Take. Every element has a stable
-- identity that survives revisions; a revision writes new versions only for the
-- elements that changed, so "what did this revision touch" is exact and one
-- edited line does not disturb the rest. Nothing is updated or deleted.

CREATE TABLE screenplay_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no > 0),
  doc_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, project_id, revision_no),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id)
);

CREATE TABLE sp_elements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('scene','beat','dialogue')),
  scene_id uuid,                       -- production scene a screenplay scene maps to
  created_in_revision uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, scene_id),
  CHECK ((kind = 'scene') = (scene_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  FOREIGN KEY (tenant_id, scene_id) REFERENCES scenes(tenant_id, id),
  FOREIGN KEY (tenant_id, created_in_revision) REFERENCES screenplay_revisions(tenant_id, id)
);

CREATE TABLE sp_element_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  element_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  version_no integer NOT NULL CHECK (version_no > 0),
  parent_element_id uuid,
  position integer NOT NULL CHECK (position >= 0),
  content jsonb NOT NULL,
  content_hash text NOT NULL,
  removed boolean NOT NULL DEFAULT false,
  change text NOT NULL CHECK (change IN ('added','changed','moved','removed')),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, element_id, version_no),
  UNIQUE (tenant_id, element_id, revision_id),
  FOREIGN KEY (tenant_id, element_id) REFERENCES sp_elements(tenant_id, id),
  FOREIGN KEY (tenant_id, revision_id) REFERENCES screenplay_revisions(tenant_id, id),
  FOREIGN KEY (tenant_id, parent_element_id) REFERENCES sp_elements(tenant_id, id)
);
CREATE INDEX sp_element_versions_latest ON sp_element_versions (tenant_id, element_id, version_no DESC);

-- A compiled, validated shot specification, frozen against one production context.
CREATE TABLE shot_specs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  context_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  spec jsonb NOT NULL,
  spec_hash text NOT NULL,
  source_element_version_ids uuid[] NOT NULL,
  unsupported jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, shot_id, revision),
  FOREIGN KEY (tenant_id, shot_id) REFERENCES shots(tenant_id, id),
  FOREIGN KEY (tenant_id, shot_id, context_id) REFERENCES production_contexts(tenant_id, shot_id, id)
);

-- A take is one attempt to realise a shot. Until a provider adapter exists and is
-- explicitly authorised, a take can only be planned: no job, no media, no spend.
CREATE TABLE takes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  spec_id uuid NOT NULL,
  take_no integer NOT NULL CHECK (take_no > 0),
  status text NOT NULL CHECK (status = 'planned'),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  UNIQUE (tenant_id, shot_id, take_no),
  FOREIGN KEY (tenant_id, shot_id) REFERENCES shots(tenant_id, id),
  FOREIGN KEY (tenant_id, spec_id) REFERENCES shot_specs(tenant_id, id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['screenplay_revisions','sp_elements','sp_element_versions','shot_specs','takes'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO cinemind_app', t);
  END LOOP;
END $$;
