# CM-010 final evidence manifest and independent reviewer package

Written 2026-12-30. Companion to `CM-010-ACCEPTANCE-MATRIX.md` (dispositions) and `CM-010-ENDPOINT-INVARIANT-GRID.md`. Nothing here is a certification: it is evidence for an independent reviewer, written by the author of the code. Classification: **RED / NOT READY**.

## 1. The candidate

**Executable candidate: `cbf267e9ec211ba2e359dae089e41e5022abeddc`** (branch `claude/cm-oss-002`, PR #8, draft, not merged).

Product source under `apps/` and `packages/` is **byte-identical** between `f39b429` and `cbf267e`; the only differences are one added test file (`route-auth-grid.test.ts`), two lines in the mutation script, and documents. Commit `f9c9b72` (after the candidate) changes one line of the mutation script only (control `r3-dispatch-rechecks-the-grant`, see §3). Documents are committed after the evidence they describe; any commit that follows names no new product behavior.

## 2. Results on the candidate (all run on `cbf267e`, nothing edited during the runs)

| Suite | Environment | Result |
|---|---|---|
| Unit and integration (`pnpm test`) | PostgreSQL 16 (local dev cluster) | **1144 passed, 6 skipped**, 111 files passed, 1 skipped, exit 0 |
| Unit and integration | PostgreSQL 18.7 (community embedded build) + PGDG 18.7 client tools, root | **1144 passed, 6 skipped**, exit 0 |
| Skipped tests, reconciled | both | all 6 are `r2-live` (no R2 credentials; live storage is a hosted item, CM-011 H4 to H6) |
| Browser (`playwright test --trace off --workers=2`, Chromium) | PG16 dev API + two studios | **118 passed, 1 skipped** (the screenshot-taking test, off unless `STUDIO_SHOTS` is set), exit 0, 2.4 min |
| Resilience and concurrency stress | PG18.7, 4 files (`concurrency`, `db-outage-resilience`, `worker-recovery`, `cm-test-005`) | **30 consecutive iterations, 69 tests each, 2,070 executions, 0 failures** (`/tmp/stress30.log`, not committed; table below) |
| Mutation suite (every control in `scripts/cm009-mutation-check.py`) | PG16 | **96 GUARDED, 0 GAP, 1 BAD-MUTATION** (see §3), exit 1 as the script reports any non-guarded row |
| CI, push and pull_request, read per run | GitHub Actions | `f39b429`: push 52639706344 success, PR 52639713707 success. `cbf267e` (the candidate): push 52642309724 success, PR 52642316143 success (read directly). `f9c9b72` was pushed together with later commits and has no run of its own; later heads are documents plus that one script line and are checked separately |

Every iteration of the stress run printed `Tests 69 passed (69)`; the log has 30 such lines and none containing a failure. A first attempt and a partial 15-iteration run in earlier sessions were discarded or not counted (database server was down; session restart).

## 3. The one mutation row that was not GUARDED

`r3-dispatch-rechecks-the-grant` returned BAD-MUTATION ("pattern not found exactly once"): the recheck of the credential grant now exists twice in `gateway.ts` (once at dispatch and once after the fleet lock, added in CM-010), so the control could not apply. It is a **stale control, not a surviving mutation**. Fixed in `f9c9b72` so the control removes both copies together; rerun alone: **GUARDED** (`round 3 / worker calls > [P2] work is not dispatched to a grant that was revoked after the call was verified`). The full suite was not rerun after that one-line change to the script; the other 96 rows ran on `cbf267e`. That is why this row is evidence from `f9c9b72`, not `cbf267e`.

## 4. What was verified, where

Endpoints: `route-auth-grid.test.ts` (162 declared routes, no-credential, no-role and cross-company callers). Fault injection, concurrency, adversarial film, backup and restore, PG16/PG18: see the acceptance register §1 to §5 for each test name. Disaster recovery: `CM-010-POSTGRES-COMPATIBILITY.md` (PG18.7 server and PG18.7 `pg_dump`/`pg_restore`; populated rehearsal, 21 reconciliation queries identical).

## 5. Remaining items (honest list)

| Item | Status |
|---|---|
| Independent review | **EXTERNAL DEPENDENCY** (Codex usage limit; no credits bought, no reviewer engaged) |
| Hosted validation (real systemd, IPv6, DNS, live R2, signed URL window, hosted Postgres 18, Auth0, two replicas) | **HOSTED VALIDATION REQUIRED**: `docs/deploy/CM-011-HOSTED-CERTIFICATION-EXECUTION-PACKAGE.md`; nothing provisioned |
| G-1 list route answers 200 `[]` for another company's project | **DEFECT OPEN (minor)**, no data leaked, pinned by a test |
| G-4 no generated per-role grid | **NOT IMPLEMENTED** |
| Shot-binding at the worker door | **IMPLEMENTED, VERIFICATION PENDING** (no dedicated test located) |
| Bounded-retry test for the worker | **IMPLEMENTED, VERIFICATION PENDING** (retry after DB kill is tested; a bound is not asserted) |
| Lock-ordering and transaction-boundary text (register §10) | written, **not independently read** |
| Open-weight package | specification only; real checkpoints `discovered`; no weights, GPU or spend |
| Disputed rights state, commercial release, automatic DNA association, granular Film Memory | **DEFERRED / NOT BUILT** by governance decision |
| Actual expenditure incurred by CM-010 | **$0** |

## 6. Classification and why

Because G-1, G-4, the shot-binding and bounded-retry items are open and the lock-ordering text is unreviewed, "CM-010 ENGINEERING COMPLETE — INDEPENDENT REVIEW PENDING" is **not declared**. Recommendation to the owner, not a decision: the open items are small and either can be fixed in one more commit (which would require re-running the suites on a new frozen SHA), or recorded as accepted limitations by an explicit decision so the milestone can move to review.

## 7. Reviewer package: what to read and run

Read: `CM-010-ACCEPTANCE-MATRIX.md`, `CM-010-ENDPOINT-INVARIANT-GRID.md`, `CM-010-SECURITY-INVARIANT-MATRIX.md`, `CM-010-POSTGRES-COMPATIBILITY.md`, `CM-010-IMPLEMENTATION-REGISTER.md`, `CM-DEC-DNA-001-DESIGN.md`, `CM-DEC-FM-001-DESIGN.md`, `CM-010-OPEN-WEIGHT-INTEGRATION-PACKAGE.md`, the CM-011 package. Highest-value code: `apps/api/src/inference/{gateway,worker-jobs}.ts`, `routes/{production,render}.ts`, `media-rights.ts`, migrations 0056 to 0061, `packages/db/src/pool.ts`.

Ask the reviewer in particular: (1) is the lock order in register §10 the order the code takes; (2) does registration accepting bytes before the rights recheck (G-2) matter; (3) is the stale-worker fence complete for every worker-door call; (4) is the 300 s signed-URL exposure acceptable.

Run: `bash scripts/dev-db.sh start && pnpm install --frozen-lockfile && pnpm test`; PG18: set `TEST_OWNER_URL`/`TEST_APP_URL` to a PG18 cluster and put PG18 client tools first on `PATH`; mutation: `python3 scripts/cm009-mutation-check.py` (do not edit source while it runs); browser: `pnpm playwright test --trace off --workers=2`.
