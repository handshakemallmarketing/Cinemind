# At-most-once sending to a writer: design

Status: **approved by the owner on 2026-12-26, with option A.** Nothing here is built. No provider is enabled, no key exists and nothing real is spent. This is step 2 of `2026-12-26-real-writer-options.md`, proved with the simulated writer only.

## Intent and why

Today, if the writer fails, the studio tries again (up to 3 times) and, if all fail, says "nothing was charged". That is only true because the stand-in writer remembers each request and never charges twice. A real company's service does not let us ask "did you already do this one?". If our request is sent and the answer is lost (a timeout, a dropped connection, a restart), the company may have done the work and billed us, and we cannot tell. Sending again could bill twice. Saying "nothing was charged" could be false.

So the rule changes from "retry until it works" to **"send once, and be honest about what we cannot know."**

## Goals

1. A request is sent to a writer **at most once**, ever, for one job.
2. Before anything is sent, the studio writes down that it is about to send. That record survives a crash, so a restart can tell "never sent" from "possibly sent".
3. A failure that is **certain not to have been sent** (the writer was never reached) charges nothing, and may be tried again safely.
4. A failure where the request **may have been sent** (timeout, dropped connection, restart after sending, unreadable answer) counts the full estimate as spent against the ceiling, once, and says so in plain words. We never claim "nothing was charged" when we cannot know that.
5. The spending ceiling can never be exceeded by a retry, a restart, or a lost answer.

## Non-goals and anti-goals

- No real provider, key or spend; no change to who may draft or suggest; no change to the 202 reply or the page's flow.
- Not a billing reconciliation tool. We do not fetch the company's real invoice.
- Anti-goal: a second paid send for the same job. Anti-goal: a message that says "nothing was charged" when the request may have been sent. Anti-goal: any of the person's text in an error or a log.

## Approaches considered

- **A. Count the estimate as spent when the outcome is unknown (recommended).** Simple and safe: the ceiling can only ever be over-counted, never under-counted. The owner may see a charge of up to the estimate for work that never arrived. The estimate is already a cap (the quote is an upper bound), so the loss is bounded and small.
- **B. Hold the reserved money until someone reconciles.** More accurate, but it freezes part of the ceiling until an owner opens a screen and decides, which needs a new screen and new work for the owner. Reasonable later; heavy now.
- **C. Ask the company whether it did the work (lookup by key).** Some services may offer this; the ones we know of for plain text requests do not. The writer interface already has a `lookup` for a provider that can; a provider that can will use it to turn "unknown" into a certain yes or no. Not relied on.

A is chosen for now. C slots in per provider later without changing the rules. B can be added on top (a way to correct an over-count from a real statement) if the owner wants it.

## The design

### What the person sees
- Not sent (certain): "The writer could not be reached, so nothing was sent and nothing was charged." They can try again at once.
- Maybe sent: "We sent the script, but the writer's answer was lost, so we cannot tell whether it did the work. To be safe we counted the estimate (N micro-units) as spent. Nothing was saved. You can try again." (Same shape for suggested shots, with "the scenes".)
- The spending figures show that amount as spent, like any other charge.

### Rules
1. **Mark, then send.** In its own committed transaction, set `dispatched_at = now()` on the job, then call the writer. The mark is committed before any request leaves.
2. **Send once.** The retry loop goes. The writer reports a failure as one of two kinds: `not_sent` (the request never left: refused locally, no connection made) or anything else, which counts as `maybe_sent`. Only `not_sent` may be retried, up to 3 times, because nothing could have been paid. After any `maybe_sent`, no further send for this job, ever.
3. **Settling.** `not_sent` after all attempts: settle at 0. `maybe_sent`, a lost or unreadable answer, a restart, or the 15-minute stop **with** `dispatched_at` set: settle at the quote (the full reserved amount) and set `outcome_unknown = true`. The stop with **no** `dispatched_at` settles at 0 as today.
4. **A usable answer** settles at the quote as today (the stand-in has no separate usage figure; a real adapter may settle at reported usage, never above the quote).
5. Settling stays idempotent: a job's charge is written once.
6. Failure sentences are fixed (`REASON` gains `not_sent` and `unknown`), contain no script or scene text, and the amount is read from the stored quote.
7. A new job (new Idempotency-Key) after an unknown outcome is allowed and may pay again; the message says the earlier estimate was counted.

### Parts
- **One migration** (`0034`): `dispatched_at timestamptz` and `outcome_unknown boolean NOT NULL DEFAULT false` on `screenplay_drafts` and `shot_suggestions`; the app role may update only those columns, as it does for the others. Add-only; existing rows read as never dispatched and not unknown.
- `drafting/provider.ts` and `suggesting/provider.ts`: a `NotSent` error type the writers throw only when the request never left. The stand-in's `always_fail` and `fail_once` throw `NotSent`; `lose_result` throws a plain error after it has "sent". Scenario names and the database list of allowed scenarios stay as they are.
- `drafting/runner.ts` and `suggesting/runner.ts`: mark before send, retry only `not_sent`, settle by the rules above, and the sweep for cut-off jobs settles at the quote when `dispatched_at` is set.
- Panels: they already show `last_error`; the job reply gains `outcome_unknown` so the panel can say how much was counted.
- Docs and registers: the two security notes, the provider register, a decision entry and a defect entry.

### Left to the builder
Names, the exact sentences within the shapes above, and the test layout.

## Open decisions for the owner

1. **A, B or C** for an unknown outcome (recommended: A now).
2. Whether a person may start another job straight after an unknown outcome (recommended: yes, with the message above).

## How it will be proved

Each rule gets a test and is broken on purpose: the mark is already in the database while the writer is working (checked from inside the writer); `lose_result` is sent once and charged once, never twice; a refused send charges nothing and may retry; a restart after the mark charges the quote, one before it charges nothing; a second settle changes nothing; the ceiling counts an unknown outcome; no text appears in an error or a log. Proved only against the simulated writer.
