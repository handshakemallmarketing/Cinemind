-- The registry now says which logical artifact (script, shot, project) each version belongs to.
ALTER TABLE artifact_versions
  ADD COLUMN logical_id uuid,
  ADD COLUMN kind text CHECK (kind IN ('project','script','shot')),
  ADD COLUMN version_no int;
CREATE UNIQUE INDEX artifact_versions_logical_key ON artifact_versions (tenant_id, logical_id, version_no);
