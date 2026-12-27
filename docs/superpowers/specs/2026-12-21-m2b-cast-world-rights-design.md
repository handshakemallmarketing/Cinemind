# M2b: cast, world and rights (design)

Status: DRAFT, builder-checked, awaiting owner approval. Builds on M2a (version registry, approvals, dependency graph).

## Intent and why
A director must be able to see who is cast, trust that every reference image is cleared for use, and know exactly which shots a casting or look change affects. M2a can say what goes stale when a script or shot changes; M2b adds the records that become versions (actors, characters, DNA, looks, voices, world) and the rights that gate them.

## Goals
- Rights records: what an asset or actor may be used for, where, until when, on what consent, and whether it has been revoked.
- Actors (synthetic or licensed) and characters (a role in one project played by an actor). Actor and agent identities stay in separate namespaces; an agent is never cast automatically.
- Versioned identity records (DNA, look, voice, world), each registered in the M2a registry so approvals and stale propagation work unchanged.
- Rights are enforced: a version cannot be approved while any reference has missing, expired or revoked rights. Revoking or expiring rights later marks the approvals that relied on them stale, with the reason.
- Exit test (master plan M2): an identity or wardrobe change invalidates exactly the shots that reference that version, and an earlier export stays reproducible.

## Non-goals
Provider binding or avatar IDs, voice cloning, dispatch and export blocking (AT-06 belongs to the provider and export milestones), story state and flashbacks (M2c), a cross-project reuse flow (the plan allows it opt-in; deferred), per-line script dependencies, 3D staging.

## Anti-goals
An approval that survives revoked rights; a real person's likeness or voice recorded without a documented basis; an agent appearing as an actor; one tenant seeing another's cast, rights or references.

## Constraints
Same as M2a: add-only migrations; tenant id and forced row-level security on every table; composite tenant foreign keys; append-only for versions, rights decisions and events (SELECT/INSERT grants only); one transaction per change; owner and director approve, editors propose; zero spend, no provider code, no outbound calls.

## Approaches
1. One generic record table with a kind and free-form JSON. Fast, but the database enforces nothing.
2. A table per record type, as in the plan's data model (about eight tables). Strictest, but every version type repeats the same wiring.
3. **Hybrid (chosen by the owner).** Typed tables for things with identity and rules (rights records, actors, characters, world entities); one `identity_versions` table with a kind (dna, look, voice, world) and a structured manifest, each row registered in the M2a registry.

The owner also chose to split the work: **b1** rights, actors, characters and DNA versions with enforcement; **b2** looks, voices, world entities and versions, plus a read-only cast and world page.

## Design (my calls; the owner confirmed the approach and the split, not these details)

### b1

**Rights.** `rights_records` is append-only: tenant, subject (an exact `asset_versions` row, or an actor; a re-uploaded file is new bytes and needs its own clearance), source, allowed purposes, allowed regions, term start and end, terms text, consent reference, created_by. Revocation is a separate append-only `rights_events` row (REVOKED, with reason). A rights record is *valid* at time T if it has no revoke event, T is within its term, and its subject matches. A reference asset version is *cleared* if it has at least one valid record. A licensed actor must also be cleared before any of its characters' versions can be approved; a synthetic actor needs no rights record (its reference assets still do). (My call: purposes and regions are stored and shown, but b1 checks only validity and term, because nothing dispatches yet.)

**Actors and characters.** `actors(id, tenant_id, identity_type CHECK synthetic|licensed, name, description, status)`; a licensed actor must be created with a rights record. `characters(id, tenant_id, project_id, actor_id, role_name, motivation, narrative_age, constraints)`. There is no agent type anywhere in these tables, so an agent cannot be an actor; a test pins this. (My call: an actor and a character are plain mutable-by-new-row records; edits create a new `identity_versions` row, not an update.)

**Identity versions.** `identity_versions(id, tenant_id, kind, subject_id, version_no, parent_version_id, manifest jsonb, reference_asset_ids uuid[]-style link table, hash)`. `subject_id` is the character (dna, look, voice) or world entity (b2). Each row registers in `artifact_versions` (kind extended to character_dna, look, voice, world) with `logical_id = subject_id`, so M2a's supersede-and-stale logic applies. The DNA manifest holds face and body description, hair, complexion, age portrayal and prohibited changes; the hash covers manifest and reference asset hashes.

**Edges.** Assets are not registry-tracked; replacing a reference means saving a new DNA version, which is what stales things. A shot that uses a character's DNA is linked with the existing `POST /dependencies` (edge `dna version → shot version`); b1 changes no shot code. The link is refused if the character's project differs from the shot's project. M2a's carry-forward moves the edge to each new DNA version, so a DNA change stales the shot, and re-saving or re-approving the shot needs no relink. (My calls.)

**Enforcement.** `POST /approvals` for an identity version fails with 409 RIGHTS_NOT_CLEARED naming each uncleared reference. When a rights record is revoked, every current approval of an identity version that relies on it (its reference asset versions, or its licensed actor, which reaches every character and version of that actor) gets a STALE event with reason "rights revoked", and so does every current approval downstream of those versions in the dependency graph (shots built on them), by the same walk M2a uses. A read-only impact report is available before revoking. No scheduler exists, so expiry works two ways: an identity version's approval is not *current* once any relied-on record's term has ended (computed at read time, so it takes effect at once), and `POST /rights/sweep` (owner or director, one tenant) writes the STALE events for expired terms so downstream shots go stale too. After rights are re-granted by a new record, the same version can be approved again with a new approval row (stale events are terminal for that approval only).

**API (b1, under /v1).** `POST /rights`, `POST /rights/:id/revoke`, `GET /assets/:id/rights`; `POST /actors`, `POST /projects/:id/characters`; `POST /characters/:id/dna-versions` (parent, manifest, reference asset ids, base version number for conflict checks); `GET /characters/:id` (latest version, approval and rights status). Roles: editors propose; owner and director approve and revoke rights.

### b2 (outline, designed in full when b1 ships)
Look (wardrobe and makeup, allowed scene range, evidence) and voice versions on the same table; `world_entities` and world versions (anchors, reference planes, conditions, evidence); a read-only cast and world page in the studio showing each item, its approval, its rights status and what depends on it.

## Tests (written first)
b1: DNA change stales only shots referencing that character (identity-change exit test); a new version carries edges forward; approving with an uncleared, expired or revoked reference is refused; revoking rights stales the approvals that relied on them and no others; expiry sweep does the same; an actor cannot be created as an agent type and agent IDs never resolve as actors; cross-tenant rights, actors and references are invisible and unlinkable; editors cannot approve or revoke; a failure part-way leaves no new version and no stale events; the impact report matches the effect.

## Left to the builder
Column types for manifest validation, index choices, response bodies, the exact asset-to-version link table shape.

## Calls made after the builder check (marked as mine)
Rights revocation and expiry go downstream to shots, not just the identity version; synthetic actors need no rights record; rights attach to exact asset versions; expiry is read-time plus a per-tenant sweep; shots link through the existing dependencies route; editors may propose actors and characters; re-approval at the same hash is allowed after rights are re-granted; the registry kind check is widened by an add-only migration.

## Open questions for the owner
- Should purposes and regions be enforced in b1 (my call: stored and shown only, enforced when dispatch exists)?
- Is "licensed actor must have a rights record at creation" right, or may it be added after as a draft state (my call: required at creation)?
