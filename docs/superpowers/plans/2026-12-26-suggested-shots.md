# Suggested shots from a writer: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On the Shots page a person can ask a simulated writer to suggest shots for scenes that have none, inside the existing spend controls, saved as shots marked "Suggested, not reviewed".

**Architecture:** A third ledger and a suggestions table beside drafting, sharing the writer interface shape and `budget.ts`. The simulated writer answers a shots list; the runner validates, creates the shots with `insertShot` and settles in one transaction. Studio gets a panel and a mark.

**Tech Stack:** TypeScript, Fastify, `pg`, Postgres RLS, Vitest, Next.js, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-26-suggested-shots-design.md` (approved 2026-12-26).

## Global Constraints

- Providers stay off, no key, nothing real spent. Provider name in the table is checked to be `simulated_writer`.
- The next migration is `0032`. Add-only. Forced RLS and composite `(tenant_id, id)` keys on every new table; the app role gets column-limited UPDATE only.
- Money in whole micro-units: quote, reserve, then one charge or a release. Exposure is the sum of all three ledgers.
- Comments say why, in plain sentences. Messages are for a cleaning-company-style non-technical owner: no code words.
- A reply, a scene's text and a suggestion never appear in a log, an error or a message.
- Frames: 24 a second. A shot is 24 to 720 frames (1 to 30 seconds). Shot size, angle and movement come from `SHOT_SIZES`, `ANGLES`, `MOVEMENTS` in `apps/api/src/shot-spec.ts`.
- Commit trailers as in the drafting commits. Never merge, deploy or change settings.

## Review Focus

- A scene that gains a shot by hand between quote and run: the suggestion for it must be dropped, never added to. (Task 4 test.)
- A film with no scene lacking shots: refuse before quoting, nothing reserved. (Task 4 test.)
- The same Idempotency-Key twice, and a run cut off mid-way: one job, one charge. (Tasks 4 and 5.)
- A writer's answer for a scene it was not asked about, or with a shot of 0 frames or 100,000 frames: whole job fails, nothing saved. (Task 3 test.)
- An editor not on the film, another company's person: refused or not found, nothing created. (Task 4 test.)

## File Structure

- Create `packages/db/migrations/0032_shot_suggestions.sql`.
- Modify `apps/api/src/gateway/budget.ts` (third ledger).
- Create `apps/api/src/suggesting/request.ts`, `provider.ts`, `runner.ts` and `apps/api/src/routes/suggesting.ts`; register in `server.ts`.
- Modify `apps/api/src/routes/board.ts` (suggested flag) and `apps/api/src/routes/shots.ts` (export `insertShot`).
- Studio: create `apps/studio/components/SuggestPanel.tsx`; modify `apps/studio/app/projects/[id]/shots/page.tsx`.
- Tests: `packages/db/test/suggesting-schema.test.ts`, `apps/api/test/suggesting-budget.test.ts`, `suggesting-writer.test.ts`, `suggesting.test.ts`, `tests/e2e/suggesting.spec.ts`.
- Docs: `docs/security/shot-suggestions.md`, registers.

### Task 1: Schema

**Files:** create the migration; test `packages/db/test/suggesting-schema.test.ts`.

**Interfaces:**
- Produces: `tenant_features.shot_suggestions boolean NOT NULL DEFAULT false` (app role may UPDATE it); `shot_suggestions(id, tenant_id, project_id, provider CHECK 'simulated_writer', scenario CHECK same list as drafts, status CHECK queued/running/succeeded/failed/cancelled, scene_ids uuid[], request_hash, idempotency_key, dispatch_key, quote_micros, attempts, last_error, created_by, created_at, finished_at, UNIQUE (tenant_id,id), (tenant_id,idempotency_key), (tenant_id,dispatch_key))`; `suggestion_spend_entries` same shape as `draft_spend_entries` with `suggestion_id`; `suggested_shots(tenant_id, suggestion_id, shot_id, PRIMARY KEY (tenant_id, shot_id), FKs composite)`.

- [ ] **Step 1: Write the failing test** `suggesting-schema.test.ts`: each new table has forced RLS and a `tenant_isolation` policy; another tenant sees no rows; the app role cannot UPDATE `provider`, `request_hash` or `scene_ids` on a suggestion; cannot INSERT a provider other than `simulated_writer`; cannot UPDATE or DELETE a ledger row; the switch defaults to false.
- [ ] **Step 2: Run** `pnpm vitest run packages/db/test/suggesting-schema.test.ts`. Expected: FAIL (tables missing).
- [ ] **Step 3: Write the migration**, modelled on `0030_screenplay_drafting.sql` (grants: SELECT/INSERT on the three tables; UPDATE only on `status, attempts, last_error, finished_at, quote_micros` of suggestions).
- [ ] **Step 4: Run** the same command plus `pnpm vitest run packages/db`. Expected: PASS.
- [ ] **Step 5: Commit** "Suggested shots: schema".

### Task 2: Spend across three ledgers

**Files:** modify `budget.ts`; test `apps/api/test/suggesting-budget.test.ts`.

**Interfaces:**
- Consumes: `Ledger`, `LEDGERS`, `exposure`, `reserve`, `settle` from drafting's version.
- Produces: `Ledger = "gen" | "draft" | "suggest"`; `exposure` sums all three; `reserve/settle(..., "suggest")` work as for the others.

- [ ] **Step 1: Write failing tests:** a reservation in the suggestion ledger counts against the ceiling for a video job and for a draft; a charge after settle counts as committed; a suggestion over the ceiling is refused with `BUDGET_EXCEEDED` and writes nothing.
- [ ] **Step 2: Run** `pnpm vitest run apps/api/test/suggesting-budget.test.ts apps/api/test/drafting-budget.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Add** the third entry to `LEDGERS` and the third `UNION ALL` in `exposure`.
- [ ] **Step 4: Run** both budget suites and `jobs.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** "Suggested shots: spend".

### Task 3: The request and the simulated writer

**Files:** create `suggesting/request.ts`, `suggesting/provider.ts`; test `suggesting-writer.test.ts`.

**Interfaces:**
- Produces: `SUGGEST_SENT_FIELDS = ["scenes","instruction","shot_shape"]`; `SUGGEST_INSTRUCTION_VERSION = "shot-suggest-v1"`; `type SceneText = { scene_id: string; heading: string; beats: { action: string }[] }`; `buildSuggestRequest(scenes: SceneText[])` (422 `NO_SCENES` for none, `TOO_LONG` over 200,000 characters of text); `suggestRequestHash(r)`; `requestAsText` not needed; `checkSuggestOutput(raw: unknown, asked: string[]): { ok: true; shots: { scene_id: string; frames: number; note: string }[] } | { ok: false }`; `SimulatedShotWriter implements` the same shape as `TextProvider` (`id`, `quote`, `write(dispatchKey, req, scenario, attempt)`, `lookup`, `forget`). Quote = `ceil(totalChars/4)*10`.

- [ ] **Step 1: Write failing tests:** the request has exactly the three fields; same scenes give the same hash; `checkSuggestOutput` rejects: not an object, a scene not asked about, a scene asked about but missing, 0 shots or 13 for a scene, frames 23 or 721 or 1.5, shot size/angle/movement not in the lists, note over 300 characters, over 300 shots in total; it accepts a valid answer and returns one note string `"<Size>, <angle>, <movement>. <text>"`. The simulated writer: one shot per beat (at least one per scene, at most 12), framing rotates through the lists, runs once per dispatch key, scenarios `succeed`, `malformed`, `too_big`, `zero_shots`, `fail_once`, `always_fail`, `lose_result`; `forget` drops its memory.
- [ ] **Step 2: Run** `pnpm vitest run apps/api/test/suggesting-writer.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the two modules, copying drafting's provider shape.
- [ ] **Step 4: Run** the same file. Expected: PASS. Then two deliberate breaks (drop the "scene not asked about" check; drop the frames bound), each failing a named test; restore.
- [ ] **Step 5: Commit** "Suggested shots: request and simulated writer".

### Task 4: Start, run, cancel, sweep; routes

**Files:** create `suggesting/runner.ts`, `routes/suggesting.ts`; modify `shots.ts` (export `insertShot`), `projects.ts` Target `{ suggestion }`, `server.ts`; test `suggesting.test.ts`.

**Interfaces:**
- Consumes: `insertShot(c, tenantId, principalId, sceneId, frames, instructions)`, `latestElements`, `reserve/settle(..., "suggest")`, `sweep` pattern from `drafting/runner.ts`.
- Produces: `scenesWithoutShots(c, projectId): SceneText[]`; `startSuggestion(c, tenantId, principal, projectId, { key, scenario? }, writer)` (advisory lock, replay by key, 409 `NOTHING_TO_SUGGEST` when no scene lacks shots, 409 `IDEMPOTENCY_CONFLICT`, inserts the row with the asked scene ids, reserves); `runSuggestion(pool, tenantId, id, writer)` (3 attempts; validates; **drops any asked scene that gained a shot since**; creates shots with `insertShot` at `frames`, instruction = note; inserts `suggested_shots`; settles the quote; all in one transaction guarded by `FOR UPDATE` status `running`); `cancelSuggestion`; `sweepStaleSuggestions(c)` (15 minutes, called by start and by the info route); `REASON` fixed sentences.
- Routes: `POST /v1/features/shot-suggestions {on}` (owner); `GET /v1/projects/:id/shots/suggesting` (enabled, can_suggest, can_switch, provider, simulated, sends, scene_count, quote_micros, ceiling_available_micros, blocked_reason); `POST /v1/projects/:id/shots/suggestions` (Idempotency-Key 8 to 100 characters, owner/director/editor, 201 new or 200 replay, 403 `SUGGESTING_OFF`); `GET /v1/shots/suggestions/:id`; `POST /v1/shots/suggestions/:id/cancel`.

- [ ] **Step 1: Write failing tests** covering every rule: off by default and refused when off; owner-only switch; ceiling 0 refuses with nothing reserved; a scene that has shots is not sent and not touched; nothing to suggest refuses before quoting; success creates shots with the right frames and notes, links them in `suggested_shots` and charges the quote once; the same key twice makes one job and one charge; bad output saves nothing and charges nothing; a scene that gains a shot by hand mid-run is skipped; a cut-off job older than 15 minutes is stopped and its spend released, and a late answer saves nothing; an editor not on the film gets 404; another company gets 404; no scene text appears in captured logs (wrap `console.*` and the streams, as in `drafting.test.ts`); the quote and the request carry only the three fields.
- [ ] **Step 2: Run** `pnpm vitest run apps/api/test/suggesting.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** runner and routes, following `drafting/runner.ts` and `routes/drafting.ts` closely (fixed reason sentences; the writer's memory forgotten in `finally`).
- [ ] **Step 4: Run** this file, `shots.test.ts`, `starter-shots.test.ts`, `jobs.test.ts`, `project-access.test.ts`, `drafting.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** "Suggested shots: start, run, cancel, routes".

### Task 5: The mark on the board

**Files:** modify `routes/board.ts`; test in `suggesting.test.ts` (or `board.test.ts`).

**Interfaces:**
- Produces: each shot in `GET /v1/projects/:id/shots` gains `suggested: boolean`, true while the shot is in `suggested_shots` and its latest `version_no` is 1.

- [ ] **Step 1: Failing tests:** a suggested shot reports `suggested: true`; after `POST /v1/shots/:id/versions` it reports false; a hand-made shot reports false.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** the flag in the board query.
- [ ] **Step 4: Run** it with the existing board tests. Expected: PASS.
- [ ] **Step 5: Commit** "Suggested shots: the mark".

### Task 6: The Shots page

**Files:** create `components/SuggestPanel.tsx`; modify the shots page, `components/types` if needed, `studio.css` only if the existing `.note-box` does not serve; test `tests/e2e/suggesting.spec.ts` (API stubbed on port 3101, like `drafting.spec.ts`).

**Interfaces:**
- Consumes: the Task 4 routes, `spendChanged()` from `components/spend.ts`.
- Produces: a region "Suggest shots" with states off (owner sees "Switch on shot suggestions"; others are told an owner must), ready (what is sent, scene count, estimated cost, ceiling left, "Send the scenes and suggest shots" and "Cancel"), running, failed (one sentence, charged or not), done (reload, note "Added N suggested shots. Check them before you rely on them."); a mark "Suggested, not reviewed" beside each suggested shot; one Idempotency-Key per opening.

- [ ] **Step 1: Write failing browser tests:** off state for owner and editor; the confirm text names what is sent and the simulated writer; one request with an Idempotency-Key on a double press; a refusal over the ceiling is shown in a sentence; success shows the note and the marks; the spend strip updates; the panel is absent when every scene has shots; an axe scan of each state.
- [ ] **Step 2: Run** `CHROMIUM_PATH=/opt/pw-browsers/chromium pnpm playwright test --trace off --workers=2 tests/e2e/suggesting.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the panel and the mark, following `DraftPanel.tsx`.
- [ ] **Step 4: Run** the new spec, `drafting.spec.ts`, `studio.spec.ts`, `accessibility.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** "Suggested shots: the Shots page".

### Task 7: Proof, docs and registers

**Files:** `docs/security/shot-suggestions.md`; `CM-DECISIONS.md`, `CM-SECURITY-REGISTER.md`, `CM-DEFECT-REGISTER.md`.

- [ ] **Step 1:** Break each rule on purpose, one at a time (off by default; ceiling 0; skip scenes with shots; partial save on bad output; second charge on replay; scene text in a log; unassigned editor allowed; the mark surviving an edit; cut-off spend kept; a late answer saved), confirm a named test fails each time, restore, and record any survivor as a defect.
- [ ] **Step 2: Run** `pnpm typecheck`, the full `pnpm vitest run` and the full `pnpm playwright test --trace off --workers=2`. Expected: all pass, with the usual 6 skipped R2 tests.
- [ ] **Step 3:** Write the security note (what is sent, to whom, the switch, the ledger, what is not done: no real writer, 15-minute limit, mark lost on edit by design) and the register entries. State plainly that nothing real ran.
- [ ] **Step 4: Commit** "Suggested shots: proof, security note and registers", then push.

## Self-review notes

- Spec coverage: switch and off by default (Tasks 1, 4, 6); what is sent, fixed list (3, 6); only scenes with no shots (4); cost and ceiling (2, 4); untrusted reply (3); all-or-nothing save (4); mark (5, 6); once only and cut-off safe (4); who (4); no secrets (7).
- The framing is written into the instruction text, not into a shot specification, as the design says.
