-- Two shots in one scene must never share a position.
CREATE UNIQUE INDEX shots_scene_position_key ON shots (scene_id, position);
