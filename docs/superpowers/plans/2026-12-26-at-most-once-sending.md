# At-most-once sending: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A draft or suggestion request is sent to a writer at most once. The studio records "about to send" before sending, retries only when the request certainly never left, and counts the full estimate as spent whenever the outcome is unknown or the writer already answered.

**Architecture:** Add two columns (`dispatched_at`, `outcome_unknown`) to the two job tables. The runners mark before sending, treat only a `NotSent` error as retryable, and settle by fixed rules. The stale-job sweep settles at the quote when the job was marked. Panels show the counted amount. Simulated writer only.

**Tech Stack:** TypeScript, Fastify, PostgreSQL migrations, Vitest, Next.js, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-26-at-most-once-sending-design.md` (approved 2026-12-26, option A).

## Global Constraints

- No provider, key or real spend. Scenario names and the database list of allowed scenarios do not change. One add-only migration, `0034`; the app role gets column-limited UPDATE on the new columns only.
- A job's money is settled once (the existing `settle` is idempotent): at 0, or at the stored quote. Never above the quote.
- After any failure that is not `NotSent`, **no second send** for that job. `NotSent` may be retried up to `MAX_ATTEMPTS` (3).
- A message never says "nothing was charged" unless the settled charge is 0. Failure sentences are fixed strings with no script, scene or writer text. Messages are for a cleaning-company owner.
- Tests for both drafts and suggestions. Commit trailers as before. Never merge, deploy or change settings without being asked.

## Review Focus

- A lost answer (`lose_result`): the writer is called once, the quote is charged once, the ceiling shows it as spent, the sentence says it was counted. (Tasks 2, 3.)
- The mark is already committed while the writer is working: checked from inside the writer. (Tasks 2, 3.)
- A restart: a stale job **with** the mark settles at the quote; **without** it settles at 0. (Tasks 2, 3.)
- A refused send (`NotSent`): retried, charges 0 on final failure; a refused first attempt then a good second attempt charges the quote once. (Tasks 2, 3.)
- The writer answered but saving failed (film changed, bad output): the work was paid for, so the quote is counted and the sentence says so. (Tasks 2, 3.)

## File Structure

- Create `packages/db/migrations/0034_dispatch_marks.sql`; test `packages/db/test/dispatch-marks.test.ts`.
- Modify `apps/api/src/drafting/provider.ts`, `drafting/runner.ts`, `routes/drafting.ts`, `suggesting/provider.ts`, `suggesting/runner.ts`, `routes/suggesting.ts`.
- Tests: update `apps/api/test/drafting.test.ts`, `drafting-writer.test.ts`, `suggesting.test.ts`, `suggesting-writer.test.ts`; add `apps/api/test/sending.test.ts`.
- Studio: `components/DraftPanel.tsx`, `SuggestPanel.tsx`; test `tests/e2e/sending.spec.ts`.
- Docs: the two security notes, `docs/registers/CM-PROVIDER-REGISTER.md`, decisions, defects, security register.

### Task 1: The marks in the database

**Files:** create `packages/db/migrations/0034_dispatch_marks.sql`; test `packages/db/test/dispatch-marks.test.ts`.

**Interfaces:**
- Produces: on both `screenplay_drafts` and `shot_suggestions`: `dispatched_at timestamptz` (null = never sent) and `outcome_unknown boolean NOT NULL DEFAULT false`. The app role may `UPDATE (dispatched_at, outcome_unknown)` on both tables, in addition to its existing column grants.

- [ ] **Step 1: Write the failing test** `dispatch-marks.test.ts` (style of `suggesting-schema.test.ts`): existing rows read `dispatched_at` null and `outcome_unknown` false; the app role can set and clear `dispatched_at` and set `outcome_unknown` on a job of its own company; it still cannot update `quote_micros`; another company's job is invisible to it (row-level security), for both tables.
- [ ] **Step 2: Run** `pnpm vitest run packages/db/test/dispatch-marks.test.ts`. Expected: FAIL (columns missing).
- [ ] **Step 3: Write the migration** (add-only; column grants as in migrations 0030 and 0032).
- [ ] **Step 4: Run** the same file, then `pnpm vitest run packages/db`. Expected: PASS.
- [ ] **Step 5: Commit** "At-most-once: dispatch marks in the database".

### Task 2: Drafts send once

**Files:** modify `drafting/provider.ts`, `drafting/runner.ts`, `routes/drafting.ts`; update `drafting.test.ts`, `drafting-writer.test.ts`; create `sending.test.ts` (drafts half).

**Interfaces:**
- Produces: `class NotSent extends Error` exported from `drafting/provider.ts`, thrown by a writer **only** when the request never left. The stand-in's `always_fail` and `fail_once` throw `NotSent`; `lose_result` throws a plain `Error` after it has stored its answer. `REASON` gains `notSent` ("The writer could not be reached, so nothing was sent and nothing was charged."), `unknown` ("We sent the script, but the writer's answer was lost, so we cannot tell whether it did the work. To be safe the estimate was counted as spent. Nothing was saved.") and `staleSent` (the cut-off sentence for a marked job, which says the estimate was counted); `output`, `changed` and `save` are reworded to say the estimate was counted, because the writer had already answered. `readDraft` gains `outcome_unknown: boolean`.
- Consumes: `settle(c, id, amount, "draft")` from `gateway/budget`.

- [ ] **Step 1: Write the failing tests** in `sending.test.ts` and the changed cases in the existing files, each with the spec's exact values:
  - `lose_result`: `writer.runs` is 1; status `failed`, `outcome_unknown` true, `last_error` is `REASON.unknown`; exactly one `charge` row equal to the quote; `exposure(c)` shows it as spent; no revision saved.
  - Inside the writer (a subclass that reads the database during `write`): `dispatched_at` is already set and committed.
  - `fail_once`: attempt 1 refused with `NotSent`, attempt 2 answers; one charge of the quote; `attempts` is 2; `dispatched_at` was cleared after the refused attempt and set again for the second.
  - `always_fail`: three refused attempts; `failed` with `REASON.notSent`; charge 0; `outcome_unknown` false; `dispatched_at` null.
  - `malformed`, a `REVISION_CONFLICT` at save, and a save error: the quote is charged once, `outcome_unknown` is false (the writer answered), the sentence says the estimate was counted.
  - Sweep: a stale `running` job with `dispatched_at` set is failed with `REASON.staleSent`, quote charged, `outcome_unknown` true; one without it is failed with `REASON.stale`, charge 0.
  - A second `settle` call, and a second sweep, change nothing.
  - After an unknown outcome the ceiling available is lower by the quote, and a new job with a new key can start.
  - No script text in `last_error` or any console output.
- [ ] **Step 2: Run** `pnpm vitest run apps/api/test/sending.test.ts apps/api/test/drafting.test.ts apps/api/test/drafting-writer.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** in `drafting/runner.ts`: `markDispatched`/`clearDispatched` (own committed transaction, guarded `status='running'`), the loop that marks, calls, retries only on `instanceof NotSent` and clears the mark on a refusal, and `failDraft(pool, tenantId, id, reason, chargeQuote: boolean)` which settles at 0 or at the stored quote and sets `outcome_unknown` only for the `unknown` and `staleSent` reasons. `sweepStaleDrafts` selects `dispatched_at` and `quote_micros` and settles each job at the quote when marked, else 0.
- [ ] **Step 4: Run** the three files, then `pnpm vitest run apps/api`. Expected: PASS.
- [ ] **Step 5: Break on purpose**, each must fail a named test, then restore: retry after a lost answer; mark after the send instead of before; sweep ignoring the mark (always 0); settle at 0 after a lost answer; keep the mark after a refusal.
- [ ] **Step 6: Commit** "At-most-once: drafts are sent once".

### Task 3: Suggestions send once

**Files:** modify `suggesting/provider.ts`, `suggesting/runner.ts`, `routes/suggesting.ts`; update `suggesting.test.ts`, `suggesting-writer.test.ts`; extend `sending.test.ts` (suggestions half).

**Interfaces:**
- Produces: the same shapes as Task 2 for suggestions: `NotSent` exported from `suggesting/provider.ts`, `REASON.notSent`, `REASON.unknown` (worded for scenes), `REASON.staleSent`, `readSuggestion` gains `outcome_unknown`.
- Consumes: `settle(c, id, amount, "suggest")`.

- [ ] **Step 1: Write the failing tests**, the suggestion twin of every Task 2 case, plus: when every scene in the answer is dropped because a shot was added by hand, the existing `changed` failure also counts the quote (the writer had answered).
- [ ] **Step 2: Run** the suggestion files and `sending.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as in Task 2 in `suggesting/runner.ts` (`failSuggestion`, `sweepStaleSuggestions`, the run loop).
- [ ] **Step 4: Run** `pnpm vitest run apps/api`. Expected: PASS.
- [ ] **Step 5: Break on purpose**: the same five breaks as Task 2, on the suggesting runner.
- [ ] **Step 6: Commit** "At-most-once: suggestions are sent once".

### Task 4: What the person sees, proof and records

**Files:** `DraftPanel.tsx`, `SuggestPanel.tsx`, `tests/e2e/sending.spec.ts`, docs.

**Interfaces:**
- Consumes: the job reply's `outcome_unknown`, `quote_micros`, `last_error` (Tasks 2, 3).

- [ ] **Step 1: Write the failing browser tests** (stubbed API as in `background.spec.ts`): a failed job with `outcome_unknown` true shows its sentence followed by "Counted as spent: N micro-units." and a button to try again, enabled; a failed job with `outcome_unknown` false shows only its sentence; an axe scan of the counted state; the same for both panels.
- [ ] **Step 2: Run** `CHROMIUM_PATH=/opt/pw-browsers/chromium pnpm playwright test --trace off --workers=2 tests/e2e/sending.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the extra line in both panels' failure display; types gain `outcome_unknown` and `quote_micros`.
- [ ] **Step 4: Run** `pnpm typecheck`, the whole `pnpm vitest run`, and the whole Playwright suite. Expected: all pass with the usual 6 skipped R2 tests; if Postgres is down (tests skip), restart it with `/var/tmp/ensure-pg.sh`.
- [ ] **Step 5: Write the records**: update both security notes (the retry rule, what is counted, the over-count limit); `CM-PROVIDER-REGISTER.md` (unknown exposure is counted at the quote); decision `CM-002-SEND-01` (option A, the owner's choice, 2026-12-26); defect entries for any unproven guard found in the breaks; a security register line (one add-only migration, no new table or cross-company access).
- [ ] **Step 6: Commit** "At-most-once: what the person sees, proof and records", then push.

## Rulings made while writing the plan

- **Answered-but-unsaved work is counted.** The design lists lost answers, restarts and unreadable answers. A draft or suggestion that the writer answered and the studio then could not save (unusable answer, film changed, save error) is treated the same way, because the company will have billed for it. Cost if wrong: an over-count of at most the estimate in a rare case, never an under-count.
- **The mark is per attempt.** It is set before each send and cleared when that send certainly never left, so a refused attempt does not leave a job looking "possibly sent". Cost if wrong: none; a crash between mark and send over-counts, the safe direction.

## Self-review notes

- Spec coverage: mark-then-send (Tasks 2, 3); send once and retry only `NotSent` (Tasks 2, 3); settle rules and sweep (Tasks 2, 3); sentences and amount shown (Task 4); migration (Task 1); docs and registers (Task 4); ceiling counts an unknown outcome and a new job is allowed (Tasks 2, 3 tests).
- Existing tests that assert "nothing was charged" after a lost or unreadable answer change by design; the plan lists them under Tasks 2 and 3.
