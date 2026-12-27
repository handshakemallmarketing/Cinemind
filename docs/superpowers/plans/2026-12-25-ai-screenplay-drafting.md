# AI screenplay drafting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An owner or editor can ask for a screenplay draft from a film's script, written by a stand-in writer inside the existing spend controls, landing as an unreviewed revision; plus a copy-and-paste import.

**Architecture:** A new `screenplay_drafts` job table with its own spend ledger (`draft_spend_entries`), counted together with the video-job ledger against one ceiling. A `TextProvider` interface with one implementation, `SimulatedWriter`. The draft result goes through `validateDoc` and `writeRevision` like a person's edit, with a source mark. No real provider, key or network exists in this plan.

**Tech Stack:** TypeScript, Fastify 5, `pg`, Vitest (files run serially), Next.js 15 studio, Playwright. Migrations in `packages/db/migrations/` (next number `0030`).

**Spec:** `docs/superpowers/specs/2026-12-25-ai-screenplay-drafting-design.md` (approved by the owner 2026-12-25).

## Global Constraints

- All providers stay disabled. The only writer is `SimulatedWriter`; every screen and record that shows it says "Simulated writer: not a real AI draft".
- Spend is whole micro-units. No quote means no job. The ceiling is read-only to the app role and starts at 0, so enabling drafting alone spends nothing.
- Every tenant table: `ENABLE` and `FORCE ROW LEVEL SECURITY`, policy `tenant_isolation` on `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`, composite `(tenant_id, id)` keys. Add-only migrations.
- Only the script text, a fixed instruction and the screenplay shape may be sent to a writer. No cast, rights, voices or other films.
- No script text, draft text or key in any log, error message or repository file.
- A draft is never approved and carries no earlier approval. Owners and editors may draft; only owners switch drafting on or off; directors may not draft.
- Messages shown to people are plain sentences. Run `pnpm typecheck` clean before each commit. Commit trailers as in earlier commits (Co-Authored-By and Claude-Session lines).

## Review Focus

- A film with an **empty script**, or one over the size limit: a plain refusal, no job, no spend.
- A film that **already has scenes**: a draft must not silently remove them; the start request must say `replace_existing: true`, and the screen must warn first.
- **Double press / repeated request** with the same `Idempotency-Key`: one job, one reservation, one revision.
- A writer reply with **zero scenes, too many scenes, or text over the limits**: failed job, reservation released, nothing saved, no text in the error.
- The screenplay **changed by a person while the draft ran**: the draft fails with "The screenplay changed while drafting", nothing saved, nothing charged.

---

## File Structure

- `packages/db/migrations/0030_screenplay_drafting.sql` — tables, columns, grants.
- `apps/api/src/gateway/budget.ts` — modify: ledger-aware `exposure`, `reserve`, `settle`.
- `apps/api/src/drafting/provider.ts` — `TextProvider`, `SimulatedWriter`, scenarios.
- `apps/api/src/drafting/request.ts` — builds the fixed request (`buildDraftRequest`), its hash, the "what is sent" list.
- `apps/api/src/drafting/runner.ts` — `startDraft`, `runDraft`, `cancelDraft`.
- `apps/api/src/routes/drafting.ts` — routes. Register in `apps/api/src/server.ts`.
- `apps/api/src/screenplay.ts` — modify `writeRevision` to accept a source mark.
- `apps/studio/app/projects/[id]/screenplay/page.tsx` — modify: the drafting panel and marks. (Find the existing screenplay page and use its path.)
- Tests: `packages/db/test/drafting-schema.test.ts`, `apps/api/test/drafting-budget.test.ts`, `apps/api/test/drafting.test.ts`, `apps/api/test/drafting-import.test.ts`, `tests/e2e/drafting.spec.ts`.

### Task 1: Schema

**Files:** Create `packages/db/migrations/0030_screenplay_drafting.sql`; Test `packages/db/test/drafting-schema.test.ts`.

**Interfaces:**
- Produces tables: `tenant_features(tenant_id pk, screenplay_drafting boolean default false, set_by uuid, set_at)`; `screenplay_drafts(id, tenant_id, project_id, script_version_id, base_revision int, provider text check = 'simulated_writer', scenario text, replace_existing boolean, quote_micros bigint null, idempotency_key text, dispatch_key text, request_hash text, instruction_version text, status in ('queued','running','succeeded','failed','cancelled'), attempts int, last_error text, result_revision_id uuid null, created_by uuid, created_at, finished_at)` with `UNIQUE (tenant_id,id)`, `UNIQUE (tenant_id,idempotency_key)`; `draft_spend_entries` (same shape as `spend_entries`, `draft_id` instead of `job_id`, FK to `screenplay_drafts`); `screenplay_revisions.source text not null default 'manual' check in ('manual','ai_draft','imported')` and `source_meta jsonb`.
- Grants: app role gets SELECT/INSERT on the ledger, SELECT/INSERT plus column-limited UPDATE (`status, attempts, last_error, result_revision_id, finished_at, quote_micros`) on drafts, SELECT/INSERT/UPDATE(`screenplay_drafting,set_by,set_at`) on `tenant_features`.

- [ ] **Step 1:** Write `drafting-schema.test.ts` with tests named: "drafting is off for a company until switched on", "another company cannot see or change a draft or its ledger", "the database refuses any provider but simulated_writer", "a revision's source can only be manual, ai_draft or imported", "a second ledger row of the same kind for one draft is refused", "the app role cannot change a draft's provider or request hash after creation".
- [ ] **Step 2:** Run `pnpm vitest run packages/db/test/drafting-schema.test.ts`; expect FAIL (no tables).
- [ ] **Step 3:** Write the migration as described, following `0021_simulated_jobs.sql` for the RLS loop and grants.
- [ ] **Step 4:** Run the test; expect PASS. Also run `pnpm vitest run packages/db`; expect all pass.
- [ ] **Step 5:** Commit `Schema: screenplay drafting jobs, their spend ledger and a per-company switch`.

### Task 2: Spend across both ledgers

**Files:** Modify `apps/api/src/gateway/budget.ts`; Test `apps/api/test/drafting-budget.test.ts`.

**Interfaces:**
- Consumes: Task 1 tables.
- Produces: `exposure(c)` now sums `spend_entries` and `draft_spend_entries`; `reserve(c, id, quote, ledger?: "gen" | "draft")` and `settle(c, id, charge, ledger?)` default to `"gen"`, so existing callers are unchanged.

- [ ] **Step 1:** Tests: "a draft reservation counts against the same ceiling as video jobs" (ceiling 100, video reserve 60, draft reserve 50 refused, 40 allowed); "ceiling 0 refuses any draft"; "no quote refuses with COST_UNKNOWN"; "settling a draft releases the unused part"; "a draft charge is counted as committed".
- [ ] **Step 2:** Run it; expect FAIL.
- [ ] **Step 3:** Add the `ledger` parameter; write ledger-specific SQL through one small table-name map, never string input from callers.
- [ ] **Step 4:** Run `pnpm vitest run apps/api/test/drafting-budget.test.ts apps/api/test/jobs.test.ts`; expect all PASS (jobs tests prove no regression).
- [ ] **Step 5:** Commit `Spend: drafts count against the same ceiling as video jobs`.

### Task 3: The writer and the fixed request

**Files:** Create `apps/api/src/drafting/provider.ts`, `apps/api/src/drafting/request.ts`; Test `apps/api/test/drafting.test.ts` (first part).

**Interfaces:**
- Produces: `type DraftScenario = "succeed" | "malformed" | "too_big" | "zero_scenes" | "fail_once" | "always_fail" | "lose_result"`; `interface TextProvider { id: "simulated_writer"; quote(r: DraftRequest): number | null; submit(c: PoolClient, dispatchKey: string, r: DraftRequest, scenario: DraftScenario, attempt: number): Promise<void>; lookup(c, dispatchKey): Promise<"none" | "running" | "done">; collect(c, dispatchKey): Promise<unknown> }`; `class SimulatedWriter implements TextProvider`; `type DraftRequest = { instruction_version: string; script_text: string; shape: string }`; `buildDraftRequest(scriptText: string): DraftRequest`; `requestHash(r: DraftRequest): string`; `export const SENT_FIELDS: readonly ["script_text","instruction","screenplay_shape"]`; `export const MAX_SCRIPT_CHARS = 200_000`.
- The stand-in remembers dispatch keys in a table-free in-memory map keyed per instance plus `job_events` style row is not needed; it must answer `lookup` truthfully after a "restart" simulated by a new instance sharing a `Map` passed to the constructor.

- [ ] **Step 1:** Tests: "the request contains the script text, the instruction and the shape, and nothing else" (assert `Object.keys(r)` equals the three plus version); "the same script gives the same request hash"; "an empty script or one over MAX_SCRIPT_CHARS is refused by buildDraftRequest with a plain sentence"; "SimulatedWriter returns a valid screenplay for succeed and passes validateDoc"; "each bad scenario returns something validateDoc refuses"; "asking twice with one dispatch key runs once".
- [ ] **Step 2:** Run; expect FAIL. **Step 3:** Implement; quote is `ceil(script_text.length / 4) * 10` micros (stated, simulated). **Step 4:** Run; PASS. **Step 5:** Commit.

### Task 4: Starting, running and cancelling a draft; the routes

**Files:** Create `apps/api/src/drafting/runner.ts`, `apps/api/src/routes/drafting.ts`; Modify `apps/api/src/screenplay.ts`, `apps/api/src/server.ts`; Test `apps/api/test/drafting.test.ts` (second part).

**Interfaces:**
- Consumes: Tasks 1–3; `writeRevision`, `validateDoc`, `authorizeProject`, `checkKey/storeKey` (see `routes/scripts.ts`).
- Produces: `writeRevision(c, tenantId, principal, projectId, input, mark?: { source: "ai_draft" | "imported"; meta: Record<string, unknown> })`. Routes: `POST /v1/features/screenplay-drafting {on: boolean}` (owner); `GET /v1/projects/:id/screenplay/drafting` → `{ enabled, provider: "simulated_writer", simulated: true, sends: string[], quote_micros, ceiling_available_micros, has_scenes }`; `POST /v1/projects/:id/screenplay/drafts {script_version_id?, replace_existing?}` (needs `Idempotency-Key`) → 202 `{ id, status }`; `GET /v1/screenplay/drafts/:id`; `POST /v1/screenplay/drafts/:id/cancel`. Runner: `runDraft(pool, tenantId, draftId, o: { scenario?: DraftScenario; now: Date })`, called inline after start in this slice (no background worker yet; recorded as a limit).

- [ ] **Step 1:** Tests, one per rule, named exactly: "is off until an owner switches it on, and the server refuses a draft meanwhile"; "only an owner can switch it"; "a director cannot draft; an owner and an editor can"; "an editor on another film cannot draft here"; "ceiling 0 gives a plain refusal and no job runs"; "a repeated request with one Idempotency-Key makes one job, one reservation and one revision"; "an empty script is refused with no job"; "a film that already has scenes needs replace_existing, and the old scenes stay in history"; "bad writer output saves nothing, releases the reservation and shows no text in the error"; "a screenplay changed during the draft fails the draft, saves nothing, charges nothing"; "the revision is marked ai_draft with the script version, provider, instruction version and job"; "no response, log line or error contains the script text"; "another company's draft is not found"; "cancelling a queued draft releases its reservation".
- [ ] **Step 2:** Run; expect FAIL. **Step 3:** Implement. Start (one transaction): authorize, check switch, build request, quote, `reserve(... "draft")`, insert draft. Run: submit, collect, validate, check `base_revision` equals the current latest inside the screenplay advisory lock, write the revision, settle. On any failure settle with charge 0 and store a fixed-sentence `last_error` (never the writer's text). **Step 4:** Run the file plus `pnpm vitest run apps/api/test/screenplay.test.ts`; PASS. **Step 5:** Commit.

### Task 5: Import, and copy-a-request

**Files:** Modify `apps/api/src/routes/drafting.ts`; Test `apps/api/test/drafting-import.test.ts`.

**Interfaces:** `GET /v1/projects/:id/screenplay/request-text` → `{ text }` (the same request as the writer would get, plus the shape, as plain text; owners and editors); `POST /v1/projects/:id/screenplay/import {text}` accepts JSON text of the screenplay shape → 201 revision marked `imported`.

- [ ] **Step 1:** Tests: "copy-a-request gives the script, the instruction and the shape, and records nothing sent anywhere"; "a pasted screenplay that fits is saved as imported"; "text that is not JSON, or does not fit the shape, saves nothing and lists what is wrong"; "an import onto existing scenes needs replace_existing"; "a director cannot import"; "import text over the size limit is refused".
- [ ] **Step 2–5:** Run FAIL, implement using `validateDoc` and `writeRevision`, run PASS, commit.

### Task 6: The Screenplay page

**Files:** Modify the studio's screenplay page (`apps/studio/app/projects/[id]/screenplay/page.tsx`); Create `tests/e2e/drafting.spec.ts`.

**Interfaces:** Consumes Tasks 4–5 routes. The panel text is fixed by the spec: heading "Draft a screenplay from this script"; lines "Uses script version N. Sends the script text to: Simulated writer (not a real AI)."; buttons "Send the script and draft", "Cancel"; marks "AI draft, not reviewed" and "Imported, not reviewed"; banner "Check every scene before you approve."; replace warning "This film already has scenes. A draft will replace them. Your earlier revisions are kept."

- [ ] **Step 1:** Playwright tests (routes stubbed as in `tests/e2e/sign-in.spec.ts`): "no panel when drafting is off; an owner sees the switch"; "the panel states what is sent, the cost and the ceiling"; "pressing the button once, even twice quickly, sends one request"; "a film with scenes shows the replace warning and sends replace_existing only after confirming"; "a failed draft shows a plain sentence and whether anything was charged"; "the draft revision shows the AI mark and the banner"; "copy a request and paste a screenplay work"; "the panel passes the axe scan and is reachable by keyboard".
- [ ] **Step 2–5:** Run FAIL; implement (functional state updates, as in the People page fix); run `CHROMIUM_PATH=/opt/pw-browsers/chromium pnpm playwright test --trace off --workers=2` PASS; commit.

### Task 7: Proof, docs and registers

**Files:** Modify `docs/registers/CM-DECISIONS.md`, `CM-DEFECT-REGISTER.md`, `CM-SECURITY-REGISTER.md`, `docs/security/people-sign-in.md` untouched; Create `docs/security/screenplay-drafting.md`.

- [ ] **Step 1:** Break each Task 4 rule on purpose (remove the switch check, skip `reserve`, skip `validateDoc`, drop the idempotency check, skip the base-revision check, log the text, drop the role check) and confirm a named test fails each time; restore.
- [ ] **Step 2:** Run `pnpm typecheck`, `pnpm vitest run`, and the full Playwright run; all pass.
- [ ] **Step 3:** Write `docs/security/screenplay-drafting.md`: what is sent, what is not, where a key would go later (an API-only setting, never in the database), owner steps to switch on, the limit that drafts run inline, and that nothing real was exercised. Add register entries (decision, security, open risks). Commit and push.
- [ ] **Step 4:** State plainly in the register: **provisional until a real provider run**, which this plan does not do.

## Self-review notes

- Spec coverage: goals 1–5 map to Tasks 4–6, 2, 3 and 5; rules 1–8 map to the named tests in Tasks 1–5; the "who" rule to the role tests in Task 4. Not in this plan, by design: any real provider adapter, key setting, background worker.
- The replace rule (`replace_existing`) is a plan decision not spelled out in the spec; it follows from "earlier revisions stay" and from how `writeRevision` marks unmentioned scenes removed.
- Inline running (no worker) is a plan decision; it is safe because the stand-in answers at once, and it is recorded as a limit.
