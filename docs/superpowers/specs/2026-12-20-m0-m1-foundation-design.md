# M0 and M1: baseline and studio foundation

Status: APPROVED by the owner on 2026-12-20.

## Intent
Cinemind turns a brief into a coherent film through a versioned plan: script, cast, shots, takes, and an edit list that points at immutable media. M0 and M1 build only that foundation, with no provider calls and no spend, so every later milestone (memory, gateway, providers) has something sound to stand on.

## Goals
- M0: confirm scope, threat model, decision records (ADR-001 to ADR-008), schemas and the zero-cost guardrails.
- M1: projects, scripts, scenes and shots with versioning; roles; a mock timeline; private asset storage.
- Exit evidence: create, edit and restore a project (AT-01); one company cannot see another's data (AT-02).

## Non-goals
Provider adapters, generation, the memory engine, audio, export, billing, the Elmina pilot, public release.

## Anti-goals
Any code path that can submit paid work. A "done" UI that hides unfinished filmmaking capability.

## Constraints
- Independent product and repository; the CRM is not touched.
- Multi-tenant from day one: tenant id on every table, row-level security, composite tenant-aware keys.
- Versions are immutable; edits create new versions; approvals bind a content hash.
- First release targets 16:9, 1080p, 24 fps, private exports only.
- Default global spend cap is 0.

## Approaches
1. **Modular monolith, TypeScript (Next.js plus API, Postgres, R2), as the plan specifies.** Matches the written spec and later milestones. Recommended.
2. Python service reusing the CRM's stack. Faster for this team's existing habits, but couples a film studio to a CRM holding customer money, and departs from the plan.
3. Start with the mock gateway and ledger only. Tackles the top risk (runaway cost) first, but needs the M1 data model underneath anyway.

Chosen by the owner on 2026-12-20: approach 1.

## Proposed M1 slices
1. Repo skeleton, CI, lint, types, secret scan.
2. Database: tenants, members, projects and project versions, scripts, scenes, shots, artifact version registry; migrations and RLS.
3. API: projects and scripts with idempotency keys and revision checks.
4. Private assets: signed upload, hash verification.
5. Studio UI: project home, screenplay, storyboard list, mock timeline; keyboard accessible.
6. Tests AT-01 and AT-02, with a network deny rule proving no outbound paid calls.

## Left to the builder
Exact API framework, ORM, test runner and auth provider, within the constraints above.

## Open questions for the owner
- (Resolved) Approach 1 confirmed.
- (Resolved) Repository stays public for now. No registers, Elmina research or provider terms are committed until it is made private.
- (Assumed, builder to confirm) The owner is the sole named sign-off for every gate until more are named.
