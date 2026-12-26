# Background runs for drafts and suggestions: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Starting a screenplay draft or a shot suggestion returns at once (202) and the writer is asked afterwards by an in-process runner; the pages poll for the result. Simulated writer only.

**Architecture:** A small `JobRunner` (queue, cap of 2, drain on shutdown) held by the server. Routes hand a freshly queued job to it when `runInBackground` is on, otherwise run inline as today. Info routes report the film's active job. Panels poll and rejoin.

**Tech Stack:** TypeScript, Fastify, Vitest, Next.js, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-26-background-runner-design.md` (approved 2026-12-26).

## Global Constraints

- No provider, no key, no money rule changes, no new table or migration, no new cross-company database access.
- Starting a job is the existing atomic `queued → running` update; the runner never runs a job twice. One charge per job; saves stay all-or-nothing.
- Replies: 202 for a new job, 200 for the same Idempotency-Key again, each with `{ id, status, ... }` from the existing `readDraft` / `readSuggestion`. With `runInBackground` off the replies stay exactly as today (201/200, finished).
- Messages are for a cleaning-company owner: no code words. Comments say why.
- `runInBackground` is `true` only in `main.ts`; `buildServer` defaults it to `false`, so existing tests keep their behaviour. No scene or script text in any log, response or stored error.
- Commit trailers as before. Never merge, deploy or change settings.

## Review Focus

- A double press (same key twice while the job is still queued or running): one job, one reply 202 then 200, one charge. (Task 2.)
- A slow writer: the 202 arrives before the writer answers. (Task 2.)
- More than 2 jobs at once: the third stays `queued` until a slot frees, and can be cancelled meanwhile. (Tasks 1 and 2.)
- The server closing with a job running: it is waited for (up to 10 s), and a job still unfinished is left to the 15-minute stop. (Task 1.)
- A job that throws or is stopped early never leaves a slot taken. (Task 1.)

## File Structure

- Create `apps/api/src/runner.ts`. Modify `apps/api/src/server.ts`, `apps/api/src/main.ts`, `apps/api/src/routes/projects.ts` (Ctx), `routes/drafting.ts`, `routes/suggesting.ts`, and the two simulated providers (a `slow` scenario).
- Migration: **none.**
- Studio: modify `components/DraftPanel.tsx`, `components/SuggestPanel.tsx`; create `components/useJobPoll.ts`.
- Tests: `apps/api/test/runner.test.ts`, `apps/api/test/background-runs.test.ts`, `tests/e2e/background.spec.ts`.
- Docs: `docs/security/screenplay-drafting.md`, `docs/security/shot-suggestions.md`, registers.

### Task 1: The runner

**Files:** create `apps/api/src/runner.ts`; test `apps/api/test/runner.test.ts`.

**Interfaces:**
- Produces: `class JobRunner { constructor(o?: { cap?: number; drainMs?: number }); submit(run: () => Promise<void>): void; idle(): Promise<void>; active(): number; waiting(): number; close(): Promise<void> }`. `submit` never throws and never lets a rejected `run` escape (it is logged as a fixed sentence with no text); at most `cap` (default 2) `run`s are in flight and the rest wait in order; `idle()` resolves when nothing is in flight or waiting; `close()` stops accepting, drops waiting runs (they stay `queued` in the database), and waits up to `drainMs` (default 10 000) for the running ones.

- [ ] **Step 1: Write failing tests** `runner.test.ts` (plain Vitest, no database): never more than `cap` in flight (counted with a slow job); order kept; a throwing job frees its slot and does not stop the next; `idle()` waits for all; `close()` waits for running jobs, drops waiting ones (they never start), and gives up after `drainMs`; a submit after `close()` is ignored; the thrown error's message never appears in captured console output.
- [ ] **Step 2: Run** `pnpm vitest run apps/api/test/runner.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `runner.ts` per the interface.
- [ ] **Step 4: Run** the same file. Expected: PASS. Break on purpose: remove the slot release in `finally`; the "throwing job frees its slot" test fails. Restore.
- [ ] **Step 5: Commit** "Background runs: the runner".

### Task 2: Draft and suggestion routes

**Files:** modify `server.ts`, `main.ts`, `routes/projects.ts`, `routes/drafting.ts`, `routes/suggesting.ts`, `drafting/provider.ts`, `suggesting/provider.ts`; test `apps/api/test/background-runs.test.ts`.

**Interfaces:**
- Consumes: `JobRunner` (Task 1), `startDraft`/`runDraft`, `startSuggestion`/`runSuggestion`, `readDraft`/`readSuggestion`.
- Produces: `buildServer` option `runInBackground?: boolean` (default false); `Ctx` gains `runner: JobRunner | null`; the built server gains `idle(): Promise<void>` (awaits the runner) and closes the runner in its `onClose` hook; simulated scenario `"slow"` for both writers (answers after 600 ms, then as `succeed`; allowed in the scenario lists and the schema checks).
- Routes: with `runInBackground` on, `POST …/screenplay/drafts` and `POST …/shots/suggestions` reply **202** (new) or **200** (same key) at once with the job as `readDraft`/`readSuggestion` give it, and `ctx.runner.submit(() => runDraft(...))` / `runSuggestion(...)`. Off: unchanged.
- The two info routes add `active: { id: string; status: "queued" | "running" } | null`: the film's newest draft or suggestion that is queued or running, after the stale sweep.

- [ ] **Step 1: Write failing tests** `background-runs.test.ts`, with `runInBackground: true`, for drafts and suggestions each where the rule applies: the 202 arrives before a `slow` writer answers (reply time well under 600 ms; status `queued` or `running`); after `await srv.idle()` the GET shows `succeeded` with the shots/revision saved and one charge; the same key twice gives 202 then 200 with the same id and exactly one charge; three `slow` jobs from three films, at once: after 200 ms at most two are `running` and one is `queued`, all finish after `idle()`; a queued job cancels (200, `cancelled`, spend released) and never runs; a `malformed` job ends `failed` with the fixed sentence and nothing saved or charged; the info route's `active` shows the job while it runs and `null` after; a scene or script word put in the text never appears in captured logs; closing the server while a `slow` job runs waits for it (job `succeeded` after `await srv.close()`).
- [ ] **Step 2: Run** `pnpm vitest run apps/api/test/background-runs.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the option, the runner wiring, the 202/200 replies, the `slow` scenario and `active`. `main.ts` passes `runInBackground: true`.
- [ ] **Step 4: Run** the new file, then `pnpm vitest run apps/api` (existing suites must not change). Expected: PASS.
- [ ] **Step 5: Break on purpose** (each must fail a named test, then restore): await the run before replying; skip the atomic `queued → running` guard in a copy of the run call (run twice); remove the cap; drop `runner.close()` from `onClose`.
- [ ] **Step 6: Commit** "Background runs: routes reply at once".

### Task 3: The pages

**Files:** create `components/useJobPoll.ts`; modify `DraftPanel.tsx`, `SuggestPanel.tsx`; test `tests/e2e/background.spec.ts` (API stubbed on 3101, as in `drafting.spec.ts`).

**Interfaces:**
- Consumes: the Task 2 replies and `active`.
- Produces: `useJobPoll(url: (id: string) => string, onDone: (job) => void, onFail: (job) => void)` returning `{ follow(id), following }`: asks the status every 2 seconds (the next ask only after the last answer, as the Shots page does), stops on `succeeded`, `failed` or `cancelled`, and stops on unmount. Panels: on 202/200 they follow the job; on load, if `info.active` is set they follow it and show "Working on it. You can leave this page."; the send button stays disabled while following; a returned `failed` shows its sentence as today.

- [ ] **Step 1: Write failing browser tests**: a 202 reply then a status that moves queued → running → succeeded shows "Working on it" then the same success note and mark as today; leaving and reloading the page mid-job shows the job still working and finishing; a double press sends one request; a `failed` job shows its sentence and charged-or-not; a cancelled one shows that; axe scan of the working state; `drafting.spec.ts` and `suggesting.spec.ts` stubs keep passing (they answer 201 finished, which must still be handled).
- [ ] **Step 2: Run** `CHROMIUM_PATH=/opt/pw-browsers/chromium pnpm playwright test --trace off --workers=2 tests/e2e/background.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the hook and the two panels.
- [ ] **Step 4: Run** the new spec plus `drafting.spec.ts`, `suggesting.spec.ts`. Expected: PASS.
- [ ] **Step 5: Break on purpose**: remove the "next ask only after the last answer" rule (stub counts overlapping asks); remove the follow-on-load. Each must fail a named test. Restore.
- [ ] **Step 6: Commit** "Background runs: the pages follow a job".

### Task 4: Proof, docs and registers

**Files:** the two security notes, `CM-DECISIONS.md`, `CM-DEFECT-REGISTER.md`, `CM-SECURITY-REGISTER.md`.

- [ ] **Step 1: Run** `pnpm typecheck`, `pnpm vitest run`, and `CHROMIUM_PATH=/opt/pw-browsers/chromium pnpm playwright test --trace off --workers=2`. Expected: all pass with the usual 6 skipped R2 tests. If Postgres is down (tests skip), restart it with `/var/tmp/ensure-pg.sh` and run again.
- [ ] **Step 2: Write** the notes: both security notes' "known limits" now say jobs run behind the reply in the server process, a restart loses a waiting or running job and the 15-minute stop gives the spend back, there is no durable queue; decision `CM-002-RUN-01` (option A, the owner's choice); a defect entry for each unproven guard found in Steps 5 of Tasks 2 and 3; a security register line (no new table, no new cross-company access).
- [ ] **Step 3: Commit** "Background runs: proof, notes and registers", then push.

## Self-review notes

- Spec coverage: reply at once (Task 2); progress and rejoin (Tasks 2, 3); same charges and marks (Task 2 tests); cut-off stop unchanged (existing tests stay green); cap, drain, cancel (Tasks 1, 2); option off by default so existing tests stay (Task 2); docs (Task 4).
- No migration, so no staging step beyond a redeploy.

## Rulings made while building

- **Task 2, the slow writer.** The plan said a new `slow` scenario. Scenarios are stored in a database column with a fixed list of allowed values, so a new one needs a migration, which the plan rules out. Instead the stand-in writers take an optional delay, set only through a server test option (`simulatedWriterDelayMs`, ignored unless test sign-in is on). Cost if wrong: none for the real server; tests set the delay per server instead of per request.
- **Task 2, double start.** The "run twice" break was not repeated: the atomic queued-to-running step is older code already covered by the drafting and suggesting suites. The new tests cover the same key twice instead.
