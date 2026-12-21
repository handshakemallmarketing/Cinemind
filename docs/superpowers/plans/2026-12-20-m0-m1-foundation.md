# Cinemind M0/M1 Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A tenant-isolated, versioned studio core (projects, scripts, scenes, shots, private assets, mock timeline) that can make no paid provider call.

**Architecture:** TypeScript pnpm monorepo, modular monolith. Postgres holds state with row-level security; the API derives the tenant from the session, never from the caller. Versions are immutable rows; edits insert a new version and move a pointer.

**Tech Stack:** Node 22, TypeScript, pnpm workspaces, Fastify, `pg`, plain SQL migrations, Vitest, Next.js (App Router), Postgres 16, S3-compatible storage (Cloudflare R2 in deployment, MinIO locally).

**Spec:** `docs/superpowers/specs/2026-12-20-m0-m1-foundation-design.md`

## Global Constraints

- Default global spend cap is 0; every provider disabled; no outbound paid calls anywhere in M0/M1.
- `tenant_id` on every tenant-scoped table; RLS enforced; the application role must not own tables or bypass RLS.
- UUID primary keys, UTC timestamps, `created_at` and `created_by` on every table.
- Versions are immutable; edits create new versions; approvals bind a content hash (SHA-256).
- Mutations take `Idempotency-Key`; edits take `If-Match` revision.
- Media bytes live in private object storage only, never in the database; no public bucket.
- First release targets 16:9, 1080p, 24 fps (timeline in integer frames).
- Roles: owner, director, editor; agents and actors use distinct id namespaces.
- Repo is public: commit no secrets, registers, Elmina research or provider terms.

## Review Focus

- Empty script body or 5 MB script: rejected with 422 or accepted whole, never truncated (Task 3).
- Two edits from the same base revision: second gets 409, first survives (Task 3).
- Same Idempotency-Key with a different body: 409 and no new row (Task 3).
- Upload whose bytes do not match the declared hash or size: asset not created (Task 4).
- Tenant id passed in a header or body for another tenant: ignored, never honoured (Task 2).

---

### Task 1: Repository skeleton and zero-spend guard

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.github/workflows/ci.yml`, `.gitignore`, `packages/domain/src/spend.ts`
- Test: `packages/domain/test/spend.test.ts`

**Interfaces:**
- Produces: `assertSpendAllowed(capMinor: number, requestedMinor: number): void` throws `BudgetExceededError` (code `BUDGET_EXCEEDED`) when `requestedMinor > capMinor`; `GLOBAL_SPEND_CAP_MINOR = 0`.

- [ ] **Step 1: Write failing test** `spend.test.ts`: `assertSpendAllowed(GLOBAL_SPEND_CAP_MINOR, 1)` throws `BudgetExceededError`; `assertSpendAllowed(0, 0)` does not throw.
- [ ] **Step 2: Run** `pnpm vitest run packages/domain` → FAIL, module missing.
- [ ] **Step 3: Implement** `spend.ts` with the signature above. Set up the workspace, strict `tsconfig`, and CI running lint, typecheck, tests and a secret scan (gitleaks action) on every PR.
- [ ] **Step 4: Run** the same command → PASS; CI file passes `pnpm lint && pnpm typecheck`.
- [ ] **Step 5: Commit** `git commit -m "Skeleton, CI and zero-spend guard"`.

### Task 2: Database, tenants and row-level security

**Files:**
- Create: `packages/db/migrations/0001_tenants.sql`, `0002_projects.sql`, `0003_content.sql`, `0004_assets.sql`, `packages/db/src/migrate.ts`, `packages/db/src/withTenant.ts`
- Test: `packages/db/test/rls.test.ts`

**Interfaces:**
- Produces: `migrate(url: string): Promise<void>`; `withTenant<T>(pool: Pool, tenantId: string, fn: (c: PoolClient) => Promise<T>): Promise<T>` (sets `app.tenant_id` with `SET LOCAL` inside a transaction).
- Tables: `tenants`, `members(tenant_id, principal_id, role, status)`, `artifact_versions(id, tenant_id, type, hash)`, `projects`, `project_versions`, `scripts`, `script_versions`, `scenes`, `shots`, `shot_versions`, `idempotency_keys(tenant_id, key, request_hash, response)`, `assets`, `asset_versions`. Composite `(tenant_id, id)` foreign keys throughout. Run as role `cinemind_app`, which owns nothing.

- [ ] **Step 1: Write failing test** `rls.test.ts`: create tenants A and B, insert a project in A; inside `withTenant(B)` a `SELECT` returns 0 rows and an `INSERT` with tenant A's id is rejected; a row whose `tenant_id` mismatches its parent project's fails the composite foreign key.
- [ ] **Step 2: Run** `pnpm vitest run packages/db` against a local Postgres 16 (docker compose file provided) → FAIL.
- [ ] **Step 3: Implement** migrations and `withTenant`. Policy on each table: `tenant_id = current_setting('app.tenant_id')::uuid`, with `FORCE ROW LEVEL SECURITY`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "Tenant schema with enforced RLS"`.

### Task 3: Projects and scripts API

**Files:**
- Create: `apps/api/src/server.ts`, `apps/api/src/auth.ts`, `apps/api/src/routes/projects.ts`, `apps/api/src/routes/scripts.ts`, `apps/api/src/idempotency.ts`
- Test: `apps/api/test/projects.test.ts`, `apps/api/test/scripts.test.ts`

**Interfaces:**
- Consumes: `withTenant` (Task 2), `assertSpendAllowed` (Task 1).
- Produces: `POST /v1/projects` (`{brief, delivery}` → 201 `{id, revision}`); `POST /v1/projects/:id/scripts` (`{content, base_revision}` → 201 `script_version` with SHA-256 `hash`); `GET /v1/projects/:id` (ETag = revision); `POST /v1/projects/:id/restore` (`{version}` → new version copying the old). Tenant and role come only from the authenticated session (`auth.ts`: `sessionFromRequest(req): {tenantId, principalId, role}`). Errors follow the problem shape: `type, title, status, code, detail, trace_id`.

- [ ] **Step 1: Write failing tests:** create → get returns same revision (AT-01); restart the server, get still returns it; stale `base_revision` → 409 `REVISION_CONFLICT`; same key + different body → 409 `IDEMPOTENCY_CONFLICT`; same key + same body → original 201 body, one row; empty content → 422; 5 MB body stored whole with matching hash; request with `x-tenant-id: <other>` still acts as the session tenant; tenant A's project id requested by B → 404.
- [ ] **Step 2: Run** `pnpm vitest run apps/api` → FAIL.
- [ ] **Step 3: Implement** routes, idempotency table use, and a role check (editor may draft; only owner/director may restore).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "Projects and scripts API with versioning"`.

### Task 4: Private assets with hash verification

**Files:**
- Create: `apps/api/src/routes/assets.ts`, `apps/api/src/storage.ts`
- Test: `apps/api/test/assets.test.ts`

**Interfaces:**
- Consumes: `withTenant`, `sessionFromRequest`.
- Produces: `POST /v1/assets/uploads` (`{mime, bytes, sha256}` → `{upload_id, put_url}`, key prefix `tenant/<tenant_id>/`); `POST /v1/assets/uploads/:id/complete` → 201 asset, only if stored bytes' SHA-256 and size match; `GET /v1/assets/:id/url` → short-lived signed GET for the session tenant only. `Storage` interface: `signPut`, `signGet`, `head`, `readHash`.

- [ ] **Step 1: Write failing tests** against MinIO: matching upload creates an asset; wrong hash, wrong size, or disallowed MIME creates none and deletes the object; tenant B requesting A's asset URL → 404 (AT-02, AT-13 subset).
- [ ] **Step 2: Run** `pnpm vitest run apps/api/test/assets.test.ts` → FAIL.
- [ ] **Step 3: Implement** with the S3 client; no bucket is public; URLs expire in 5 minutes.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "Private assets with verified hashes"`.

### Task 5: Scenes, shots and mock timeline

**Files:**
- Create: `packages/domain/src/timeline.ts`, `apps/api/src/routes/shots.ts`
- Test: `packages/domain/test/timeline.test.ts`, `apps/api/test/shots.test.ts`

**Interfaces:**
- Produces: `POST /v1/scenes/:id/shots` → shot version (`duration_frames` integer, `fps` fixed 24); `type Clip = {assetVersionId, inFrame, outFrame, startFrame}`; `validateTimeline(clips: Clip[]): TimelineIssue[]` reporting overlaps and gaps on one track in frames.

- [ ] **Step 1: Write failing tests:** `validateTimeline` flags an overlap of 1 frame and a gap of 1 frame, passes a contiguous track; creating a shot with fractional frames → 422; editing a shot makes a new version and the old one stays readable.
- [ ] **Step 2: Run** `pnpm vitest run` → FAIL.
- [ ] **Step 3: Implement** both; clips reference asset versions only, never mutate them.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `git commit -m "Shots and frame-accurate mock timeline"`.

### Task 6: Studio UI and the no-paid-calls proof

**Files:**
- Create: `apps/studio/app/projects/page.tsx`, `apps/studio/app/projects/[id]/page.tsx`, `apps/studio/components/Timeline.tsx`, `tests/security/no-outbound.test.ts`
- Test: `tests/e2e/lifecycle.spec.ts`

**Interfaces:**
- Consumes: the API routes from Tasks 3–5.
- Produces: project home (list, new, resume), screenplay editor with revision history and restore, storyboard list, mock timeline; all controls reachable by keyboard with labelled controls and an `aria-live` status region.

- [ ] **Step 1: Write failing tests:** Playwright `lifecycle.spec.ts` creates a project, edits the script, reloads, restores the first version, and tabs through the editor; `no-outbound.test.ts` runs the API test suite with a network deny rule for everything except localhost Postgres and MinIO and asserts zero other connection attempts.
- [ ] **Step 2: Run** `pnpm playwright test` and `pnpm vitest run tests/security` → FAIL.
- [ ] **Step 3: Implement** the pages in a dark studio layout (large preview area, left navigator, timeline below).
- [ ] **Step 4: Run** → PASS; this covers AT-01, AT-02 and AT-17 for these screens.
- [ ] **Step 5: Commit** `git commit -m "Studio UI and no-outbound proof"`.

## Self-review notes

Spec coverage: slice 1 → Task 1; 2 → Task 2; 3 → Task 3; 4 → Task 4; 5 → Task 6; mock timeline and shots → Task 5; slice 6 → Tasks 2, 6. Roles are enforced in Task 3; owner is the sole sign-off (assumed in the spec). M0 documents (ADR-001 to ADR-008, threat model) are not tasks here; they are written as docs by the owner-reviewed ADR pass before Task 2 starts.
