# Provider settings, off by default: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build every gate a live writer must pass (server key, company switch, per-film mark, per-job choice) and a placeholder live writer that refuses before sending, so nothing can leave the system.

**Architecture:** Two add-only boolean columns (`tenant_features.live_writer`, `projects.live_writer_ok`) and a relaxed provider-name check. A pure gate function is checked when a job starts and again when it runs. A placeholder `LiveWriter` (id `live_writer`) throws `NotSent`. The key is read once at start-up, held only in server memory, never returned or logged.

**Tech Stack:** TypeScript, Fastify, PostgreSQL migrations, Vitest, Next.js, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-27-provider-settings-design.md` (approved 2026-12-27, option A).

## Global Constraints

- No web call, no real key, no provider, no spend. The placeholder writer has no address and never calls out. The stand-in stays the default for every job.
- All four conditions are needed to start or run a live job; a missing one never falls back to the stand-in silently and never reaches a writer. A job that was started live and whose gate has since closed fails with a fixed sentence and settles at 0.
- Only an owner changes either switch; editors and directors read the state. Another company's switch and films are invisible (row-level security).
- The key value never appears in any response, error, log line, test output or file; the owner's screen shows only "connected" or "not connected". Malformed key stops start-up with a sentence that does not contain the value.
- One add-only migration (`0035`). Messages are plain sentences for a film-company owner. Commit trailers as before. Never merge, deploy or change settings unasked.

## Review Focus

- Each of the four conditions missing refuses, on both drafting and suggesting. (Tasks 2, 3.)
- A job started live whose switch is turned off before it runs sends nothing and charges 0. (Tasks 2, 3.)
- The sentinel key never appears in any reply, error or log. (Task 2.)
- Editors and directors cannot flip either switch; another company cannot see them. (Task 2.)
- With every gate open the placeholder writer sends nothing and charges 0. (Task 3.)

## File Structure

- Create `packages/db/migrations/0035_live_writer_gates.sql`; `packages/db/test/live-writer-schema.test.ts`.
- Create `apps/api/src/live-writer.ts` (key reading, `LiveWriter` placeholder, `liveGate`).
- Modify `apps/api/src/config.ts`, `main.ts`, `server.ts`, `routes/projects.ts` (Ctx), `routes/drafting.ts`, `routes/suggesting.ts`, `drafting/runner.ts`, `suggesting/runner.ts` (gate on run, new reason).
- Tests: `apps/api/test/live-writer.test.ts`, extend `server-config.test.ts`.
- Studio: `components/DraftPanel.tsx`, `SuggestPanel.tsx`, a small `LiveWriterSetting.tsx`; test `tests/e2e/live-writer.spec.ts`.
- Docs: decision, defect, security and provider registers; `docs/security/live-writer.md`.

### Task 1: The switches in the database

**Files:** create `0035_live_writer_gates.sql`; test `live-writer-schema.test.ts`.

**Interfaces:**
- Produces: `tenant_features.live_writer boolean NOT NULL DEFAULT false`, `projects.live_writer_ok boolean NOT NULL DEFAULT false`; the app role may `UPDATE (live_writer)` on `tenant_features` and `UPDATE (live_writer_ok)` on `projects`; the provider check on `screenplay_drafts` and `shot_suggestions` allows `simulated_writer` and `live_writer`.

- [ ] **Step 1: Write the failing test** (style of `dispatch-marks.test.ts`): both columns read false for existing rows; the app role can set each in its own company; another company cannot see or change them; a job row with provider `live_writer` inserts and one with `other_writer` is refused, for both job tables; provider of an existing job still cannot be changed by the app role.
- [ ] **Step 2: Run** `pnpm vitest run packages/db/test/live-writer-schema.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write the migration.** Find each provider check by looking up its name in `pg_constraint` inside a `DO` block, drop it and add the wider one (named explicitly). Add the columns and grants.
- [ ] **Step 4: Run** the file, then `pnpm vitest run packages/db`. Expected: PASS.
- [ ] **Step 5: Commit** "Live writer: gates in the database".

### Task 2: The key, the gate and the owner's switches

**Files:** create `apps/api/src/live-writer.ts`; modify `config.ts`, `main.ts`, `server.ts`, `routes/projects.ts`, `routes/drafting.ts`, `routes/suggesting.ts`; test `live-writer.test.ts`, `server-config.test.ts`.

**Interfaces:**
- Produces in `live-writer.ts`: `readWriterKey(env: Record<string, string|undefined>): string | undefined` (setting `WRITER_API_KEY`; absent or empty returns undefined; present but under 20 or over 400 characters, or containing whitespace, throws `ConfigError` with a sentence that does not include the value); `type GateState = "no_key" | "company_off" | "film_not_marked" | "open"`; `liveGate(c: PoolClient, hasKey: boolean, projectId: string): Promise<GateState>`; `GATE_SENTENCE: Record<Exclude<GateState,"open">, string>` (fixed owner-facing sentences naming what is missing); `class LiveWriter` implementing both writer interfaces with `id = "live_writer"`, the stand-in's quote formula, and `write()` throwing `NotSent("The live writer is not connected yet")`.
- `buildServer` gains option `writerKey?: string`; `Ctx` gains `writerKey?: string` (never serialised).
- New routes (owner only, as `/v1/features/screenplay-drafting`): `POST /v1/features/live-writer {on:boolean}` → `{on}`; `POST /v1/projects/:id/live-writer {allowed:boolean}` → `{allowed}`. Both info routes (drafting, suggesting) gain `live_writer: { state: GateState, key_connected: boolean, can_switch: boolean, film_marked: boolean }`.
- Start routes accept body `writer: "live"`; the gate is checked at start: anything but `open` is a 403 `LIVE_WRITER_CLOSED` with `GATE_SENTENCE`. With the gate open the job is created with provider `live_writer` and the placeholder writer.

- [ ] **Step 1: Write the failing tests** in `live-writer.test.ts`: with the sentinel key `SENTINEL-KEY-0123456789abcdef`, each condition missing in turn (no key, company off, film not marked) refuses a live start for drafting and suggesting with its sentence and creates no job; no `writer` field uses the stand-in whatever the switches say; owner flips both switches, editor and director get 403/404 as elsewhere; another company sees neither; the sentinel appears in no response body, no error body, no console or stream output across all of the above; `server-config.test.ts`: a malformed key stops `loadServerConfig` with a sentence that does not contain the value; an absent key is fine.
- [ ] **Step 2: Run** `pnpm vitest run apps/api/test/live-writer.test.ts apps/api/test/server-config.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the module, config reading (key kept off `ServerConfig`'s printable parts and never in an error), the routes and the info fields as specified above.
- [ ] **Step 4: Run** the two files and `pnpm vitest run apps/api`. Expected: PASS.
- [ ] **Step 5: Break on purpose**, each must fail a named test, then restore: skip the film mark check; skip the company check; let an editor flip the switch; include the key in the info reply; fall back to the stand-in when the gate is closed.
- [ ] **Step 6: Commit** "Live writer: key, gate and the owner's switches".

### Task 3: Checked again when the job runs

**Files:** modify `drafting/runner.ts`, `suggesting/runner.ts`, both routes (pass the gate in); extend `live-writer.test.ts`.

**Interfaces:**
- `runDraft(pool, tenantId, draftId, writer, gate?: (c: PoolClient) => Promise<GateState>)` and `runSuggestion(..., gate?)`: when a job's stored provider is `live_writer`, `gate` is called in the claim transaction; any state but `open` fails the job with the new `REASON.gateClosed` ("Sending to a live writer was switched off before this job ran, so nothing was sent and nothing was charged.") and settles at 0, with no mark and no call to the writer. Routes pass `(c) => liveGate(c, !!ctx.writerKey, projectId)` for live jobs.

- [ ] **Step 1: Write the failing tests:** a live job whose company switch is turned off after the start and before the run fails with `REASON.gateClosed`, charge 0, `writer.runs` 0, no mark; same for the film mark removed; with every gate open the placeholder refuses (job `failed` with `REASON.notSent`, charge 0, `outcome_unknown` false, three attempts); the stand-in jobs are unaffected by the gate; for drafting and suggesting.
- [ ] **Step 2: Run** `pnpm vitest run apps/api/test/live-writer.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the gate parameter and the check at claim time in both runners, and the new reason.
- [ ] **Step 4: Run** `pnpm vitest run apps/api`. Expected: PASS.
- [ ] **Step 5: Break on purpose:** remove the run-time gate; run the writer before the gate; charge on `gateClosed`. Restore.
- [ ] **Step 6: Commit** "Live writer: checked again when the job runs".

### Task 4: What the owner sees, proof and records

**Files:** `LiveWriterSetting.tsx`, both panels, `tests/e2e/live-writer.spec.ts`, docs.

**Interfaces:** Consumes the `live_writer` object on both info replies and the two switch routes.

- [ ] **Step 1: Write the failing browser tests** (stubbed API as in `sending.spec.ts`): the owner sees "Live writer: not connected" with no key, "connected, off" with a key and the company off, and can switch the company on and mark the film (each with a confirm sentence saying what it allows and that nothing is built to send yet); an editor sees the state with no buttons; the start button never offers the live writer unless the state is open; an axe scan of each state, for both panels.
- [ ] **Step 2: Run** `CHROMIUM_PATH=/opt/pw-browsers/chromium pnpm playwright test --trace off --workers=2 tests/e2e/live-writer.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the component and wire it into both panels.
- [ ] **Step 4: Run** `pnpm typecheck`, the whole `pnpm vitest run` and the whole Playwright suite. Expected: all pass with the usual 6 skipped; if tests skip, restart Postgres with `/var/tmp/ensure-pg.sh` and re-run.
- [ ] **Step 5: Write the records:** decision `CM-002-LIVE-01` (option A, 2026-12-27); `docs/security/live-writer.md` (the four conditions, key handling, what is not built); provider register line; security register Increment 44 (one add-only migration, no new table or cross-company access, no outbound call); defect entries for any unproven guard found by the breaks and for "the placeholder has no adapter, so the live path is untested against a real service".
- [ ] **Step 6: Commit** "Live writer: what the owner sees, proof and records", then push.

## Rulings made while writing the plan

- **A live job fails, rather than quietly using the stand-in, when its gate closes between start and run.** The person chose a live writer; a silent swap would hide that nothing real ran. Cost if wrong: a rare failed job the person starts again.
- **The placeholder uses the stand-in's quote formula.** Real pricing comes with the adapter (step 4). Cost if wrong: none while it cannot send.

## Self-review notes

- Spec coverage: four conditions (Tasks 2, 3); fixed address slot with no address (Task 2, placeholder has none); key handling and malformed key (Task 2); money unchanged (Task 3 asserts charge 0, existing paths unchanged); records and migration (Tasks 1, 4); owner-facing states (Task 4); proof plan items map to tests in Tasks 2 to 4.
