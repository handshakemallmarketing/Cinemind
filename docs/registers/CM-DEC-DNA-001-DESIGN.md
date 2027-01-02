# CM-DEC-DNA-001 (design only): automatic character-to-shot association with human confirmation

Status: **DESIGN. Nothing here is built.** It is not a prerequisite for closing CM-010 and is proposed for CM-013. No code, migration or test in this branch depends on it.

## What exists today (checked in code, 2026-12-29)

A character's identity is frozen into a shot's context when a shot names it (`character_ids` in the shot spec, checked in `shot-spec.ts`). A change to Character DNA stales only shots that were explicitly linked through `POST /v1/dependencies` (`graph.ts`: `addDependency` stales the target shot's approval, `markStale` runs on a new version). Nothing links a character to a shot automatically, so a DNA change that reaches shots nobody linked reaches nothing (test C1 records this as an observation, C2 shows the linked case works). A character has one `role_name` and `narrative_age`; there is no alias list and no appearance variation.

## Goal

When a script or shot mentions a character, the system proposes the link, a person confirms or corrects it, and a DNA change then marks exactly the shots that depend on it. A wrong silent guess must be impossible.

## Model (additive)

- `character_identities`: stable id per character, never reused, survives rename. (Maps one to one onto today's `characters` row; the first migration only adds the stable id and backfills it.)
- `character_dna_versions`: immutable versions of appearance, voice, wardrobe, with `valid_from_story_time` / `valid_to_story_time` so age and appearance variations (child, adult, disguised) are separate versions of one identity, selected by the shot's story time or an explicit pick.
- `character_aliases`: alias text, language, kind (nickname, title, pronoun-free epithet), `status` (proposed / confirmed / rejected), who and when. **A rejected alias is remembered so it is never proposed again.**
- `shot_character_links`: shot version, character identity, DNA version used, `source` (explicit / proposed / manual), `status` (proposed / confirmed / rejected / unresolved), `evidence` (the script span or element version that triggered it, a score, never a bare name match), decided by, decided at. Append-only; a change is a new row that supersedes, so the association history is auditable.

## Rules

1. **No silent name matching.** A match is only ever a *proposal* with its evidence. Nothing proposed counts as a dependency. Only `confirmed` and the existing explicit links do.
2. **Unresolved is visible.** A mention that matches nothing, or several identities, becomes an `unresolved` row shown on the shot and on the film's readiness list. A film cannot be authorized while any shot in it has an unresolved mention (a new gate, additive).
3. **Many characters per shot**; one mention may resolve to several (a group) only by explicit person choice.
4. **Existing explicit associations are preserved** exactly: the migration copies each existing `character_ids` / dependency link as `source=explicit, status=confirmed`. The proposer never overrides or demotes them.
5. **Manual correction** at any time: re-point, remove, split, add. Each is a new row; the previous row stays.
6. **Selective invalidation.** A new DNA version marks stale only shots with a `confirmed` link to that identity whose link used the superseded version (or "current"). Shots with other characters, and unrelated shots, keep their approvals, their assets and their renders. Stale shots keep their history; approvals are not deleted, they stop being valid exactly as `production_valid_decision` already judges.
7. **Alias or merge of two identities** is a person's decision and itself re-evaluates the affected links (proposed, never auto-confirmed).
8. The proposer is a deterministic matcher first; if a model is ever used it is behind the disabled-by-default inference gate, its output is only a proposal, and it spends nothing in CM-010 or CM-011.

## Interaction with approvals (unchanged guarantees)

Film approval and render authorization keep hashing the manifest. The manifest gains the confirmed association set and the DNA version ids (a manifest change in a new migration, same pattern as 0060: decisions made before it stop matching and must be given again; see Migration).

## Acceptance tests (to write when built)

1. Two shots mention "Ama"; one proposal each; nothing is a dependency until confirmed; DNA change before confirmation stales nothing (and the shot shows an unresolved or proposed mention).
2. Confirm both; new DNA version stales exactly those two; a third shot with another character keeps approval.
3. Alias "the captain" proposed for two identities: both proposed, neither confirmed; shot unresolved until a person chooses.
4. Rejected alias is not proposed again after a rescan.
5. Group mention resolves only by explicit multi-choice.
6. Existing explicit link survives migration byte for byte (same shot, character, source explicit).
7. Age variation: shot at story time inside the child version's span uses that DNA version; changing the adult version stales nothing for it.
8. Manual re-point after confirmation: history shows both rows; the earlier shot approval is stale only if the DNA version differs.
9. Concurrency: confirmation racing a DNA change; a shot approval racing a confirmation (same DB-level refusal pattern as `production_decisions_check`, 409 not 500).
10. Tenant isolation and rights: associations never cross companies; an association does not grant rights over any asset.
11. Film with an unresolved mention cannot be authorized; resolved, it can.

## Migration considerations

Add-only tables and a backfill of explicit links; no existing table loses a column. The manifest change invalidates every live film approval and render authorization once (pre-existing decisions must be re-decided) and that must be announced to owners before it ships and rehearsed on a restored copy first. Rollback: the new tables can stay unused; the manifest function is replaced back (decisions made under the new manifest then stop matching, so rollback also requires re-deciding).

## Not decided (needs the owner)

Whether an unresolved mention should block *shot* approval or only film authorization; the matching evidence threshold; whether groups ("the villagers") are characters at all.
