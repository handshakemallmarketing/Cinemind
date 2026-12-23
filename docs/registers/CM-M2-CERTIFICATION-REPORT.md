# CM M2 certification report — increment 1, 2026-12-22

**M2 NOT CERTIFIED.** No M3 live provider integration authorized. This is a reviewed implementation candidate, not independent certification.

Starting PR #4 head `71dfd8b3b62f7c3e3ca35339e777516104ab7cce`, main `1c5ee6c9dcb2d925dc951f853ff8d3085df9b28d`; baseline 104 unit/integration tests passed locally. Increment corrects specific defects in rights, authorization, dependency invalidation, budget numeric input, the historical registry and development configuration. Local 118/118 tests, typecheck pass; local browser suite blocked before execution by environment IPC. Remote CI and independent review required. See CM-DEFECT-REGISTER and CM-ACCEPTANCE-REGISTER.

Migration operations: additive backfill retains existing IDs and refuses conflicting hash/kind. Take an authorized database backup, restore into isolated environment, verify row counts/hash mapping, role with complete authorized visibility, migration ledger checksums and application regression tests before any real upgrade. Record old/new schema and verified backup identifiers. No real-data backup/restore or production migration was performed. Do not roll back by deleting/backdating source versions; restore rehearsed backup only with owner authorization if necessary.

Blocking gates: immutable production lineage and full manifest approval, strict Character DNA/looks/voice/world, correct rights purpose/territory/consent lifecycle, secure media lifecycle, real authentication and project/service authorization, persistent Film Memory, structured screenplay/shot compiler, unified production policy, persisted studio workflow, simulated durable gateway, deterministic private render and 60-second Elmina proof. Release branch governance also remains open. No real provider generation, credential creation, spend, deployment or merge performed.

## Increment 2 update — still M2 NOT CERTIFIED

Independent GitHub Actions on increment 1 `ad17ded3d9978e7cba6ab72f0ce4e69ba6bc42a5` ran lint/types, Vitest, secret scan and Playwright successfully. New independent review finding: scheduled renewal could revive an old approval after a gap. Increment 2 adds continuous-coverage checking and sweep persistence, and implements the draft-only immutable shot-context substrate. Isolated PostgreSQL 16.16 Vitest 123/123 passed, typecheck passed. No production approvals, provider calls, live credentials, deployment or merge. Frozen draft context is not proof of readiness, canonical production policy, Film Memory or export reproducibility. Remaining gates above remain open. Re-review and remote current-head CI required.

## Increment 3 update — still M2 NOT CERTIFIED

Both increment 2 GitHub CI runs completed successfully on exact head `c9119748c4137b14e12e07be62ac421235863bf1`. Independent Codex review identified a timing race between transaction BEGIN and approval lock acquisition. Increment 3 records the same effective database timestamp for approval evaluation and persistence, validates expiry after the lock, and aligns new rights grants/revocations. Both real-lock regression tests and all 125 local tests passed; typecheck passed. Current-head CI and independent review remain necessary. All previously identified mandatory M2 blockers remain open. No paid generation, credentials, merge or production deployment.

## Increment 4 update — still M2 NOT CERTIFIED

Both remote CI runs passed on exact increment 3 head `49d46cbaa70341c2f5566b2cb6bda801cf545fe8`. Corrected the local media verification/promotion race and DB rollback loss of the source. Local 127/127 tests, typecheck passed. This is byte-integrity only: actual media decoding, metadata, quarantine lifecycle, production-safe storage and worker isolation remain blocking. A database insert fault injection is not proof of process restart recovery. No live provider calls, generation, spend, deployment or merge.

## Certification-gate review — increment 18, 2026-12-23 — M2 NOT CERTIFIED

This is a self-review of the work against the twelve blocking gates and release governance listed above. It is not independent certification and it certifies nothing. Each gate is given one of three words: **Built** (the behaviour exists and is covered by tests I ran, but nobody independent has certified it), **Partial** (some of the gate is built, the rest is named), or **Open** (not built). No gate is marked certified.

Position reviewed: PR #4 head `549fed4`, 23 migrations (`0001`–`0023`), 285 Vitest tests in 32 files and 23 Playwright tests, all passing on a local PostgreSQL 16 with FFmpeg 6.1.1. GitHub Actions passed on `57141ff`, `807f5a8`, `ea51a70` and `d241f08`; it had not finished on `549fed4` when this was written. Independent review so far is the automated Codex reviewer only. No human independent reviewer has looked at this work.

| # | Gate | Word | What exists | What is missing |
|---|---|---|---|---|
| 1 | Immutable production lineage and full manifest approval | Partial | Frozen, append-only draft production contexts with exact input IDs and hashes (migration `0013`); approvals bound to a frozen context (`0015`); dependency graph with staleness. | The development dependency graph is still mutable, and no old graph can be assumed historically accurate. Final export is deliberately unavailable (`private_export` is always ineligible), so manifest approval for a finished film does not exist. |
| 2 | Strict Character DNA, looks, voice, world | Partial | `cm.character-dna.v1` validates identity, physical traits, age portrayal, references, performance, wardrobe, voice and pronunciations, prohibited changes. Film Memory holds character, prop, location and project facts over story time. | There is no separate look or world manifest beyond those two; not reviewed against the plan's wording. Expression and DNA follow-ups are listed in the defect register. |
| 3 | Correct rights purpose, territory and consent lifecycle | **Open, with a defect found in this review** | Rights records store purposes, regions, a term, and a consent reference. Term (start and end), revocation, lapse and renewal gaps are enforced and tested. | **Purposes and regions are stored and listed but nothing in the application checks them.** A grant for one purpose or one territory is treated as a grant for all. The consent reference is free text. There is no submission or verification workflow for rights. See CM-CR-R1. |
| 4 | Secure media lifecycle | Partial | Uploads are quarantined, size and SHA-256 checked, decoded with FFmpeg under a timeout, resource limits, a cleared environment and the `file` protocol only, and accepted only if they decode fully. Verdicts are append-only. Restart mid-verification resumes from saved state. | FFmpeg runs as a subprocess, not in an operating-system sandbox. Storage is a local-disk adapter only; there is no object-store adapter. No real-data backup or restore rehearsal has been done. |
| 5 | Real authentication and project/service authorization | Partial | Project-scoped membership with the same 404 for another project as for a missing one; removal applies on the next request; test bearer tokens are refused when `NODE_ENV=production`. | There is no real sign-in: no OIDC, no secure session cookies, no service identities, no revocation, no audit trail of sign-ins. Assets, actors and rights have no project owner. This gate is **Open** for authentication itself. |
| 6 | Persistent Film Memory | Built | Chronology, facts with origin and supersession, decisions, requests, snapshots, conflict blocking, a flashback case. | Not independently certified. |
| 7 | Structured screenplay and shot compiler | Built | Screenplay as scene, beat and line with stable IDs and per-revision change records; shot specifications citing exact element versions; targeted staleness when a cited line changes. | Not independently certified. |
| 8 | Unified production policy | Built | `cm.policy.v1`: eight decisions, one evaluator, evaluations persisted. | Not independently certified. `private_export` is intentionally ineligible, so that decision is untested against a real approval. |
| 9 | Persisted studio workflow | Partial | Studio screens read persisted data: screenplay, shots, timeline, renders, with editing for screenplay, shot length and instructions, timeline timing and captions. Keyboard, names and phone width have hand-written browser checks. | No automated accessibility scan. Picture and sound cannot be added to a timeline from the studio. No real sign-in. |
| 10 | Simulated durable gateway | Built | One simulated provider; a database check that no other provider can be named; zero spend ceiling the app role cannot raise; reservations counted under concurrency; leases, heartbeats, cancellation, dead-lettering; a job whose worker stopped mid-way is recovered without paying twice. | Not independently certified. The worker is started by the development server only, not by the real server. |
| 11 | Deterministic private render | Built | `cm.render.v1`: local FFmpeg, plan hashed, technical checks, captions as WebVTT, byte-identical rebuild on the same machine. One real defect (clips after the first vanished) was found by the 60-second fixture and fixed. | Reproducibility across different FFmpeg builds is **not claimed**. Local is 6.1.1 and CI is 8.0.1; they have not been compared. |
| 12 | 60-second Elmina proof | **Open** | A 60-second sequence of six scenes with synthetic placeholder clips runs end to end through every step above, at zero spend. | It proves the plumbing only. It uses no Elmina material and no authorized fixture media, and says nothing about what real providers can produce or about historical accuracy. It must not be described as the Elmina proof. |
| 13 | Release branch governance | **Open** (owner's) | CI runs lint, types, tests, a secret scan and Playwright on every push. | The repository is still public; the protection ruleset is not applied (needs account verification); the default-branch settings are the owner's to change. I cannot change repository settings. |

### Items found in this review

- **CM-CR-R1 (new, important).** Rights purposes and regions are never evaluated. This is the largest correctness gap I found. It matters most once a real export or a real provider exists, because that is where a grant for one use or one country must not cover another. Recorded in the defect and risk registers. No fix in this increment; it needs a decision on what "purpose" values exist and how a shot declares its intended use.
- The master register had not been updated since increment 2. It now matches this table.
- The acceptance register's earlier list of "outstanding mandatory matrix" items is partly out of date: restart recovery, private export manifest and reproduced film manifest now have passing tests (increments 12 to 15); the production-like backup restore, populated real-data rehearsal and purpose/territory items do not.

### What would let M2 be certified

1. Fix and test purpose and territory enforcement (gate 3), and decide how consent is proved.
2. Real authentication, service identities and revocation (gate 5), with no live credentials created by me.
3. An object-store adapter and an operating-system level boundary for media decoding (gate 4), plus a backup and restore rehearsal on a production-like copy.
4. Authorized fixture media for the Elmina sequence (gate 12), supplied by the owner, and a comparison of the render across FFmpeg builds (gate 11).
5. Repository governance applied by the owner (gate 13).
6. An independent human review of the exact final head, and CI green on it.

No paid generation, credential creation, spend, deployment, merge or repository-setting change was made. M3 remains blocked.
