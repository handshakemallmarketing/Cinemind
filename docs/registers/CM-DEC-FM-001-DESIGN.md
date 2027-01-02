# CM-DEC-FM-001 (design only): Film Memory dependency graph

Status: **DESIGN. Nothing here is built.** Proposed for CM-013. CM-010 keeps the conservative behavior of migration 0060 until this is implemented *and independently verified*.

## What exists today (checked in code and tests, 2026-12-29)

Film Memory facts (`continuity_facts`: subject kind and ref, attribute, value, story time, origin, supersedes) carry person decisions (`continuity_fact_decisions`: approved / rejected / superseded; latest wins; a fact with none is only proposed). Migration 0060 puts an approved-fact snapshot into the manifest of film approval and render authorization (`production_film_memory(project)`). Result, shown by test C3: an approved superseding fact makes the film approval and render authorization invalid; a merely proposed fact changes nothing; re-deciding works. **The invalidation is film-wide**: the manifest has no notion of which shot, scene or character a fact touches. Individual shot approvals are *not* staled by a fact change.

## Goal

Know, for each fact, what depends on it, so a change reaches exactly the affected scenes, shots, artifacts and decisions, and nothing else, without ever weakening an approval or rewriting history.

## Model (additive)

- Nodes: fact, character identity (see CM-DEC-DNA-001), scene, shot version, artifact (render or asset version), decision (shot approval, film approval, render authorization), final manifest.
- `fact_dependencies(fact_id, dependent_kind, dependent_id, basis, scope, created_by, created_at)`; `scope` is one of `shot`, `scene`, `character_arc` (all shots with the character from story time T), `project`; `basis` is `explicit` (a person) or `derived` (computed from confirmed character links and story time) or `proposed` (shown, not binding).
- Fact state, per the existing decisions plus: **proposed** (no effect), **approved**, **superseded** (by an approved later fact; still readable), **historical** (story-time fact kept for provenance, no longer current), **conflicting** (two approved facts for one subject/attribute/time; blocks authorization until a person resolves).
- Affected set of a change = transitive closure over `confirmed`/`explicit`/`derived` edges; `proposed` edges are listed but do not invalidate.

## Rules

1. A fact change creates, in one transaction, an `invalidation_event` (fact, closure, reason) and stales the shot approvals in the closure. Nodes outside the closure keep approvals, assets, renders and generation spend already made.
2. **Approval integrity is not weakened.** Film approval and render authorization still hash a manifest; the manifest records the facts *and the per-shot fact versions each shot was approved against*. A shot approval whose fact versions changed is invalid by the same recomputation `production_valid_decision` already performs; nothing is "marked valid" by a flag. Selective regeneration means only stale shots need re-approval; the film approval and authorization still must be given again (the film changed).
3. **History is never invalidated.** Provenance of an artifact records the fact versions it was generated under; a later change makes the *decision* stale, not the *provenance record*.
4. Conflicting approved facts are refused at decision time by a DB trigger (same family as `production_decisions_check`), not only by the route.
5. Until this ships, the 0060 film-wide behavior stays: it over-invalidates (safe) but never under-invalidates.

## Migration impact on pre-0060 decisions

Pre-0060 decisions already stop matching because 0060 added `film_memory` to the manifest (demonstrated on a live decision in CM-010-POSTGRES-COMPATIBILITY.md; no real pre-0060 decision exists locally; staging was not inspected). The next manifest change (per-shot fact versions) invalidates again, once, every live film approval and render authorization; shot approvals are not affected unless their fact set changed. Plan: ship it with an owner announcement, rehearse on a restored copy, keep the previous manifest function in the migration history so the earlier hash can still be *explained* for historical decisions (not made valid).

## Acceptance tests (to write when built)

1. Fact on character A from story time T: only shots with A at or after T go stale; shots with B keep approvals.
2. Scene-scoped fact stales that scene's shots only.
3. Proposed fact: listed as a would-be-affected set, nothing stale.
4. Superseding approved fact: old fact readable as superseded; closure stale; history rows unchanged (counts equal before and after).
5. Conflicting approved facts: second approval refused with 409 (concurrent approvals: one wins).
6. After a change, film approval and render authorization invalid; re-approving only the stale shots then re-deciding the film works; unaffected shots were not re-approved.
7. Revoked or rejected fact removes its edges' effect (re-evaluated), history kept.
8. Two instances / racing: fact approval racing shot approval cannot leave a valid decision over a stale shot (DB-level, like A5g).
9. Tenant isolation; generation spend on unaffected shots is unchanged.
10. Rollback test: restore a pre-migration backup, decisions re-decided.

## Not decided (needs the owner)

Default scope when a person approves a fact without choosing one; whether `derived` edges may ever auto-stale a shot approval or must first be shown for confirmation (recommendation: derived edges stale, proposed do not).
