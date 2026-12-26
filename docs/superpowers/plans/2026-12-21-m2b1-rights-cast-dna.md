# M2b-1 Rights, Cast and DNA Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record rights, actors, characters and versioned character DNA; refuse to approve DNA whose references or licensed actor lack valid rights; and make a rights revocation or expiry stale the affected approvals and the shots built on them.

**Architecture:** Add-only migrations for typed tables (rights, actors, characters) and one `identity_versions` table. Every DNA version registers in the M2a registry (`kind = 'character_dna'`), so M2a's supersede, carry-forward and stale propagation apply unchanged. A new `rights.ts` module owns "is this cleared" and the rights-driven stale walk.

**Tech Stack:** As M1/M2a (Node 22, TypeScript, Fastify, `pg`, Vitest, Postgres 16).

**Spec:** `docs/superpowers/specs/2026-12-21-m2b-cast-world-rights-design.md` (b1 only; looks, voices and world are b2).

## Global Constraints

- Add-only migrations in `packages/db/migrations/`, numbered after `0009`; never edit an earlier one. Widening the registry `kind` check is done by dropping and re-adding that one constraint.
- Tenant id on every table; composite `(tenant_id, id)` foreign keys; forced RLS with the M1 policy; app role gets only the grants the code uses (rights, rights events, identity versions: SELECT, INSERT).
- Tenant and principal come from the session only; roles are read from `members` on each request.
- Owner and director approve, create and revoke rights; editors may create actors, characters and DNA versions. All three roles may read.
- A licensed actor must be created with a rights record. A synthetic actor needs none. No agent type exists in actor tables.
- Rights attach to an exact `asset_versions` row or to an actor. Valid at time T means: not revoked, `term_start <= T`, and `T < term_end` (a null end means no end).
- Purposes and regions are stored and returned but not enforced.
- One transaction per change; the shared tenant advisory lock `deps:<tenantId>` serialises saves, approvals, revocations and sweeps.
- Zero spend: no provider code, no outbound calls.
- Tests run serially against the shared test database.

## Review Focus

- A term that ends exactly now is not valid; one that starts exactly now is (Task 1).
- `term_end` before `term_start`, a rights record naming both or neither subject, or an unknown subject: 422/404 with no row (Task 1).
- A reference asset version from another tenant: 404 and nothing recorded (Task 2).
- Saving DNA from an out-of-date base version: 409 REVISION_CONFLICT, no row (Task 2).
- Approving DNA that has no references: refused with a reason, not silently cleared (Task 3).
- A second valid record for the same asset keeps an approval current after the first is revoked (Task 4).
- Revoking twice, or sweeping twice: no duplicate stale events (Task 4).
- Linking a character's DNA to a shot in another project: 409, no edge (Task 5).

---

### Task 1: Rights, actors and characters

**Files:**
- Create: `packages/db/migrations/0010_cast_rights.sql`, `apps/api/src/rights.ts`, `apps/api/src/routes/rights.ts`, `apps/api/src/routes/cast.ts`
- Modify: `apps/api/src/server.ts` (register `registerRights`, `registerCast`)
- Test: `apps/api/test/rights.test.ts`, `apps/api/test/cast.test.ts`

**Interfaces:**
- Consumes: `authorize`, `requireSession`, `Ctx` from `routes/projects`; `withTenant`; `Problem`.
- Produces: tables `actors`, `characters`, `rights_records`, `rights_events`; `export type Subject = { kind: "asset_version" | "actor"; id: string }`; `export async function isCleared(c: PoolClient, subject: Subject, now: Date): Promise<boolean>`; routes `POST /v1/rights`, `GET /v1/asset-versions/:id/rights`, `POST /v1/actors`, `POST /v1/projects/:id/characters`.

- [ ] **Step 1: Write failing tests.** In `rights.test.ts` (names are the test names): "a record is valid from its start and not at its end" (term_end exactly now → `isCleared` false; term_start exactly now → true); "a revoked record is not valid"; "a record naming both or neither subject is refused with 422"; "term_end before term_start is refused with 422"; "a subject in another tenant is a 404 and writes nothing"; "an editor cannot create rights (403) but can read them". In `cast.test.ts`: "a licensed actor needs a rights record at creation (422 without, 201 with, and the record exists)"; "a synthetic actor is created without one"; "identity_type other than synthetic or licensed (including 'agent') is refused with 422 and the table rejects it"; "an editor can create an actor and a character"; "a character must use an actor in the same tenant and a project in the same tenant"; "another tenant cannot see the actor or character".
- [ ] **Step 2: Run to verify they fail** (`pnpm vitest run apps/api/test/rights.test.ts apps/api/test/cast.test.ts`; expect failures for missing routes and tables).
- [ ] **Step 3: Write `0010_cast_rights.sql`.** `actors(id, tenant_id, identity_type CHECK IN ('synthetic','licensed'), name NOT NULL, description, status NOT NULL DEFAULT 'active', created_at, created_by, UNIQUE(tenant_id,id))`; `characters(id, tenant_id, project_id, actor_id, role_name NOT NULL, motivation, narrative_age, constraints jsonb DEFAULT '{}', created_at, created_by, composite FKs to projects and actors, UNIQUE(tenant_id,id))`; `rights_records(id, tenant_id, asset_version_id NULL, actor_id NULL, source NOT NULL, purposes text[] NOT NULL DEFAULT '{}', regions text[] NOT NULL DEFAULT '{}', term_start timestamptz NOT NULL DEFAULT now(), term_end timestamptz NULL, terms text, consent_ref text, created_at, created_by, composite FKs, CHECK exactly one of asset_version_id/actor_id is set, CHECK term_end IS NULL OR term_end > term_start, UNIQUE(tenant_id,id))`; `rights_events(id, tenant_id, rights_id, kind CHECK = 'REVOKED', reason NOT NULL, created_at, created_by)`. Also `CREATE UNIQUE INDEX ... ON asset_versions (tenant_id, id)` if not already present (needed for the composite FK). RLS, FORCE RLS and the tenant policy on all four; grants: actors and characters SELECT, INSERT; rights tables SELECT, INSERT.
- [ ] **Step 4: Implement** `isCleared` in `rights.ts` (one query: a rights record for the subject with no event and the term test against the passed `now`); `registerRights` with `POST /v1/rights` (owner/director; body `{subject:{kind,id}, source, purposes?, regions?, term_start?, term_end?, terms?, consent_ref?}` → 201 `{id}`) and `GET /v1/asset-versions/:id/rights` (all roles; rows with `valid` and `revoked` booleans); `registerCast` with `POST /v1/actors` (editor and up; body `{identity_type, name, description?, rights?}`; a licensed actor requires `rights` in the same shape as above minus subject and creates actor and record in one transaction) and `POST /v1/projects/:id/characters` (body `{actor_id, role_name, motivation?, narrative_age?, constraints?}` → 201 `{id}`). Validation errors are 422 INVALID; missing subjects 404 NOT_FOUND.
- [ ] **Step 5: Run the two test files and `pnpm typecheck`;** expected all pass.
- [ ] **Step 6: Commit** (`git add -A && git commit -m "Add rights records, actors and characters"` with the two trailer lines).

### Task 2: Character DNA versions

**Files:**
- Create: `packages/db/migrations/0011_identity_versions.sql`
- Modify: `apps/api/src/graph.ts` (`Kind` adds `"character_dna"`), `apps/api/src/routes/cast.ts`
- Test: `apps/api/test/dna.test.ts`

**Interfaces:**
- Consumes: `registerVersion(c, {tenantId, principalId, kind, logicalId, versionNo, hash})` (kind now includes `"character_dna"`); `authorize`.
- Produces: tables `identity_versions`, `identity_version_refs`; `POST /v1/characters/:id/dna-versions`; `GET /v1/characters/:id`.

- [ ] **Step 1: Write failing tests** in `dna.test.ts`: "saving DNA registers a version with kind character_dna, version_no 1, and a hash that changes when the manifest or a reference changes"; "a second save with base_version 1 supersedes the first (version_no 2) and a save with base_version 1 again is 409 REVISION_CONFLICT with no row"; "a reference asset version from another tenant is 404 and nothing is recorded"; "a parent_version_id of another character is 422"; "GET /v1/characters/:id returns the latest version, its references and the actor"; "an editor can save DNA".
- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Migration `0011`.** Drop and re-add `artifact_versions_kind_check` (verify the existing constraint name with `\d artifact_versions`) allowing `project, script, shot, character_dna`. `identity_versions(id, tenant_id, kind CHECK = 'character_dna', character_id, version_no, parent_version_id NULL, manifest jsonb NOT NULL, artifact_version_id NOT NULL, hash NOT NULL, created_at, created_by, composite FKs to characters and artifact_versions, UNIQUE(tenant_id, character_id, version_no))`; `identity_version_refs(tenant_id, identity_version_id, asset_version_id, PRIMARY KEY(identity_version_id, asset_version_id), composite FKs)`. RLS and tenant policy on both; grants SELECT, INSERT.
- [ ] **Step 4: Implement** `POST /v1/characters/:id/dna-versions` (editor and up; body `{base_version: number, parent_version_id?, manifest: object, reference_asset_version_ids: string[]}`): take the `deps:<tenantId>` lock, check `base_version` equals the character's latest `version_no` (0 when none) else 409 REVISION_CONFLICT, resolve every reference through RLS (404 if any is missing), compute `hash` as SHA-256 of canonical JSON of `{manifest, refs: sorted asset sha256s}`, insert, then call `registerVersion` with `logicalId = character id`, store its id in `artifact_version_id`. Return 201 `{id, version_id, version_no}`. Add `GET /v1/characters/:id` returning `{character, actor, latest}` where `latest` is `null` or `{version_id, version_no, manifest, references: string[], hash}`.
- [ ] **Step 5: Run `dna.test.ts`, the full `pnpm vitest run`, and `pnpm typecheck`;** expected all pass (M2a registry tests must still pass with the widened check).
- [ ] **Step 6: Commit** ("Add character DNA versions").

### Task 3: Rights enforced at approval and at read time

**Files:**
- Modify: `apps/api/src/rights.ts`, `apps/api/src/graph.ts` (`isCurrentApproval`), `apps/api/src/routes/approvals.ts`
- Test: `apps/api/test/rights-enforcement.test.ts`

**Interfaces:**
- Consumes: `isCleared`, tables from Tasks 1 and 2.
- Produces: `export type Uncleared = { subject: Subject; reason: "no_valid_rights" | "no_references" }`; `export async function unclearedFor(c: PoolClient, artifactVersionId: string, now: Date): Promise<Uncleared[]>` (empty for any registry kind other than `character_dna`; for DNA: each reference asset version without a valid record, the actor when `identity_type = 'licensed'` and not cleared, and `no_references` with the version's own id when it has no references).

- [ ] **Step 1: Write failing tests** in `rights-enforcement.test.ts`: "approving DNA with a cleared reference succeeds"; "approving DNA with an uncleared reference is 409 RIGHTS_NOT_CLEARED and the body lists that reference, and no approval row exists"; "approving DNA with no references is refused with reason no_references"; "a licensed actor without valid rights blocks approval; a synthetic actor does not"; "an approval stops being current the moment a relied-on term ends (list shows current false) with no sweep"; "a script or shot approval is unaffected by rights"; "after rights are re-granted by a new record, the same DNA version can be approved again".
- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement** `unclearedFor` per the interface. In `POST /v1/approvals`, after the hash check and while holding the tenant lock, when `decision = APPROVED` call `unclearedFor` and throw `Problem(409, "RIGHTS_NOT_CLEARED", ..., detail)` with the list in a `uncleared` extension field (add it to the problem+json body if `Problem` has no extras field; keep existing error shape otherwise). In `isCurrentApproval`, additionally return false when `unclearedFor(subject version, now)` is non-empty. Apply the same rule to the `current` field in the approvals list.
- [ ] **Step 4: Run the new file and the full suite;** expected all pass.
- [ ] **Step 5: Commit** ("Enforce rights when approving identity versions").

### Task 4: Revocation, sweep and impact

**Files:**
- Modify: `apps/api/src/rights.ts`, `apps/api/src/graph.ts` (extract the shared stale-writing step), `apps/api/src/routes/rights.ts`
- Test: `apps/api/test/rights-propagation.test.ts`

**Interfaces:**
- Consumes: `impactOf(c, versionId)` and `markStale` logic from `graph.ts`; `unclearedFor`.
- Produces: `export async function staleForRights(c: PoolClient, a: { tenantId: string; principalId: string; versionIds: string[]; reason: string; now: Date }): Promise<number>` (writes one STALE event per current approval of each given version and of everything downstream, each once, returns how many; the cause is null); `POST /v1/rights/:id/revoke` → `{revoked: true, staled: number}`; `GET /v1/rights/:id/impact` → `{versions: ImpactRow[]}`; `POST /v1/rights/sweep` → `{staled: number}`. In `graph.ts` export a `staleApprovalsOf(c, tenantId, principalId, versionIds, causeId | null, reason)` helper that `markStale` and `staleForRights` both call, so there is one place that writes STALE events.

- [ ] **Step 1: Write failing tests** in `rights-propagation.test.ts`: "revoking the only rights record of a reference marks the DNA approval stale with reason 'rights revoked' and every approved shot linked to that DNA stale, and leaves an unrelated shot and an unrelated DNA approved"; "revoking one of two valid records for the same asset changes nothing"; "revoking an actor's rights reaches every character and version of that actor"; "the impact report before revoking lists exactly the versions that then go stale"; "revoking twice is 409 on the second with no extra events"; "an owner or director can revoke, an editor gets 403"; "sweep marks approvals whose term has ended stale with reason 'rights expired', and running it twice adds nothing"; "revoke and sweep sent at once write each stale event once".
- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement.** Revoke: owner/director, take the tenant lock, 409 STATE_CONFLICT if the record already has a REVOKED event, insert the event, find identity versions that reference the subject (or whose character's actor is the subject), keep those for which `unclearedFor(..., now)` is now non-empty, then `staleForRights` with reason `rights revoked`. Impact: same selection without writing, returning the identity versions plus their downstream rows. Sweep: owner/director, tenant lock, find DNA versions with a current (event-free, unexpired) APPROVED approval and non-empty `unclearedFor`, call `staleForRights` with reason `rights expired`. Route-level reasons are plain sentences.
- [ ] **Step 4: Run the new file, the full suite and `pnpm typecheck`;** expected all pass.
- [ ] **Step 5: Commit** ("Stale approvals when rights are revoked or expire").

### Task 5: Shot links and the exit test

**Files:**
- Modify: `apps/api/src/graph.ts` (`addDependency`)
- Test: `apps/api/test/identity-impact.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `addDependency` refuses with 409 STATE_CONFLICT (message "That character belongs to a different project") when the `from` version is `character_dna` and the `to` version is a `shot` whose project differs from the character's.

- [ ] **Step 1: Write failing tests** in `identity-impact.test.ts`: "linking DNA to a shot in the same project works; in another project is 409 and writes no edge"; "saving a new DNA version marks only the shots linked to that character stale (identity-change exit test), leaving a shot linked to another character approved"; "re-approving the stale shot after the DNA change keeps working and a second DNA change stales it again (edges carried forward)"; "an actor cannot be created or resolved as an agent: identity_type 'agent' is refused and no route accepts an agent id where an actor id is expected"; "tenant B cannot link, approve or read tenant A's DNA, rights or actors".
- [ ] **Step 2: Run to verify the cross-project and cross-tenant tests fail** (the others may already pass).
- [ ] **Step 3: Implement** the project check inside `addDependency`, after the lock, using `characters.project_id` for the DNA version's character and the shot's scene's project.
- [ ] **Step 4: Run the full suite, `pnpm typecheck` and `pnpm playwright test --trace off`** (`CHROMIUM_PATH=/opt/pw-browsers/chromium`); expected all pass.
- [ ] **Step 5: Commit** ("Guard shot links to the character's project; add identity-change tests").

## Self-review notes
- Spec coverage: rights records (T1), actors/characters and agent namespace (T1, T5), DNA versions and registry (T2), enforcement and read-time expiry (T3), revocation, downstream reach, actor-wide reach, sweep and impact (T4), shot link rule, exit test, tenant isolation (T5). b2 items are not planned here.
- The exports-stay-reproducible half of the exit criterion needs exports, which do not exist yet; it is not tested in b1.
