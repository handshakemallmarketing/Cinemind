-- CM-004: reviewed ComfyUI workflow contracts, one row per (contract id, version). A published version never changes: a fix is a new version.
-- The hash is computed by the application (contractHash) and checked again when a contract is read for use. Contracts are not tenant data.
-- The app role can read them but not write them; publishing is a deliberate operator step.
CREATE TABLE workflow_contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id text NOT NULL CHECK (contract_id ~ '^[a-z][a-z0-9-]{1,63}$'),
  version integer NOT NULL CHECK (version >= 1),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  contract jsonb NOT NULL CHECK (contract->>'schema' = 'cm.comfy-workflow.v1' AND contract->>'id' = contract_id AND (contract->>'version')::int = version),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (contract_id, version)
);
CREATE FUNCTION workflow_contracts_frozen() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'A published workflow contract version cannot be changed or removed; publish a new version.'; END $$;
CREATE TRIGGER workflow_contracts_frozen BEFORE UPDATE OR DELETE ON workflow_contracts FOR EACH ROW EXECUTE FUNCTION workflow_contracts_frozen();
CREATE TRIGGER workflow_contracts_no_truncate BEFORE TRUNCATE ON workflow_contracts FOR EACH STATEMENT EXECUTE FUNCTION workflow_contracts_frozen();
REVOKE ALL ON workflow_contracts FROM PUBLIC, cinemind_app;
GRANT SELECT ON workflow_contracts TO cinemind_app;
