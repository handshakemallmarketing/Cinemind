# Provider settings, off by default: design

Status: **approved by the owner on 2026-12-27, with option A.** Nothing here is built. Follows `2026-12-26-real-writer-options.md`, step 3 of its build order (the runner and at-most-once sending, steps 1 and 2, are done).

## What this is for

Today only the stand-in writer exists. This step builds every *gate* a real writer must pass, and nothing that talks to a real company. When it is done a real writer can be plugged in (step 4) without further decisions about who may switch it on, which films may use it, and where its key lives. With the gates built and no adapter, switching everything on still sends nothing anywhere.

## The rules

1. **Four things must all be true before any text leaves**, checked together at the moment a job starts, and again when it runs:
   - the server has a writer key (an API-only host setting, never in the database, a response, a log or the repository);
   - the company's owner has switched the live writer on for the company (new switch, default off, owner only, separate from the existing drafting and suggesting switches);
   - the film has been marked by an owner as "may be sent to a live writer" (new per-film mark, default off, owner only);
   - the job's writer is the live one (a person picks it per job; the stand-in stays the default).
   Any one missing: the job uses the stand-in or is refused with a plain sentence. Never silently falls back to a live writer, and never silently from live to the stand-in once chosen.
2. **One fixed web address.** The live writer may call one address, written in code (chosen with the company in step 4). A setting cannot change it. This step ships the slot with no address, so it can call nothing.
3. **Key handling.** Read once at start from one environment setting. A key that is present but malformed stops the start with a sentence (no value shown), like the R2 settings. Never logged, never returned; the owner's screen only ever shows "connected" or "not connected".
4. **Money.** A live job uses the existing quote, reserve and settle under the one ceiling and the at-most-once rules. The first live ceiling stays what the owner sets; nothing here raises it.
5. **Records.** Each job already stores its writer name; the database list of allowed names gains one neutral name, `live_writer` (renamed to the company's name in step 4 if the owner prefers). Add-only: a relaxed check and two boolean columns.
6. **What a person sees.** The owner's panel shows "Live writer: not connected" (no key) or "connected, off" or "on for this company". The film page shows the per-film mark with one sentence on what it allows. Editors see the state read-only.

## Approaches

- **A (recommended): company switch plus per-film mark.** The owner opts a company in once, then opts each film in. Costs an extra tick per film; stops a real customer's script leaving by accident, which the options note called the main risk.
- **B: company switch only.** Simpler, but once on, every film in the company can be sent.
- **C: per-film mark only, no company switch.** Fewer settings, but no single "off" for the whole company.

## Not in this step

The adapter and any web call (step 4); choosing the company; any key; any live test (step 5). The stand-in remains the only writer that runs.

## Proof plan

Each of the four conditions removed in turn refuses (tests per condition, for drafting and suggesting); an editor or director cannot flip either switch (404/403 as elsewhere); another company's switch and films are invisible; the key never appears in any response, error or log line (tested with a sentinel value); a malformed key stops the start; a job cannot be started live when anything is missing, and a started live job does not fall back to the stand-in; with everything on, the stub writer refuses before sending and charges nothing. Each rule broken on purpose.
