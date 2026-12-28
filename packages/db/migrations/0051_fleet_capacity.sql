-- CM-007 R34: a host health check has no company and no sign-in, so it cannot read the company-separated tables. This function answers only
-- with a verdict about the whole fleet: it returns no company id, no worker name, no request and no count. It cannot be used to read anything.
CREATE FUNCTION fleet_capacity() RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN waiting = 0 THEN 'idle_or_ok'
    WHEN alive = 0 THEN 'stalled'
    ELSE 'ok' END
  FROM (SELECT (SELECT count(*) FROM inference_requests WHERE status = 'queued' AND created_at < now() - interval '30 seconds') AS waiting,
               (SELECT count(*) FROM worker_heartbeats WHERE superseded_at IS NULL AND last_seen_at > clock_timestamp() - interval '15 seconds') AS alive) s
$$;
REVOKE ALL ON FUNCTION fleet_capacity() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleet_capacity() TO cinemind_app;
