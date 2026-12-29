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
