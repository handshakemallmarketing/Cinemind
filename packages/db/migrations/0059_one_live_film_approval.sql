-- A film has at most one LIVE approval (unrevoked, unexpired, and still matching the manifest rebuilt now). Until now only the approval route enforced this, by taking the
-- project's lock and returning the live approval; the database itself checked the chain but not uniqueness (private exports already have a unique index for the same reason).
-- With two live approvals, revoking one would leave the film approved by the other. History is untouched: expired and revoked approvals are not live, so a film can be approved
-- again after a revocation or a lapse. The lock is the same key the route takes, so a request that already holds it takes it again at no cost.
CREATE FUNCTION production_decision_one_live() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'film_approval' THEN
    PERFORM pg_advisory_xact_lock(hashtext('prod:' || NEW.project_id::text));
    IF production_valid_decision(NEW.project_id, 'film_approval', NEW.subject_id, NEW.subject_hash, clock_timestamp()) IS NOT NULL THEN
      RAISE EXCEPTION 'DECISION_DUPLICATE: this film already has a live approval';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_decisions_one_live BEFORE INSERT ON production_decisions FOR EACH ROW EXECUTE FUNCTION production_decision_one_live();
