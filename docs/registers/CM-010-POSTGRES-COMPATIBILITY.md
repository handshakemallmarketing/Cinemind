# CM-010 PostgreSQL 16 and 18 compatibility and cross-version recovery

Date: 2026-12-29. Local only. Nothing was installed on, restored into or run against staging or production.

## What was run

| Item | PostgreSQL 16.15 (Ubuntu package, the normal test database) | PostgreSQL 18.7 |
|---|---|---|
| Source of the server | Ubuntu 24.04 package | `@embedded-postgres/linux-x64` 18.7.0-beta.19 from the npm registry: a **community build, not the official PGDG package**. Provenance and build flags are not independently verified. Staging runs PG18 from Railway, which was not touched. |
| Clean install, all 61 migrations from an empty database (0001 to 0061) | passes | passes (the whole suite starts every file from an empty database) |
| Full local suite | **1132 passed, 6 skipped** | **1110 passed, 10 skipped, 18 failed** |
| Triggers, forced row security, concurrency, lost-answer, mid-write cut, stale-worker tests | pass | pass |
| Backup and restore suites (`backup-restore`, `backup-safety`, `CM-R41`) | pass | **18 failed, 4 skipped. Cause: tooling.** The only `pg_dump` here is version 16 and it refuses to dump a version 18 server ("aborting because of server version mismatch"). This is not an application defect, but it means **the in-repo backup tools were not exercised against PG18. NOT TESTED.** A PG18 client toolset is needed (CM-011 or a machine with PGDG packages). |

The 4 extra skips and 18 failures are exactly the three backup suites; no other test differed between versions.

## Cross-version recovery that was run (isolated database, no production)

A populated database (the state after CM-TEST-005, 34 tests) on PG16 was dumped with PG16 `pg_dump -Fc` and restored with `pg_restore` into an empty scratch database on PG18.7. Counts compared, source against restore, identical on every line: production decisions 45, revocations 14, inference requests 16, approvals 389, rights records 29, Film Memory facts 2, renders 16, and **1 live decision** judged by `production_valid_decision` in each. The structure matched too in an earlier empty-schema run: 93 tables, 76 with row security on and 76 forced, 48 triggers, 61 recorded migrations. The restore exited 0.

Limits: restore ran as the database superuser with `--no-owner`; the role `cinemind_app` was created by hand before the restore (as the first migration does for a fresh database). Application behavior against the restored PG18 database (running the API on it) was **not** tested. A dump made by a PG18 `pg_dump` and restored back to PG16 (the rollback direction) is unsupported by PostgreSQL and was not attempted. Supported upgrade path tested: PG16 dump into PG18 restore only.

## Effect of migration 0060 on decisions made before it

Mechanism, demonstrated on a live decision: its stored manifest hash equals the manifest rebuilt now (true), and does **not** equal the hash of the same manifest with the `film_memory` key removed (false). A decision recorded before 0060, whose manifest had no such key, therefore stops matching and stops authorizing; its row stays. This is derived from the stored and rebuilt manifests, **not** from a real pre-0060 decision: none exists locally, and staging was not touched. Staging decisions made under 0059 or earlier would need to be given again after 0060 reaches staging.

## Not done

PG18 backup tooling; running the API against the restored database; a staged upgrade from a pre-0060 populated database; official PGDG PG18 binaries; Railway's own PG18 (hosted, CM-011).
