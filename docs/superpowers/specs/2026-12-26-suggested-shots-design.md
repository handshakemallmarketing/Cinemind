# Suggested shots from a writer: design

Status: **approved by the owner on 2026-12-26.** Nothing here is built. No provider is enabled, no key exists and nothing real is spent.

## Intent and why

The Shots page starts empty. The owner asked for the studio to propose the shots, not only to add an empty placeholder for each beat ("no shots appear after screenplay"). Starter shots (built, on staging) are the plain version. This is the version where a writer reads the screenplay and suggests how each scene is covered: how many shots, how long, and the framing. A person then reviews and changes them like any other shot.

## Goals

1. On the Shots page, a person presses **Suggest shots** and each scene that has no shots gets a suggested list, marked **Suggested, not reviewed**.
2. It runs inside the same spend controls as drafting: a quote first, a reservation, then a charge or a release, under the owner's ceiling (which starts at zero).
3. It is built and proved against the **simulated writer** only. A real company is a later plug-in the owner switches on.
4. A person is always the one who accepts the shots. Nothing is generated, no take is made and no video job starts.

## Non-goals and anti-goals

- No real provider, no video generation, no cast or voice choices. Shots only.
- No replacing a person's work: scenes that already have shots are never touched.
- Anti-goal: a screenplay reaching a company without the owner knowing.
- Anti-goal: screenplay text, a suggestion or a key in a log, an error message or this repository.

## Constraints from the project

- Same ledger rules as drafting: whole micro-units, quote before work, one charge, never two (`apps/api/src/gateway/budget.ts`). The ceiling is shared by video jobs, drafts and suggestions, and the app cannot change it.
- A shot is a position in a scene plus versions (`shots`, `shot_versions` with a length in frames and an instruction text). Added by `insertShot` in `apps/api/src/routes/shots.ts`.
- A shot specification needs a production context (script and character inputs). Suggestions do not create those, so framing is written into the shot's instruction text, not into a specification.
- Every tenant table has forced row-level security and composite tenant keys.

## Approaches considered

- **A. A separate table and ledger for suggestions, sharing the writer interface and budget code (recommended, chosen below if approved).** Nothing already built and deployed for drafting is reshaped. Some duplicated code, small.
- **B. Extend the drafting table with a "kind".** Less new code, but it changes a deployed, approved schema whose checks are specific to screenplays.
- **C. Generalise drafting into a shared "text job" first.** Cleanest end state, but a refactor of working, deployed code with no new behaviour. Better done once a real writer exists.

## The design

### What the person sees
On the Shots page, beside **Start the shot list**:

```
Suggest shots
  Sends the text of the scenes below that have no shots, a fixed instruction and the shot shape to: Simulated writer (not a real AI).
  Scenes: 3. Estimated cost: <amount>. Spending ceiling left: <amount>.
  [ Send the scenes and suggest shots ]   [ Cancel ]
```
When done, each new shot carries a mark **Suggested, not reviewed** until a person changes it. A failure says in one sentence whether anything was charged.

### Rules
1. **Off by default, per company, with its own switch** (owners only). It is a separate switch from screenplay drafting because what leaves the system is different: the screenplay, not the script.
2. **What is sent:** the headings, beats and dialogue of the scenes that have no shots, a fixed instruction and the shot shape. Nothing else. The list is fixed in code and shown on screen.
3. **Only scenes with no shots.** Any other scene is left alone, and the quote counts only the scenes that would be sent.
4. **Cost** comes from the length of the text sent; no quote means no job. Reserved first, then charged once or released.
5. **The reply is untrusted.** For each scene it must give 1 to 12 shots, each with a length of 1 to 30 seconds (whole frames at 24 a second), a shot size, angle and movement from the existing lists, and a note of at most 300 characters. Anything else fails the whole job: nothing partial is saved. At most 300 shots in total.
6. **Saved all together or not at all.** The shots are created in one transaction with the charge. The framing is written into the instruction text, for example "Close up, eye level, static. Ama stirs a pot."
7. **Marked until reviewed.** A table records which shots a suggestion made. A shot shows the mark while its only version is the suggested one; any edit adds a version and the mark goes, as with a draft screenplay.
8. **Once only, and cut-off safe.** One idempotency key makes one job. A job cut off for more than 15 minutes is stopped and its reservation given back, by the same sweep as drafts.
9. **Who:** owners, directors and editors on the film, the same people who may add a shot by hand. The switch is owners only.
10. **Secrets:** none exist yet. A future key would be an API-only setting, never stored, returned or logged.

### Parts
- Migration: a per-company switch, a suggestions table (own states, scenario column for tests, request hash, idempotency key), a ledger table like the drafts one, and a table linking a suggestion to the shots it made. Forced RLS, composite keys, column-limited grants as for drafts.
- Budget: a third ledger, read together with the other two for the ceiling.
- The simulated writer gains a shots answer (one shot per beat, framing rotating through the lists) with the same test scenarios.
- Routes: switch, info (quote, ceiling, scene count), start, status, cancel. The Shots board route reports which shots are suggestions.
- Studio: the panel above and the mark.
- Docs and registers.

### Left to the builder
Table and state names, the instruction wording, and the wording of messages. Every rule above stays.

## Open decisions for the owner (not blocking this slice)
- Which company's service to connect first, and its price limits.
- Whether a real film's screenplay may leave the system.

## How it will be proved
Each rule gets a test and is broken on purpose: off by default, no spend at ceiling 0, only scenes with no shots sent, nothing partial saved on bad output, one job for a repeated request, nothing sent beyond the listed text, a person off the film refused, the mark going away on an edit, a cut-off job releasing its spend, tenant isolation. Browser tests cover the panel and the mark. It would still be proved only against a simulated writer.
