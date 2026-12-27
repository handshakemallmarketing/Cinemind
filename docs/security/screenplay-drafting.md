# Screenplay drafting

Status: built against a **simulated writer only**. No company is connected, no key exists, and nothing leaves the system. The feature is **provisional until a real provider has been run once**, which has not happened and needs the owner's separate approval.

## What a person can do

- On a film with **no scenes**, an owner or editor can ask for a draft screenplay from the film's latest saved script. A person edits and approves the result in the existing Screenplay editor. A film that already has scenes is refused (the owner chose this on 2026-12-25).
- Or copy a ready-made request to use in any tool they already have, then paste the screenplay it returns. This sends nothing anywhere and costs nothing.

## What is sent to a writer

Only these three things (`SENT_FIELDS` in `apps/api/src/drafting/request.ts`, shown on screen before anyone presses the button, and checked by a test):

1. the text of the chosen script version;
2. a fixed instruction;
3. the screenplay structure the answer must fit.

Never sent: cast, voices, rights documents, other films, people's names or email addresses.

## Rules the code enforces

| Rule | Where | Proved by |
|---|---|---|
| Off for every company until an owner switches it on | `tenant_features`, `DRAFTING_OFF` | `is off until an owner switches it on…` |
| Only an owner switches it; directors cannot draft | route roles | `only an owner can switch it`, `a director cannot draft…` |
| No spend without a quote and room under the ceiling; ceiling starts at 0 | `reserve(..., "draft")`, one ceiling shared with video jobs | `ceiling 0 gives a plain refusal…`, `drafting-budget.test.ts` |
| A repeated request makes one draft | `Idempotency-Key`, unique per company | `a repeated request…` |
| The reply is untrusted: whole screenplay or nothing | `checkDraftOutput` | `bad writer output saves nothing…` |
| A person's edit during a draft wins | base revision checked when saving | `a screenplay changed during the draft…` |
| Marked not reviewed, with where it came from | `screenplay_revisions.source`, `source_meta` | `a successful draft charges its quote and marks…` |
| No script text in any response, log or stored error | fixed error sentences only | `no response, log line or error contains the script text` |
| Another company cannot see a draft | forced row-level security | `drafting-schema.test.ts`, `another company's draft is not found` |

The database itself refuses any provider name other than `simulated_writer`. Video jobs keep their own `simulated`-only rule.

## When a real writer is added later (not done)

1. The owner chooses the company and approves that the script text of real films may leave the system.
2. The key is added by the owner as an API-only setting on the host, never in the database, never in a response, never in the repository. Claude never sees it.
3. A new provider name is allowed by a new migration, and an adapter implements `TextProvider` (`apps/api/src/drafting/provider.ts`).
4. Drafts must then run in a background worker with a status page, not inline.
5. The spend ceiling stays at 0 until the owner sets it.

## Known limits

- In the real server a draft runs behind the reply, inside the server process (`apps/api/src/runner.ts`, at most 2 at a time), and the page follows it. This is not a durable queue: a restart loses a draft that was waiting or running, and the 15-minute stop gives its held money back. A real writer also needs at-most-once sending first (see `docs/superpowers/specs/2026-12-26-real-writer-options.md`).
- The simulated writer's answer is a fixed outline of the script's own scene headings, not writing. It exists to prove the guard rails.
- Nothing here has met a real provider: real prices, real answer shapes, timeouts and refusals are all untested.
- A draft that fails after the writer answered is not charged. A real provider may charge for an answer we then throw away; that cost and policy are undecided.
- A draft interrupted by a server restart is stopped after 15 minutes (`STALE_AFTER_MINUTES`) and its reserved spend given back, whenever anyone starts a draft or opens the drafting box; there is no background timer. An answer that arrives after the stop saves nothing and charges nothing. A real writer that may take longer than 15 minutes must raise the limit first.
- The "not reviewed" mark follows the draft or paste the screenplay began as, through any number of saves, until an owner or editor presses "I have checked every scene" (`screenplay_reviews`, one row per revision, append-only). A review is one person's statement about the whole draft; it records no scenes, and a later edit is not flagged. Approvals are separate, are never carried over to a draft, and are not blocked by an unreviewed mark.

## Sending once (added 2026-12-26)

The studio saves "about to send" before it asks a writer, and asks at most once after any failure that may have left. Only a refusal that certainly never left (the writer could not be reached) is tried again, up to three times. A lost answer, a restart after the mark, or an answer that could not be used or saved counts the full estimate as spent and says so; a restart before the mark costs nothing. This can over-count against a real provider's bill, never under-count (CM-SEND-L1).
