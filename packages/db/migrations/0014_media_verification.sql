-- Media verification evidence. Declared MIME type and checksum prove only that
-- the uploader and the stored bytes agree; they say nothing about whether the
-- bytes are the media they claim to be. Evidence rows are append-only and an
-- asset version counts as verified only if its newest evidence row says so, so
-- no existing asset version is rewritten and every historical ID is preserved.
CREATE TABLE media_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial NOT NULL,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  upload_intent_id uuid,
  asset_version_id uuid,
  object_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('quarantined','verified','rejected','legacy_unverified')),
  decoder text,
  probe jsonb,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, asset_version_id) REFERENCES asset_versions(tenant_id, id),
  CHECK (object_key LIKE 'tenant/' || tenant_id::text || '/%'),
  CHECK (status <> 'verified' OR (asset_version_id IS NOT NULL AND decoder IS NOT NULL AND probe IS NOT NULL))
);
CREATE INDEX media_verifications_version ON media_verifications (tenant_id, asset_version_id, seq DESC);
CREATE INDEX media_verifications_intent ON media_verifications (tenant_id, upload_intent_id, seq DESC);

-- Remember the committed result of an upload so a repeated completion replays
-- the exact asset version instead of creating a second one or failing.
ALTER TABLE upload_intents ADD COLUMN asset_version_id uuid;
ALTER TABLE upload_intents ADD COLUMN failure_reason text;

-- Removing a staged upload happens after the database commit and can fail.
-- A failed removal becomes a debt row that a tenant-scoped reconcile retries.
CREATE TABLE storage_cleanup_debts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  object_key text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK (object_key LIKE 'tenant/' || tenant_id::text || '/%')
);
CREATE UNIQUE INDEX storage_cleanup_debts_open ON storage_cleanup_debts (tenant_id, object_key) WHERE resolved_at IS NULL;

DO $$ DECLARE t text; BEGIN
  FOR t IN SELECT unnest(ARRAY['media_verifications','storage_cleanup_debts']) LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON media_verifications TO cinemind_app;
GRANT USAGE ON SEQUENCE media_verifications_seq_seq TO cinemind_app;
GRANT SELECT, INSERT, UPDATE ON storage_cleanup_debts TO cinemind_app;

-- Every asset version that exists today was accepted on checksum alone. Flag it
-- as unverified; nothing about it is inferred or overwritten. The re-verification
-- route appends new evidence for the same version.
SET LOCAL row_security = off;
INSERT INTO media_verifications(tenant_id, asset_version_id, object_key, status, reason, created_by)
SELECT tenant_id, id, object_key, 'legacy_unverified', 'Accepted before media decoding checks existed', created_by FROM asset_versions;
