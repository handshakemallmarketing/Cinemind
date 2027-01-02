-- CM-R14: a finished request points at a real stored file, not just a checksum. The file is made by the synthetic provider (a labelled
-- test pattern, never a model's output), stored in the company's immutable blob area, decoded to prove it plays, and only then accepted.
ALTER TABLE inference_requests ADD COLUMN output_key text, ADD COLUMN output_mime text, ADD COLUMN output_seconds numeric;
ALTER TABLE inference_requests ADD CONSTRAINT inference_success_has_file CHECK (status <> 'succeeded' OR (output_key IS NOT NULL AND output_mime IS NOT NULL));
GRANT UPDATE (output_key, output_mime, output_seconds) ON inference_requests TO cinemind_app;
