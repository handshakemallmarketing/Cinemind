-- Whether a request may have left for the writer, written down before it leaves. A restart can then tell "never sent" (nothing to pay)
-- from "possibly sent" (the estimate is counted as spent). Add-only: existing rows read as never sent and not unknown.
ALTER TABLE screenplay_drafts ADD COLUMN dispatched_at timestamptz, ADD COLUMN outcome_unknown boolean NOT NULL DEFAULT false;
ALTER TABLE shot_suggestions ADD COLUMN dispatched_at timestamptz, ADD COLUMN outcome_unknown boolean NOT NULL DEFAULT false;
GRANT UPDATE (dispatched_at, outcome_unknown) ON screenplay_drafts TO cinemind_app;
GRANT UPDATE (dispatched_at, outcome_unknown) ON shot_suggestions TO cinemind_app;
