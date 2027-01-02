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
| T04 to T21 | Re-mapped against the mandate's own definitions: see CM-CERTIFICATION-EVIDENCE.md (the earlier labels were wrong) |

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

## CM-OSS-003: registry closure (OSS-R01 to OSS-R09) and infrastructure

Both registers are kept: OSS-R01..R09 are the reviewer's findings, REG-01..REG-07 are my own earlier adversarial findings. The table says which closes which.

Status words: **implemented** means the code is in the branch; **tested** means a test that failed when the protection was removed; **independently verified** means someone other than the author checked it. Nothing here is independently verified yet, because no reviewer is available. Nothing is production-qualified.

| Finding | What closes it | Migration / code | Status |
|---|---|---|---|
| R01 insert bypasses lifecycle checks (REG-01) | Insert guard: rows enter as `discovered` with nothing verified, including rules, manifest, version and source; checkpoint must match its model | 0037, 0038 `model_checkpoints_insert_guard` | tested |
| R02 one row per publisher | `models` separate from `model_checkpoints`; unique on (model, revision label) and on (model, pinned revision); `add_checkpoint` | 0038 | tested |
| R03 rules editable after approval | Structured `rules_status`, `excluded_territories`, `permitted_uses`, `prohibited_uses`; unknown or ambiguous fails closed; all governed columns frozen from simulation approval, and any column not on a short free list is governed by default | 0038 guard, `assert_checkpoint_usable`, `model-selection.ts` | tested |
| R04 benchmark is a status field | `plan_benchmark` (thresholds, dataset, workflow, manifest) then `record_benchmark` (GPU, runtime, results); the pass or fail is computed from the plan's thresholds, not typed; qualification needs a passed run for the current manifest recorded after any suspension; plans and runs cannot be changed or removed | 0038 | tested |
| R05 typed actor name | Every registry function takes the signed-in session's secret hash; the database checks a live, second-step session of an active reviewer or administrator; history stores the person and session; the old two functions that took a name are dropped | 0038 `registry_actor` | tested |
| R06 formats (REG-05) | Revision 40 hex and checksum 64 hex in the database and in `model-selection.ts` | 0036, 0038 | tested |
| R07 stale snapshot | `assert_checkpoint_usable` re-reads the checkpoint with a shared lock inside the accepting or dispatching transaction; a suspension waits for work being accepted, then wins | 0038 | tested; the gateway that calls it is Phase C and not yet built |
| R08 privileged roles, truncation (REG-02, REG-03) | Roles `cinemind_app` (read and re-check only) and `cinemind_registry` (functions only); history is hash-chained; `registry_integrity_check()` reports switched-off protections, altered or missing history, a manifest that no longer matches its hash, and any direct write privilege; `registry_chain_head()` for an external anchor | 0038 | tested |
| R09 no manifest | Per-file kind, path, sha256, size, source repo, source revision; engine, version and precision; the hash is computed in the database and in `model-manifest.ts` and a test requires them to agree; sealed manifests cannot change | 0038, `model-manifest.ts` | tested |

### Trust boundary, stated plainly

A database superuser or the table owner can still disable a trigger, rewrite a row or delete the newest history. The design makes that **detectable** by `registry_integrity_check()`, and removal of the newest events detectable only if someone has recorded `registry_chain_head()` somewhere the database cannot reach. Recording that value in each release record is a manual step that is **not yet automated**. The first administrator is added by the database owner, which is the one place a human with database rights is trusted by design.

### Known gaps in this closure

- The session secret hash is passed by the application; a compromised application process could replay a signed-in person's hash while it is live. Short sessions and the second-step requirement limit this; they do not remove it.
- Removing the manifest-match condition from the benchmark-approval check changed no test result, because a sealed manifest cannot change anyway. The condition is kept as a second guard.
- No gateway, router or worker calls `assert_checkpoint_usable` yet.

## CM-OSS-003 P0: database lifecycle

Commit `3bbabb4`, CI green on that exact commit including the restart-recovery test with `CINEMIND_REQUIRE_PG_RECOVERY=1`. The pool survives a lost connection, start-up waits a bounded time and says plainly why it gave up, `GET /v1/health` answers 503 while the database is down, and `scripts/dev-db.sh` starts a database in its own session. Whether it survives a real worker restart in this sandbox cannot be proved from inside it; the test setup restarts it when needed.

## CM-OSS-003 Phase C: inference gateway (migration 0039, `apps/api/src/inference/`)

Status: **implemented and tested against a real PostgreSQL**, synthetic provider only. Not independently verified. No real model, network call or GPU is involved anywhere.

What it does: one door (`submit`, `cancel`, `progressOf`, `runNext`, `recoverLost`) for text, image, image edit, text-to-video, image-to-video and video extension. It checks, in one transaction, the project in the caller's company, rights on every input, model eligibility (approval, license, territory, use, role, pinned manifest), what the model can do and for how long, the mode, and the company's simulated budget. Idempotent by key and request hash. Progress, cancellation, timeouts, structured failures, estimated cost in whole micro-dollars and an immutable receipt for every decision, refusals included.

Live inference is denied at five places: the API (`mode` other than `simulation`), the gateway's re-check, the worker's dispatch re-check, the queue table (`mode` and `provider` are constrained to `simulation` and `synthetic`), and the database trigger that calls `assert_checkpoint_usable` on insert and on dispatch.

Acceptance-test mapping here was wrong and is superseded by CM-CERTIFICATION-EVIDENCE.md. Break checks: removing the dispatch re-check failed T08; removing the budget check failed T10.

Not done: the HTTP routes that expose the gateway, the router (Phase D), and any tie from a take or shot to a request. The synthetic prices are invented placeholders, not provider quotes.

## CM-OSS-003 Phase D: model routing (`apps/api/src/inference/router.ts`)

Status: **implemented and tested** (`apps/api/test/inference-router.test.ts`, 5 tests, synthetic checkpoints in the real database). The family assignments (Qwen for text, DeepSeek for critique, Qwen Image for images, Wan for preview, HunyuanVideo for cinematic, SkyReels for extension) are **proposals from the plan, not measured quality and not a license endorsement**.

The router reads the registry, filters with the same `assertUsable` rules the gateway uses (approval, license, territory, use, role, pin), then by what the model can do, the length, the hardware on offer and which checkpoints are available, and only then ranks by family preference. Every candidate gets a recorded verdict and reason. When nothing is left it throws `NoRoute` with those reasons; it never reaches for an unapproved model. The gateway and database re-check the chosen model at submission and dispatch. The nine real candidates are all rejected as `MODEL_NOT_APPROVED`.

Not done: cost is only the simulated estimate and is not yet a ranking factor; "availability" is a caller-supplied list until the GPU fleet (Phase F) exists.


## CM-007 hosted run and CM-008 (2026-12-28)

CM-007's hosted run is recorded in `CM-007-HOSTED-CERTIFICATION-RESULT.md`; it did not certify operations. CM-008 work (private worker design and local controls) is tracked in `CM-008-IMPLEMENTATION-REGISTER.md`. Migration 0052 adds `worker_token_grants` and `inference_halts` (add-only; widens the receipt event check).
