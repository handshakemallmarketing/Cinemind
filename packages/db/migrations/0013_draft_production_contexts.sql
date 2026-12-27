-- Frozen draft contexts are separate from mutable development impact links.
-- No row in this table grants creative approval, generation or export authority.
CREATE TABLE production_contexts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  shot_version_id uuid NOT NULL,
  revision int NOT NULL CHECK (revision > 0),
  parent_context_id uuid,
  input_version_ids uuid[] NOT NULL CHECK (cardinality(input_version_ids) <= 256),
  manifest jsonb NOT NULL,
  context_hash text NOT NULL CHECK (context_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id,id),
  FOREIGN KEY (tenant_id, shot_id) REFERENCES shots(tenant_id,id),
  FOREIGN KEY (tenant_id, shot_version_id) REFERENCES artifact_versions(tenant_id,id),
  UNIQUE (tenant_id, shot_id, revision),
  UNIQUE (tenant_id, shot_id, id),
  FOREIGN KEY (tenant_id, shot_id, parent_context_id) REFERENCES production_contexts(tenant_id,shot_id,id),
  CHECK ((revision = 1 AND parent_context_id IS NULL) OR (revision > 1 AND parent_context_id IS NOT NULL))
);
ALTER TABLE production_contexts ENABLE ROW LEVEL SECURITY;
ALTER TABLE production_contexts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON production_contexts
  USING (tenant_id = nullif(current_setting('app.tenant_id', true),'')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true),'')::uuid);
GRANT SELECT, INSERT ON production_contexts TO cinemind_app;

-- These are the only kinds currently materialized in the registry. A future
-- world/wardrobe/scene/memory kind needs an explicit project-scope rule.
CREATE FUNCTION cm_artifact_project(t uuid, k text, logical uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY INVOKER AS $$
  SELECT CASE k
    WHEN 'project' THEN (SELECT id FROM projects WHERE tenant_id=t AND id=logical)
    WHEN 'script' THEN (SELECT project_id FROM scripts WHERE tenant_id=t AND id=logical)
    WHEN 'shot' THEN (SELECT sc.project_id FROM shots sh JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sh.tenant_id=t AND sh.id=logical)
    WHEN 'character_dna' THEN (SELECT project_id FROM characters WHERE tenant_id=t AND id=logical)
    ELSE NULL END
$$;

-- Rebuild the canonical manifest from authoritative registry hashes inside
-- the database; the caller cannot supply arbitrary hashes or mutate inputs.
CREATE FUNCTION cm_freeze_draft_context() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
  shot_manifest jsonb;
  inputs jsonb;
  valid_count int;
  prior_revision int;
BEGIN
  SELECT jsonb_build_object('id', av.id, 'kind',av.kind,'logical_id',av.logical_id,'version_no',av.version_no,'hash',av.hash)
    INTO shot_manifest FROM artifact_versions av
    WHERE av.tenant_id=NEW.tenant_id AND av.id=NEW.shot_version_id AND av.kind='shot'
      AND av.logical_id=NEW.shot_id AND cm_artifact_project(av.tenant_id,av.kind,av.logical_id)=NEW.project_id;
  IF shot_manifest IS NULL THEN RAISE EXCEPTION 'Production context shot identity/project mismatch' USING ERRCODE='23514'; END IF;

  IF NEW.parent_context_id IS NOT NULL THEN
    SELECT revision INTO prior_revision FROM production_contexts WHERE tenant_id=NEW.tenant_id AND shot_id=NEW.shot_id AND id=NEW.parent_context_id;
    IF prior_revision IS DISTINCT FROM NEW.revision - 1 THEN RAISE EXCEPTION 'Production context parent revision mismatch' USING ERRCODE='23514'; END IF;
  END IF;
  IF NEW.shot_version_id = ANY(NEW.input_version_ids) THEN RAISE EXCEPTION 'Shot cannot reference itself as context input' USING ERRCODE='23514'; END IF;

  SELECT count(*)::int, COALESCE(jsonb_agg(jsonb_build_object('id',av.id,'kind',av.kind,'logical_id',av.logical_id,'version_no',av.version_no,'hash',av.hash) ORDER BY av.id),'[]'::jsonb)
    INTO valid_count, inputs FROM artifact_versions av
    WHERE av.tenant_id=NEW.tenant_id AND av.id=ANY(NEW.input_version_ids)
      AND cm_artifact_project(av.tenant_id,av.kind,av.logical_id)=NEW.project_id;
  IF valid_count <> cardinality(NEW.input_version_ids) THEN RAISE EXCEPTION 'Production context inputs missing, duplicated or outside project' USING ERRCODE='23514'; END IF;

  -- Sort input IDs and include only exact version IDs and content hashes. This
  -- digest is defined as sha256 over PostgreSQL 16 canonical jsonb text bytes.
  NEW.input_version_ids := ARRAY(SELECT unnest(NEW.input_version_ids) AS v ORDER BY v);
  NEW.manifest := jsonb_build_object('schema','cm.draft-production-context.v1','project_id',NEW.project_id,'shot',shot_manifest,'inputs',inputs);
  NEW.context_hash := encode(sha256(convert_to(NEW.manifest::text,'UTF8')),'hex');
  RETURN NEW;
END $$;
CREATE TRIGGER cm_freeze_draft_context_before_insert BEFORE INSERT ON production_contexts
  FOR EACH ROW EXECUTE FUNCTION cm_freeze_draft_context();
