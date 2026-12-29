-- CM-009A review round 4 (Codex on b5ef729). Add-only.
--
-- 1. A request keeps the routing intent the caller asked with (the role and quality they named), apart from the model the router chose, so a retry under the
--    same idempotency key that asks for something materially different is refused instead of being answered with the first request.
-- 2. A worker may move its identity to a newer credential of the same worker (rotation without a restart). The move is audited.

ALTER TABLE inference_requests ADD COLUMN routing_intent jsonb;

ALTER TABLE inference_receipts DROP CONSTRAINT inference_receipts_event_check;
ALTER TABLE inference_receipts ADD CONSTRAINT inference_receipts_event_check CHECK (event IN ('accepted','replayed','refused','started','progress','succeeded','failed','cancelled','timed_out','requeued','quarantined','inference_suspended','inference_resumed','worker_grant_refused','upload_authorized','artifact_accepted','artifact_rejected','cancel_requested','cancel_acknowledged','worker_quarantined','upload_abandoned','worker_deregistered','late_result_rejected','termination_reported','upload_cleanup_failed','worker_quarantine_released','worker_quarantine_release_refused','worker_replacement_issued','worker_credential_rolled') OR event LIKE 'termination_confirmed:%');
