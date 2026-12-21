# M2a Dependency Graph Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Register every version, record hash-bound approvals, store dependencies, and mark exactly the downstream approvals stale when an upstream version changes.

**Architecture:** Extend the M1 Postgres schema with add-only migrations. One function, `registerVersion`, is called by every route that creates a version; it supersedes the previous version and propagates staleness in the same transaction.

**Tech Stack:** As M1 (Node 22, TypeScript, Fastify, `pg`, Vitest, Postgres 16).

**Spec:** `docs/superpowers/specs/2026-12-21-m2a-dependency-graph-design.md`

## Global Constraints

- Add-only migrations in `packages/db/migrations/`, numbered after `0006`; never edit an earlier one.
- Tenant id on every table; composite `(tenant_id, id)` foreign keys; forced RLS with the same policy as M1; app role gets only the grants the code uses (append-only tables get SELECT, INSERT).
- Tenant and principal come from the session only; roles read from `members` on each request.
- Only `owner` and `director` approve or revoke; `editor` may add dependencies.
- One transaction per change; no partial staleness.
- Zero spend: no provider code.
- Tests run serially against the shared test database (`vitest.config.ts`).

## Review Focus

- Approving with a hash that is no longer the version's hash (the version changed a moment ago): refused with 409, never recorded (Task 3).
- Two identical dependency inserts at once: one succeeds, the other 409; never a duplicate row (Task 2).
- Two inserts that together would form a cycle, sent at once: at most one succeeds (Task 2).
- Approval whose expiry is exactly now: not current (Task 3).
- Revoking an approval twice, or one already stale: succeeds once, then 409 with no extra history row (Task 3).
- An edge naming a version from another tenant: 404 and no row (Task 2).

---

### Task 1: Version registry

**Files:**
- Create: `packages/db/migrations/0007_registry.sql`, `apps/api/src/graph.ts`
- Modify: `apps/api/src/routes/projects.ts`, `apps/api/src/routes/scripts.ts`, `apps/api/src/routes/shots.ts`
- Test: `apps/api/test/registry.test.ts`

**Interfaces:**
- Produces: `registerVersion(c: PoolClient, v: { tenantId: string; principalId: string; kind: "project" | "script" | "shot"; logicalId: string; versionNo: number; hash: string }): Promise<{ id: string; supersededId: string | null }>`. Migration adds `artifact_versions.logical_id uuid`, `kind text`, `version_no int`, unique `(tenant_id, logical_id, version_no)`, and `GET /v1/artifact-versions?logical_id=` returning `[{id, kind, version_no, hash}]` ordered by `version_no`.

- [ ] **Step 1: Write failing test** `registry.test.ts`: creating a project, two script versions and two shot versions yields registry rows with `version_no` 1 and 2 per logical id and hashes equal to the stored version hashes; `supersededId` of version 2 equals version 1's id.
- [ ] **Step 2: Run** `pnpm vitest run apps/api/test/registry` → FAIL.
- [ ] **Step 3: Implement** the migration (nullable columns first, then NOT NULL for new rows only via CHECK on `kind`), `registerVersion`, the list route, and the calls in the three routes' version-creating code.
- [ ] **Step 4: Run** → PASS; run the full suite and confirm M1 tests still pass.
- [ ] **Step 5: Commit** `git commit -m "Register every version in the registry"`.

### Task 2: Dependency edges with cycle check

**Files:**
- Create: `packages/db/migrations/0008_dependencies.sql`, `apps/api/src/routes/dependencies.ts`
- Modify: `apps/api/src/graph.ts`, `apps/api/src/server.ts`
- Test: `apps/api/test/dependencies.test.ts`

**Interfaces:**
- Consumes: `registerVersion`.
- Produces: `addDependency(c, d: { tenantId; principalId; fromVersionId; toVersionId; edgeType: string; reason: string }): Promise<{ id: string }>`, throwing `Problem(409,"CYCLE")` for a cycle and `Problem(409,"STATE_CONFLICT")` for a duplicate; `POST /v1/dependencies` (`{from, to, edge_type, reason}` → 201 `{id}`). Table `dependencies(id, tenant_id, from_version_id, to_version_id, edge_type, reason, created_at, created_by)`, unique `(tenant_id, from_version_id, to_version_id, edge_type)`, `CHECK (from_version_id <> to_version_id)`.

- [ ] **Step 1: Write failing tests:** a→b then b→a is 409 CYCLE; a→a is 422; the same edge twice is 409; an edge naming tenant A's version from tenant B is 404 and writes nothing; two identical inserts at once give one 201 and one 409; two inserts that would form a cycle together (a→b and b→a at once) give at most one 201.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `addDependency` taking `pg_advisory_xact_lock(hashtext('deps:' || tenant))`, then a recursive-CTE reachability check from `to` back to `from`; map the unique violation to 409.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "Dependency edges with cycle check"`.

### Task 3: Approvals and their history

**Files:**
- Create: `packages/db/migrations/0009_approvals.sql`, `apps/api/src/routes/approvals.ts`
- Modify: `apps/api/src/graph.ts`, `apps/api/src/server.ts`
- Test: `apps/api/test/approvals.test.ts`

**Interfaces:**
- Produces: tables `approvals(id, tenant_id, subject_version_id, hash, decision in ('APPROVED','REJECTED','HELD'), reviewer_id, role, scope, constraints jsonb, expires_at, created_at)` and `approval_events(id, tenant_id, approval_id, kind in ('STALE','REVOKED'), reason, cause_version_id, created_at, created_by)`, both append-only for the app role; `isCurrentApproval(c, approvalId: string, now: Date): Promise<boolean>`; `POST /v1/approvals` (`{subject_version_id, hash, decision, scope?, expires_at?}` → 201), `POST /v1/approvals/:id/revoke` (→ 200), `GET /v1/artifact-versions/:id/approvals` (→ list with `current: boolean`).

- [ ] **Step 1: Write failing tests:** matching hash approves (201); a hash that is no longer the version's hash → 409 and no row; an editor → 403; expiry exactly now → `current` false; revoke → `current` false; a second revoke → 409 with exactly one REVOKED event; revoking a stale approval → 409.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** the migration, routes and `isCurrentApproval` (APPROVED, `expires_at` null or in the future, no later STALE or REVOKED event).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "Approvals with append-only history"`.

### Task 4: Stale propagation and impact report

**Files:**
- Modify: `apps/api/src/graph.ts`, `apps/api/src/routes/dependencies.ts`
- Test: `apps/api/test/propagation.test.ts`

**Interfaces:**
- Consumes: `registerVersion`, `addDependency`, `isCurrentApproval`.
- Produces: `impactOf(c, versionId: string): Promise<Array<{ versionId: string; kind: string; logicalId: string; hasCurrentApproval: boolean }>>` (transitive dependants, each once); `registerVersion` now also writes a STALE event (reason `"upstream changed"`, `cause_version_id` = the new version) for every current approval on each dependant of the superseded version; `GET /v1/artifact-versions/:id/impact` returns `impactOf`.

- [ ] **Step 1: Write failing tests (AT-04):** script v1 with shots A (depends on it, approved) and B (no dependency, approved); saving script v2 makes A's approval stale with cause v2 and leaves B's current; a diamond (script → two scenes → one shot) records one STALE event for the shot; a failure injected inside propagation leaves no new version and no STALE events; the impact report taken before saving lists exactly the versions that then go stale.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** `impactOf` as a recursive CTE over `dependencies` from the superseded version, and call it from `registerVersion`.
- [ ] **Step 4: Run** the whole suite → PASS.
- [ ] **Step 5: Commit** `git commit -m "Mark downstream approvals stale on new versions"`.

### Task 5: Read-only impact list in the studio

**Files:**
- Modify: `apps/studio/app/projects/[id]/page.tsx`
- Create: `apps/studio/components/Impact.tsx`
- Test: `tests/e2e/impact.spec.ts`

**Interfaces:**
- Consumes: `GET /v1/artifact-versions/:id/impact`, `GET /v1/artifact-versions?logical_id=`.
- Produces: `Impact({ versionId }: { versionId: string })` rendering a list with a polite status line ("Nothing depends on this version." or "N items would go stale.").

- [ ] **Step 1: Write failing test:** Playwright opens a project whose script has one dependant and sees "1 items would go stale" in the status region.
- [ ] **Step 2: Run** `pnpm playwright test tests/e2e/impact.spec.ts` → FAIL.
- [ ] **Step 3: Implement** the component and place it under the screenplay section.
- [ ] **Step 4: Run** → PASS; run the full browser suite.
- [ ] **Step 5: Commit** `git commit -m "Show impact of a script version in the studio"`.

## Self-review notes

Spec coverage: registry → Task 1; edges and cycles → Task 2; approvals and history → Task 3; propagation, diamond, atomicity and impact report → Task 4; read-only impact list → Task 5; tenant isolation is asserted in Tasks 2 and 3. Per-line granularity, cast, world, rights and story state are out of scope as the spec says.
