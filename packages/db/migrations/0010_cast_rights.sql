-- asset_versions needs a (tenant, id) key so rights can point at an exact version with a composite foreign key.
ALTER TABLE asset_versions ADD CONSTRAINT asset_versions_tenant_id_key UNIQUE (tenant_id, id);

-- There is deliberately no 'agent' identity type: an agent can never be an actor.
CREATE TABLE actors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  identity_type text NOT NULL CHECK (identity_type IN ('synthetic','licensed')),
  name text NOT NULL,
  description text,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  UNIQUE (tenant_id, id)
);

CREATE TABLE characters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  role_name text NOT NULL,
  motivation text,
  narrative_age text,
  constraints jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES actors(tenant_id, id),
  UNIQUE (tenant_id, id)
);

-- Rights are never edited; revoking is a separate event.
CREATE TABLE rights_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  asset_version_id uuid,
  actor_id uuid,
  source text NOT NULL,
  purposes text[] NOT NULL DEFAULT '{}',
  regions text[] NOT NULL DEFAULT '{}',
  term_start timestamptz NOT NULL DEFAULT now(),
  term_end timestamptz,
  terms text,
  consent_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, asset_version_id) REFERENCES asset_versions(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_id) REFERENCES actors(tenant_id, id),
  CHECK ((asset_version_id IS NULL) <> (actor_id IS NULL)),
  CHECK (term_end IS NULL OR term_end > term_start),
  UNIQUE (tenant_id, id)
);
CREATE INDEX rights_asset_idx ON rights_records (tenant_id, asset_version_id);
CREATE INDEX rights_actor_idx ON rights_records (tenant_id, actor_id);

CREATE TABLE rights_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  rights_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind = 'REVOKED'),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, rights_id) REFERENCES rights_records(tenant_id, id)
);
CREATE INDEX rights_events_idx ON rights_events (tenant_id, rights_id);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['actors','characters','rights_records','rights_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO cinemind_app', t);
  END LOOP;
END $$;
