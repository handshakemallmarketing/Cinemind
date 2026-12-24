# CM defect register — increment 1

All closure claims are limited to the named sub-defect and isolated local test evidence. Independent review and remote CI on the resulting PR remain required. Original audited head: `71dfd8b`.

| ID | Severity | Original evidence / root cause | Correction and affected files | Regression and state / limitations |
|---|---|---|---|---|
| CM-D01 | High | Default branch `claude/m0-m1-design`; main unprotected; no rulesets at baseline. | No settings change; owner approval/config capability needed. | OPEN; release manifests and rollback drills not certified. |
| CM-D02 | Critical | `graph.ts` carryEdgesForward changes effective upstream links of existing versions. | `addDependency` stales existing affected creative approvals and descendants; history retained. | `propagation.test.ts` targeted test passes. PARTIAL; immutable production lineage, separate replacement relationships and frozen revisions remain mandatory. |
| CM-D03 | Critical | Shot approvals may omit mandatory inputs; upstream DNA with no references was ignored. | `rights.ts` now includes upstream missing-reference blocker. | `rights-review.test.ts`; PARTIAL, authoritative readiness and state/shot compiler absent. |
| CM-D04 | Critical | Existing approval binds subject hash but not full production manifest. | Dependency additions end affected approvals; no frozen production approval implemented. | `propagation.test.ts`; OPEN for full manifest and scopes. |
| CM-D05 | Critical | Editor `POST /v1/actors` could embed rights bypassing owner/director route. Rights validity does not enforce purpose/territory. | `routes/cast.ts` requires owner/director for embedded grants; editor synthetic draft remains valid. | `cast.test.ts`; bypass locally corrected, full rights lifecycle/scope/evidence/consent remains OPEN. |
| CM-D06 | Critical | PR #4 review: superseded DNA considered upstream; renewal can revive downstream lapse; reads/impact reported expired dependent approvals current. | `rights.ts`, `rights-stale.ts`, `graph.ts`, approval/rights route: common creative rights check; latest DNA in development graph; expiry evaluated on read; stale open downstream approvals before renewal; distinguish open vs current in impact. | `rights-review.test.ts`, `rights-propagation.test.ts`; local regression pass. PARTIAL; production lineage, authorization, purpose/territory, export/dispatch policy not implemented. Latest-version filtering is only for mutable development graph, never proof of frozen production rights. |
| CM-D07 | High | Identity manifest accepts arbitrary JSON/refs without strict role/type validation; looks/voice/world missing. | Existing DNA workflow retained. | OPEN. |
| CM-D08 | Critical | Upload declaration/checksum does not establish decoded media type or quarantine, limits and durable recovery. | See increment 5 (`media.ts`, `routes/assets.ts`, `0014_media_verification.sql`). | PARTIAL: real decoding, quarantine, replay, cleanup debt and legacy flagging done and tested locally; OS-level isolation, persistent worker, and production object-store adapter OPEN. |
| CM-D09 | High | M1 source versions missing registry entries; migration ledger name only. | `0012_registry_backfill.sql` inserts only missing source keys and refuses conflict; `migrate.ts` locks runners, records/verifies checksums, rejects missing or changed applied migration. | `migrate-upgrade.test.ts` with populated two-tenant M1 fixture. PARTIAL: legacy checksum adoption is not historical proof; backup/restore dry run, real deployment migration role and existing data reconciliation remain open. |
| CM-D10 | Critical | Development entrypoint reset DB and accepted test token without production config guard. | `dev-safety.ts`, `dev.ts`, `auth.ts`, `server.ts`, studio API, Playwright config: explicit isolated local opt-in, exact database, reject production test sessions/token. | `dev-safety.test.ts`; PARTIAL; real auth, service identities, revocation, project-level authorization and attribution remain open. |
| CM-D11 | Critical | Spend limit could accept invalid cap and unsafe number. | `packages/domain/src/spend.ts` validates both inputs as safe nonnegative integer minor units before comparison. | `spend.test.ts`; boundary/invalid input pass. Transactional reservation exposure and gateway not implemented. |

No production release or provider dispatch is permitted. Neither M2 nor any larger defect above is certified closed by this increment.

## Increment 2 — independent review and immutable draft context

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-D06-R1 | [Codex finding on ad17ded](https://github.com/handshakemallmarketing/Cinemind/pull/4#discussion_r5017516922): scheduled replacement grant starts after original expiry; no sweep during gap. | `rights.ts` verifies continuous coverage with historical half-open PostgreSQL timestamp ranges from exact approval creation; coverage starts no earlier than recorded grant, ends at term or revocation. `graph.ts` checks per approval; `routes/rights.ts` sweeps interrupted approvals individually. | `rights-review.test.ts` gap/no-gap regressions pass. Purpose, territory, consent, full production rights scope remain open. |
| CM-D02-CTX1 | Mutable carry-forward relationships cannot establish historic production inputs. | `0013_draft_production_contexts.sql` adds draft-only, append-only contexts with immutable exact version IDs/hashes, server-independent database manifest/hash, project checks, parent revision and tenant-scoped access; `routes/production-contexts.ts` exposes draft create/read with revision conflict. | `production-contexts.test.ts` 3 pass (prior context remains frozen, scoped references, stable digest and concurrent revisions, database write refusal). PARTIAL; existing historical dependencies are not backfilled as production fact; no production context yet grants authorization, world/wardrobe/continuity/storyboard inputs and manifest approval remain open. |

## Increment 3 — effective decision timestamp

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-D06-R2 | [Codex finding on c911974](https://github.com/handshakemallmarketing/Cinemind/pull/4#discussion_r5017630937): PostgreSQL transaction-start `now()` could predate the beginning of a rights term even when approval validates after tenant lock acquisition. | `rights.ts`, `routes/approvals.ts`, `routes/rights.ts`: obtain millisecond-aligned database wall clock after acquiring lock, persist the exact evaluated timestamp, reject approval expiry elapsed during lock wait, timestamp grants and revocations at effective decision point. | CM-J05F/G real PostgreSQL advisory-lock contention tests passed. This fixes the identified creative-approval race, not the full production authorization lifecycle. |

## Increment 4 — local media promotion integrity

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-D08-R1 | `routes/assets.ts` formerly HEAD/hash-checked the mutable upload and copied it separately; a rewrite between verification and copy could poison a content-addressed key. Deleting the source before DB commit also prevented retry on a failed asset insert. | `storage.ts` streams and size-limits a private staging snapshot, hashes the same bytes, fsyncs it, atomically links to the immutable content-addressed key without replacing an existing blob, and checks an existing blob before reuse. Upload-only paths cannot write blobs. `routes/assets.ts` delays deleting upload source until DB commit. | CM-J16A/J18A race and injected transaction failure tests passed. Local storage only; actual MIME sniffing/decoding and metadata, secure worker isolation, persistent quarantine states, object-store adapter, process-loss recovery and durable cleanup/reconciliation remain OPEN. Existing fixture byte checks are not proof of decoded media safety. |

## Increment 5 — media decoding and verification evidence

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-D08-R2 | Reproduced: a plaintext file declared `image/png` with a matching checksum became an asset (existing positive tests used plaintext), and a second completion of a finished upload returned 409 instead of the original result. | `media.ts` checks the file signature, forces the demuxer with only the `file` protocol, applies a codec/stream/dimension/duration policy for PNG, JPEG, MP4, WAV and MP3, then fully decodes every stream with `ffmpeg -xerror` as a child process with a 30 s timeout, `prlimit` address-space/CPU/process caps, a cleared environment and no shell. `routes/assets.ts` commits QUARANTINED before decoding, decodes under the intent's row lock, appends verified/rejected evidence linked to the exact asset version, and replays the committed result on repeat or concurrent completion. `0014_media_verification.sql` adds append-only `media_verifications`, `storage_cleanup_debts` (inserted in the finishing transaction, resolved after removal, tenant-scoped `POST /v1/assets/cleanup/reconcile`) and flags every existing asset version `legacy_unverified` without changing it. Unverified media is not served (409) and cannot be a character reference (422); `POST /v1/asset-versions/:id/reverify` appends fresh evidence. | `media.test.ts` (22), `migrate-upgrade.test.ts`, `assets.test.ts`; full suite and typecheck, local PostgreSQL 16 and FFmpeg 6.1.1. Limits: this is a time- and resource-limited subprocess, not OS-level isolation; an MP4 can name external data references and the `file` protocol is allowed, so a hostile file could make the decoder read other local files (output is discarded); decoding runs inside the API request while holding a database connection; legacy local-disk storage only, no object-store adapter; decode success proves the file is well formed, not that its content is appropriate. |

## Increment 6 — approvals bound to a frozen production context

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-D04-R1 | Approvals bound only to one artifact version's hash; nothing tied a decision to the whole frozen manifest, a scope, or an expiry over every input. | `0015_context_approvals.sql` adds append-only `context_approvals` (scope, decision, approver, role, expiry, the context's own hash enforced by a trigger) and `context_approval_events` (revocation). `context-readiness.ts` lists what blocks a decision: superseded context, replaced input, missing screenplay, screenplay or character input without a current approval, uncleared rights. Whether a decision still counts is worked out when read, so replacing an input or losing rights ends it with a stated reason, while the old manifest and decision stay unchanged. | `context-approvals.test.ts` (9). Only `creative_review` can be granted. `generation_authorization` is wired to the CM-D03 list but always refused because storyboard, continuity snapshot and provider capability checks do not exist; they are reported as blockers, not skipped. `take_selection` and `final_export` are refused as unavailable. Expiry of an input approval is checked at read time; no STALE event is written for context approvals. Not a generation or export authority. |

## Increment 5 follow-up — Codex review of `8896ebe`

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-D08-R3 | [Codex finding](https://github.com/handshakemallmarketing/Cinemind/pull/4#discussion_r5026367332): uploads finished before 0014 had no saved result, so a repeated completion hit a null lookup and answered 500. | `0016_upload_result_backfill.sql` links each such upload to the one asset version made from its content in the same company; `routes/assets.ts` answers any that remain unmatched with a 409 that explains. | `migrate-upgrade.test.ts`, `media.test.ts`. Unmatched legacy uploads stay unlinked by design. |
| CM-D08-R4 | [Codex finding](https://github.com/handshakemallmarketing/Cinemind/pull/4#discussion_r5026367341): DNA saved before a reference was flagged or rejected could still be approved and report approvals as current. | `rights.ts` `unclearedFor` now also reports a reference whose newest media evidence is not verified (`media_unverified`), so approving, reading approvals and context readiness all refuse or end it. | `media.test.ts`. A superseded DNA version is not rechecked, matching the existing rule that only the latest version of each character governs. |

## Increment 7 — project-scoped authorization

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-D10-R1 | Roles were company-wide: any director or editor could read and change every project in the company. | `0017_project_access.sql` adds a member scope (`all` or `assigned`, owners always `all` by database constraint) and append-only `project_assignments` (who granted, who removed, when). `authorize` now refuses an assigned member by default, so any route not given a project check stays closed to them; `authorizeProject` resolves the project of the script, scene, shot, version, character, context, approval or context approval being touched and answers 404, the same as a missing project, without an active assignment. Lists and impact reports are filtered. `PUT/GET /v1/members/:id/project-access` (owner only) manages it. | `project-access.test.ts` (11) plus the whole existing suite unchanged (161 passed before it was added). Limits: assets, actors, rights, upload cleanup and project creation are company-wide because assets and actors have no project owner yet, so assigned members cannot use them; real sign-in, session revocation, service identities and audit of reads remain OPEN under CM-D10, and no production authentication was enabled or credential created. |

## Increment 8 — validated character DNA

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-D07-R1 | A character manifest was any JSON object. Nothing checked its shape, its pictures, or whether it was complete. | `dna-schema.ts` defines `cm.character-dna.v1`: identity and permanent attributes, physical traits, age portrayal, reference viewpoints (front, profiles, three-quarter, full body, expression with a named expression, voice sample), performance, wardrobe and makeup, voice and pronunciations, prohibited changes, provenance (human, licensed reference, or AI-proposed with each proposed path listed) and provider bindings. Unknown fields are refused at every level and every problem is returned with its path. The manifest's references must match the file list exactly; picture roles need image files and voice samples need audio. Provider bindings are kept out of the identity hash, so changing how a provider is addressed never changes who the character is. Approval needs a front view and no unconfirmed AI details; versions saved in the old free-form shape cannot be approved until saved again. | `dna-schema.test.ts` (15) plus the existing suite moved onto a valid-manifest fixture. Limits: no test shows that any provider keeps a face consistent, and nothing here claims it; provider bindings are opaque text until a provider adapter exists; expression packs and reference roles are a fixed list that will need review when real providers are chosen; the old free-form versions are not migrated. |

## Increment 9 — Film Memory (chronology and continuity)

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-FM-R1 | Continuity snapshots were listed as a blocker that always applied; nothing recorded what is true of a character, prop or place, or when. | `0018_film_memory.sql`: scene timing (story time and edit position, as history), continuity facts (character, prop, location, project; appearance, wardrobe condition, location, position, knowledge, emotional objective, prop owner, environment, weather, lighting, historical context, story event), people's decisions on facts, scene requests with withdrawals, and frozen snapshots. All are insert-only for the application role. State at a scene is resolved by story time from approved facts, so a flashback cut at the end of the film still gets the earlier state. AI-proposed facts change nothing until a person approves them with a reason; replacing an approved fact needs an explicit replacement and a reason; two different approved facts for one moment are refused. A request that contradicts approved chronology is a conflict that blocks creative review and snapshotting until withdrawn. A snapshot is stale when re-resolving gives a different answer or the scene moved; rejecting the cause makes it current again. Generation authorization now computes missing or stale snapshots instead of a fixed message. | `film-memory.test.ts` (11), including the mandatory dry-garment flashback and review-blocker scenarios. Limits: story time is a whole-number position chosen by the project, not a calendar; production order is not built; a snapshot covers every approved fact for the project at that moment, not only those relevant to the scene; no link yet from a snapshot into a frozen production context's hash; injuries and props are modelled as free-text facts, with no structured transition rules; no check that a story event actually causes the state change (rain then wet); screenplay beats, dialogue lines and takes are not built (Phase D). |

## Increment 9 follow-up — Codex review of `37c0c8d`

| ID | Evidence | Correction | Verification |
|---|---|---|---|
| CM-D10-R2 | Freezing a context with an input version from a project the caller cannot reach answered 409, a missing one 404, revealing that the hidden version exists. | Every input version is passed through `authorizeProject` with the shot, so hidden and missing inputs answer identically. | `project-access.test.ts`, fails without the fix. |
| CM-D07-R2 | An approval granted before the character schema existed stayed current, so a legacy free-form character could pass creative review in a new context. | Context readiness now adds `INPUT_NOT_READY` for any character input that fails today's character requirements, whatever approvals it holds. | `dna-schema.test.ts`, fails without the fix. |

## Increment 10 — structured screenplay, shot specification, planned takes (Phase D)

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-PD-R1 | The screenplay was one block of text per revision, so an edit could not be traced to the scenes, lines or shots it affected. | `0019_screenplay_and_shot_specs.sql`: scene, beat and dialogue elements with stable IDs; a revision writes new versions only for what changed and records each as added, changed, moved (order only) or removed. Each screenplay scene maps to a production scene row. The revision response and `GET .../revisions/:n` list exactly what changed and which scenes and shots are affected. Removed elements stay in history and cannot be revived by ID. Saves from the same base conflict (409) under a per-project lock. | `screenplay.test.ts` (15). Changing one dialogue line affected only the two shots citing it, not another shot in the same scene, a shot in another scene, or any other element; reordering invalidated nothing. Limits: the screenplay is submitted as structured JSON; reading Fountain or other script text into it is not built; the older plain-text script and the structured screenplay are separate records, not yet linked; idempotency keys are not supported on revisions. |
| CM-PD-R2 | There was no validated description of what a shot should be. | `shot-spec.ts` compiles `cm.shot-spec.v1`: narrative purpose, duration (taken from the shot version the context froze), framing, characters (each must have identity frozen in the context), locations, performance direction, exact dialogue with element versions, continuity (latest snapshot), constraints, dependency versions and the context hash. Beat and dialogue must belong to the shot's scene and to each other. Unsupported instructions are kept and named in `unsupported`. Contradicting continuity requests stop the compile. A specification is stale when its cited lines changed or it or its context was superseded; staleness feeds creative review (`SPEC_STALE`) and generation readiness (`SHOT_SPEC_MISSING`, `UNSUPPORTED_INSTRUCTIONS`). | Same suite. Limits: the supported instruction list is three keys and is not tied to any real provider; locations are free-text keys, not world records; the dialogue timing warning is a rough words-per-second estimate. |
| CM-PD-R3 | Takes did not exist. | `takes` records can only be `planned` (database check) and only against a current specification. No job, media or spend is possible. | Same suite. Execution and simulated jobs are Phase F. |

## Increment 10 follow-up — Codex review of `7b24b5c`

| ID | Evidence | Correction | Verification |
|---|---|---|---|
| CM-FM-R2 | Rejecting or withdrawing an approved replacement fact restored the fact it replaced without checking it against other approved facts, so approve A, replace with B, approve an independent C equal to B, then reject B left A and C contradicting each other for one moment. | Taking away an approved replacement now checks whether its predecessor would return into force and refuses with 409 `FACT_CONFLICT` naming the clashing fact; rejecting the other fact first makes it safe. | `film-memory.test.ts`, fails without the fix. |

## Increment 11 — unified production policy (Phase E)

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-PE-R1 | Eligibility rules were spread over readiness helpers and routes, answered only as a list of codes, and the database would accept an approval whatever the route had checked. | `policy.ts` is the one engine for seven separate decisions: draft editing, creative approval, storyboard approval, generation readiness, take selection, timeline assembly, private export. Each answer carries the policy version (`cm.policy.v1`), the exact versions it looked at (context hash, shot version, input versions, latest shot spec and continuity snapshot), each failed condition with the responsible party and the corrective action, the caller's role and the time. Answers are kept (`policy_evaluations`, append-only, forced RLS). `POST /v1/policy/evaluations`, `GET /v1/policy/evaluations/:id`, `GET /v1/policy`. Readiness and context approvals now call the engine. | `policy.test.ts` (12). |
| CM-PE-R2 | A forgotten check in a route would have let an approval through. | `0020_policy_evaluations.sql`: a context approval of `APPROVED` cannot be inserted unless it points at an eligible evaluation of the same action, the same context and the same manifest hash made in the last two minutes. Tested directly against the database for no evaluation, an ineligible one, another action, another context, another manifest, an old one, and the wrong scope. | Same suite. |
| CM-PE-R3 | A blocker could reach a person with no one named to fix it. | A guidance table covers every blocker code; a test reads the readiness source and fails if any code lacks a responsible party and corrective action. | Same suite. Limits: storyboards, timeline assembly, private export and any enabled provider do not exist, so those decisions are always ineligible and say why. Role rules are the three company roles; no per-action custom roles. The two-minute window is fixed. Evaluations are recorded for project and context subjects only; take-selection approval of a specific take is not built. M2 remains NOT CERTIFIED. |

## Increment 11 follow-up — Codex review of `f673431`

| ID | Evidence | Correction | Verification |
|---|---|---|---|
| CM-FM-R3 | The restoration guard added for CM-FM-R2 also fired when the older fact had already been rejected, so a valid independent fact blocked withdrawing the replacement. | The guard runs only if the older fact's latest decision is still approved. | `film-memory.test.ts`, fails without the fix. |
| CM-PD-R4 | `GET /v1/projects/:id/sequences` ordered scenes by their original insertion position, so a reordered or removed screenplay scene showed in the wrong place. | The screenplay sequence uses each scene's latest screenplay position and leaves out removed scenes; scenes from before the structured screenplay keep their own position. | `screenplay.test.ts`, fails without the fix. Limit: when old and structured scenes are mixed in one project their positions share one number line. |
| CM-PD-R5 | A shot specification kept reporting current after the approved chronology it froze changed, and a new snapshot did not change that. | Specification status now compares the frozen snapshot with today's chronology and with the scene's latest snapshot; a difference reports `CONTINUITY_CHANGED`, blocks planned takes (`SPEC_STALE`) and creative review, and is repaired only by compiling again. | `screenplay.test.ts`, fails without the fix. |

## Increment 12 — simulated durable jobs at zero budget (Phase H, simulated only)

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-PH-R1 | There was no job layer: a planned take could not be run even in simulation, and nothing enforced a spending ceiling. | `0021_simulated_jobs.sql`, `gateway/provider.ts`, `gateway/jobs.ts`, `gateway/budget.ts`, `routes/jobs.ts`. The provider interface covers capability discovery, validation, quote, submit, poll, cancel, collect and lookup; the only provider is the simulated one, and the database refuses any other provider name (`CHECK provider = 'simulated'`). Jobs are created from a planned take with a client idempotency key; one job per take and specification (a unique dispatch identity); every job, output and event is labelled simulated. `POST /v1/takes/:id/jobs`, `GET /v1/jobs/:id`, `GET /v1/shots/:id/jobs`, cancel, reconcile, `GET /v1/budget`, `GET /v1/gateway/providers`. | `jobs.test.ts` (17). A simulated run needs a current specification, current creative approval, current snapshot and no blocking conditions; it never counts as generation authorization. |
| CM-PH-R2 | Spending had no ceiling logic tied to jobs and unknown costs were not handled. | Quote, authorization, reservation, charge and release are separate append-only records, each at most once per job. The ceiling defaults to zero and the application's database role can read it but not change it. Reservation checks committed spend plus open reservations plus the new amount against the ceiling with the existing `assertSpendAllowed` guard, under a lock the engine takes itself. Unknown cost (`COST_UNKNOWN`) and any non-whole, negative, non-numeric or unsafe amount stop the job. A job whose outcome is unknown keeps its reservation, so it keeps counting against the ceiling until reconciliation settles it. | Same suite: zero ceiling refuses paid work; concurrent reservations cannot both fit (tested by holding one transaction open, and verified to fail with the lock removed); app role cannot insert or update the ceiling. |
| CM-PH-R3 | Work had no protection against a stalled, restarted or duplicated worker. | Expiring leases, heartbeats, a fencing token raised on every claim and checked on every worker write, bounded attempts with growing waits, dead-lettering, and a database trigger that permits only legal state changes and refuses any change to a finished job. After a crash the job is reclaimed and the provider is asked under the same dispatch identity, so the same run is reused; only a failure the provider confirmed gets a fresh identity for the retry. A slow worker's late writes are refused; cancelling raises the fence. | Same suite, including process-stop recovery, fencing (fails with the check removed), retries, dead letter with released versus held money, and reconciliation of a dead job to a settled result. |
| CM-PH-R4 | Provider output could be mistaken for real. | Output is a descriptor labelled `SIMULATED: not a live provider result` with `media: null`; `job_outputs.simulated` must be true in the database. No media, timeline or export is produced. | Same suite. Limits: no media is generated (the private render and 60-second fixture are later phases); the worker is a function driven by tests and is not started by the server, so jobs do not advance on their own yet; passes run per company, not across all companies; leases and backoff use caller-supplied time so tests are deterministic; the simulated provider's memory is a database table standing in for an external service; no live provider, credential, spend or deployment exists. M2 remains NOT CERTIFIED. |

## Increment 12 follow-up — Codex review of `30cb87e`

| ID | Evidence | Correction | Verification |
|---|---|---|---|
| CM-PE-R4 | The policy engine read the latest specification and snapshot for its record, then ran the checks as a separate step. A recompile in between could leave an evaluation that named one specification and judged another, and that evaluation could back an approval. | For a production context the engine first takes the project's chronology and screenplay locks (always in that order), so an in-flight compile or snapshot finishes first and a new one waits until the evaluation and any approval built on it commit. | `policy.test.ts` holds each lock open and shows the evaluation waits; fails without the fix. Limit: this serialises with compiles and snapshots only; other writers that change a check's inputs without taking those locks are not covered. |

## Increment 13 — private timeline, revision comparison and export manifest (Phase G, part 1)

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-PG-R1 | There was no editable cut: the only timeline code was a single-track overlap checker. | `0022_timeline.sql`, `timeline.ts`, `routes/timeline.ts`. A timeline is an edit decision list (`cm.timeline.v1`) saved as immutable revisions: video, audio and caption tracks; clips name a verified asset version and a frame range at 24 fps; captions carry text, timing and language. Saves are strict (unknown fields and bad values are refused with the exact path), checked against verified media (not rejected, not legacy, has the needed stream, range inside the source, take belongs to the project), refuse overlaps on one track, allow layering on separate tracks and report gaps and overhang as warnings. Tracks and items keep stable IDs; an ID not in the previous revision is refused. A save from an old revision conflicts (409) and simultaneous saves yield one winner. | `timeline.test.ts` (9). Limits: still images are refused until stills are supported; the clip's frame range is measured at 24 fps against the source duration, with no speed change, transitions, effects or colour; no per-asset project ownership or rights check exists for media (assets are company-wide), so any member of a project may cite any verified company media. |
| CM-PG-R2 | A cut could not be compared or rebuilt later. | Each revision freezes the exact media it cited (checksum, size, mime, decoder, verification record, duration, streams). `GET .../timeline/compare` lists items added, removed, changed (source or content), retimed (position only) and moved between tracks. `GET .../revisions/:n/manifest` (`cm.export-manifest.v1`) is built only from the saved revision, so it is identical every time and does not change when the media is later re-checked or new revisions are saved; new saves cannot use media that no longer verifies. | Same suite (mutations of the verification and range checks were confirmed to fail the tests). The manifest says `renderer: null`: nothing is rendered yet. |
| CM-PG-R3 | Timeline assembly was a permanently unavailable policy decision. | The policy engine now treats `timeline_assembly` as eligible for owners, directors and editors (the media is checked on save) and records an evaluation with every revision. `private_export` stays ineligible until a render exists. | `policy.test.ts`, `timeline.test.ts`. |

The private render, technical quality control and the 60-second Elmina fixture are not built; M2 remains NOT CERTIFIED.

### Follow-ups from the Codex review of 54dc936

| ID | Evidence | Correction | Verification |
|---|---|---|---|
| CM-SJ-R4 | Cancelling a job whose worker stopped after the provider accepted the work but before the handle was saved skipped the provider and released the reserved money. | Cancel now looks up the run by the job's dispatch identity whether or not a handle is saved, cancels it, and refuses with TOO_LATE if the provider already finished (money stays held for reconciliation). | `jobs.test.ts` (fails without the fix). |
| CM-SJ-R5 | A worker that was cancelled or had lost its lease could still make the provider start work before the lease check. | Submission now re-checks the lease, fence and status in the same transaction, holding the job row, so a rejected worker starts nothing and a cancel waits for a submission in progress. | `jobs.test.ts` asserts no provider run exists (fails without the fix). |
| CM-PE-R6 | A policy evaluation that waited for the new locks still judged expiry at the earlier instant. | The decision time is taken after the locks are held and is the time recorded on the evaluation and the approval. | `policy.test.ts` holds a lock until an approval lapses (fails without the fix). |

### Follow-ups from the Codex review of c2e7e07

| ID | Evidence | Correction | Verification |
|---|---|---|---|
| CM-PG-R4 | A clip's range was checked against the whole file's length, so a file with one second of picture and ten of sound allowed picture clips out to ten seconds. | Verification now records each stream's own duration. A clip is checked against the stream its track uses; evidence recorded before this change is trusted only for single-stream files, and otherwise the save asks for the media to be checked again. | `timeline.test.ts` (fails without the fix). Media verified earlier with several streams needs re-verifying before it can be cut. |
| CM-PG-R5 | A revision that changed only the picture size, track order, or a track's kind or name was reported as identical. | Comparison now reports settings (size, frame rate), reordered tracks and changed tracks, and only says "same" when none differ. | `timeline.test.ts` (fails without the fix). |

## Increment 14 — private render, technical checks and captions (Phase G, part 2)

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-PG-R6 | A timeline could be edited and compared but nothing could be turned into a film. | `0023_renders.sql`, `render.ts`, `routes/render.ts`. A saved revision is rendered with local FFmpeg only (no provider, no spend): black canvas with picture clips laid over it in track order, audio clips cut to the sample, delayed and mixed to the picture length, H.264/AAC MP4. Every attempt is recorded (success or failure) with the FFmpeg version, a hash of the exact filter plan, the output checksum and probe. | `render.test.ts` (10): real FFmpeg builds a real film; its size, frame count, frame rate, sound length and the colour at two frames are measured independently. |
| CM-PG-R7 | Nothing checked a finished film. | Technical QC on the output: full decode, picture size, exact frame count, 24 fps, sound present and of the right length, peak level, planned black. A film that fails is kept but no link is issued. | Mutations (frame count, checksum check, verification check) were confirmed to fail the tests. |
| CM-PG-R8 | A render could silently use changed or withdrawn media. | The revision's frozen checksums must still match the stored records, media must still verify, and the file is hashed again before FFmpeg opens it. A mismatch is a recorded failed render. | `render.test.ts` alters the stored bytes and re-checks the media as rejected. |
| CM-PG-R9 | Reproducibility was claimed but not shown. | A rebuild renders again and records whether the output checksum equals the first render's (`matches_original`, `original_render_id`). Same FFmpeg build gives the same bytes in the test. | Cross-build reproducibility is not claimed: local FFmpeg 6.1.1 versus CI 8.0.1 may differ, and the record names the build. |
| CM-PG-R10 | Captions had no output. | Captions are delivered as one WebVTT file per language in the render record. | Not burned into the picture. |
| CM-PG-R11 | An endless black canvas made FFmpeg run forever once sound was mapped (found while building this). | The canvas is cut to the exact frame count. | Covered by every render test. |

Policy: `private_render` is a new action (owner, director, editor). `private_export` (final export) stays ineligible. Limits and the isolation caveat are in `docs/security/private-render.md`. The 60-second Elmina fixture is not built; M2 remains NOT CERTIFIED.

### Follow-ups from the Codex review of 0d3982f

| ID | Evidence | Correction | Verification |
|---|---|---|---|
| CM-PG-R12 | A missing or unreadable source file, or a storage failure after FFmpeg finished, escaped as an HTTP 500 and no attempt was recorded. | Source reads and storing the output are caught and recorded as failed attempts with a plain reason. | `render.test.ts` removes a stored file and injects a storage outage (fails without the fix). |
| CM-PG-R13 | The single `-threads 1` sat before the first input, so it did not limit the encoder or later inputs; the recorded `threads: 1` was not true. | Each input and the output now carry their own thread limit. | `render.test.ts` checks the placement in the plan (fails without the fix). |
| CM-PG-R14 | The black-picture check summed per-track gap warnings, missing trailing black after the picture ended and wrongly counting gaps another picture track covers. | Black frames are computed from the combined coverage of all picture tracks over the film's length. | `render.test.ts` (fails without the fix). |
| CM-PG-R15 | Video with non-square pixels was squeezed because the pixel shape was reset without first applying it. | Pixels are made square at the source's display shape before the picture is fitted into the frame. | `render.test.ts` renders a 4:3-pixel clip and checks it reaches the frame edge (fails without the fix). |
| CM-PG-R16 | A caption with a blank line was cut short in the WebVTT file, because a blank line ends a cue. | Line breaks are normalized and blank lines dropped inside a cue; `<`, `>` and `&` stay escaped, so `-->` cannot appear in cue text. | `render.test.ts` (fails without the fix). |

## Increment 15 — 60-second placeholder fixture (Phase I)

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-PI-R1 | No test showed the pipeline working at film length. | `fixture-60s.test.ts` builds a six-scene, 60-second film from synthetic placeholder media only: screenplay, six approved shots, simulated takes and jobs at zero budget, a 1,440-frame timeline with music, narration and captions, a private render that passes its technical checks, a byte-identical rebuild, and a manifest listing every input. Description in `docs/fixtures/placeholder-sequence.md`. | Passes locally. It is placeholder media: it says nothing about real provider quality, and nothing about Elmina or any historical content. |
| CM-PG-R17 | **Found by the fixture:** in a render with more than one picture clip, every clip after the first was switched off, so the film went black from the second scene on. Earlier tests used half-second clips that started within the first frames and did not show it. The overlay used a frame-number `enable` expression, and in a chain of overlays that number does not count output frames. | The expression is removed; each clip is placed by its own timestamps. | `render.test.ts` places four clips at frames 0, 60, 130 and 200 and checks each colour and the black gap between (fails with the old expression); the fixture checks each scene's colour in order. |

## Increment 16 — Studio on persisted data (Phase F, first increment)

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-PF-R1 | The studio showed a mock timeline of two invented clips; no screen read saved work. | Screenplay, Shots, Timeline and Renders screens read persisted data; the mock timeline is removed. See `docs/studio/persisted-data-screens.md`. | `tests/e2e/studio.spec.ts` seeds a placeholder film through the API and checks each screen, keyboard use, empty and error states. Read-only except the existing script editor. |
| CM-PF-R2 | No read could list a project's shots with takes and job state. | `GET /v1/projects/:id/shots`, project-checked, read-only. | `jobs.test.ts` checks specification, takes, job state, a shot with no specification, other company (404) and a person with no membership (403). |
| CM-PF-R3 | Dev storage links (`fs://`) cannot be played by a browser, so a render could not be watched. | `GET /v1/projects/:id/renders/:rid/film`: project check, refused for failed or checks-failed renders, bytes compared with the recorded checksum first, no-store, nosniff, 64 MB cap. | `render.test.ts` checks exact bytes and headers, company boundary, failed-checks and failed-render refusals, and a tampered stored file (`FILM_CHANGED`, no bytes sent). Fails without the checksum comparison. |
| CM-PF-R4 | Simulated jobs ran only when a test drove them, so the dev studio showed them waiting forever. | The isolated dev server runs a worker loop; it can reach only the simulated provider (zero ceiling). | Browser test waits for every take to show a finished job. |
| CM-PF-R5 | The editor could be overwritten by a late load; a header link would have changed the keyboard tab order. | Editor disabled until loaded; header link removed. | `lifecycle.spec.ts` (unchanged intent, updated readiness signal) and the keyboard test pass. |
| CM-PF-R6 | A phone-width page grew wider than the screen (timeline minimum width, shot table). | Content can shrink; wide tables scroll inside their own box. | `studio.spec.ts` checks all five screens at 390 px and fails without the table rule. |
| CM-PF-R7 | Every ordinary gap in sound or captions was listed as a warning "Needs a look", with no track or position. | Picture problems and ordinary gaps are listed separately and each names its track and position. | Checked in `studio.spec.ts`. The API's warning set is unchanged. |
| CM-PF-F1 | Follow-up | Editing screens for screenplay, shots and timeline are not built. | Partly done (increment 17): screenplay, shot length and instructions, and timeline timing, captions and loudness can be edited. Still open: adding picture or sound to a timeline, moving a clip to another track, moving a shot to another scene, choosing a saved character for a line. |
| CM-PF-F2 | Follow-up | The film preview is fetched whole; long films need a storage adapter with browser links (an object-store adapter is a user-owned open item). | Adapter written in increment 23, tested against a stand-in only; the studio still fetches the whole file. |
| CM-PF-F3 | Follow-up | No automated accessibility scan (axe) is run; keyboard, names, roles and phone width are tested by hand-written checks. | Scan added in increment 22 (`docs/studio/accessibility.md`): 11 checks pass. It is not an audit; no person has used a screen reader on the editing tasks. |
| CM-PF-R8 | Codex P2 on `ea51a70`: the shot board loaded once, so a job that was waiting or running stayed that way on screen after it finished. | While any job is waiting or running the board looks again every two seconds and says so, with a "Refresh now" button; it stops when every job has settled. | `studio.spec.ts` serves a waiting job first and a finished one later and checks the label changes with no reload. Fails without the polling. |
| CM-PF-R9 | Codex P2 on `ea51a70`: the caption transcript showed WebVTT escapes ("Tom &amp; Jerry"). | The transcript turns `&lt;`, `&gt;` and `&amp;` back into the typed characters, as plain text, never as HTML; a caption that really contains "&lt;" stays as typed. | `studio.spec.ts` checks "Tom & Jerry <3 > 2 &lt; stays". Fails without the decoding. The film's own caption track keeps the escapes, as WebVTT requires. |
| CM-PF-R10 | Codex P2 on `ccb8410`: the board's two-second timer fired whether or not the last load had finished, and each new load discarded the one in flight, so on a connection slower than two seconds no refresh ever landed. | The next look is scheduled only after the current one has settled. | `studio.spec.ts` answers each board request after 2.6 s and checks the finished labels still appear; it fails (times out) with the old timer. |
| CM-PE-R1 | Increment 17 | A number box with a minimum, inside a form, makes the browser block the save and show its own pop-up, so our message beside the box never appeared. | The editing forms turn the browser's own check off and run the checks themselves. | `editing.spec.ts` shot test times out without it (shown). |
| CM-PE-R2 | Increment 17 | Dropping an element's ID when saving would have made every scene, beat and line look new, losing history and the count of shots a change affects. | The editor sends each element's ID back. | The reword test checks the shots-affected message and fails without it (shown). |
| CM-PE-R3 | Increment 17 | A problem the server reports about a whole track or scene linked to a box that did not exist. | The sections carry the same IDs, so every item in the problems list can be reached. | Seen in the failing caption save; fixed. |

## Increment 18 — certification-gate review

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-CR-R1 | Rights records store `purposes` and `regions`, but no code in the application reads them. A grant for one purpose or one territory is treated as a grant for every purpose and territory. Only the term, revocation and renewal gaps are enforced. Found by searching the code for every use of both fields. | None yet. Needs a decision on the list of purposes, how a shot declares its intended use and territory, and what an empty list means. | **Fixed in increment 19** (below). |

## Increment 19 — rights purpose and territory (CM-CR-R1)

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-CR-R1 | Rights purposes and regions were stored and never read. | A record must name what it allows (`internal_review`, `live_generation`, `private_export`, `public_release`) and is refused otherwise. Every rights check now says what the material is for; a record that does not name that use does not count, however long its term. Uses that leave the building also need one record covering every place the project says the film will be shown (or `WORLD`). Projects declare those places as dated revisions (migration `0024`, `/v1/projects/:id/release-territories`). Blockers say exactly what is wrong: `RIGHTS_PURPOSE_NOT_GRANTED`, `RIGHTS_TERRITORY_NOT_GRANTED`, `TERRITORIES_NOT_DECLARED`. | `rights-use.test.ts`, 18 tests. Mutation-checked, each shown failing: purpose ignored (4 tests), territory ignored (2), empty purposes accepted (2), approval coverage ignoring purposes (1). Limits: the two uses that need places (`private_export`, `public_release`) and `live_generation` have no working decision yet, so the new blockers show up in evaluations but no real export or provider call is gated by them yet. Consent is a free-text reference. No rights submission or verification workflow. Country codes only, no sub-regions. Choices are mine and recorded as CM-002-INC19-01 for the owner to confirm. |
| CM-CR-R2 | Found while building: the approval check needs coverage the whole way through, and my first version assumed that and the point-in-time check always agreed. They do not, so approvals over a rights renewal returned a server error. | The reason is now `lapse` when the check at this moment passes but coverage was interrupted. | The three existing renewal tests in `rights-review.test.ts` caught it. |


### Observation on CI, increment 19

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-CI-O1 | One of two checks failed on `549fed4` (editing screens): `context-approvals.test.ts` "requires a creative review before generation is even considered" exceeded the 5 second test limit on the runner. That commit changed no API or database code. The same file takes 1.3 seconds locally and passed in every other run. Both checks passed on `941f557`. | None. Not a code change; I did not re-run or hide it. | **Not explained.** A slow runner is the likely cause, but I have not shown that. If it recurs, the test limit or the fixture cost needs looking at. |

### Follow-ups from the Codex reviews of `549fed4` and `941f557`

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-PE-R4 | P2 on `549fed4`: the screenplay and timeline editors stayed editable while a save was in flight, and closed when it finished, so anything typed after the request was built was lost while the page said "Saved". Confirmed. | The whole editor is disabled while a save runs (also the shot form). | Two browser tests slow the save by 1.5 s and check the fields are disabled; both fail without it (shown). |
| CM-PE-R5 | P2 on `549fed4`: the shot form sent the board's current version as its base, so if the board refreshed after someone else saved, the form wrote over their work without a conflict. Confirmed. | The form freezes the version it started from, taken with the instructions it loaded. | A browser test saves a newer version from outside, refreshes the board, then saves; it is refused and their note is kept. Fails without the fix (shown). |
| CM-PE-R6 | P2 on `549fed4`: the timeline's "this removes items" confirmation compared totals, so adding a caption hid the removal of a clip. Confirmed. | Removed items are counted by identity. | A browser test removes a clip and adds a caption and still gets the confirmation. Fails without the fix (shown). |
| CM-PR-R3 | P2 on `941f557`: with one grant for internal review and another for generation only, revoking the review grant gave an empty impact report and wrote no stale approvals, because only "no rights" counted as a loss, not "no rights for this use". Confirmed. | Losing the use counts as losing coverage in the impact report, the revoke step, the sweep and the check before a new grant (`lostCoverage`). | `rights-use.test.ts` covers impact and revocation with two grants. Fails with the old filter (shown). |

| CM-PE-R7 | P2 on `07bc8a5`: my fix for CM-PE-R5 took the newest version number from the server but kept the length the board had shown, so an instructions-only edit after someone else changed the length silently put the old length back. Confirmed; the new base made the conflict check pass. | The form takes length, words and base from the same version the server returns when it opens. | A browser test changes the length just as the form loads; saved length is the other person's. Returns 120 instead of 168 without the fix (shown). |

### Follow-ups from the Codex review of `1380acb` (authentication)

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-AU-R1 | P2: `bearer`/`BEARER` schemes skipped credential checking, so a valid credential got 401. HTTP scheme names are case-insensitive. Confirmed. | The scheme is matched in any case; the credential after it is still exact. | `auth.test.ts` tries all three cases and a changed secret; fails with the old match (shown). The test sign-in used only in development still matches `Bearer` exactly. |
| CM-AU-R2 | P2: expiry was judged at the time the request arrived, so one that waited for a database connection could be let in on a credential that ran out while it waited. Confirmed. | The time is read from the database when the lookup answers. | A test holds the only connection past the expiry and the request is refused; it was let in with the old timing (shown). |
| CM-AU-R3 | Found by me, from a flaky test, not by Codex: the two issuing routes sent their answer before the database transaction committed. A client could hold a token or an identity that was not yet saved, and if the commit had failed, would keep one that never existed. | Both routes now answer after the commit. I checked the other routes: none send inside a transaction. | A test makes every commit slow and looks from another connection the moment the answer arrives; it finds nothing with the old code (shown). |

| CM-PE-R8 | Found by CI on `efd2e3f` (both checks, same test), not by review: my CM-PE-R7 fix fills the length from the server when the shot's version arrives, which could overwrite a length typed in the meantime. It passed locally only because the fetch was fast. Confirmed. | The shot form is locked until its version has loaded. | A browser test slows the fetch, checks the field is locked and then keeps what is typed; fails without the lock (shown). All 29 browser tests pass with two workers, as CI runs them. |

### Accessibility scan, increment 22

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-AX-R1 | Caption clips on the timeline: white on `#a8802b`, contrast 3.6 to 1 against a 4.5 to 1 minimum. | Caption colour `#8a6a1a` (5.1 to 1). | The scan fails with the old colour (shown). |
| CM-AX-R2 | The project overview went from a level 1 heading straight to level 3. | Level 2. | The scan fails with the old heading (shown). |
| CM-AX-O1 | My first scan flagged a button at blended contrast while it was fading between ready and busy: a false alarm from timing, not a real colour. | Scans run with reduced motion, which switches the fade off. Not a rule being switched off. | Three runs in a row pass. A real contrast failure is still caught (CM-AX-R1). |

### Moving shots, increment 24

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-SM-R1 | A shot gets the next position by counting the shots in its scene. That is only right while positions have no gaps; moving a shot out leaves one, and the next new shot would take a position still in use and be refused by the unique index. | New shots take the position after the highest, not after the count. | A test fails with the old counting (shown). |
| CM-SM-R2 | My first test did not show the target-scene check mattered: a person assigned to one film, moving a shot to a scene in another film, got a "must be the same film" answer, which tells them the scene exists. | Both the shot and the target scene are authorized, so it answers like a missing scene. | The test fails without it (shown). |
| CM-SM-R3 | I first took a row lock in the specification code too. A specification needs a production context, and a shot with a context cannot move, so the lock protected nothing. | Reverted; the move route's own row lock is enough. | Left as a note, not a test: the in-the-same-instant case is argued, not timed. |
| CM-SM-F1 | Not built: a position inside the target scene, reordering within a scene, moving a shot that has work. | n/a | Open; moving shots with work needs a decision on marking their specs and takes stale. |

### Adding picture and sound, increment 25

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-TM-R1 | The rule for how many frames of picture or sound a file holds lived inside timeline assembly. A list that offered files would have needed a copy of it and could have drifted from what saving accepts. | One function, `framesAvailable`, is used by both. | A test places a file at the listed length (accepted) and one frame more (refused); it fails if the list used the container length instead (shown). |
| CM-TM-R2 | A timeline blocked by policy showed only "Fix the items listed", which tells a person nothing; with media now easy to add, blocks from rights are likelier. | The studio now shows each blocker and what to do about it. | Shown when a block occurs; not exercised by a browser test. |
| CM-TM-F1 | Not built: choosing where on a track to place a file, trimming the front of a file, still images, uploading from the timeline screen, file names. | n/a | Open. A person limited to some films cannot add media (CM-002-INC25-01). |

### Choosing who speaks a line, increment 26

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-SC-R1 | A line tied to a saved character showed "Spoken by a saved character (abcd1234)" with no way to change it or to give a line to a character at all; the editor could only carry such a line through unchanged. | A "Spoken by" choice on every line, filled from the film's cast. | Three browser tests, each failing without its piece (shown). |
| CM-SC-O1 | A line could be given to a character while still holding a typed speaker name, so it would have two answers to who speaks. | Choosing a character clears the typed name. | The test fails if the name is kept (shown). |
| CM-SC-F1 | Not built: creating a character from this screen; showing a character's rights state beside the name; a check in the browser that a line has a speaker before saving (the server's message appears beside the line instead). | n/a | Open. |

### People's sign-in, increment 27

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-SI-R1 | The state replay test first passed with the check removed, because the stand-in provider had already used the code up. | Test now offers a fresh valid code for the used or expired state, so only the state check can stop it. | Shown: both mutations now fail. |
| CM-SI-R2 | The first return-address mutation removed only the length check, which proved nothing. | Mutation redone on the real rule. The database also refuses an unsafe address. | Shown. |
| CM-SI-R3 | A director could list invitations in the mutation run without any test noticing, because the editor test was already stopped by access scope. | Added a director check. | Shown. |
| CM-SI-O1 | The algorithm allow-list (RS256, ES256) is not the only thing refusing `none` and shared-secret tokens: key matching refuses them too. | Both kept. | Two layers; removing the first alone is not caught by a test. |
| CM-SI-F1 | Not done: any real provider; studio sign-in page and company chooser; production entry point reading the settings; sending invitation email; audit trail of sign-ins; rate limiting beyond the open-attempt cap; owner ending another person's sessions; check that a chosen vendor reports `amr`. | n/a | Open. |

### Studio sign-in page and company chooser, increment 28

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-SS-O1 | A person who is the only member of a company where a second step is owed is placed in it automatically at sign-in, so the first screen would otherwise be an API refusal. | The studio checks this and shows a "needs a second sign-in step" screen with Sign in again and Choose another company. | Shown by a test that fails without it. |
| CM-SS-O2 | The tests' own canned replies first had the wrong shape for the project list and crashed the page; the browser's route announcer also has role alert, so alerts are pinned to the page's own main area. | Fixed in the tests. Not a product defect. | n/a |
| CM-SS-F1 | Not done: a browser test that goes through a real provider's page; a "you were signed out" notice when a session ends mid-use (the next request answers 401 and the page shows its own error); showing the invitation code for owners to create or withdraw invitations (the API exists, the screen does not); a screen to see open invitations. | n/a | Open. |

### Owner's invitation screens, increment 29

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-IS-R1 | **A real defect in increment 28.** A change sent with no body (Sign out, and now Withdraw) went to the server marked as JSON with nothing in it, which Fastify refuses with a 400. Sign out would have failed against a real server; my increment 28 tests answered it with canned replies, so they could not see it. | The studio's request helper sends an empty object when a change has nothing to send. | Found by the new withdraw test against the real dev server; the test fails without the fix (shown). Sign out itself is still only tested with canned replies. |
| CM-IS-O1 | Two behaviours first escaped the tests: a failed attempt leaving the earlier code on screen, and the box keeping the typed address after success. | One test added for both. | Shown. |
| CM-IS-F1 | Not built: which films an invitation grants; edit or resend; a list of current members and removing one; an email to the invitee. | n/a | Open. |

### The people in a company and removing them, increment 30

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-MB-R1 | An earlier rule (accepting an invitation refused anyone with any member row) would have made a removed person impossible to invite again. | A removed person is reinstated as the new invitation says; anyone still a member is still refused. | Shown: both mutations fail a test. |
| CM-MB-O1 | The owner check in the remove route runs before the lock that queues removals, so two owners removing each other pass it together. The last-owner count after the lock is what stops the second one. | Count taken after the lock; test removes each other concurrently and exactly one succeeds. | Shown: without the lock or the count the test fails. |
| CM-MB-F1 | Not built: changing a role or film access from the screen; a record of who removed whom and when (only the status changes); making a second owner except by invitation; removing a machine from this screen. | n/a | Open. |

### Identity provider vendor, increment 31

| ID | Evidence | Correction | Local verification / remaining limitation |
|---|---|---|---|
| CM-VP-O1 | Auth0 issuers end in a slash (`https://TENANT.REGION.auth0.com/`), and our issuer check is an exact match. Configured without the slash, sign-in refuses with an issuer mismatch. | Safe failure, so left as is; the setup guide says to include the slash. | Not tried against a real Auth0 tenant. |
| CM-VP-O2 | `amr` with `mfa` is documented by Auth0 but unproven for this tenant, and only appears when Auth0 itself asked for the second step (tenant policy "Always"). A tenant that makes the second step optional would leave owners unable to work. | Setup guide says to set the policy to Always and to check the token. | Open until the real test sign-in. |
| CM-VP-O3 | No production entry point read the OIDC settings, so even a configured Auth0 could not be used outside tests. | Added `main.ts` and `config.ts` (increment 32): checked settings, no test sessions, administrator database account refused, studio address required with sign-in on, return address must be on it, passwords never in errors. A provider's trailing-slash mismatch now says which way to write it. | Shown: 10 tests, 13 deliberate breaks all fail a test (4 survived at first and the tests were strengthened); the real entry point was started against the dev database with sign-in off and on. Not run against Auth0, not deployed. Still open: where it is hosted, and `main.ts` itself has no test beyond that manual start. |
