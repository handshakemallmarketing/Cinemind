-- The same rule as for film approvals (0059), for render authorizations: an edit has at most one LIVE authorization. Found by a lost-answer test: asking again after a lost
-- reply recorded a second live authorization, because only the film approval route looked for an existing one. The function is replaced, not the trigger, so nothing else moves.
CREATE OR REPLACE FUNCTION production_decision_one_live() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind IN ('film_approval', 'render_authorization') THEN
    PERFORM pg_advisory_xact_lock(hashtext('prod:' || NEW.project_id::text));
    IF production_valid_decision(NEW.project_id, NEW.kind, NEW.subject_id, NEW.subject_hash, clock_timestamp()) IS NOT NULL THEN
      RAISE EXCEPTION 'DECISION_DUPLICATE: this % already has a live decision', NEW.kind;
    END IF;
  END IF;
  RETURN NEW;
END $$;
