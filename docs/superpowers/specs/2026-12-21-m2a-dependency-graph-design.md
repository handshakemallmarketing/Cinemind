# M2a: versions, approvals and the dependency graph

Status: APPROVED by the owner on 2026-12-21 (per-line granularity deferred; only owner and director approve).

## Intent
When a director changes a script or a shot, the studio must say exactly which approved work is now out of date, and leave everything else approved. This slice builds the foundation for that: every version is registered, approvals are recorded against a version's hash, and dependencies between versions are stored so a change can mark its dependants stale. Cast, world, rights and story state (M2b, M2c) build on it.

## Goals
- Register every script, shot and project version in the version registry when it is created.
- Record approvals as immutable decisions bound to a version hash, with a separate append-only history of later state changes (stale, revoked).
- Store dependency edges between versions with a reason, reject cycles, and report impact before a change commits.
- On a new version, mark the approvals of everything downstream stale in the same transaction, with the cause and a reason.
- Exit evidence (AT-04): change an upstream version; the correct descendants go stale; an independent approved shot stays approved.

## Non-goals
Per-line script granularity (the plan's "line 17" needs script lines, which come with the screenplay structure; this slice tests with whole script versions), cast and world records, rights, story state and flashbacks, agent principals, regeneration of stale work, UI beyond a read-only impact list.

## Anti-goals
Silent staleness (a flag with no reason), a graph that can be half-updated after a failure, an approval that survives a changed hash.

## Constraints
- Add-only migrations; version and approval tables are append-only for the app role.
- Tenant isolation as in M1: tenant id on every table, composite tenant keys, forced row-level security.
- One transaction per change; edges and staleness never partially applied.
- Roles: only owner and director may approve or revoke. Editors may propose and add edges. (The plan's agent principals are out of scope.)
- Zero spend: no provider code.

## Approaches
1. **Propagate on write (chosen by the owner).** Walk the graph when a new version is saved and mark downstream approvals stale in the same transaction, recording why. Impact report before commit.
2. Derive staleness on read. Rejected: every screen pays for a walk, and the reason would have to be reconstructed.
3. Keep the graph in memory. Rejected: lost on restart and wrong with more than one server.

## Design (my calls, to be confirmed)
**Registry.** `artifact_versions` gains `logical_id` (the script, shot or project it belongs to), `version_no`, and `kind`. Existing routes register a row whenever they create a version. The latest version of a logical artifact is the highest `version_no`; older ones are superseded.

**Edges.** `dependencies(tenant_id, from_version_id, to_version_id, edge_type, reason)`: the dependent is `to`, the thing it depends on is `from`. Unique on (tenant, from, to, edge_type); `from <> to`; composite foreign keys into the registry. A cycle check runs on insert, under a per-tenant advisory lock so two inserts cannot create a cycle between them.

**Approvals.** `approvals` is immutable: subject version, hash, decision (APPROVED, REJECTED, HELD), reviewer, role, scope, constraints, optional expiry. `approval_events` is append-only: STALE or REVOKED with a reason and the version that caused it. An approval is current only if it is APPROVED, not expired, and has no later STALE or REVOKED event. A decision is refused if the supplied hash is not the version's hash.

**Impact.** When version V' of a logical artifact is registered, the previous latest version V is superseded. Every version reachable from V along edges (transitively, diamonds counted once) is a dependant; their current approvals get a STALE event naming V' as the cause. Versions that do not depend on V are untouched.

**API (all under /v1, tenant from the session).**
- `POST /dependencies` and `GET /artifact-versions/:id/impact` (read-only report: who would go stale)
- `POST /approvals` (owner or director; hash must match), `POST /approvals/:id/revoke`, `GET /artifact-versions/:id/approvals`
- Existing version-creating routes call the same registry-and-propagate function.

## Tests (the builder writes these first)
Change an upstream version: dependants go stale, independent shot stays approved (AT-04); diamond graph marks each dependant once; a cycle is rejected; wrong hash is refused; editor cannot approve; expired approval is not current; tenant B cannot see or link tenant A's versions; a failure part-way leaves no stale flags; the impact report matches what then happens.

## Left to the builder
Query shapes, index choices, exact response bodies.

## Open questions for the owner
- (Resolved) Per-line script granularity is deferred.
- (Resolved) Only owner and director approve.
