# CM-010 authoritative acceptance register

Reconciled 2026-12-29 at working head `06d5c68` (documents and one new test after the last verified code commit; see §9 for which commit each piece of evidence ran on). **This replaces the earlier 12-row table, which was stale.** Every R6 and R7 requirement named in the final-stretch directive has exactly one disposition. A requirement missing from a progress report is not closed; each one is here.

**Classification: RED / NOT READY.** M2 and M3 stay NOT CERTIFIED. "READY FOR AUTHORIZED HOSTED CPU CERTIFICATION" is not declared. "CM-010 ENGINEERING COMPLETE — INDEPENDENT REVIEW PENDING" is **not** declared; §8 says exactly why.

Dispositions: **V** verified (test, commit, location cited, ran green locally and in CI where stated) · **IVP** implemented, verification pending · **DO** defect open · **NI** not implemented · **HVR** hosted validation required · **EXT** external dependency · **DEF** deferred by explicit governance decision.

## 1. R6 CM-010-A: the nine fault-injection scenarios

"Actual cut" means the database connection was really terminated mid-statement through a pool proxy or `pg_terminate_backend`. "Lost answer" means the commit happened and the caller was told it failed. They are different tests and are labelled separately.

| # | Scenario | Disposition | Evidence (test file, test) | Kind |
|---|---|---|---|---|
| 1 | DB termination during an active render | **V** | `cm-test-005` 9b (route render persistence, cut at read and at save, retry gives identical bytes); `worker-recovery` "keeps running through a hard database kill"; `db-outage-resilience` (root cause: pool had no error listener for checked-out connections, fixed earlier) | actual cut |
| 2 | During heartbeat renewal | **V** | `concurrency` "heartbeat and lease renewal: cut, nothing changes; the next pulse works"; lost-answer variants for heartbeat and renewal | actual cut + lost answer |
| 3 | During artifact upload | **V** | `concurrency` "artifact registration: cut at the moment of acceptance…"; "the store is down while the artifact is promoted…"; real defect found and fixed (temporary upload no longer deleted before acceptance commits; commit `be0212f`) | actual cut + storage failure |
| 4 | During settlement | **V** | `concurrency` "settlement: cut while a failure is being recorded…"; "a settlement whose answer was lost is applied once" | actual cut + lost answer |
| 5 | Recovery after connection restoration | **V** | the retry assertion inside each cut test above; `db-outage-resilience` | actual cut |
| 6 | Worker restart during an unresolved lease | **V** | `concurrency` "a worker that restarted under the same name while it held a job: the old incarnation is refused…"; `worker-recovery` | simulated process restart (real child process in `worker-recovery`) |
| 7 | Concurrent recovery by multiple workers | **V** | `concurrency` "several recoverers at the same moment requeue a lost job once" | concurrent, real DB locks |
| 8 | Stale worker delivering after recovery | **V** | `concurrency` "another machine took over: every late call by the first is refused…" and the stale-worker matrix | real DB |
| 9 | DB outage during cost reservation or reconciliation | **V** | `concurrency` "cost reservation: a request whose acceptance is cut leaves no row and no cost…"; "money reconciliation: cut while the billing report is written…"; "a money reconciliation whose answer was lost is counted once" | actual cut + lost answer |

Invariants (each checked inside those tests): no duplicate settlement **V**; no unauthorized artifact delivery **V**; no duplicate job ownership **V**; no duplicate cost reservation **V**; no stale lease renewal **V**; no lost terminal state **V**; no silent job disappearance **V**; no uncontrolled retry loop **V** (`worker-identity` "CM-R35 bounded backoff" tests the delay function; the real-process test in `worker-recovery` now asserts, over 9 s of real database outage, that the worker retried at least twice, every wait grew with the attempt and stayed within half to whole of its ceiling, and there were at most 8 attempts; mutation `c10-worker-backs-off-during-an-outage` guarded). An earlier version of this register said no such test existed: a unit test did, the process-level one did not.

**≥30 consecutive resilience iterations: IVP.** A first loop was invalid (the PG18 server was down; "no tests" ran) and is discarded. A second loop completed **15 clean iterations** of 34 tests each on PG18 before the session restarted. The full 30 must be run on the frozen candidate; **it has not been**.

Real-process limit: the cut tests use a real database and a real connection kill, but the worker in most of them is in-process. `worker-recovery` uses a real child worker process for one kill test only. A worker killed while a *model* runs on a GPU is **HVR/CM-012**.

## 2. R6 CM-010-B: concurrency orderings

| Pair | Disposition | Evidence |
|---|---|---|
| claim vs cancellation | **V** | `concurrency` (cancel behind a waiting claim; cancel first) |
| claim vs approval revocation | **V** (by design reduction) | the claim path has no approval object; the equivalent gates are checkpoint approval and rights at dispatch. Covered by "model suspended while a claim waits" and "rights at dispatch" tests |
| claim vs model-license revocation | **V** | `concurrency` "model suspended while a claim waits…" (claim holds the model row; suspension lands after; next job refused `MODEL_NOT_APPROVED`) |
| claim vs budget exhaustion | **V** | `concurrency` "two submissions racing for the last of the budget: exactly one is accepted"; submission while a claim waits |
| heartbeat vs quarantine | **V** | `concurrency` "heartbeat and quarantine landing together…" |
| settlement vs lease reassignment | **V** | `concurrency` "settlement holding the row while recovery runs…" |
| artifact registration vs rights revocation | **V as two sequential orders, NOT a forced interleaving** | `concurrency` "rights revoked after the job started and before the artifact is registered…" and "…after the artifact was accepted and before settlement…". Observed behavior: registration answers 200, settlement answers 200 with a failed job `RIGHTS_NOT_CLEARED`; nothing becomes a successful result. See grid finding G-2. |
| film approval vs dependency mutation | **V** | `cm-test-005` A5d, A5e, A5g |

Documentation required by R6-B (transaction boundaries, lock ordering, isolation assumptions, deadlock handling): see §10; **IVP** (written, not independently reviewed).

## 3. R6 CM-010-C: round-5 fix recertification

| Item | Disposition | Evidence / reason |
|---|---|---|
| Heartbeat refusal in flight stops the job and delivers nothing | **V locally** | `review-round5` "[P1] once the control plane has refused the heartbeat, the job in progress is stopped and nothing is delivered" |
| Firewall preflight and real systemd | **V** for unit text; **HVR** for enforcement | `review-round5` "[P1] the preflight in the worker unit runs with full privilege"; `host-firewall` kernel test (IPv4 only, network namespace). Real systemd, IPv6: CM-011 H1, H2 |
| Replay | **V** | `worker-http` "replayed calls are refused…" and "an API restart loses nothing…"; `worker-auth` |
| Shot binding | **V** | `acceptance-oss` "a retry that names a shot the request was not submitted with is refused and binds nothing" (mutation `r5-replay-shot-compared`) and, added 2026-12-30, "simultaneous requests under one idempotency key with different shots make one request bound to the winner's shot only" (six racing requests, three different payloads; run 5 times, 0 failures). **Observed:** a loser of the race gets 409 `STATE_CONFLICT`, a later arrival 409 `IDEMPOTENCY_CONFLICT`; both change nothing |
| Temporary upload cleanup across the signed-URL window | **V** locally; **HVR** against live storage | `review-round5` "[P2] an object removed before the PUT address expired is removed again, and cleanup is final only after expiry"; live R2 CM-011 H4 |
| Proxy DNS fail-closed | **V** locally; **HVR** real resolvers | `review-round5` "[P2] names are resolved by asking name servers…", `egress-proxy` suite (12 tests); CM-011 H3 |

## 4. R6 CM-010-D: invariant matrix

`CM-010-SECURITY-INVARIANT-MATRIX.md` (architecture list) and the new `CM-010-ENDPOINT-INVARIANT-GRID.md` (per route family, plus runtime proof for all 162 declared routes). **IVP.** The grid lists 5 findings; G-1 (a list route answered 200 `[]`) is **closed (V)**; G-4 (per-role grid) is **closed for the 31 routes with a literal role list (V)**, with limits stated in the grid; G-2 is documented behavior; G-3 deferred.

## 5. R6 CM-010-E to H

| Item | Disposition | Evidence |
|---|---|---|
| Adversarial synthetic film | **V locally** | `cm-test-005` (35 tests, PG16 and PG18): 12 shots, two characters, revisions, authorization, render, rights revocation, DNA and Film Memory change, approval races. Synthetic only |
| PG16 and PG18 compatibility | **V with stated limits** | `CM-010-POSTGRES-COMPATIBILITY.md`; full suite on PG16 (1132 pass, 6 skip); on PG18.7 community server build with official PGDG 18.7 client tools: 4 backup suites 28/28, concurrency 30/30, cm-test-005 35/35. **Not** a Railway PG18; community build |
| Backup and restore | **V locally** | backup suites; populated rehearsal on PG18 (dump, restore into empty scratch database, 21 reconciliation queries identical). **Not shown:** API or worker against the restored copy; real pre-0060 decisions. Hosted: H7, H8 |
| Rights enforcement (CM-DEC-RIGHTS-001) | **V locally**; signed URL window **HVR**; disputed state **DEF** | `media-rights`, `rights-*` suites, `cm-test-005` rights tests. A link issued before revocation stays valid up to 300 s |
| DNA invalidation | **V (conservative)** | `cm-test-005` C2; C1 records the OBSERVED behavior that unlinked DNA changes do not stale the film. Automatic association **DEF** (CM-DEC-DNA-001) |
| Film Memory invalidation | **V (whole-snapshot)** | `cm-test-005` C3, migration 0060. Granular tracking **DEF** (CM-DEC-FM-001) |
| Approval and authorization uniqueness | **V** | `cm-test-005` A5, A5b to A5h and the 0061 matrix; both PG versions |
| Lost commit acknowledgment | **V** | `cm-test-005` A5f, A5h; `concurrency` lost-answer tests for submit, claim, heartbeat, renewal, artifact, settlement, reconciliation. A lost answer is *simulated* after a real commit; it is not a real network loss |
| All original fault-injection scenarios | **V** except the 30-run loop (**IVP**) | §1 |
| Model integration package (G) | **IVP** | `CM-010-OPEN-WEIGHT-INTEGRATION-PACKAGE.md`; nine checkpoints stay `discovered` |
| Consolidated evidence (H) | **IVP** | §9 below; final manifest produced only on the frozen candidate |

## 6. Mutation controls

Original CM-009 list: last run before this stretch, **not re-run on the current head**: **IVP**. The 14 new `c10-*` controls: ran, **14/14 guarded**, source restored (commit `a4884b8`). Route-grid control `c10-route-grid-project-role-check`: ran, guarded (G-5 closed). **The full list on the exact frozen head is required and not done.**

## 7. Other recorded items

| Item | Disposition |
|---|---|
| Live Cloudflare R2 (`r2-live.test.ts`, 6 tests skipped: no credentials) | **HVR / EXT**: CM-011 H4 to H6 |
| Independent review (Codex usage limit; no human reviewer) | **EXT**; own review is not approval |
| Hosted Railway PostgreSQL 18, two replicas | **HVR** (H7, H10) |
| Real Auth0 sign-in | **HVR** (H9) |
| Commercial release of rights | **NI / DEF** (not built) |
| Secret scanning, branch protection on `main` | recorded governance gap, unchanged (no repository settings touched) |
| Skipped tests | 6 locally, all `r2-live` (no R2 credentials). The six capability-gated files (worker-recovery, isolation-report-process, egress-proxy-kernel, host-firewall, egress-proxy, restart-recovery) skip when root, a network namespace or PostgreSQL binaries are missing; run on PG18 with the PGDG 18.7 tools as root they ran **37 tests, 0 skipped** (measured 2026-12-29). The earlier 10-skipped PG18 figure came from a run before those tools were installed and was not itemized at the time; the final full run states the count |
| Spend | none |

**Update 2026-12-30:** the frozen-candidate runs (full suites on PG16 and PG18, browser, 30-iteration loop, full mutation suite) are in `CM-010-FINAL-EVIDENCE-AND-REVIEW-PACKAGE.md`; items 1 to 3 below are now done on `cbf267e`; items 4 and 5 remain.

## 8. Why "ENGINEERING COMPLETE" is not declared

1. The ≥30 consecutive resilience iterations have not been run on a frozen candidate (15 clean, partial).
2. The full mutation suite has not been run on the exact head.
3. The frozen-candidate full unit, integration and browser suites and exact-head push **and** pull-request CI have not been run as one set on one SHA after the last change.
4. Open items: shot-binding test (§3), G-1, G-4.
5. Lock-ordering document not independently read.

None of these needs authorization. They are the remaining engineering work.

## 9. Evidence by commit (so evidence from different revisions is never merged into one "exact-head" claim)

| Commit | What ran | CI (read directly, both events) |
|---|---|---|
| `be0212f` | stale-worker matrix, cuts, storage failure, 0061 matrix | green: push 52600085226, PR 52600096677 |
| `186f99a` | PG16/18 compatibility document | green: push 52602338964, PR 52602351313 |
| `a4884b8` | 14 mutation controls, DNA/FM designs | green: push 52603859362, PR 52603871275 |
| `f39b429` | render cut test, orderings, PG18 DR | green: push 52639706344, PR 52639713707 |
| `c24401a`, `5d3e979`, `06d5c68` | route-auth-grid (4 tests, pass on PG16 only), grid, model package, CM-011 plan | not yet run |

## 10. Transaction boundaries, lock ordering, isolation, deadlocks

**Read against the code on 2026-12-30** (an earlier version of this section was written from memory and had the order wrong: it put the company budget lock in the claim path; it is not there). Sources: `gateway.ts`, `worker-jobs.ts`, migrations 0038, 0039, 0041, 0044, 0050, 0059, 0061.

- **Isolation:** every transaction runs at READ COMMITTED. Correctness never relies on snapshot reads; it relies on row locks, advisory locks and triggers that re-read under the lock.
- **Accepting a request (INSERT into `inference_requests`, trigger `inference_accept_gate`):** the checkpoint row is read `FOR SHARE` (`assert_checkpoint_usable`, 0038), then the company budget advisory lock `cinemind:inference_budget:<company>` is taken, then committed spend is summed and compared with the ceiling. Order: **checkpoint (share), then budget lock.** The budget lock is taken nowhere else.
- **Claiming (door `claim` → `claimNext`):** the worker's heartbeat row is locked `FOR UPDATE` first (`worker-jobs.ts`), then the credential grant is read `FOR SHARE`, then the request is moved to `running` (its row lock), which fires the checkpoint `FOR SHARE` trigger, then `reserve_gpu` takes the fleet advisory lock `cinemind:fleet`, then the grant is checked again. Order: **worker row, grant (share), request row, checkpoint (share), fleet lock.**
- **Settling, renewing, heartbeat (door):** worker row `FOR UPDATE`, then request row `FOR UPDATE`. Same relative order as the claim (worker before request).
- **Recovery (`recoverLost`):** selects lost requests `FOR UPDATE SKIP LOCKED` and never waits on a request row someone holds (test: "settlement holding the row while recovery runs"). It reads heartbeat rows without locking them.
- **Film approval and render authorization:** advisory lock `prod:<project>` first, then the decision rows; triggers 0059 and 0061 take the same lock again, so the order is one lock.
- **Registry changes:** advisory lock `cinemind:model_events`, then the checkpoint row is updated (exclusive), which waits for any claim or accept holding the share lock; nothing in the registry path takes a request row, so it cannot close a cycle with a claim.
- **Why no deadlock is expected:** there is one fixed direction (worker → request → checkpoint → fleet; accept is checkpoint → budget; production is one lock), recovery never waits on a row, and release of a GPU (`release_gpu`) does not take the fleet lock. **What I did not establish:** I did not read every line of `quarantine.ts` and the quarantine-release procedures for their row order, and I did not provoke a real deadlock; the claim "no deadlock" is reasoning plus the absence of any deadlock in 30 consecutive stress iterations and the concurrency tests. If PostgreSQL ever reports a deadlock (40P01) or serialization failure, the request fails with a retryable server error and callers retry under their idempotency key (tested through the cut and lost-answer tests, not by provoking it).
- **Where a boundary leaves the database:** storage writes and the film build run outside any transaction; the database records the outcome last and idempotently (content-addressed names).
