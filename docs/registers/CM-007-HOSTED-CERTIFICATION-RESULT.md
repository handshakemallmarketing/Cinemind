# CM-007 hosted certification, result (2026-12-28)

Environment: Railway project `cinemind-cert` (env `cert`), pinned to commit `b7d0c50d2d6b07953959aae5d25c174a03123991` on api, worker and studio (no branch following). Cloudflare R2 bucket `cinemind-cert-20261228`, bucket-scoped Object Read/Write token with a seven-day expiry. Synthetic data and the synthetic provider only. No GPU, weights, paid AI calls or public endpoints. No public domain was created on any service.

Spend: the account's usage was $3.29 before provisioning and $3.37 when checked near the end (about $0.08 incremental). No workspace spending limit was set or changed (control 2).

Gate status: **RED. M2 and M3 remain NOT CERTIFIED.** This is not a readiness declaration.

| Criterion | Result | Evidence |
|---|---|---|
| Cost ceiling enforceable | VERIFIED (by construction, not by a platform cap) | Hobby plan has no workspace hard limit and none was changed. Per-service limits (0.5 vCPU, 0.5 GB), four small services, one 1 GB volume, a short run and bill checks. |
| Exact commit deployed, no branch following | VERIFIED | All three source services report the authorized hash. |
| Environment private | VERIFIED | No public domains. Unauthenticated calls refused; the dev-session credential form is not accepted (H-02). |
| Six live R2 tests | VERIFIED | Six of six pass. The sixth first FAILED because the committed test used a key that does not match the upload key pattern (test defect, fixed in this commit: `up = key(randomUUID())`); it passed on rerun with that one-line change applied at run time. |
| Hosted tenant isolation | VERIFIED (database and storage level) | Second company sees no workers (H-03); same bytes get two company-scoped addresses (H-05). The API-level cross-company read check inside H-04 did not run (see below). |
| API-to-worker shared storage end to end | BLOCKED | The worker cannot run its media check on Railway (below), so no artifact was produced. |
| Hosted network-egress isolation | FAILED on this platform (control held) | `unshare -n` is refused in Railway containers. Readiness reports `media_network_isolation: none` and 503; the worker fails closed and no media was processed. The control was not weakened. A private inference worker (not Railway) is the planned fallback. |
| Worker termination and recovery | VERIFIED (restart, supersede, no duplicate success) | Railway restart gave SIGTERM, a new incarnation `cert-worker#cf24ab8b`; the old `#74d64316` shows superseded; zero duplicate success receipts. Completion of recovered work is BLOCKED by the same media-check limit. |
| Database interruption | VERIFIED | Postgres restart: worker logged 57P01, went to recovering, then running; API stayed up. |
| Storage interruption | VERIFIED | Reversible: the API storage secret was replaced with a wrong value. The new deployment refused to start ("R2 refused the access key") and failed its health check, so the previous good deployment kept serving. The secret was then restored. |
| Artifact checksum and approval integrity across recovery | BLOCKED | Needs a completed artifact; no approval rows changed. |
| Emergency suspension and dispatch prevention | VERIFIED (spend-ceiling path) | Ceiling at zero: submit refused with 409 BUDGET_EXHAUSTED, nothing dispatched. Model-suspension path was not exercised in the hosted run. |
| Railway-native backup and independent scratch restore | BLOCKED | Railway manual backups need a Pro workspace; the plan was not changed. Local pg_dump restore tests (CI) are the only evidence. |
| Studio forwarding (H-06) | NOT TESTED | The studio service was used as the in-project test runner. |

Cleanup: the R2 token is revoked and the bucket (emptied first) is deleted; the account's other bucket is untouched. Deleting the four Railway services and the volume needs the account owner's confirmation in the Railway tool, which had not been given when this was written; see the final report for the current state.
