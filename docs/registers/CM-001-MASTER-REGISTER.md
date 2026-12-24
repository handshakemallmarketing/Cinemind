# CM-001 Master Register — CM-002 remediation increment 1

Authoritative design: CINEMIND Engineering Master Plan v1.0. Governing remediation/certification mandate: [CM-002](https://github.com/handshakemallmarketing/Cinemind/pull/4#issuecomment-7951050688). Starting integrated main `1c5ee6c9cb2d925dc951f853ff8d3085df9b28d`; starting PR #4 `71dfd8b3b62f7c3e3ca35339e777516104ab7cce`. Date 2026-12-22. This increment is not certification.

| Gate | Status | Evidence / next blocker |
|---|---|---|
| M0/M1 | Merged baseline | Foundation; production authentication still absent. |
| M2a | Merged baseline | Version registry, dependency graph, approvals; the development graph is mutable. |
| M2b-1 | Built, in review (PR #4) | Rights guard, cast, character DNA, project-scoped access. Rights purpose and territory are enforced from increment 19 (CM-CR-R1). |
| CM-D09 | Partial, tested | Backfill of populated fixture and migration checksums; real backup and restore rehearsal not done. |
| CM-D10 | Partial, tested | Production test-token rejection, project-scoped membership; service identities and revocable credentials built and tested (increment 20); no sign-in for people yet, and no production credential exists. |
| M2b-2 | Partial | DNA validated; rights purpose and territory enforced; consent proof (evidence by hash, second-person check) built in increment 21; no document storage. |
| M2c | Built | Film Memory: chronology, facts, conflicts, flashback. |
| M2 compiler/policy | Built | Structured screenplay, shot specifications, unified policy `cm.policy.v1`, frozen production context. |
| Simulated gateway | Built | Zero-spend simulated provider, durable jobs, recovery. |
| Private render | Built | Timeline, deterministic render, technical checks; cross-FFmpeg reproducibility not claimed. |
| Studio on persisted data | Partial | Screens and editing for screenplay, shots, timeline captions and timing; automated accessibility scan passes (not an audit; no screen reader user has tried the tasks); no sign-in for people. |
| 60-second simulation | Built with placeholders only | Runs end to end with synthetic clips; not the Elmina proof. |
| Elmina proof | Open | Needs authorized fixture media from the owner. |
| Release governance | Open (owner's) | Repository public; no protection ruleset. |
| M3 | Blocked | No live credentials, submissions or paid calls; M2 not certified. |

The gate-by-gate review is in `CM-M2-CERTIFICATION-REPORT.md` ("Certification-gate review — increment 18"). **M2 is NOT CERTIFIED.**

Other registers in this directory govern defects, decisions, risks, acceptance, security, provider, Film Memory, Elmina pilot and certification. Do not convert a local test pass or a merged PR into a milestone certificate.

## CM-002 increment 2 — 2026-12-22

- Increment 1 commit `ad17ded3d9978e7cba6ab72f0ce4e69ba6bc42a5`; GitHub Actions 51063602245 succeeded (lint/typecheck, Vitest, secret scan, Playwright). Independent review raised a further scheduled-renewal expiry-gap finding; addressed in this increment, pending re-review.
- Added frozen draft shot context records in an independent append-only table; exact input IDs and hashes, parent revision, deterministic DB-created hash, same-project validation and tenant isolation. No production readiness/approvals exist for these records; development graph remains mutable and no old graph can be assumed historically accurate.
- Continuous rights coverage across approval creation to current evaluation prevents future-dated renewal reviving an approval after a gap; adjacent coverage remains valid. A sweep can persist original interrupted approval's staleness without staling newly reviewed approval.
- Local 123/123 Vitest tests pass (21 files) and typecheck passed. Remote CI/review required on this increment. M2 remains NOT CERTIFIED.

Owner confirmation (2026-12-23): the seven design choices CM-002-INC19-01, INC20-01, INC21-01, INC23-01, INC24-01, INC25-01 and INC26-01 are confirmed as built. See `CM-DECISIONS.md`. This does not change any gate: M2 stays NOT CERTIFIED.

Owner confirmation (2026-12-24): the newer design choices CM-002-INC26-01 to INC30-01 are confirmed as built. See `CM-DECISIONS.md`. This is not a code review and changes no gate: M2 stays NOT CERTIFIED.
