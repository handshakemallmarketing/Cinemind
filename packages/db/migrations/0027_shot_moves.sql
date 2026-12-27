-- Moving a shot to another scene of the same film. Shots were append-only; this opens exactly two columns, and only for a shot
-- that nothing has been built on. A shot with a specification, a take or a production context stays where it is, because those
-- were made against its scene's continuity and moving it would quietly make them describe something else.
-- The rules live in the database, not only in the route, so no other route can break them.
CREATE TABLE shot_moves (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  shot_id uuid NOT NULL,
  from_scene_id uuid NOT NULL,
  to_scene_id uuid NOT NULL,
  from_position int NOT NULL,
  to_position int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_by uuid NOT NULL,
  FOREIGN KEY (tenant_id, shot_id) REFERENCES shots(tenant_id, id),
  FOREIGN KEY (tenant_id, from_scene_id) REFERENCES scenes(tenant_id, id),
  FOREIGN KEY (tenant_id, to_scene_id) REFERENCES scenes(tenant_id, id),
  CHECK (from_scene_id <> to_scene_id)
);
CREATE INDEX shot_moves_shot ON shot_moves (tenant_id, shot_id, created_at);
ALTER TABLE shot_moves ENABLE ROW LEVEL SECURITY;
ALTER TABLE shot_moves FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON shot_moves
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON shot_moves TO cinemind_app;

-- Only the place can change, never the shot itself.
GRANT UPDATE (scene_id, position) ON shots TO cinemind_app;

CREATE FUNCTION shots_guard_move() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.tenant_id <> OLD.tenant_id OR NEW.created_at <> OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'only the place of a shot can change' USING ERRCODE = '23514';
  END IF;
  IF NEW.scene_id <> OLD.scene_id THEN
    IF (SELECT project_id FROM scenes WHERE tenant_id = NEW.tenant_id AND id = NEW.scene_id)
       IS DISTINCT FROM (SELECT project_id FROM scenes WHERE tenant_id = OLD.tenant_id AND id = OLD.scene_id) THEN
      RAISE EXCEPTION 'a shot cannot move to another film' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM shot_specs WHERE tenant_id = OLD.tenant_id AND shot_id = OLD.id)
       OR EXISTS (SELECT 1 FROM takes WHERE tenant_id = OLD.tenant_id AND shot_id = OLD.id)
       OR EXISTS (SELECT 1 FROM production_contexts WHERE tenant_id = OLD.tenant_id AND shot_id = OLD.id) THEN
      RAISE EXCEPTION 'a shot with work built on it cannot change scene' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shots_guard_move BEFORE UPDATE ON shots FOR EACH ROW EXECUTE FUNCTION shots_guard_move();
