# CM-CERTIFICATION-EVIDENCE: what each acceptance test actually has behind it (CM-R15)

Written to correct the earlier register, which overstated coverage. A claim is only listed at the level the evidence reaches.
Levels: **rule** = domain function test; **db** = database test; **gateway** = gateway/router integration test on a real Postgres;
**http** = through the HTTP API with sessions; **e2e-sim** = the whole synthetic workflow (`synthetic-film.test.ts`).
Nothing here is independently verified, and nothing is production-qualified. Every model run is the synthetic provider; no real model has run.

| Test | Highest level reached | Where | Not covered |
|---|---|---|---|
| T01 unapproved model refused | gateway, http (via routing) | `model-selection`, `model-registry`, `inference-gateway` | — |
| T02 license-restricted stays disabled | db, gateway | `model-registry`, `inference-gateway` | Real license text for the nine real checkpoints is unverified (all `discovered`) |
| T03 live inference refused | db, gateway, http | `inference-gateway`, `inference-http` (mode `live` → 403) | No real provider exists to attempt it |
| T04/T05/T06 routing by kind and family | gateway | `inference-router` | Routing uses benchmark-free preferences; no measured quality data |
| T07 territory/use restriction | gateway | `inference-gateway` | — |
| T08 suspension after acceptance | gateway | `inference-gateway` | — |
| T09 tenant isolation | gateway, http (cross-project, cross-company ids) | `inference-gateway`, `inference-http`, `gpu-fleet` | — |
| T10 budget exhaustion | gateway | `inference-gateway` | Budget is checked at submit only; no reservation ledger across a GPU hour |
| T11 cancellation | gateway, http (queued); running-job race at gateway | `inference-gateway`, `inference-http` | HTTP cancel of a *running* job is not tested |
| T12 checksum mismatch | gateway, e2e-sim (corrupt result) | `inference-gateway`, `synthetic-film` | — |
| T13 no unapproved fallback | gateway | `inference-router`, `inference-gateway` | Provider-level fallback has no code |
| T14 lifecycle and artifact | gateway (real stored, decoded file), http | `inference-gateway`, `inference-http` | — |
| T15 idempotency | gateway, http | `inference-gateway`, `inference-http` | — |
| T16 manifest changed | gateway | `inference-gateway` | — |
| T17 worker loss | gateway, e2e-sim | `inference-gateway`, `synthetic-film`, PR #5 fencing tests | Real worker-process death (the DB-restart suite is the only process-level proof) |
| T18–T21 | **No test names these ids.** | — | Not claimed. Their requirements must be re-read from the mandate and mapped before any claim |
| T22 production inference disabled | db, gateway | `model-registry`, `inference-gateway` | No production environment exists to test against |

## Defects raised in CM-004 and their state
| Id | State | Evidence |
|---|---|---|
| CM-R10 inputs persisted, rights rechecked | Fixed and tested, simulated | `0040`, two tests: revoked before dispatch; revoked while running (artifact discarded) |
| CM-R11 HTTP permissions | Fixed for inference; tested | `routes/inference.ts`, `inference-http.test.ts` (8). The break check (removing project scoping) failed 4 of them |
| CM-R12 critique role | Fixed and tested | `inference-router.test.ts` (draft, suggest, critique → DeepSeek; DeepSeek refused for drafting) |
| CM-R13 fleet inventory and reservations | Fixed for the simulated fleet; tested | `0041`, `gpu-fleet.test.ts` (7). **Not** a real provider: no live fleet adapter exists |
| CM-R14 real artifacts and playable film | Done for synthetic video/image/text; tested | `0042`, `synthetic-provider.ts`, `film.ts`, `synthetic-film.test.ts` |
| CM-R15 coverage reconciled | This document | T18–T21 are explicitly unclaimed |

## What the synthetic film is, and is not
It is 12 labelled test-pattern shots from one fixture checkpoint, joined by file concatenation and decoded as H.264. It shows the
orchestration, storage, fleet, recovery and delivery path. It is **not** evidence of: Character DNA continuity, Film Memory, the
timeline editor or renderer path, a real model's output, audio, or quality. Those stages were not part of the path tested.

## Still blocking readiness for supervised GPU benchmarking
Licence and revision evidence for all nine real checkpoints; ComfyUI workflow contracts; Character DNA 2.0; Film Memory 2.0; the
cinematic orchestrator; 23 of 34 PR #4 review threads without verified evidence at head; independent review; M2 and M3 stay NOT CERTIFIED.
