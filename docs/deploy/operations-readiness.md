# Operations readiness: Railway and Cloudflare (CM-005-R1)

Status: **written, not verified in a deployed environment.** No deployment, spend or GPU was authorized, so every "expected" below is a design statement or a statement about local tests, and each says which.

## Shape (standard: Railway for compute and Postgres, Cloudflare for object storage and the edge)

| Piece | Where | State |
|---|---|---|
| `api` (Fastify) | Railway service, private network | Staging exists on branch `claude/m2b-design`; **not updated** to this branch. |
| `worker` (`apps/api/src/inference/worker-main.ts`: claims inference requests, recovers lost leases) | A second Railway service from the same image, no public address | **Not created.** Locally proven by `worker-process.test.ts` (separate process, killed and restarted) and `cm-test-003` (worker dies mid-request, request recovered, exposure released once). |
| Postgres 16 | Railway Postgres | Staging runs 18; tests ran on 16. The difference is unproven. |
| Files | Cloudflare R2 through `r2-client.ts` | The six live R2 tests remain **skipped and unverified**: they need an isolated Cloudflare test bucket and scoped keys, which do not exist. Staging uses a volume. |
| Studio | Railway, public | As staging. |

## Health and readiness

`GET /v1/health` answers 200 only when the database answers, 503 otherwise (`server.ts`). Railway's health check should use it. It says nothing about the worker. The worker now pulses every 2 s (`worker_heartbeats`, migration 0049). `GET /v1/inference/workers` (owner/director) lists workers, marks one stale after 15 s of quiet, and sets `needs_attention` when work is queued and nothing is alive. A request leased to a stale worker is recovered by `recoverLost` without waiting out its lease; the attempt counter still fences a worker that was only partitioned. Proven with a real process killed by process group (`worker-process.test.ts`). `GET /v1/health` also reports `media_network_isolation` and whether isolation is required.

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
