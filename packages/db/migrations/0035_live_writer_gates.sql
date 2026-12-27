-- Gates for a live writer, both off until an owner turns them on: one switch for the company and one mark on each film.
-- Add-only: two boolean columns, and the list of allowed writer names gains one name. No live writer can send anything yet.
ALTER TABLE tenant_features ADD COLUMN live_writer boolean NOT NULL DEFAULT false;
ALTER TABLE projects ADD COLUMN live_writer_ok boolean NOT NULL DEFAULT false;
GRANT UPDATE (live_writer) ON tenant_features TO cinemind_app;
GRANT UPDATE (live_writer_ok) ON projects TO cinemind_app;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conrelid::regclass AS t, conname FROM pg_constraint
           WHERE contype = 'c' AND conrelid IN ('screenplay_drafts'::regclass, 'shot_suggestions'::regclass)
             AND pg_get_constraintdef(oid) ILIKE '%simulated_writer%' AND pg_get_constraintdef(oid) ILIKE '%provider%' LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.t, r.conname);
  END LOOP;
END $$;
ALTER TABLE screenplay_drafts ADD CONSTRAINT screenplay_drafts_provider_check CHECK (provider IN ('simulated_writer', 'live_writer'));
ALTER TABLE shot_suggestions ADD CONSTRAINT shot_suggestions_provider_check CHECK (provider IN ('simulated_writer', 'live_writer'));
