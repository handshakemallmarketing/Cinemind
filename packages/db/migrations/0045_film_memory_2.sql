-- Film Memory 2.0: the memory also tracks relationships between characters, costumes, camera direction and which shot came before,
-- and a shot can be the subject of a fact. Additive only: every earlier value stays valid, so existing facts and snapshots are untouched.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['continuity_facts','continuity_requests'] LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', t, t || '_subject_kind_check');
    EXECUTE format($c$ALTER TABLE %I ADD CONSTRAINT %I CHECK (subject_kind IN ('character','prop','location','project','shot'))$c$, t, t || '_subject_kind_check');
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', t, t || '_attribute_check');
    EXECUTE format($c$ALTER TABLE %I ADD CONSTRAINT %I CHECK (attribute IN ('appearance','wardrobe_condition','location','position','knowledge','emotional_objective','prop_owner','environment','weather','lighting','historical_context','story_event','relationship','costume','camera_direction','previous_shot'))$c$, t, t || '_attribute_check');
  END LOOP;
END $$;
