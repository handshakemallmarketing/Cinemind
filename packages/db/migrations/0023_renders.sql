-- Private renders: a saved timeline revision turned into a film file with local FFmpeg, no provider.
-- Each attempt is kept, success or failure. The record says which FFmpeg built it, a hash of the exact
-- filter plan, the checksum of the output and the technical checks made on it, so the same revision
-- can be rebuilt later and compared byte for byte.
ALTER TABLE policy_evaluations DROP CONSTRAINT policy_evaluations_action_check;
ALTER TABLE policy_evaluations ADD CONSTRAINT policy_evaluations_action_check
  CHECK (action IN ('draft_editing','creative_approval','storyboard_approval','generation_readiness','take_selection','timeline_assembly','private_render','private_export'));

CREATE TABLE renders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  project_id uuid NOT NULL,
  timeline_revision_id uuid NOT NULL,
  revision_no integer NOT NULL,
  edl_hash text NOT NULL CHECK (edl_hash ~ '^[0-9a-f]{64}$'),
  profile text NOT NULL,
  status text NOT NULL CHECK (status IN ('succeeded','failed')),
  failure text,
  renderer jsonb NOT NULL,
  output_key text,
  output_sha256 text CHECK (output_sha256 ~ '^[0-9a-f]{64}$'),
  output_bytes bigint CHECK (output_bytes > 0),
  probe jsonb,
  qc jsonb NOT NULL DEFAULT '[]',
  qc_status text CHECK (qc_status IN ('pass','warn','fail')),
  captions jsonb NOT NULL DEFAULT '{}',
  original_render_id uuid,
  matches_original boolean,
  policy_evaluation_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  FOREIGN KEY (tenant_id, timeline_revision_id) REFERENCES timeline_revisions(tenant_id, id),
  FOREIGN KEY (tenant_id, original_render_id) REFERENCES renders(tenant_id, id),
  FOREIGN KEY (tenant_id, policy_evaluation_id) REFERENCES policy_evaluations(tenant_id, id),
  CHECK (status = 'failed' OR (output_key IS NOT NULL AND output_sha256 IS NOT NULL AND output_bytes IS NOT NULL AND probe IS NOT NULL AND qc_status IS NOT NULL)),
  CHECK (status = 'succeeded' OR failure IS NOT NULL)
);
CREATE INDEX renders_by_revision ON renders (tenant_id, timeline_revision_id, created_at);
ALTER TABLE renders ENABLE ROW LEVEL SECURITY;
ALTER TABLE renders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON renders
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON renders TO cinemind_app;
