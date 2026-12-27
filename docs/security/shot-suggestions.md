# Suggested shots

Status: built against a **simulated writer only**. No company is connected, no key exists, and nothing leaves the system. The feature is **provisional until a real provider has been run once**, which has not happened and needs the owner's separate approval.

## What a person can do

- On the Shots page, an owner, director or editor on the film can ask for suggested shots for the scenes that have **no shots**. The writer proposes, for each scene, a short list of shots: length (1 to 30 seconds), shot size, angle, movement and a note. A person reviews and changes them like any other shot.
- Each suggested shot is marked **Suggested, not reviewed** until someone saves a new version of it. Shots made by hand, and scenes that already have shots, are never touched.
- Nothing is generated: no take, no video job, no cast or voice choice.

## What is sent to a writer

Only these three things (`SUGGEST_SENT_FIELDS` in `apps/api/src/suggesting/request.ts`, shown on screen before anyone presses the button, and checked by a test):

1. the heading and beat text of the scenes that have no shots;
2. a fixed instruction;
3. the shot structure the answer must fit.

Never sent: the script, cast, voices, rights documents, other films, people's names or email addresses. This differs from drafting, which sends the script; that is why it has its own owner switch.

## Rules the code enforces

| Rule | Where | Proved by |
|---|---|---|
| Off for every company until an owner switches it on | `tenant_features.shot_suggestions`, `SUGGESTING_OFF` | `is off until an owner switches it on…`, `only an owner can switch it…` |
| No spend without a quote and room under the ceiling; ceiling starts at 0 | `reserve(..., "suggest")`; one ceiling shared with video jobs and drafts | `with the ceiling at zero refuses…`, `suggesting-budget.test.ts` |
| Only scenes with no shots are sent or changed | `scenesWithoutShots`, the scene ids saved at the start | `sends only the scenes that have no shots…`, `refuses before quoting when there is nothing to suggest for…` |
| A scene that gains a shot by hand during the run is skipped | the save step | `a scene that gains a shot by hand while the writer works is skipped…` |
| The reply is untrusted: every scene answered once, no other, every shot within limits, or nothing at all | `checkSuggestOutput` | `suggesting-writer.test.ts`, `an answer that is not usable saves nothing and charges nothing…` |
| Saved all together with the charge, or not at all | one transaction | same tests; `a writer that fails once, or loses its answer…` |
| A repeated request makes one job and one charge | `Idempotency-Key`; ledger unique per kind | `makes one job and one charge for the same key…` |
| Marked until reviewed | `suggested_shots` and the shot's version count | `an edit to a suggested shot takes the mark off` |
| A job cut off for 15 minutes is stopped and its spend given back; a late answer saves nothing | `sweepStaleSuggestions`, `FOR UPDATE` status check | `a suggestion that was cut off…` |
| Not on the film means not found; not a member means refused | `authorizeProject` | `a person who is not on the film…` |
| No scene text in any response, log or stored error | fixed error sentences only | `no response, log line or error contains the scene text` |
| Another company cannot see a suggestion | forced row-level security | `suggesting-schema.test.ts` |

The database itself refuses any provider name other than `simulated_writer`, and the app role cannot change a suggestion's provider, request hash or scenes after creation.

## When a real writer is added later (not done)

1. The owner chooses the company and approves that the text of real scenes may leave the system.
2. The key is added by the owner as an API-only setting on the host, never in the database, a response or the repository. Claude never sees it.
3. A new provider name is allowed by a new migration, and an adapter implements `ShotWriter` (`apps/api/src/suggesting/provider.ts`).
4. Suggestions must then run in a background worker with a status page, not inline, and `STALE_AFTER_MINUTES` raised first.
5. The spend ceiling stays at 0 until the owner sets it.

## Known limits

- In the real server a suggestion runs behind the reply, inside the server process (`apps/api/src/runner.ts`, at most 2 at a time), and the page follows it. This is not a durable queue: a restart loses one that was waiting or running, and the 15-minute stop gives its held money back.
- The simulated writer's answer is a fixed pattern: one five-second shot per beat with framing taken in turn from the lists. It is not a reading of the scene.
- Nothing here has met a real provider: prices, answer shapes, timeouts and refusals are all untested.
- A suggestion that fails after the writer answered is not charged. A real provider may charge for an answer thrown away; that policy is undecided.
- If a scene gets a shot by hand while the writer works, the quote is still charged for the other scenes' shots (the writer was asked about all of them). If every scene did, nothing is saved or charged.
- The framing lives in each shot's instruction text, not in a shot specification, which needs cast and script inputs a suggestion does not create.
- The "Suggested, not reviewed" mark goes at the first edit, whether or not the person checked the rest.

## Sending once (added 2026-12-26)

Suggestions follow the same rule as drafts: mark before sending, one send after any failure that may have left, retries only for a refusal that never left, and the full estimate counted as spent when the outcome is unknown or the answer could not be saved. See `screenplay-drafting.md` and CM-SEND-L1.
