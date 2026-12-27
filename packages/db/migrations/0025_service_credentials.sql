-- Service identities and the credentials they sign in with.
-- A service identity is a member that is not a person. It can only ever be an editor, so it can never
-- decide anything (approvals, rights and territories are owner and director decisions) and can never issue credentials.
ALTER TABLE members ADD COLUMN is_service boolean NOT NULL DEFAULT false;
ALTER TABLE members ADD CONSTRAINT members_service_is_editor CHECK (NOT is_service OR role = 'editor');

-- Only a hash of the secret is stored, so a copy of this table cannot sign in as anyone.
CREATE TABLE auth_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  principal_id uuid NOT NULL,
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid,
  last_used_at timestamptz,
  FOREIGN KEY (tenant_id, principal_id) REFERENCES members(tenant_id, principal_id),
  UNIQUE (tenant_id, id),
  CHECK (expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX auth_credentials_principal ON auth_credentials(tenant_id, principal_id);

ALTER TABLE auth_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON auth_credentials
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- The secret, the expiry and who it belongs to can never change after issue; only revoking and "last used" can.
GRANT SELECT, INSERT ON auth_credentials TO cinemind_app;
GRANT UPDATE (revoked_at, revoked_by, last_used_at) ON auth_credentials TO cinemind_app;
