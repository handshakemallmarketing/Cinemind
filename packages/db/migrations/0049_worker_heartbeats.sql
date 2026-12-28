-- CM-006: a worker says it is alive every few seconds. A request leased to a worker that has gone quiet is recovered at once instead of waiting
-- out the whole lease; the attempt counter still fences a worker that was only partitioned and comes back late.
CREATE TABLE worker_heartbeats (
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  worker_id text NOT NULL CHECK (length(worker_id) BETWEEN 1 AND 100),
  pid integer,
  started_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, worker_id)
);
ALTER TABLE worker_heartbeats ENABLE ROW LEVEL SECURITY; ALTER TABLE worker_heartbeats FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON worker_heartbeats USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid) WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE (pid, last_seen_at) ON worker_heartbeats TO cinemind_app;
