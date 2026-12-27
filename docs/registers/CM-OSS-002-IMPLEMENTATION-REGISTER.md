# CM-OSS-002 implementation register

Branch: `claude/cm-oss-002` (not the staging branch; no pull request, no deploy). Started from `codex/cm-oss-001-fixture` at `aeec9b7`, which sits two commits on top of PR #4's head `45f3205`, so there was nothing to reconcile: the history is linear.
Status: **M2 NOT CERTIFIED. M3 NOT CERTIFIED. Nothing live.** Authorized spend: $0. No GPU, model, inference, external call, merge or deploy.

Evidence words: Implemented, Tested, Simulated, Independently verified, Production-qualified, Blocked, Not authorized.

## Tasks
| ID | Task | Status | Evidence / blocker |
|---|---|---|---|
| OSS2-A1 | Verify baseline and reconcile the open-weight branch | Done | Branch is linear on PR #4's head; CI at `45f3205` green. |
| OSS2-A2 | Disposition of the open review findings and M2 gates | Blocked | Needs the owner's reviewer, protected-branch verification and hosted evidence; not started this increment. |
| OSS2-B1 | Database model registry with lifecycle | Implemented, Tested | Migrations 0036 and 0037; `packages/db/test/model-registry.test.ts` (19 tests); each hardening rule has a deliberate break that fails a named test. |
| OSS2-B4 | Registry hardening after adversarial review (REG-01 to REG-07) | Implemented, Tested | See "Registry review" below. Not independently verified. |
| OSS2-CI1 | CI failure on run 52174044915 (head `ce982f8`) | Fixed in the next commit | Cause: a browser test race, not a registry fault. See below. |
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

## CI failure 52174044915
The run on `ce982f8` passed typecheck and all 697 unit tests and failed one browser test, `live-writer.spec.ts` "the owner switches the company on and allows the film". The fake server changed its answer before the click, so a late page refresh could read the new state and turn "switch on" into a "switch off" request (the log shows both requests sent as off). The earlier commit passed the same test, and I could not reproduce the failure locally. The fix makes the fake server change state only when it receives the request, as the real one would; the test then passed 24 of 24 runs in a repeat. This is a test-design fault, not a defect in the registry or the live-writer gates.

## Registry review
The review findings named OSS-R01 to OSS-R09 were **not received** by this session: they are not in the pull request, its comments, the repository or any branch, and were not pasted. I did not guess them. Instead I reviewed the registry adversarially myself and fixed what I found. Please map these to your list or send the original text so any gap can be closed.

| ID | Weakness found in 0036 | Fix in 0037 | Test that failed without it |
|---|---|---|---|
| REG-01 | A row could be inserted already approved, licensed or benchmarked | Rows must enter bare | "a row cannot be inserted already approved…" |
| REG-02 | Rows, history and the live switch could be deleted or truncated | Refused for everyone | "nothing in the registry… can be deleted or emptied" |
| REG-03 | Facts and benchmark results changed with no evidence or record | Evidence and a name required; every change logged | "facts and benchmark results cannot be written without evidence…" |
| REG-04 | Suspended and retired models' facts were silently unprotected | Editable only before approval or while suspended; never when retired | "a retired model never returns…" |
| REG-05 | "Passed benchmark" could be set at any time and kept across suspension | Only in order; leaving suspension clears it | "a suspended model… its passed benchmark does not survive" |
| REG-06 | "Allowed" did not say where | Usage and territory limits required for simulation approval | "simulation approval also needs… limits written down" |
| REG-07 | A model with two roles (drafting and suggesting) could be used for one | `also_roles` | model-selection test |

The domain rule `assertUsable` now also requires a well-formed 40-character revision and 64-character checksum, so a forged or stale object is not trusted just for having a lifecycle label. Open: a gateway must still load registry rows from the database itself (phase C), because the pure rule cannot prove where its input came from.

## License verification
Still leads only; see `CM-MODEL-LICENSE-REGISTER.md`. All nine checkpoints remain `discovered` and unavailable. Checkpoint revisions and checksums need a person (or an approved fetch) reading the publisher's exact revision; no model was downloaded.
