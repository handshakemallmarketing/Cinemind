# Operations readiness: Railway and Cloudflare (CM-005-R1)

Status: **partly verified in one temporary hosted run on 2026-12-28 (see the CM-007 hosted section at the end); otherwise written, not verified.** No deployment, spend or GPU was authorized, so every "expected" below is a design statement or a statement about local tests, and each says which.

## Shape (standard: Railway for compute and Postgres, Cloudflare for object storage and the edge)

| Piece | Where | State |
|---|---|---|
| `api` (Fastify) | Railway service, private network | Staging exists on branch `claude/m2b-design`; **not updated** to this branch. |
| `worker` (`apps/api/src/inference/worker-main.ts`: claims inference requests, recovers lost leases) | A second Railway service from the same image, no public address | **Not created.** Locally proven by `worker-process.test.ts` (separate process, killed and restarted) and `cm-test-003` (worker dies mid-request, request recovered, exposure released once). |
| Postgres 16 | Railway Postgres | Staging runs 18; tests ran on 16. The difference is unproven. |
| Files | Cloudflare R2 through `r2-client.ts` | The six live R2 tests remain **skipped and unverified**: they need an isolated Cloudflare test bucket and scoped keys, which do not exist. Staging uses a volume. |
| Studio | Railway, public | As staging. |

## Health and readiness

Health has three public, sign-in-free answers that carry no company or worker data: `/v1/health/live` (process is up; never asks the database), `/v1/health/ready` (database, storage and, where required, media isolation; 503 otherwise; `/v1/health` is the same answer) and `/v1/health/capacity` (queued work with no live worker is `stalled`, 503). Point Railway's health check at `/v1/health/ready`; alert on `/v1/health/capacity`. Do not use capacity as a restart trigger. The worker now pulses every 2 s (`worker_heartbeats`, migration 0049). `GET /v1/inference/workers` (owner/director) lists workers, marks one stale after 15 s of quiet, and sets `needs_attention` when work is queued and nothing is alive. A request leased to a stale worker is recovered by `recoverLost` without waiting out its lease; the attempt counter still fences a worker that was only partitioned. Proven with a real process killed by process group (`worker-process.test.ts`). `GET /v1/health` also reports `media_network_isolation` and whether isolation is required.

## Recovery behaviour (proven locally)

- Database connections cut mid-production: `cm-test-003` step 17 terminates every application connection and the next request succeeds with no manual step.
- Real Postgres restart: `restart-recovery` test (requires `PG_BIN` and `CINEMIND_REQUIRE_PG_RECOVERY=1`; 2 passed locally).
- Worker death: lease expires, `recoverLost` re-queues, outputs are content-addressed so a repeated run cannot create a second asset, and an import is unique per request.
- Storage interruption on export download and emergency suspension of a model with queued work are now steps 18 of `cm-test-003` (storage faked by replacing the local file reader; not a real Cloudflare outage). A full database outage is proven separately by the real-Postgres kill and restart test, not inside the production scenario.
- Not shown: a Railway-managed restart, or any outage on a deployed environment.

## Backup, restore, rollback

- Postgres: `packages/db/test/backup-restore.test.ts` takes a `pg_dump` of a working database, restores it into a separate scratch database and checks identical row counts for every table, forced row-level security and triggers unchanged, company separation for the application role, and migration history. That proves the dump-and-restore method on a local Postgres 16. Railway's own volume backups are **not enabled or tested**, so a Railway restore is unproven. Before any real use: enable scheduled backups, restore one into a scratch service, run `migrate-cli` and the tenant-isolation tests against it, and record the date here.
- Migrations are forward-only SQL files. Rollback means restoring the pre-deploy backup and redeploying the previous commit; there is no down-migration. Migrations 0046–0048 only add tables, columns and triggers, so the previous commit still runs against the new schema except that it cannot create decisions (the new trigger refuses inserts without a valid chain).
- R2: object keys are content hashes under `tenant/<id>/blobs/`. A restored database with missing objects fails verification on download (`ARTIFACT_CHECKSUM_MISMATCH` / missing), not silently.

## Egress isolation on Railway

`media.ts` runs ffmpeg and ffprobe in an empty network namespace. This needs the container to be allowed to create one (`unshare -n`). Railway's container permissions for that are **unverified**. Set `CM_REQUIRE_EGRESS_ISOLATION=1` in the deployed service so that, if the platform refuses, media work fails closed instead of running with network access; `egress.test.ts` proves the refusal (host simulated with `CM_EGRESS_ISOLATION=off`). Do not enable that switch in staging until it has been tried, or uploads will stop.

## What must happen before this is called ready

1. Deploy this branch to a **new** staging environment (needs the owner's explicit authorization; not given for this).
2. Create the worker service and point a Railway check at `/v1/inference/workers`'s `needs_attention`.
3. Enable Railway Postgres backups and restore one into a scratch service.
4. Run the live R2 tests against a throwaway bucket.
5. Try `CM_REQUIRE_EGRESS_ISOLATION=1` there.


## CM-007 additions (2026-12-28)

- **Storage:** the API and the worker open storage through one function (`storage-open.ts`). Hosted (`CM_HOSTED=1` or any Railway environment variable) without the four R2 settings, both refuse to start. A shared folder between Railway services is not supported. Tested in `shared-storage.test.ts`.
- **Worker identity:** each start registers `<WORKER_ID>#<random>`; a newer start supersedes the older, whose heartbeat is refused, and it exits with code 3. Tested in `worker-identity.test.ts` and, with real processes, `worker-recovery.test.ts`.
- **Lost is not stopped:** a lost worker's synthetic work is requeued with recorded evidence; any other work is `quarantined` (GPU held, money counted) until `confirmTermination` records provider or operator evidence (migration 0050). There is no real provider yet, so the non-synthetic path is tested by relabelling a row in a test database.
- **Worker recovery:** database or storage trouble makes the worker log `recovering` and retry with bounded backoff (0.5 s doubling to 30 s with jitter); SIGTERM stops it (exit 0); the supervisor (Railway) restarts it on crash. Real Postgres kill and restart proven locally.
- **Not proven on Railway:** any of the above in the hosted environment. See `CM-DEPLOYMENT-AUTHORIZATION-REQUEST.md`.


## CM-007 hosted run (2026-12-28), what it changed in this document

One temporary Railway project plus one private R2 bucket ran the exact commit b7d0c50 for about six hours and were then deleted. Results (table in `docs/registers/CM-007-HOSTED-CERTIFICATION-RESULT.md`):

- **Verified hosted:** the six live R2 tests (after a test defect was fixed); company separation at database and storage level; worker restart with new incarnation and zero duplicate successes; Postgres restart recovery of the worker; storage secret replaced with a wrong value (reversible): new API deployment refused to start, old one kept serving; spend ceiling at zero refused submissions.
- **Failed hosted:** egress isolation. Railway containers cannot create a network namespace, so `CM_REQUIRE_EGRESS_ISOLATION=1` makes readiness 503 and media checks refuse. The earlier line "Railway's container permissions for that are unverified" is now resolved: they do not permit it. The worker therefore cannot finish a job on Railway.
- **Blocked or not tested:** hosted artifact delivery and checksum across recovery, Railway-native backup (Pro plan), studio forwarding.
- **Still true:** the API, studio and Postgres belong on Railway; the inference worker does not. See CM-008.
- The "What must happen before this is called ready" list above is superseded by `docs/deploy/CM-008-DEPLOYMENT-AUTHORIZATION-REQUEST.md`.

## CM-009 additions (local evidence only)

- **A private worker never touches the database.** It uses `/internal/worker/v1/*` (contract: `docs/registers/CM-009-WORKER-SECURITY-CONTRACT.md`). The in-process worker (`worker-main.ts`) remains for same-network use and shares `claimNext`/`settleClaim`/`renewLease` with the HTTP door.
- **New settings (all off by default):** `CM_WORKER_API`, `CM_WORKER_SIGNING_KEYS`, `CM_REQUIRE_WORKER_ATTESTATION`, `CM_REQUIRE_ACCESS`, `CM_ACCESS_ISSUER`, `CM_ACCESS_AUD`, `CM_ACCESS_JWKS`, `CM_ACCESS_CLIENTS`. Required-but-misconfigured Access refuses every worker call.
- **Housekeeping not yet scheduled:** `sweepUploads` (abandoned uploads) and `escalateCancellations` (stop not acknowledged); call them from a supervisor before any hosted run. Until then an abandoned temporary upload object stays until swept.
- **Backups:** sealed backup, completeness check and retention exist as library functions (`packages/db/src/r2-vault.ts`); there is no schedule and no real bucket. Proposed objectives RPO 24 h / RTO 4 h are unmeasured.
- **Host isolation:** `deploy/worker-host/`; verified only in a kernel namespace.

## CM-009A additions (settings, all off or defaulted; none set anywhere by this work)

- **API process:** `CM_HOUSEKEEPING` (set `0` to switch off the in-process background jobs), `CM_SWEEP_UPLOADS_SECONDS` (default 60), `CM_ESCALATE_CANCELLATIONS_SECONDS` (default 15), `CM_CANCEL_GRACE_SECONDS`, `CM_ORIGIN_SECRETS` (comma list, each at least 32 characters; list two to rotate), `CM_REQUIRE_ORIGIN_SECRET=1`. `GET /v1/health/capacity` now also answers one word about the jobs (`ok`, `failing`, `overdue`, `not_running`); `GET /v1/inference/housekeeping` (owner or director) gives the detail; `GET /v1/inference/requests/:id/stop-report` gives the seven facts about one stop.
- **Worker host:** `CM_CONTROL_URL`, `CM_WORKER_NAME`, `CM_WORKER_TOKEN_FILE` (the token is read from a file and is never accepted in the environment), `CM_WORKER_KINDS`, `CM_HEARTBEAT_MS`, `CM_IDLE_MS`, `CM_POLL_MS`, `CM_SHUTDOWN_MS`, `CM_TERM_GRACE_MS`, `CM_KILL_GRACE_MS`, `CM_ACCESS_CLIENT_ID_FILE`, `CM_ACCESS_CLIENT_SECRET_FILE`, `CM_ORIGIN_SECRET_FILE`. The program refuses to start if its environment holds a database address, a storage key, a signing key or a server-side secret. Egress proxy: `CM_EGRESS_ALLOW` (exact hostnames), `CM_EGRESS_PORT` (default 443), loopback only.
- **Database note:** `housekeeping_tenants()` (migration 0054) is `SECURITY DEFINER` and returns company ids only. It works because the migration owner bypasses row security, the same convention as `fleet_capacity()`. A deployment that migrates as a role without that property must be reviewed before use.
