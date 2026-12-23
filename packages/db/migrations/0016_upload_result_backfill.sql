-- Uploads that finished before 0014 have no recorded result. Link each to the
-- asset version made from its content in the same company, when exactly one
-- candidate exists, so a repeated completion can replay it. Anything else is
-- left empty and answered with a clear conflict rather than guessed at.
SET LOCAL row_security = off;
UPDATE upload_intents u SET asset_version_id = m.id
FROM (SELECT tenant_id, sha256, min(id::text)::uuid AS id, count(*) AS n FROM asset_versions GROUP BY tenant_id, sha256) m
WHERE u.status = 'done' AND u.asset_version_id IS NULL AND m.tenant_id = u.tenant_id AND m.sha256 = u.sha256 AND m.n = 1;
