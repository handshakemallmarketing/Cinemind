-- A film approval or render authorization is only as good as the story facts it was given under. Film Memory facts a person approved and nobody replaced are now part of the
-- manifest both decisions record, so approving a replacement fact later (the lantern was repainted) makes the earlier approval stop authorizing until a person decides again.
-- Add-only: this replaces one function body and adds one function. Decisions recorded before this migration were made against a manifest without Film Memory, so they no longer
-- match and must be given again; nothing is deleted and the old decision rows remain as history.
CREATE FUNCTION production_film_memory(p_project uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('fact', f.id, 'value', f.value) ORDER BY f.id), '[]'::jsonb)
    FROM continuity_facts f
   WHERE f.project_id = p_project
     AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.tenant_id = f.tenant_id AND d.fact_id = f.id ORDER BY d.seq DESC LIMIT 1) = 'APPROVED'
     AND NOT EXISTS (
       SELECT 1 FROM continuity_facts g WHERE g.tenant_id = f.tenant_id AND g.supersedes_fact_id = f.id
         AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.tenant_id = g.tenant_id AND d.fact_id = g.id ORDER BY d.seq DESC LIMIT 1) = 'APPROVED')
$$;

CREATE OR REPLACE FUNCTION production_manifest(p_project uuid, p_kind text, p_subject uuid, p_hash text, p_now timestamptz) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE r record; m jsonb;
BEGIN
  IF p_kind = 'render_authorization' THEN
    SELECT t.id, t.edl_hash, t.revision_no, t.sources, (t.revision_no = (SELECT max(revision_no) FROM timeline_revisions WHERE project_id = p_project)) AS latest
      INTO r FROM timeline_revisions t WHERE t.id = p_subject AND t.project_id = p_project;
    IF NOT FOUND OR r.edl_hash <> p_hash THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('kind', p_kind, 'revision', r.id, 'revision_no', r.revision_no, 'latest', r.latest, 'edl_hash', r.edl_hash, 'sources', r.sources, 'shots', production_shot_manifest(p_project, p_now), 'film_memory', production_film_memory(p_project));
  ELSIF p_kind = 'film_approval' THEN
    SELECT rn.id, rn.output_sha256, rn.timeline_revision_id, rn.edl_hash, rn.status, rn.qc_status, t.sources, (t.revision_no = (SELECT max(revision_no) FROM timeline_revisions WHERE project_id = p_project)) AS latest
      INTO r FROM renders rn JOIN timeline_revisions t ON t.id = rn.timeline_revision_id WHERE rn.id = p_subject AND rn.project_id = p_project;
    IF NOT FOUND OR r.status <> 'succeeded' OR r.output_sha256 IS DISTINCT FROM p_hash OR r.qc_status = 'fail' THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('kind', p_kind, 'render', r.id, 'sha256', r.output_sha256, 'revision', r.timeline_revision_id, 'latest', r.latest,
      'authorization', production_valid_decision(p_project, 'render_authorization', r.timeline_revision_id, r.edl_hash, p_now),
      'shots', production_shot_manifest(p_project, p_now), 'film_memory', production_film_memory(p_project),
      'sources', (SELECT coalesce(jsonb_agg(jsonb_build_object('asset_version', s.asset_version_id, 'import', i.id, 'request', i.request_id, 'shot_version', b.shot_version_id) ORDER BY s.asset_version_id), '[]'::jsonb)
                    FROM jsonb_to_recordset(r.sources) AS s(asset_version_id uuid) LEFT JOIN media_imports i ON i.asset_version_id = s.asset_version_id
                    LEFT JOIN inference_shot_bindings b ON b.request_id = i.request_id AND b.tenant_id = i.tenant_id));
  ELSIF p_kind = 'private_export' THEN
    SELECT rn.id, rn.output_sha256 INTO r FROM renders rn WHERE rn.id = p_subject AND rn.project_id = p_project;
    IF NOT FOUND OR r.output_sha256 IS DISTINCT FROM p_hash THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('kind', p_kind, 'render', r.id, 'sha256', r.output_sha256, 'film_approval', production_valid_decision(p_project, 'film_approval', r.id, r.output_sha256, p_now));
  END IF;
  RETURN NULL;
END $$;
