-- M1 wrote the canonical project/script/shot version rows before M2 introduced
-- logical registry keys. Backfill only missing keys; never rewrite source data
-- or remap any already-registered artifact IDs.
-- Refuse a migration role that would silently see only part of the tenant data.
SET LOCAL row_security = off;

CREATE TEMP VIEW cm_registry_source AS
SELECT tenant_id, 'project'::text AS kind, project_id AS logical_id, version_no, hash, created_at, created_by FROM project_versions
UNION ALL
SELECT tenant_id, 'script'::text, script_id, revision, hash, created_at, created_by FROM script_versions
UNION ALL
SELECT tenant_id, 'shot'::text, shot_id, version_no, hash, created_at, created_by FROM shot_versions;

-- An existing registry/key conflict is evidence of divergence, not permission
-- to overwrite history or silently accept the wrong hash.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM cm_registry_source s JOIN artifact_versions av
      ON av.tenant_id=s.tenant_id AND av.logical_id=s.logical_id AND av.version_no=s.version_no
    WHERE av.kind IS DISTINCT FROM s.kind OR av.type IS DISTINCT FROM s.kind OR av.hash IS DISTINCT FROM s.hash
  ) THEN RAISE EXCEPTION 'CM registry backfill conflict: reconcile existing version metadata before migrating'; END IF;
END $$;

INSERT INTO artifact_versions(tenant_id, type, hash, logical_id, kind, version_no, created_at, created_by)
SELECT s.tenant_id, s.kind, s.hash, s.logical_id, s.kind, s.version_no, s.created_at, s.created_by
FROM cm_registry_source s
WHERE NOT EXISTS (
  SELECT 1 FROM artifact_versions av
  WHERE av.tenant_id=s.tenant_id AND av.logical_id=s.logical_id AND av.version_no=s.version_no
);

DROP VIEW cm_registry_source;
