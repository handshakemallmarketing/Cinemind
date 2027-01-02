-- CM-005-R1: a decision is valid only while the exact things it depended on are still the things that exist. Each decision stores a manifest the
-- database itself builds at the moment of insertion (current shot versions and the approval relied on for each, the edit, its sources and where each
-- source came from, and the earlier decision in the chain). Validity means: rebuild the manifest now and get the same hash. The insert is refused
-- unless the chain is complete and the person deciding is an active owner or director, so a direct insert cannot skip a step either.
ALTER TABLE production_decisions ADD COLUMN manifest jsonb NOT NULL DEFAULT '{}'::jsonb, ADD COLUMN manifest_hash text NOT NULL DEFAULT '';

CREATE FUNCTION production_shot_manifest(p_project uuid, p_now timestamptz) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('shot', sh.id, 'version', av.id, 'hash', av.hash, 'approval',
    (SELECT a.id FROM approvals a WHERE a.subject_version_id = av.id AND a.decision = 'APPROVED' AND a.hash = av.hash
        AND (a.expires_at IS NULL OR a.expires_at > p_now) AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM approvals b WHERE b.subject_version_id = av.id AND b.decision <> 'APPROVED' AND b.created_at > a.created_at)
      ORDER BY a.created_at DESC, a.id LIMIT 1)) ORDER BY sh.id), '[]'::jsonb)
  FROM shots sh JOIN scenes sc ON sc.id = sh.scene_id
  JOIN artifact_versions av ON av.logical_id = sh.id AND av.version_no = (SELECT max(version_no) FROM artifact_versions WHERE logical_id = sh.id)
  WHERE sc.project_id = p_project
$$;

CREATE FUNCTION production_manifest(p_project uuid, p_kind text, p_subject uuid, p_hash text, p_now timestamptz) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
DECLARE r record; m jsonb;
BEGIN
  IF p_kind = 'render_authorization' THEN
    SELECT t.id, t.edl_hash, t.revision_no, t.sources, (t.revision_no = (SELECT max(revision_no) FROM timeline_revisions WHERE project_id = p_project)) AS latest
      INTO r FROM timeline_revisions t WHERE t.id = p_subject AND t.project_id = p_project;
    IF NOT FOUND OR r.edl_hash <> p_hash THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('kind', p_kind, 'revision', r.id, 'revision_no', r.revision_no, 'latest', r.latest, 'edl_hash', r.edl_hash, 'sources', r.sources, 'shots', production_shot_manifest(p_project, p_now));
  ELSIF p_kind = 'film_approval' THEN
    SELECT rn.id, rn.output_sha256, rn.timeline_revision_id, rn.edl_hash, rn.status, rn.qc_status, t.sources, (t.revision_no = (SELECT max(revision_no) FROM timeline_revisions WHERE project_id = p_project)) AS latest
      INTO r FROM renders rn JOIN timeline_revisions t ON t.id = rn.timeline_revision_id WHERE rn.id = p_subject AND rn.project_id = p_project;
    IF NOT FOUND OR r.status <> 'succeeded' OR r.output_sha256 IS DISTINCT FROM p_hash OR r.qc_status = 'fail' THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('kind', p_kind, 'render', r.id, 'sha256', r.output_sha256, 'revision', r.timeline_revision_id, 'latest', r.latest,
      'authorization', production_valid_decision(p_project, 'render_authorization', r.timeline_revision_id, r.edl_hash, p_now),
      'shots', production_shot_manifest(p_project, p_now),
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

-- The newest decision of this kind for this subject that is unrevoked, unexpired, and whose stored manifest still equals the manifest rebuilt now.
CREATE FUNCTION production_valid_decision(p_project uuid, p_kind text, p_subject uuid, p_hash text, p_now timestamptz) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT d.id FROM production_decisions d
   WHERE d.project_id = p_project AND d.kind = p_kind AND d.subject_id = p_subject AND d.subject_hash = p_hash
     AND (d.expires_at IS NULL OR d.expires_at > p_now)
     AND NOT EXISTS (SELECT 1 FROM production_decision_revocations v WHERE v.decision_id = d.id)
     AND d.manifest_hash = encode(sha256(convert_to(production_manifest(p_project, p_kind, p_subject, p_hash, p_now)::text, 'UTF8')), 'hex')
   ORDER BY d.created_at DESC, d.id LIMIT 1
$$;

CREATE FUNCTION production_decision_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE m jsonb; mem record; now_ timestamptz := clock_timestamp(); unapproved int;
BEGIN
  SELECT role, project_scope INTO mem FROM members WHERE principal_id = NEW.decided_by AND status = 'active';
  IF NOT FOUND OR mem.role NOT IN ('owner','director') OR mem.role <> NEW.role THEN RAISE EXCEPTION 'DECISION_NOT_AUTHORIZED: only an active owner or director may decide'; END IF;
  IF mem.project_scope <> 'all' AND NOT EXISTS (SELECT 1 FROM project_assignments WHERE project_id = NEW.project_id AND principal_id = NEW.decided_by AND revoked_at IS NULL) THEN
    RAISE EXCEPTION 'DECISION_NOT_AUTHORIZED: not assigned to this project'; END IF;
  m := production_manifest(NEW.project_id, NEW.kind, NEW.subject_id, NEW.subject_hash, now_);
  IF m IS NULL THEN RAISE EXCEPTION 'DECISION_SUBJECT_INVALID: the subject does not exist or does not match the hash given'; END IF;
  IF NEW.kind IN ('render_authorization','film_approval') THEN
    SELECT count(*) INTO unapproved FROM jsonb_array_elements(m->'shots') x WHERE x->>'approval' IS NULL;
    IF unapproved > 0 THEN RAISE EXCEPTION 'DECISION_CHAIN_BROKEN: % shot(s) have no valid approval', unapproved; END IF;
    IF NOT (m->>'latest')::boolean THEN RAISE EXCEPTION 'DECISION_CHAIN_BROKEN: the timeline has been replaced'; END IF;
  END IF;
  IF NEW.kind = 'film_approval' AND m->>'authorization' IS NULL THEN RAISE EXCEPTION 'DECISION_CHAIN_BROKEN: rendering was not authorized for this edit'; END IF;
  IF NEW.kind = 'private_export' AND m->>'film_approval' IS NULL THEN RAISE EXCEPTION 'DECISION_CHAIN_BROKEN: the film is not approved'; END IF;
  NEW.manifest := m; NEW.manifest_hash := encode(sha256(convert_to(m::text, 'UTF8')), 'hex');
  RETURN NEW;
END $$;
CREATE TRIGGER production_decisions_check BEFORE INSERT ON production_decisions FOR EACH ROW EXECUTE FUNCTION production_decision_check();
