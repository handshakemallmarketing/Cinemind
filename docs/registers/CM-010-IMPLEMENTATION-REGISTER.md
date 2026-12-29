# CM-010 implementation register

Status line: **NOT READY FOR AUTHORIZED HOSTED CPU CERTIFICATION.** Engineering is in progress, independent review is pending, nothing hosted has been tested. M2 and M3 remain NOT CERTIFIED. No spending, provisioning, merging, deployment or GPU use has happened.

## Baseline (Phase A, CM-R53), checked 2026-12-29

| Item | Fact | Source |
|---|---|---|
| Default branch | `main` at `1c5ee6c9dcb2d925dc951f853ff8d3085df9b28d` | GitHub API |
| PR #4 | open, not merged, `claude/m2b-design` into `main`, head `45f320570e142a50ec856ab97834d8065522160f` | GitHub API |
| PR #8 | open, draft, not merged, `claude/cm-oss-002` into `claude/m2b-design`, head `109b0bb2bda9cec885e2ab3b7205c238f6a54b64` | GitHub API |
| Branch protection on `main` | **none** (the API answers "Branch not protected"). Nothing was changed. This is a release-governance gap for the owner to decide on | GitHub API |
| Threads | PR #4: 34 review comments; PR #8: 29 review comments | GitHub API counts |
| CI at `109b0bb` | push run 52533962478 success; pull-request run 52533973466 success | GitHub Actions |
| Baseline named in the mandate | `b5ef729`; the current head is `109b0bb` (round 4, see below) | git |

Railway staging and certification environments were not inspected in this pass; the last known state (staging tracks `claude/m2b-design`; the earlier certification project was cleaned up) is from earlier work and is **not re-verified**.

## Workstreams

| ID | Requirement | State | Evidence |
|---|---|---|---|
| CM-R54 | Quarantine across all incarnations | PARTIAL. Dispatch and every worker call refuse when any incarnation of the worker is quarantined; tested for one registered sibling. Not done: concurrent claim-versus-quarantine barrier test, newly registering incarnation test, active reservation handling | `review-round4.test.ts`, controls `r4-dispatch-*`, `r4-identity-*` |
| CM-R55 | Atomic eligibility and resource reservation | NOT DONE as specified. Earlier rounds made dispatch re-check the credential in the dispatch transaction; the full lock-ordering strategy and tests (claim waiting behind a resource lock) are not written | round 3 `review-round3.test.ts` covers part |
| CM-R56 | Credential rotation | PARTIAL. An explicit rollover call exists and the worker uses it; idle rotation, revoked original, backwards and cross-worker substitution tested. Not done: rotation during an active claim, expired replacement, interrupted rotation, restart mid-rotation, operator instructions | `review-round4.test.ts`, `remote-worker-process.test.ts` |
| CM-R57 | Routing intent integrity | PARTIAL. Role and quality stored (migration 0058) and compared on replay. Not done: full canonical request including inputs, rights references and policy version; concurrent replay test | `inference-router.test.ts` |
| CM-R58 | Story-time continuity | PARTIAL. The production stage now uses the same story-time resolution as the continuity API. Not done: the full list of fact kinds, dependent approval invalidation, Character DNA and board consistency | `film-memory.test.ts` |
| CM-R59 | Deadlines end to end | PARTIAL. Renewal and settlement enforce the deadline. Not done: queue admission, upload authorization, artifact verification, import | `review-round4.test.ts` |
| CM-R60 | Credential expiry after lock | PARTIAL. Round 3 re-checks expiry after locking inside verification and dispatch. The deterministic test that holds the fleet lock until expiry is not written | `review-round3.test.ts` |
| CM-R61 to CM-R63 | Invariant matrix, concurrency suite, privileged operations | NOT STARTED beyond `CM-010-SECURITY-INVARIANT-MATRIX.md` (skeleton) | |
| CM-R64 to CM-R68 | Network, media, storage, Access, executable hardening | NOT STARTED in this pass. Hosted and IPv6 checks need real infrastructure | |
| CM-R69, CM-R70 | PostgreSQL 16 and 18 compatibility; backup vault | NOT TESTED in this pass (earlier local evidence is PostgreSQL 16 only) | |
| CM-R71 | Emergency stop and financial governance | Earlier rounds cover parts; not re-verified as a whole | |
| CM-R72, CM-R73 | 19 stages review; CM-TEST-005 adversarial film | NOT STARTED | |
| CM-R74 | Nine-model evidence package | NOT STARTED in this pass; all nine remain `discovered` and unusable | |
| CM-R75 | Test and mutation reconciliation | PARTIAL. See below | |
| CM-R76, CM-R77 | Thread reconciliation, renewed review | PARTIAL. Review requested on the current head; dispositions PENDING | `CM-010-REVIEW-DISPOSITION.md` |
| Phase J | CM-011 plan and authorization request | NOT STARTED. Nothing can be authorized or provisioned | |

## Evidence at `109b0bb` (local, then CI)

- Typecheck clean. Full suite 1059 passed, 6 skipped (the six live R2 tests need real storage and were not run). Playwright 118 passed, 1 skipped.
- Mutation manifest: **79 controls** (the mandate says 69; the manifest grew by 10 in round 4). Complete run: 77 GUARDED; two controls whose target text changed were re-pointed and re-run alone, GUARDED. The per-control record the mandate asks for (expected and actual failing test, restoration check) is only partly produced by the script today: it records the failing test names and restores sources in a `finally`, but does not yet record exit status or a restoration hash.
- CI: both runs success on the exact head.
- Skipped: 6 live R2 tests (need hosted R2), 1 Playwright test (existing skip, reason not re-examined).

## Update after Codex round 5 on `109b0bb`

Codex returned five more findings (2 P1, 3 P2), all fixed with reproducing tests (see `CM-009A-REVIEW-FINDINGS.md`, round 5). Mutation manifest: 84 controls, all GUARDED in one complete run. Full suite 1064 passed, 6 skipped; Playwright 118 passed, 1 skipped (run before the last two test edits; the edits touched unit tests only). The sustained pattern (five rounds, each finding new defects) is itself evidence that the status stays RED and that the CM-R61 invariant matrix is needed before more patching. Open from the reviewers: a claim-blocked-in-resource-lock concurrency test (CM-R55).

## Corrections and blockers recorded 2026-12-29 16:05 UTC

- **Missed CI failure.** Both CI runs **failed** on `e4b232d` (a documentation-only commit; runs 52538361128 and 52538374626). The failing test was "a real worker and a real database outage > keeps running through a hard database kill..." (timed out waiting for the worker to notice; ECONNRESET). I did not check CI on that commit and said nothing about it until now. The same test passed on `109b0bb` and `405398c`, so it is **intermittent**. It has not been investigated or fixed; it is an open defect in either the test or the worker's outage handling. Do not read the later green runs as proof it is gone.
- **Codex has reached its usage limit.** The review of `405398c` failed with "You have reached your Codex usage limits for code reviews". No review or security review exists for `405398c`. Continuing requires the owner to add Codex credits or upgrade (an expenditure I have not made and cannot authorize) or to supply another reviewer. Recorded as a genuine external blocker.

## CM-010-A / CM-010-B progress, 2026-12-29 (local; not yet CI-verified at the commit that contains it)

**CM-010-A root cause (reproduced deterministically, not by timing).** `createPool` listened for errors only on connections idle in the pool. A connection that is checked out (inside a transaction, between two statements) and is then cut by the server has no listener, and node ends the process on the unhandled `error` event. `apps/api/test/db-outage-resilience.test.ts` terminates exactly that backend from another connection and watches a child process: before the fix the process died with "terminating connection due to administrator command"; after the fix it stays alive, the dead connection's next statement is refused, and the pool hands out a fresh connection. The intermittent CI failure ("timed out waiting for the worker to notice", ECONNRESET) is consistent with that cause, but I have **not** shown it is the same event as the CI failure: the CI log was not reproduced locally. It is a likely cause, not a proven one. The fix also removes an obvious way for a real outage to kill a worker, whatever the CI cause was.

**Resilience stress run.** 30 consecutive iterations of `worker-recovery.test.ts` plus `db-outage-resilience.test.ts` under two busy-loop CPU hogs: 30 of 30 passed (4 tests each), 0 failures. This is supporting evidence only; the unfixed code also passed 3 of 3 plain runs and 30 of 30 is not a proof of absence. Of the nine fault-injection scenarios in the directive, only "termination of a checked-out connection" is covered so far. **Not yet covered:** termination during render, heartbeat renewal, artifact upload, settlement, cost reservation; worker restart with an unresolved lease; concurrent recovery by several workers; stale delivery after recovery.

**CM-010-B (`apps/api/test/concurrency.test.ts`, barriers read from `pg_stat_activity`, no sleeps for ordering).** Three tests: quarantine landing while a claim waits on the fleet lock (the claim finishes first, the quarantine lands after, the next claim is refused); credential revocation in the same position; credential **expiry** during the wait. The expiry test found a real defect (RED first): the credential was checked before the fleet-lock wait only, so a credential that expired during the wait still received the job. `claimNext` now rechecks the credential after `reserve_gpu` returns, and throwing rolls the whole dispatch back. Full local suite at this point: 1068 passed, 6 skipped (live R2), typecheck clean. **Not yet covered** from the directive's list: claim vs cancellation, approval revocation, model-license revocation, budget exhaustion; heartbeat vs quarantine; settlement vs lease reassignment; artifact registration vs rights revocation; film approval vs dependency mutation. Lock ordering and transaction boundaries are not yet written up.

**Invariant matrix.** `CM-010-SECURITY-INVARIANT-MATRIX.md` now has 18 rows with the directive's fields. Nothing in it is certified.

## CM-TEST-005 and R7 evidence, 2026-12-29 (local; CI pending at the commit that holds it)

**Ambiguous commit outcomes (CM-010-R7).** `concurrency.test.ts` drives a pool that commits for real and then throws on the reply. Submit, claim and settle were each retried: one request row and one accepted receipt; one owner, one `started` receipt, one capacity reservation; one `failed` receipt with the retry refused as already done. These passed on first run, so they are positive evidence and found no defect. Lost acknowledgments for heartbeat renewal, artifact registration and cost reconciliation are **not yet tested**.

**Claim against cancellation and company stop (both orderings).** Cancel behind a waiting claim: the claim finishes first, the job ends cancelled once, open cost is kept, capacity released. Cancel first: nothing is dispatched. Company stop behind a waiting claim: the claim finishes first, the stop marks that job to stop, the next claim is refused. All pass. Not yet covered: claim vs approval revocation, model-license revocation, budget exhaustion.

**CM-TEST-005 (`apps/api/test/cm-test-005.test.ts`)** reuses the CM-TEST-003 production path (Character DNA, Film Memory, 3 scenes, 12 shots, simulated renders, a worker that dies, imports, timeline, authorization) and adds: duplicate render request (one row), a contradicting Film Memory fact (blocks the scene), modified decision manifest (refused by the database for the owner role), budget exhaustion (refused, nothing recorded), cross-company access (404). CM-TEST-003/001/004 already cover: expired and revoked approvals and rights, revoked model during a run, corrupt artifact, stale worker, failed storage, database connection cut, stale film after a shot change.

**Defect found by A5 (fixed).** Two simultaneous identical film approvals both returned 201, leaving two live approvals of one film; revoking one would leave the film approved. The route now returns the live approval (200, `replayed`) instead of creating a second. RED (201/201, two active) before, GREEN after; CM-TEST-003 and 005 pass (36 tests).

**Adversarial conditions NOT yet covered by any test:** changed Character DNA after approval (what happens to dependent approvals is unverified), changed Film Memory after final approval, a stale worker delivering after database recovery, a full-film database outage mid-render (only the connection cut at the end of CM-TEST-003 exists), failed storage during upload. Recorded as gaps, not as passing.

## Owner review comment on PR #4 (render.ts, reuse branch), 2026-12-29

The repository owner's account left a review on PR #4: an existing successful render could be reused, and served, after the rights for one of its source clips were revoked or expired. **Verified against the code and valid**: the reuse branch returned before any rights check, and `GET .../renders/:rid/url` and `.../film` never looked at rights either. One detail of the comment was inaccurate: `evaluate(private_render)` checks only the caller's role, not rights, so re-running it would not have fixed this. The established rights check is `sourcesCleared` (the one exports and film approvals use; a simulation import with no rights records stays exempt).

Fix on `claude/cm-oss-002` (PR #8): a new render, a reused render and both serving routes now refuse with 409 `RIGHTS_NOT_CLEARED` when a clip's rights WERE recorded and are no longer in force. This is deliberately narrower than the export rule: a private preview of media that never had rights recorded is still allowed, as the studio always has allowed it (the render and 60-second-fixture suites depend on that). Test: `cm-test-005.test.ts` "rights revoked after a film exists" RED (cached film streamed with 200 after revocation) then GREEN. The fix reaches PR #4's branch only when PR #8 is merged into it, which I have not done and will not do. I did not reply to or resolve the review thread. Thread disposition: **FIXED ON PR #8, awaiting the reviewer**. Not covered: the render list and metadata endpoints still return rows for a film whose rights lapsed (they hand out no film bytes).

**My mistake on this change, kept on the record.** I committed and pushed `d1b5ae7` without gating the push on the test result. That commit used the export rule (`sourcesCleared`), which also blocks media that never had rights recorded, and the full suite had 20 failures (render, 60-second fixture, CM-TEST-003 steps 16-18). Its CI runs, if they failed, are preserved and are not rerun. The follow-up commit narrows the rule as described and reorders CM-TEST-003 step 16 so the rights are renewed before the film is rebuilt (the old order only worked because rights were not checked); full suite 1091 passed, 6 skipped.

## Film approval integrity and revocation-after-URL evidence (local, before the commit that holds it)

**CI of record.** `d1b5ae7` (pushed while 20 tests failed): both runs FAILED, preserved, not rerun. Cause: the first version of the rights check used the export rule, which also blocks media that never had rights recorded, and CM-TEST-003 step 16 rebuilt a film before renewing revoked rights. Remediation: `cba610d` (narrower rule, step 16 reordered). `cba610d` CI was still running when last checked and is not claimed.

**Is the "one live film approval" invariant enforced independently of the route?** Before this change: **no**. The route took the project's lock (a database advisory lock, so it did hold across application instances) and returned the live approval; the database trigger checked the chain but not uniqueness, unlike private exports which have a unique index. A direct insert created a second live approval (RED: confirmed by running the test file without the migration). A plain unique index cannot express "live" (revocation and expiry live outside the row), so migration `0059_one_live_film_approval.sql` adds a trigger that takes the same project lock and refuses a second live approval with `DECISION_DUPLICATE`, reusing the existing `production_valid_decision`. Revoked and expired approvals are not live, so re-approval works and history is untouched.

Tests (cm-test-005): A5 two simultaneous requests: one 201, one 200, same id. A5b direct insert refused, revoke then re-approve works, revoked record kept. A5c two separate application instances with their own pools: one approval. A5d approval racing its own revocation, 5 rounds: never more than one live approval, and a 201 always leaves exactly one live. **Not yet covered from the instruction:** approval racing a dependency mutation (the trigger rebuilds the manifest at insert and every later validity check rebuilds it again, which should make a stale approval impossible, but no race test exists), and a lost commit acknowledgment during approval.

**Revocation after link issuance.** See `CM-010-RIGHTS-ENFORCEMENT-MATRIX.md`. Test asserts 409 after revocation for: new film link, streamed film, cached reuse, export download, new film approval. Observed, not changed: asset link and inference artifact link return 200 for a clip with revoked rights (policy question). Previously issued signed addresses stay valid up to 300 s; not testable with the local storage adapter.

## CM-DEC-RIGHTS-001 implemented and migration 0059 criteria, 2026-12-29 (local; CI pending at the commit that holds it)

Asset link and inference-artifact link now refuse (409 `RIGHTS_NOT_CLEARED`) once recorded rights lapsed, judged by one shared function that also follows derived files back to their sources; film approval and export use the same function. Full local suite 1106 passed, 6 skipped (before the two tests below), typecheck clean. Matrix updated (`CM-010-RIGHTS-ENFORCEMENT-MATRIX.md`).

Migration 0059 acceptance criteria: direct insert cannot duplicate (A5b, RED without the migration); concurrent application instances (A5c); trigger takes the project lock before it looks (read from the migration, and A5c/A5d exercise it); live/expired/revoked distinction comes from the existing `production_valid_decision` (revoked: A5b/A5d; expired: CM-TEST-003 step 13, route level, **no direct-insert test of an expired duplicate**); approval racing a shot change (A5e, 3 rounds: the film is never left approved); lost commit acknowledgment during approval (A5f: the retry finds the one approval); history intact (A5b); re-approval possible (A5b). A5e and A5f passed first time and found no defect. **Not yet done:** inclusion in PostgreSQL 16/18 and final mutation testing; a mutation control for the 0059 trigger and for `requireRights` in the asset and artifact routes.

## Character DNA and Film Memory invalidation after final approval, 2026-12-29 (local; CI pending at the commit that holds it)

**Character DNA (tested, no defect found).** C2 in cm-test-005: with Ines linked to shots 0 and 1, a new DNA version after the film was approved ended exactly those two shot approvals; the other ten kept theirs; the film approval stopped authorizing (checked by the database's own validity function, and an export of it was refused); the old DNA version, the old approvals and the film approval record all remain; the render of the unchanged clips is untouched; and re-approval is enforced step by step: re-approving the shots is not enough (the render authorization recorded those approvals too and had to be given again, answered 409 NOT_AUTHORIZED until then), after which a new film approval with a new id is accepted.
Design facts this relies on, observed: (1) adding a link from a character to a shot already ends that shot's approval ("dependency added"), so links must be made before approval; (2) **nothing links a character to its shots on its own** (C1: a DNA change for a character with no links reached nothing and the film stayed approved). Whether the studio should create those links automatically when a shot names a character is a product decision, not made here. Per-shot "affected shots identified" therefore holds for linked shots only.

**Film Memory (defect found and fixed).** C3 was RED: after a superseding fact was approved, the film approval stayed valid, because the decision manifest did not include Film Memory. Migration `0060_film_memory_in_manifest.sql` adds `production_film_memory(project)` (approved, not-replaced facts) and includes it in the manifests of film approvals and render authorizations. Result (GREEN): a merely proposed replacement changes nothing; approving it ends both the film approval and the render authorization; history and the old fact are kept; a person authorizes and approves again. Cost: decisions recorded before this migration no longer match the new manifest and would have to be given again (nothing is deleted); no staging or production data was touched. **Not done:** per-shot identification of which shots a changed fact affects (the manifest invalidates the whole film, which is conservative); mutation control for 0060; PostgreSQL 16/18 run including 0059 and 0060.

## CI result of record for 50054f8, and the defect behind it, 2026-12-29

`50054f8` (CM-DEC-RIGHTS-001): push run 52584481457 **success**; pull-request run 52584496109 **failure** on the same commit. The failed run is preserved and was not rerun. Failing test: CM-TEST-005 A5e (approval racing a change to a shot) answered **500** where the approval (or the shot edit) lost the race. Not reproduced in 40 local rounds, so the exact interleaving in CI is **inferred, not observed**. The mechanism found and reproduced deterministically (A5g, RED then GREEN): the database trigger correctly refuses a production decision whose evidence changed between the route's checks and its insert (`DECISION_CHAIN_BROKEN` and its siblings), but the server's error handler had no mapping for it, so a lost race looked like a server fault (500) instead of a 409. Fix in `apps/api/src/server.ts`: those three refusals map to 409 `STATE_CONFLICT` with a plain next step. Nothing was ever recorded in that case (the insert was rolled back), and A5g asserts that. A5e's own assertion is unchanged. Honest limit: if CI's 500 had a different cause, A5e may still fail intermittently; its failure message now names which of the two requests returned the 500.

## Lost-acknowledgment scenarios, second batch, 2026-12-29 (local; CI pending at the commit that holds it)

Method: a connection that really commits and then throws on the commit's reply, applied only to the transaction that ran the statement under test (`losesCommitAfter`), so the token check and lookups around it are untouched. Each test first asserts that the caller was NOT told (error or 5xx), then that the database has the change, then retries.

| Scenario | Result | Evidence |
|---|---|---|
| Heartbeat | Pulse recorded; retry is just another pulse; one worker row | concurrency.test.ts |
| Lease renewal | Same attempt, still running, lease extended again by the retry, one `started` receipt | concurrency.test.ts |
| Artifact registration (real HTTP route) | Retry answers `replayed: true` with the same sha256; one `artifact_accepted` receipt; the job then settles once | concurrency.test.ts |
| Money reconciliation | One billing report, settled figure 7 before and after the same report again; a different figure is refused `BILLING_CONFLICT`; nothing double-counted | concurrency.test.ts (an earlier draft asserted against a table that does not exist behind a fallback, which proved nothing; replaced with the real tables) |
| Final film approval | One live approval; retry returns it | cm-test-005 A5f (earlier commit) |
| Request submit / reservation | One row, one cost | concurrency.test.ts (earlier commit) |
| Claim, settle | Covered earlier | concurrency.test.ts |
| **Render authorization** | **DEFECT.** The retry recorded a second live authorization (2 where 1 was expected) because only the film approval route looked for an existing one. Fixed: the route returns the live authorization (HTTP 200, `replayed: true`); migration `0061_one_live_render_authorization.sql` extends the 0059 trigger to render authorizations, and a direct insert of a second one is refused (`DECISION_DUPLICATE`, RED without the migration). | cm-test-005 A5h |

Limit: a retry that asks for a different expiry while a live authorization exists gets the existing one back unchanged; revoke it first to change the expiry. Full local suite 1117 passed, 6 skipped. PostgreSQL 16/18 and mutation runs do not yet include 0059, 0060 and 0061.

## Stale workers, database cut mid-write, storage failure, and the 0061 matrix, 2026-12-29 (local; CI pending at the commit that holds it)

**Stale worker delivery (CM-010 matrix).** Three tests, all driving the real worker HTTP routes. (1) Another machine took over: after the lease expired and recovery requeued the job, the first worker's late renew, new upload, artifact registration with its pre-issued upload, success settlement and failure settlement were all refused (4xx, none 5xx); nothing it did was accepted; the second worker finished the job once (attempt 2, one `succeeded`, one `artifact_accepted`); the GPU reservation followed the new holder and was released once. (2) Restart under the same name with an unresolved lease: old incarnation refused everywhere and told `alive:false`; the new incarnation finishes it. (3) Four recoverers at once: exactly one requeue, one piece of termination evidence, one attempt on the next claim, and of two machines asking at once only one got the job. No defect found in this group. Note: an earlier draft's GPU check used `holds_gpu()`, which only answers inside a company's own session and so always said "no" from the test role; the "released" assertions had proved nothing until the check was rewritten to read the reservations directly.

**Database cut in the middle of a write (before commit; the opposite of a lost answer).** The server terminates the connection just as the statement under test runs. Cost reservation at acceptance, GPU reservation inside a claim, heartbeat, lease renewal, artifact acceptance and settlement: in every case nothing was left half done and the retry succeeded exactly once. **Defect found and fixed:** artifact registration removed the temporary upload before recording acceptance, so after a cut the retry could not find the bytes, failed the checksum, and closed the upload as rejected for good over a transient fault (RED: 422 ARTIFACT_CHECKSUM_MISMATCH). The temporary upload is now removed after the acceptance commits (and by the replay path); a leftover temp object for an accepted upload is bounded and best-effort removed on replay. Not yet covered: a rendering interrupted by a cut (the render builds files outside the database; the render routes' own transaction boundaries are covered by the CM-TEST-003 database-interruption step only).

**Failed storage and controlled recovery.** Object store unavailable during promotion: 5xx, upload stays open, nothing accepted or rejected, the same retry is accepted after recovery. Bytes never sent: refused 4xx and the upload closed as rejected, the job still running for its holder.

**Migration 0061 matrix (all pass).** Concurrent requests across two application instances: one 201 and three 200s, one live authorization. Replay never alters the existing authorization: a different requested expiry is ignored and the response now carries `expires_at`, so a client can see its requested expiry was not applied (API contract: **a second request for an edit that already has a live authorization returns the existing one with HTTP 200 and `replayed: true`; to change the expiry, revoke it and authorize again**). Revoked and expired authorizations are not live, new ones are accepted, old records stay. A shot change blocks authorization until the shots are approved again. Direct insert and lost acknowledgment were covered in the previous commit.

Full local suite 1132 passed, 6 skipped.

## Mutation controls for this milestone (run 2026-12-29 on the tree at 186f99a plus the new controls in `scripts/cm009-mutation-check.py`)

Each control is switched off in the source (or migration) and the guarding test file must fail. **14 of 14 GUARDED, 0 GAP, 0 bad baseline.** Not a certification; it shows these controls are noticed by at least one test, no more.

| Control (script name) | Failing test that guards it |
|---|---|
| asset link checks rights | media-rights: revoked and expired links refused |
| artifact link checks rights | media-rights: result's and imported file's link |
| derived media follows its source | media-rights: two-source and derived cases |
| unrecorded media is not blocked | media-rights: private development continues |
| film routes check rights | CM-TEST-005 adversarial film |
| one live film approval (database) | CM-TEST-005 |
| one live render authorization (database, 0061) | CM-TEST-005 |
| render authorization replay in the route | CM-TEST-005 |
| Film Memory in the manifest (0060) | CM-TEST-005 |
| lost approval race answers 409 | CM-TEST-005 |
| credential rechecked after the fleet lock | CM-010-B waiting claim |
| database outage does not end the process | CM-010-A cut connection |
| stale-worker lease fence | CM-010 stale worker delivery |
| upload kept until acceptance recorded | CM-010-A mid-write cut |

Honest limits: the mutation of the 0061/0060 migrations changes the migration text, so the test database is rebuilt from the mutated migration (which is what is wanted). The full pre-existing CM-009 mutation list was **not** re-run in this pass; it must be run once on the final frozen candidate.

## Design documents (not built, not prerequisites)

`CM-DEC-DNA-001-DESIGN.md` and `CM-DEC-FM-001-DESIGN.md` are written as implementation-ready designs with acceptance tests, migration impact and owner questions. Both proposed for CM-013. Evidence for the current behavior: tests C1, C2, C3 in `cm-test-005.test.ts`.
