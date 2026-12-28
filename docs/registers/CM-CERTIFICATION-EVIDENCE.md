# CM-CERTIFICATION-EVIDENCE: what each of the 22 acceptance tests has behind it

**Correction.** Earlier versions of this document and of the CM-OSS-002 register listed T04 to T17 under labels that were not the
mandate's own (for example "T11 cancellation" and "T17 worker loss"), and said T18 to T21 had "no test that names them". Both were
wrong. The mandate defines all 22 tests; the definitions are recorded below as the mandate gave them, and the suite
`apps/api/test/acceptance-oss.test.ts` now has one test per definition, named `CM-OSS-Tnn`. Tests that previously carried a wrong id were renamed.
The old labels should be ignored wherever they survive in history.

Levels: **rule** = domain function; **db** = database; **gateway** = gateway on a real Postgres; **http** = through the API with sessions;
**e2e-sim** = the whole synthetic workflow. Nothing here is independently verified or production-qualified. Every model run is the
synthetic provider; no real model has run and nothing was spent.

| Test (mandate's definition) | Level reached | Where | Not covered |
|---|---|---|---|
| T01 Unapproved model selection refused | http, gateway, rule | `acceptance-oss` T01, `model-selection`, `inference-router` | — |
| T02 License-restricted model remains disabled | db, gateway | `acceptance-oss` T02, `model-registry` | Real licence text for the nine real checkpoints is unverified; all nine stay `discovered` |
| T03 Unauthorized live inference refused | http (403), gateway, db | `acceptance-oss` T03, `inference-http` | No real provider exists to attempt it |
| T04 Duplicate rendering requests deduplicated | http, gateway | `acceptance-oss` T04, `inference-gateway` ("Idempotency") | — |
| T05 Unknown GPU costs block provisioning | db | `acceptance-oss` T05 (NULL, zero, negative price refused; the application role cannot provision) — **new in migration 0044** | Applies to the simulated fleet only; no real provider adapter exists |
| T06 Budget overruns refused | http, gateway | `acceptance-oss` T06, `inference-gateway` | — |
| T07 Lost worker lease does not release financial exposure | gateway | `acceptance-oss` T07 (requeue keeps the estimate counted; five lost claims end `failed/WORKER_LOST` with `exposure_open`) — **new in 0044** | — |
| T08 Expired worker credentials rejected | http | `acceptance-oss` T08 (a service credential works, then 401 on the inference routes once expired); `auth.test` | — |
| T09 Cross-project Character DNA access refused | http | `acceptance-oss` T09 (assigned-only member gets 404 on another project's character, read and write; other company 404); `dna-2` (reference leakage 422) | — |
| T10 Contradictory Film Memory detected | http | `film-memory.test` "CM-OSS-T10", `film-memory-2`, `cm-test-002` step 3 | — |
| T11 Unauthorized workflow nodes rejected | rule, gateway | `acceptance-oss` T11, `comfy-workflow.test`, `inference-router` (published contracts) | No ComfyUI process exists to run a workflow |
| T12 Changed assets invalidate dependent approvals | http | `propagation.test` "CM-OSS-T12", `cm-test-002` step 4/10 | — |
| T13 Unapproved provider fallback refused | http, gateway | `acceptance-oss` T13 (no model for the kind → 409, nothing queued; a suspended model cannot be named directly) | Provider-level fallback has no code |
| T14 Cancellation preserves uncertain cost exposure | http, gateway | `acceptance-oss` T14 (cancel while running keeps `exposure_open`; budget still counts it; the application cannot clear it) — **new in 0044** | — |
| T15 Conflicting billing reconciliation rejected | gateway, db | `acceptance-oss` T15 (first report stands; same report is harmless; a different one is `BILLING_CONFLICT`; above the estimate, negative, or nothing open is refused; another company cannot reconcile) — **new in 0044** | Reports are supplied by the caller; there is no provider billing feed |
| T16 External customer-data transmission refused | http, rule | `acceptance-oss` T16 (payloads naming a URL, address, callback or host → 422; provider and worker source contain no network calls) | A source-text check is not a network sandbox; no egress firewall was tested |
| T17 Synthetic film completes the simulated lifecycle | e2e-sim | `synthetic-film` (CM-TEST-001) and `cm-test-002` (CM-TEST-002, studio workflow) | — |
| T18 Existing application regression tests pass | full runs | Vitest at the CM-005 first increment (see git log): **822 passed, 6 skipped, 0 failed**, typecheck 0 errors; Playwright full suite: **118 passed, 1 skipped, 0 failed** | The skipped test is the design-review screenshots test, skipped unless `STUDIO_SHOTS` is set (it passes when set); the 6 skipped Vitest tests are `r2-live.test.ts`, which needs live Cloudflare R2 credentials this session does not have and must not use. The restart tests ran and passed |
| T19 Database recovery and migration tests pass | db | `restart-recovery.test` run with `PG_BIN` set and `CINEMIND_REQUIRE_PG_RECOVERY=1`: **2 passed** (hard kill and restart); `migrate-upgrade.test` in the full run | Local Postgres only; no Railway database restore was exercised |
| T20 Emergency suspension prevents further simulated dispatch | gateway, http | `acceptance-oss` T20, `inference-gateway` ("CM-OSS-T20") | — |
| T21 Simulated rendering cannot be represented as live output | http, db | `acceptance-oss` T21 (status and artifact marked synthetic; the film file carries `SYNTHETIC SIMULATION` metadata; the database refuses `mode='live'` and a non-synthetic provider) — **new in 0044** | Metadata can be stripped by a later tool; the label is not a watermark |
| T22 Production inference remains disabled | db, gateway | `acceptance-oss` T22 | No production environment exists to test against |

All 22 have a named test at the level shown. That is **tested in a simulated environment**. It is not independent verification, and it is
not production qualification.

## CM-005 independent review findings (CM-R16 to CM-R23): state
| Id | State | Evidence |
|---|---|---|
| CM-R16 script review placeholder | **Fixed**: the `AND false` query is gone; an AI-drafted or pasted revision counts as reviewed only after a recorded review of that revision | `cm-test-002` step 14 (typed: not needed; AI draft: not done; after review: done) |
| CM-R17 approval expiry | **Fixed** for shot and character approvals in the board and in the new decisions; lapsed approval stops counting | `cm-test-002` step 13 (shot approval lapses; film approval lapses) |
| CM-R18 payload IDs as provenance | **Open.** The board still reads `payload->>'shot_id'`, which the caller supplies | — |
| CM-R19 checksum-only import detection | **Open.** No server-side import record yet | — |
| CM-R20 authorization = saved timeline | **Fixed**: `render_authorizations` are real decisions (migration 0046) naming the exact edit hash, refused while any current shot lacks a valid approval, owner/director only, revocable | `cm-test-002` step 13 |
| CM-R21 final review without the film | **Fixed**: `film_approvals` name the exact render checksum, need a valid authorization and all current shots approved; revoke and expiry take final review back; editing a shot reopens it | `cm-test-002` step 13 |
| CM-R22 egress isolation | **Open.** Only pattern checks and source inspection; no network-level test | — |
| CM-R23 tests that check another test exists | **Fixed** for T10, T12, T17, T18, T19: each is now an executable check. T18 and T19 are still properly evidenced by the full runs, and their in-suite checks are narrow | `acceptance-oss` |

Not enforced yet: the render route does not itself require an authorization (the board reports the authorization, the route does not block on it).

## Real process termination (CM-004 item 5)
`worker-process.test.ts` starts the worker as its own operating-system process, kills it with SIGKILL while a job runs, shows the process gone and
the lease lapsing, recovers the job, lets a second process finish it, and finds one `succeeded` receipt and no GPU still held. The GPU itself is simulated.

## Defects raised in CM-004 and their state
| Id | State | Evidence |
|---|---|---|
| CM-R10 inputs persisted, rights rechecked | Fixed and tested, simulated | `0040`, revoked before dispatch; revoked while running |
| CM-R11 HTTP permissions | Fixed for inference; tested | `inference-http.test.ts` (9) |
| CM-R12 critique role | Fixed and tested | `inference-router.test.ts` |
| CM-R13 fleet inventory and reservations | Fixed for the simulated fleet | `0041`, `gpu-fleet.test.ts` (7). No live fleet adapter |
| CM-R14 real artifacts and playable film | Done for synthetic video/image/text | `0042`, `synthetic-film.test.ts` |
| CM-R15 coverage reconciled | This document, rewritten | All 22 definitions recovered; see the correction above |

## Built in this increment
- **0044**: open cost exposure on cancelled-while-running and lost work, billing reconciliation, GPU price guard, egress guard, SYNTHETIC file metadata.
- **0043 and `comfy-workflow.ts`**: versioned ComfyUI workflow contracts with pinned custom nodes and dependency validation. No ComfyUI was run.
- **0045 and `film-memory-2.test.ts`**: Film Memory 2.0 (relationships, costume, camera direction, previous shot; one structured read that keeps
  authoritative facts apart from AI suggestions, unverified claims, rejected and superseded facts, with contradictions listed).
- **`dna-schema.ts`, `dna-checks.ts`**: Character DNA 2.0 (schema v2; model conditioning excluded from the identity digest so identity survives a change of model family;
  a continuity scoring contract; refusal of a reference already used by a character in another project).
- **`orchestrator.ts`, `GET /v1/projects/:id/production`**: the 19 stages with owner, inputs, output, transitions and criteria; each stage's state is **read from the project's
  real data**, not reported by a caller. The pipeline does **not yet block** actions: existing policy checks (approvals, rights, timeline and render eligibility) still do the blocking.
  Stage 19 (export authorization) is not built and never reports done.
- **`cm-test-002.test.ts`**: CM-TEST-002, 12 steps through the studio's HTTP routes: two characters with DNA 2.0 and approvals, a screenplay and scenes with story times, twelve shots,
  Film Memory with a contradiction that blocks a scene snapshot, versioned shot revisions (an old version cannot be approved), twelve simulated renders with a worker that dies,
  outputs imported through the real upload and verification path, an edited second timeline revision, a render of that timeline decoded as video, approvals by role, and the production board.

## What is still not done, or not proven
- Final approval of the film: approvals attach to shot and character versions; there is no export route, so "export authorization" is unbuilt.
- The bridge from a render result to a media asset is performed by the client in the test (download, upload, verify). There is no server-side import route.
- Timeline clips are 12 frames each of one-second test patterns; the timeline editor's interactive UI is covered by the existing Playwright suite, not by CM-TEST-002.
- CM-TEST-002 does not yet exercise: database interruption mid-workflow, rights revocation mid-film, or a stale-approval render block. Their units are covered elsewhere (restart-recovery, `inference-gateway` rights tests, `propagation`).
- Licence and revision evidence for the nine real checkpoints is not collected (the network allow-list blocks the model hosts). All nine remain `discovered`.
- 5 of 34 PR #4 threads are "fixed in code, inspected" or tracked as defects rather than covered by an automated test; thread 5027885269 (encoder `-threads 1`) has none. No thread has been replied to or resolved on GitHub.
- No independent review of this branch has taken place.

**Readiness: NOT READY FOR SUPERVISED GPU BENCHMARKING.** M2 and M3 remain NOT CERTIFIED.
