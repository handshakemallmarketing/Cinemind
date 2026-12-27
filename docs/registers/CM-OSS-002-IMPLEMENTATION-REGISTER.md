# CM-OSS-002 implementation register

Branch: `claude/cm-oss-002` (not the staging branch; no pull request, no deploy). Started from `codex/cm-oss-001-fixture` at `aeec9b7`, which sits two commits on top of PR #4's head `45f3205`, so there was nothing to reconcile: the history is linear.
Status: **M2 NOT CERTIFIED. M3 NOT CERTIFIED. Nothing live.** Authorized spend: $0. No GPU, model, inference, external call, merge or deploy.

Evidence words: Implemented, Tested, Simulated, Independently verified, Production-qualified, Blocked, Not authorized.

## Tasks
| ID | Task | Status | Evidence / blocker |
|---|---|---|---|
| OSS2-A1 | Verify baseline and reconcile the open-weight branch | Done | Branch is linear on PR #4's head; CI at `45f3205` green. |
| OSS2-A2 | Disposition of the open review findings and M2 gates | Blocked | Needs the owner's reviewer, protected-branch verification and hosted evidence; not started this increment. |
| OSS2-B1 | Database model registry with lifecycle | Implemented, Tested | `packages/db/test/model-registry.test.ts` (11 tests); two deliberate breaks fail it. |
| OSS2-B2 | License and checkpoint facts for all nine candidates | Blocked | Only search-summary leads exist; a person must read each license at the exact revision. See `CM-MODEL-LICENSE-REGISTER.md`. |
| OSS2-B3 | Model selection rules | Implemented, Tested | `packages/domain/test/model-selection.test.ts` (5 tests). |
| OSS2-C to OSS2-O | Inference gateway, router, ComfyUI contracts, fleet manager, cost governance, Character DNA 2.0, Film Memory 2.0, orchestrator, Railway contracts, interfaces, security review, synthetic film, benchmark readiness | Not started | Dependencies: registry (done); each phase needs its own design before code. |

## Acceptance tests
| Test | Status |
|---|---|
| CM-OSS-T01 unapproved model refused | Tested at the rule level (`model-selection.test.ts`); not yet through any route or the gateway |
| CM-OSS-T02 license-restricted model stays disabled | Tested at the rule level and in the database (cannot pass license facts) |
| CM-OSS-T03 unauthorized live inference refused | Tested at the rule level; the database also refuses to store the switch as on |
| CM-OSS-T13 unapproved fallback refused | Partly: model selection never falls back; provider-level fallback has no code to test yet |
| CM-OSS-T22 production inference disabled | Tested (database check and rule level) |
| T04 to T12, T14 to T21 | Not started |

## Notes
- The earlier commercial live-writer design (Anthropic, OpenAI) is superseded in direction by CM-OSS-001 and is paused. Its gates and at-most-once sending are built and stay as safeguards. No key, provider call or spend exists.
- Passing simulation is not evidence of real inference. Nothing here loads or runs a model.
