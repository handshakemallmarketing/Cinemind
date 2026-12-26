# Connecting a real writer: choices for the owner

Status: **options only, not approved, nothing built.** No provider is enabled, no key exists, nothing is spent. This note lists what only the owner can decide, what the builder would do after, and how it would be proved. It covers both screenplay drafting and suggested shots, which share the same seam.

## Why this is not just "add an adapter"

The simulated writer hides three things a real one will not:

1. **It remembers a request.** Today a retry asks the writer "did you already answer this dispatch key?" before sending again, so a charge cannot happen twice. Real text services generally do not offer that. If a reply is lost after the company has done the work, there is no way to ask. The rule has to change: **a request is sent at most once**; an ambiguous failure (timeout, dropped connection) is charged at the quote and failed, never silently re-sent.
2. **It is instant.** Drafts and suggestions run inside the web request, and a cut-off one is stopped after 15 minutes. A real writer can take a minute or more and can be cut off by the host's request timeout. It needs a background runner and a status the page can poll before any real call.
3. **Its price is invented.** Today a quote is `ceil(characters / 4) * 10` micro-units. A real quote must be an upper bound from the company's own price list: input estimated from the text, output capped by a stated maximum.

## What the owner decides (nothing starts without these)

1. **Which company first.** Candidates: Anthropic (Claude), OpenAI, Google (Gemini). The choice turns on (a) whether it can be told to answer in a fixed JSON shape, (b) its data-retention and training terms for text sent through the API, (c) price, (d) whether the owner already has an account. Prices and terms in this note are **not checked**; they must be read from the company's own pages by the owner before choosing. Note the builder is itself made by Anthropic, so the builder's preference should carry no weight here.
2. **Which text may leave the system.** For drafting, the script; for suggested shots, the scene headings and beats. Suggested first step: only a **made-up test film**, never the Elmina film or any real customer's script, until the owner has read the company's data terms.
3. **The money rules.** What 1 micro-unit is worth (proposed: one millionth of a US dollar), the ceiling, and a hard maximum for one draft or suggestion. Proposed for the first live test: a ceiling of 10,000 micro-units (one cent), so one small call can run and a second cannot.
4. **Who holds the key.** Proposed: the owner creates a key with the company's spending limit set at that company too, and adds it as an API-only setting on the host. The builder never sees it, it is never in the database, a response, a log or the repository.

## What the builder would do, in order, each its own approval

1. **Background runner**, proved with the simulated writer: drafts and suggestions return at once, the page polls, restarts are survived, the 15-minute stop becomes a longer, set limit. No provider.
2. **At-most-once sending and conservative charging**, proved with the simulated writer by a new scenario: "reply lost after sending". No provider.
3. **Provider settings, off by default**: a migration allowing the chosen provider name, an API-only setting for the key that must be present *and* switched on by the owner per company, and a fixed list of the one web address the adapter may call.
4. **The adapter**, written with plain `fetch` (no new library), asking for the fixed JSON shape, no tools, no web access. Proved against a **local fake server only**: request shape, no key or text in any log or error, timeouts, refusals, malformed and oversized replies, charge from the reply's reported usage but never above the quote.
5. **One owner-supervised live test** with the cent-sized ceiling and the made-up film, with the owner present. Its result, cost and any surprise go in the registers before anything wider.
6. Docs and registers; evidence for the review of PR #4.

## Risks the owner should know about

- A script is untrusted input to the model: text inside it can try to steer the reply. The reply is already checked whole against a fixed shape and can only create a screenplay or shots a person then reviews; the model gets no tools and no way to act.
- Real answers will be uneven in quality. The "not reviewed" mark and the review button exist for this.
- Real text leaving the system is the one thing this project has so far avoided. It cannot be taken back once sent.
- Only a live test shows real prices, real timeouts and real refusals. Until then every figure here is a plan.
