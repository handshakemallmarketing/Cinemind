-- How people sign in. These tables are about people, not about one company, so most have no tenant and no row-level security.
-- That is deliberate and narrow: the app role gets only the grants below, every query is by the person's own ID or a secret
-- hash, and nothing here is reachable through a company route. Anything that must look across companies (which companies is this
-- person in, make a new company) goes through the two functions at the end, never through a table grant.

-- One row per (provider, user at that provider). People are never linked by email: an email can change hands, a provider's
-- stable user ID cannot, so linking by email would let whoever takes over an address take over the account.
CREATE TABLE person_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id uuid NOT NULL DEFAULT gen_random_uuid(),
  issuer text NOT NULL CHECK (char_length(issuer) BETWEEN 1 AND 500),
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 255),
  email text CHECK (email IS NULL OR char_length(email) <= 320),
  email_verified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_sign_in_at timestamptz,
  UNIQUE (issuer, subject)
);
CREATE UNIQUE INDEX person_identities_principal ON person_identities(principal_id);
GRANT SELECT, INSERT ON person_identities TO cinemind_app;
GRANT UPDATE (email, email_verified, last_sign_in_at) ON person_identities TO cinemind_app;

-- A sign-in in progress. The state is stored only as a hash, is used once, and expires in ten minutes.
CREATE TABLE sign_in_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  state_hash text NOT NULL UNIQUE CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  nonce text NOT NULL,
  code_verifier text NOT NULL,
  return_to text NOT NULL DEFAULT '/' CHECK (return_to ~ '^/[^/\\]' OR return_to = '/'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '10 minutes',
  consumed_at timestamptz
);
GRANT SELECT, INSERT, DELETE ON sign_in_attempts TO cinemind_app;
GRANT UPDATE (consumed_at) ON sign_in_attempts TO cinemind_app;

-- A signed-in person. Only a hash of the cookie secret is stored. `mfa` records whether this sign-in used a second factor,
-- which owners and directors need. The company is the one the person is currently working in.
CREATE TABLE person_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id uuid NOT NULL REFERENCES person_identities(principal_id),
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  mfa boolean NOT NULL,
  amr text[] NOT NULL DEFAULT '{}',
  active_tenant_id uuid REFERENCES tenants(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX person_sessions_principal ON person_sessions(principal_id) WHERE revoked_at IS NULL;
GRANT SELECT, INSERT ON person_sessions TO cinemind_app;
GRANT UPDATE (active_tenant_id, last_seen_at, revoked_at) ON person_sessions TO cinemind_app;

-- An owner's invitation for one email address. Only a hash of the secret is stored.
CREATE TABLE invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  email text NOT NULL CHECK (email = lower(btrim(email)) AND char_length(email) BETWEEN 3 AND 320),
  role text NOT NULL CHECK (role IN ('owner','director','editor')),
  project_scope text NOT NULL CHECK (project_scope IN ('all','assigned')),
  project_ids uuid[] NOT NULL DEFAULT '{}',
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid,
  revoked_at timestamptz,
  revoked_by uuid,
  UNIQUE (tenant_id, id),
  CHECK (expires_at > created_at),
  CHECK (role <> 'owner' OR project_scope = 'all'),
  CHECK ((accepted_at IS NULL) = (accepted_by IS NULL)),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX invitations_tenant ON invitations(tenant_id, created_at DESC);
ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON invitations
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON invitations TO cinemind_app;
GRANT UPDATE (accepted_at, accepted_by, revoked_at, revoked_by) ON invitations TO cinemind_app;

-- The only two ways to look across companies. Both are given a person's ID by the server from their own session; neither takes
-- a company ID, so neither can be pointed at someone else's company.
CREATE FUNCTION cm_companies_of(p uuid) RETURNS TABLE (tenant_id uuid, name text, role text, status text)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT m.tenant_id, t.name, m.role, m.status FROM members m JOIN tenants t ON t.id = m.tenant_id
  WHERE m.principal_id = p AND NOT m.is_service ORDER BY t.created_at, t.id
$$;

-- Makes a company and its first owner. A person may start only a few, so one address cannot be used to mass-produce companies.
CREATE FUNCTION cm_create_company(company_name text, p uuid, max_owned int) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t uuid;
BEGIN
  IF company_name IS NULL OR char_length(btrim(company_name)) NOT BETWEEN 1 AND 120 THEN RAISE EXCEPTION 'bad company name' USING ERRCODE = '22023'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('create-company:' || p::text));
  IF (SELECT count(*) FROM members WHERE principal_id = p AND created_by = p AND role = 'owner' AND NOT is_service) >= max_owned THEN
    RAISE EXCEPTION 'too many companies' USING ERRCODE = '53400';
  END IF;
  INSERT INTO tenants(name, created_by) VALUES (btrim(company_name), p) RETURNING id INTO t;
  INSERT INTO members(tenant_id, principal_id, role, created_by) VALUES (t, p, 'owner', p);
  RETURN t;
END $$;
REVOKE ALL ON FUNCTION cm_companies_of(uuid), cm_create_company(text, uuid, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cm_companies_of(uuid), cm_create_company(text, uuid, int) TO cinemind_app;
