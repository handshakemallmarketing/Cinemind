# AI screenplay drafting: design

Status: **proposed, awaiting the owner's approval.** Nothing here is built. No provider is enabled, no key exists and nothing is spent.

## Intent and why

A film's written script is saved on the Script page. The Screenplay page is a manual editor for scenes, beats and lines. The owner expected the studio to *draft* the screenplay from the script, and said so when they met the empty Screenplay page. Today a person types every scene by hand. This feature lets an owner ask for a draft, which a person then edits and approves like any other revision.

## Goals

1. A person on a film can press **Draft a screenplay from this script**. The result lands in the Screenplay editor as a normal new revision, marked **AI draft, not reviewed**.
2. A person is always the one who approves. Nothing in the draft counts as approved, and no earlier approval carries over to it.
3. It cannot spend money without an owner having set a ceiling (the ceiling starts at zero), and a quote is checked first, as with the existing simulated jobs.
4. The whole feature is built and tested against a **stand-in writer** (no company, no network, no key). A real company is a later plug-in the owner switches on, by adding a key themselves.
5. **Small extra (C):** a person can copy a ready-made request and paste back a screenplay written elsewhere. This needs no key and sends nothing anywhere.

## Non-goals and anti-goals

- No real provider adapter in this slice. Choosing the company waits until the stand-in version is done.
- No drafting of shots, cast, voices or video. Screenplay only.
- No automatic approval, and no draft silently replacing a person's work. A draft is always a new revision on top of the current one; earlier revisions stay.
- Anti-goal: the draft reaching a company without the owner knowing. A failure of that kind makes the feature a failure even if everything else works.
- Anti-goal: a key, a script's text or a draft appearing in a log, an error message or this repository.

## Constraints from the project

- Providers are all off. The existing job table accepts only the provider name `simulated`, enforced by the database. The application's database role can read but never change the spend ceiling.
- Spend uses whole micro-units, a quote before any job, a reservation, then a charge or release. An unknown cost never runs (`apps/api/src/gateway/budget.ts`).
- The screenplay has a fixed shape: scene, beat, dialogue line, with length limits (`apps/api/src/screenplay.ts`, `validateDoc`). Saving makes a revision that keeps each element's identity.
- Every tenant table has forced row-level security and composite tenant foreign keys.
- Existing jobs belong to a *take* (a video attempt). A drafting job does not, so it cannot reuse that table as it stands.

## Approaches considered

- **A. Drafting as a job inside the existing spend controls (chosen).** Quote, reserve, run, validate, settle; durable and safe to retry. Most work, strongest guarantees.
- **B. Call the company directly from one new screen.** Fast, but skips the ceiling and the quote. Rejected.
- **C. Copy and paste, no connection.** Free and private, but not "the AI drafts it". Kept as the small extra.

## The design

### What the person sees
On a film's Screenplay page, next to the editor:

```
[ Draft a screenplay from this script ]       (owners and editors, when drafting is on)
  Uses script version 2. Sends the script text to: <provider name>.
  Estimated cost: <amount>. Spending ceiling left: <amount>.
  [ Send the script and draft ]   [ Cancel ]
```
While it runs: "Drafting… you can leave this page." When done, a new revision appears marked **AI draft, not reviewed**, with a banner "Check every scene before you approve." If it fails: a plain sentence saying whether anything was charged.

Under it, the extra: **Copy a request to use elsewhere** and **Paste a screenplay you got elsewhere**. The pasted text is checked against the same screenplay shape and, if it fits, saved as a revision marked **Imported, not reviewed**.

### Rules
1. **Off by default, per company.** An owner switches drafting on. Until then the button is not shown and the server refuses the request. Switching it on names the provider and shows exactly what is sent.
2. **What is sent:** the text of the chosen script version, a fixed instruction, and the screenplay shape. Nothing else: no cast, no voices, no rights documents, no other film. This list is fixed in code and shown on screen.
3. **Cost.** The quote comes from the script's length (a stated upper bound on output length too). No quote means no job. A reservation is made, and released or charged when the job settles. The ceiling starts at 0, so enabling the feature alone spends nothing.
4. **The reply is untrusted.** It must parse and pass the screenplay check completely. Anything else is a failed job, never a partly saved revision. Lengths are capped; the draft's scenes get fresh identities.
5. **Marked and unapproved.** The revision records its source (`ai_draft` or `imported`), the script version it came from, the provider, the instruction version and the job. Approvals tied to wording do not transfer.
6. **Once only.** The same request twice makes one job (idempotency key). A restart asks the provider whether it already answered before sending again, so a charge cannot happen twice.
7. **Secrets.** The key is an environment setting on the API only, never stored in the database, returned by any route, logged or sent to the browser. Logs and errors name the provider and a short reason, never the text.
8. **Who.** Owners and editors who can open the film may draft; directors may not change screenplays today, and that does not change. Turning drafting on or off is owners only.

### Parts
- Migration: a drafting-jobs table (own states and leases; same spend ledger), a per-company setting for drafting on/off, and a source mark on screenplay revisions. The existing `simulated`-only rule for video jobs stays as it is.
- A text-provider interface with a stand-in writer that returns a fixed, valid screenplay, plus scenarios for tests: malformed output, oversized output, slow, fails once, always fails, lost answer.
- Routes: quote, start, status, cancel; owner switch; the import route; "copy a request".
- Studio: the panel above, and a clear "AI draft" marking.
- Docs and registers: what is sent where, owner steps to add a key later, new risks.

### Left to the builder
The table layout and state names; how the job runner is shared with video jobs; the exact instruction text; wording of messages. The builder must keep every rule above.

## Open decisions for the owner (not blocking this slice)
- Which company's service to connect first, and its price limits.
- Whether the script may leave the system at all for a real film. The stand-in version never sends anything.

## How it will be proved
Every rule above gets a test, and each is broken on purpose to check the test catches it: off by default, no spend at ceiling 0, nothing partial saved on bad output, one job for a repeated request, nothing sent beyond the listed text, no key in any response or log, a person who may not draft is refused, and tenant isolation. Browser tests cover the panel and the import. The result would still be provisional until a real provider run, which this slice does not do.
