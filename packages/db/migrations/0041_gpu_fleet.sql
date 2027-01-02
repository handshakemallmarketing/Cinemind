-- CM-R13: the fleet is the authority on what hardware exists and what is free. Every node here is SIMULATED: the table refuses a row
-- that is not, so nothing in this system can stand for a rented GPU. The app role can read the nodes and ask for capacity through
-- functions; it cannot add, change or remove a node, and it cannot see another company's reservations.
CREATE TABLE gpu_nodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL UNIQUE CHECK (length(label) BETWEEN 1 AND 100),
  gpu_model text NOT NULL CHECK (length(gpu_model) BETWEEN 1 AND 100),
  vram_gb integer NOT NULL CHECK (vram_gb BETWEEN 1 AND 1024),
  hourly_micros bigint NOT NULL CHECK (hourly_micros >= 0),
  simulated boolean NOT NULL DEFAULT true CHECK (simulated),
  status text NOT NULL DEFAULT 'available' CHECK (status IN ('available','draining','lost')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE gpu_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  request_id uuid NOT NULL,
  node_id uuid NOT NULL REFERENCES gpu_nodes(id),
  vram_gb integer NOT NULL CHECK (vram_gb >= 0),
  state text NOT NULL DEFAULT 'held' CHECK (state IN ('held','released','lost')),
  created_at timestamptz NOT NULL DEFAULT now(), ended_at timestamptz,
  FOREIGN KEY (tenant_id, request_id) REFERENCES inference_requests(tenant_id, id)
);
CREATE UNIQUE INDEX gpu_reservations_one_held ON gpu_reservations (request_id) WHERE state = 'held';

CREATE FUNCTION fleet_free() RETURNS TABLE(node_id uuid, label text, gpu_model text, free_vram_gb integer) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT n.id, n.label, n.gpu_model, n.vram_gb - coalesce((SELECT sum(r.vram_gb) FROM gpu_reservations r WHERE r.node_id = n.id AND r.state = 'held'), 0)::integer
  FROM gpu_nodes n WHERE n.status = 'available'
$$;
-- Holds capacity for a running request of the caller's company, on the smallest node that fits. Asking twice returns the same node.
CREATE FUNCTION reserve_gpu(p_request uuid, p_vram integer) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid; n uuid; prior uuid;
BEGIN
  IF t IS NULL OR NOT EXISTS (SELECT 1 FROM inference_requests WHERE id = p_request AND tenant_id = t) THEN RAISE EXCEPTION 'GPU_NOT_YOURS'; END IF;
  IF p_vram IS NULL OR p_vram < 0 THEN RAISE EXCEPTION 'GPU_BAD_REQUEST'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('cinemind:fleet'));
  SELECT node_id INTO prior FROM gpu_reservations WHERE request_id = p_request AND state = 'held';
  IF prior IS NOT NULL THEN RETURN prior; END IF;
  SELECT f.node_id INTO n FROM fleet_free() f WHERE f.free_vram_gb >= p_vram ORDER BY f.free_vram_gb, f.label LIMIT 1;
  IF n IS NULL THEN RAISE EXCEPTION 'GPU_UNAVAILABLE'; END IF;
  INSERT INTO gpu_reservations(tenant_id, request_id, node_id, vram_gb) VALUES (t, p_request, n, p_vram);
  RETURN n;
END $$;
CREATE FUNCTION release_gpu(p_request uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'GPU_NOT_YOURS'; END IF;
  UPDATE gpu_reservations SET state = 'released', ended_at = now() WHERE request_id = p_request AND tenant_id = t AND state = 'held';
END $$;
-- Whether the caller's request still holds capacity on a node that exists. A lost node ends its reservations.
CREATE FUNCTION holds_gpu(p_request uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM gpu_reservations r JOIN gpu_nodes n ON n.id = r.node_id WHERE r.request_id = p_request AND r.state = 'held' AND n.status <> 'lost'
    AND r.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
$$;
-- Operator actions: simulated provisioning and loss. Not granted to the app role.
CREATE FUNCTION provision_simulated_node(p_label text, p_model text, p_vram integer, p_hourly bigint) RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO gpu_nodes(label, gpu_model, vram_gb, hourly_micros) VALUES (p_label, p_model, p_vram, p_hourly) RETURNING id
$$;
CREATE FUNCTION mark_node_lost(p_node uuid) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  UPDATE gpu_nodes SET status = 'lost' WHERE id = p_node;
  UPDATE gpu_reservations SET state = 'lost', ended_at = now() WHERE node_id = p_node AND state = 'held';
  GET DIAGNOSTICS n = ROW_COUNT; RETURN n;
END $$;
CREATE FUNCTION gpu_nodes_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION 'A node is never removed; mark it lost.'; END IF;
  IF NEW.vram_gb <> OLD.vram_gb OR NEW.gpu_model <> OLD.gpu_model OR NEW.label <> OLD.label OR NEW.simulated <> OLD.simulated THEN RAISE EXCEPTION 'A node''s hardware does not change.'; END IF;
  IF OLD.status = 'lost' AND NEW.status <> 'lost' THEN RAISE EXCEPTION 'A lost node does not come back; provision another.'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER gpu_nodes_immutable BEFORE UPDATE OR DELETE ON gpu_nodes FOR EACH ROW EXECUTE FUNCTION gpu_nodes_immutable();
CREATE TRIGGER gpu_nodes_no_truncate BEFORE TRUNCATE ON gpu_nodes FOR EACH STATEMENT EXECUTE FUNCTION gpu_nodes_immutable();
REVOKE ALL ON gpu_nodes, gpu_reservations FROM PUBLIC, cinemind_app;
GRANT SELECT ON gpu_nodes TO cinemind_app;
REVOKE ALL ON FUNCTION provision_simulated_node(text, text, integer, bigint), mark_node_lost(uuid) FROM PUBLIC, cinemind_app;
GRANT EXECUTE ON FUNCTION fleet_free(), reserve_gpu(uuid, integer), release_gpu(uuid), holds_gpu(uuid) TO cinemind_app;
