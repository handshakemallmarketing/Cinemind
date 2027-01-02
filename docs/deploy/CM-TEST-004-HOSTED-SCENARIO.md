# CM-TEST-004: hosted certification scenario

Written 2026-12-28. **Not run.** Only the control-plane half has a local simulation (`apps/api/test/cm-test-004.test.ts`, 3 tests). A step is never reported VERIFIED hosted from the local simulation. Synthetic accounts, data, artifacts and the synthetic provider only. No weights, no GPU, no paid AI calls.

Classes: **LOCAL** = evidence from this repository's tests only. **HOSTED** = observed in the temporary hosted environment. A step's hosted result is NOT TESTED until someone runs it.

## Prerequisites (all must be true before step 1)

1. Stage 0 items 1 to 5 in `CM-008-DEPLOYMENT-AUTHORIZATION-REQUEST.md` are built, reviewed and green in CI at the exact commit.
2. The deployment request is approved in writing for that commit. No other commit is deployed.
3. Environment variables (names only; values go in by the host's secret store): `CM_HOSTED=1`, `CM_WORKER_API=1`, `CM_WORKER_SIGNING_KEYS`, `CM_REQUIRE_WORKER_ATTESTATION=1`, `CM_REQUIRE_EGRESS_ISOLATION=1` on the worker host only, R2 settings, `DATABASE_URL`. Live inference stays disabled (the gateway refuses non-synthetic providers).
4. A bill reading is taken and recorded before anything is created, and again at each step boundary.

## Stop conditions (record the failure, do not weaken the control)

A forbidden address answers from the worker host; a worker token works after revocation; an expired or replayed token is accepted; one company sees another's data; a restored backup is readable without its key; projected spend passes the stop line in the request. Any of these ends the run and starts teardown.

## Steps

| # | Step | Action | Expected | Local evidence now | Hosted |
|---|---|---|---|---|---|
| 1 | Studio request forwarding | Signed-in synthetic owner opens the studio and submits one synthetic request through it | Studio forwards to the private API; the API answers 202; the studio shows progress | none (studio forwarding was never tested, CM-007 H-06) | NOT TESTED |
| 2 | Authenticated dispatch | Mint a worker token (10 minutes, register/heartbeat/attest/claim/settle). Worker registers, attests, claims over HTTPS | Registered; a call without or with a wrong token gets one plain 401; the request moves to running with the worker's identity | register, heartbeat, replay, expiry, revoke: `worker-auth.test.ts`; **claim over HTTP not built** | NOT TESTED |
| 3 | Artifact creation, import, checksum | Worker produces the synthetic artifact and delivers it into the company's area in R2 | Stored key is company-scoped and named by checksum; recomputed checksum equals the receipt's; a second company cannot read it | `inference-gateway.test.ts`, `shared-storage.test.ts`, `cm-test-004.test.ts` step 2-3 | NOT TESTED |
| 4 | Worker termination and recovery | Stop the worker host process mid-request (provider console), start a replacement | Old incarnation superseded; lease recovered; request finished once; one success receipt; late old result refused | `worker-identity`, `worker-process`, `cm-test-004` step 4 | NOT TESTED (restart and supersede were seen in CM-007; completion was not) |
| 5 | Database interruption and reconnection | Restart the Postgres service while a request is queued | API stays live, worker says recovering and resumes, no duplicate success | `worker-recovery.test.ts` | Partly seen CM-007 (no request in flight) |
| 6 | Storage interruption and recovery | **Reversible only.** Remove the R2 hostname from the egress proxy allowlist for 2 minutes, then restore it. Do not revoke or rotate the token | Worker reports recovering, the in-flight request fails or waits without a bad artifact, readiness shows storage down on the API's side if it shares the path, everything recovers on restore | `storage-contract`, `shared-storage` | NOT TESTED |
| 7 | Rights and approval withdrawal during processing | Start a slow request; withdraw consent for one input | Finished artifact discarded; request failed RIGHTS_NOT_CLEARED; no asset created | `inference-gateway.test.ts` (rights withdrawn while running) | NOT TESTED |
| 8 | Emergency suspension | Owner stops the company; submit; wait; restart | New work 503; queued work does not start; worker tokens revoked; restart needs new tokens; database refuses a direct start | `worker-auth.test.ts`, `cm-test-004` step 8 | NOT TESTED |
| 9 | Encrypted backup and scratch restore | Back up the hosted Postgres to a separate R2 bucket with the backup key; restore into a new empty scratch database | Stored object unreadable without the key; restore matches row counts, forced security, triggers, company separation; wrong key refused | `backup-vault.test.ts` (folder vault) | NOT TESTED (R2 adapter not built) |
| 10 | Final approval and private export | Approve a synthetic film and export it | Export only after approval; download link private and time-limited; another company cannot fetch it | `cm-test-003.test.ts` | NOT TESTED |
| 11 | Cleanup and cost | Revoke tokens, delete the worker host, the Railway project, the buckets; read the bill | Zero certification resources remain; bill difference within the request's estimate; other apps untouched | none | NOT TESTED |

## Extra hosted checks that only a real host can answer

- From the worker host, the probe (`probeEgress`) shows every forbidden address refused and the control plane and R2 reachable, run from outside the worker process as well as by it.
- The worker host has no listening port reachable from the internet (external scan of the host address from a second machine).
- A request to `/internal/worker/*` from the public internet without the Access service token is refused at the edge.

## Reproducibility

Local half: `pnpm vitest run apps/api/test/cm-test-004.test.ts apps/api/test/worker-auth.test.ts packages/db/test/backup-vault.test.ts`. Hosted half: the CM-007 runner pattern in `docs/deploy/cert-drivers/` shows how a driver was run inside the hosted project; it must be rewritten for steps 2, 6 and 9 and has not been tried against this design.


## CM-009 update: local integration coverage per step (not hosted evidence)

The 18 steps of the CM-009 mandate map to local tests as follows. Every hosted result is still **NOT TESTED**; the parameters of the hosted run are in `CM-009-HOSTED-CERTIFICATION-PLAN.md`.

| Step | Local test (VERIFIED LOCALLY) |
|---|---|
| 1-2 request and human authorization | `cm-test-004.test.ts`, `inference-gateway.test.ts` (submission with a signed-in person) |
| 3 worker authentication | `worker-http.test.ts`, `access-verify.test.ts` |
| 4 atomic claim | `worker-http.test.ts` "concurrent claims" |
| 5-8 inference, upload, integrity, acceptance | `worker-http.test.ts` happy path, "uploads" |
| 9 termination and replacement | "stale workers", `cm-test-004.test.ts`, and with real processes `remote-worker-process.test.ts` (killed worker leaves no job process; a replacement finishes once; frozen worker escalated and quarantined) |
| 10 database interruption | "lost database connection" (connection loss only; PostgreSQL restart is `pg-recovery` in CI) |
| 11 storage interruption | `storage-hardening.test.ts` "when storage fails in the middle of accepting…" (a local store that fails once: nothing half-accepted, retry succeeds); a real R2 interruption is the hosted procedure in the plan |
| 12 rights withdrawal | `worker-http.test.ts` "rights withdrawn" |
| 13 emergency suspension | `worker-http.test.ts` "CM-R42"; the seven facts (`stop-report`) in `remote-worker-process.test.ts` |
| 14 backup restoration | `r2-backup-recovery.test.ts`, `backup-safety.test.ts` (interrupted upload, corrupted newest, wrong key, concurrent backups, retention never removes the last verified backup) |
| 15-16 final approval and private export | existing render/export suites (outside CM-009 code) |
| 17 cross-company rejection | `worker-http.test.ts`, `access-verify.test.ts`, restored-database check |
| 18 audit evidence | receipts compared after restore |
