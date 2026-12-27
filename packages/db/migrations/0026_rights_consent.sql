-- Proof that a rights record is real, and a second person's check of it. Both are append-only.
-- Evidence points at a document that lives outside this system and records its SHA-256, so the exact file can be matched later.
CREATE TABLE rights_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  rights_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('signed_release','licence_agreement','contract','public_domain_notice','other')),
  document_sha256 text NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
  signatory text NOT NULL CHECK (char_length(signatory) BETWEEN 1 AND 200),
  signed_on date NOT NULL,
  note text CHECK (note IS NULL OR char_length(note) <= 1000),
  -- clock_timestamp, not now(): "was this evidence added after that check?" must not tie inside one transaction.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by uuid NOT NULL,
  FOREIGN KEY (tenant_id, rights_id) REFERENCES rights_records(tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX rights_evidence_idx ON rights_evidence (tenant_id, rights_id);

CREATE TABLE rights_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  rights_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('VERIFIED','REJECTED')),
  note text CHECK (note IS NULL OR char_length(note) <= 1000),
  CHECK (decision = 'VERIFIED' OR (note IS NOT NULL AND char_length(btrim(note)) > 0)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by uuid NOT NULL,
  FOREIGN KEY (tenant_id, rights_id) REFERENCES rights_records(tenant_id, id)
);
CREATE INDEX rights_verifications_idx ON rights_verifications (tenant_id, rights_id, seq);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['rights_evidence','rights_verifications'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON rights_evidence, rights_verifications TO cinemind_app;
