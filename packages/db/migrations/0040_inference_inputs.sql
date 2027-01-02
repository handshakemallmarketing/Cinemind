-- CM-R10: the inputs a request was accepted with are kept, in order, and never change, so the gateway can ask the same rights
-- question again when the work is dispatched and again before its result is accepted. Rights can be revoked in between.
CREATE TABLE inference_inputs (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  request_id uuid NOT NULL,
  ord integer NOT NULL CHECK (ord >= 0),
  subject_kind text NOT NULL CHECK (subject_kind IN ('asset_version','actor')),
  subject_id uuid NOT NULL,
  PRIMARY KEY (request_id, ord),
  FOREIGN KEY (tenant_id, request_id) REFERENCES inference_requests(tenant_id, id)
);
CREATE FUNCTION inference_inputs_frozen() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'The inputs of a request cannot be changed or removed.'; END $$;
CREATE TRIGGER inference_inputs_frozen BEFORE UPDATE OR DELETE ON inference_inputs FOR EACH STATEMENT EXECUTE FUNCTION inference_inputs_frozen();
CREATE TRIGGER inference_inputs_no_truncate BEFORE TRUNCATE ON inference_inputs FOR EACH STATEMENT EXECUTE FUNCTION inference_inputs_frozen();
ALTER TABLE inference_inputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE inference_inputs FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON inference_inputs USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON inference_inputs TO cinemind_app;
-- Receipts may now name a failure caused by rights.
