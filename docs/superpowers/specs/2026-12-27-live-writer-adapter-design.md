# Live writer adapter: design

Status: **waiting for the owner's approval.** Nothing here is built. No key exists, no live access is enabled and nothing is spent.

Follows `2026-12-26-real-writer-options.md` (steps 4 and 5) and `2026-12-27-provider-settings-design.md` (the gates, already built). Written from the owner's authorization of 2026-12-27, which chose the providers, the data rule, the key rule and the spending limits, and asked for this design, a capability matrix, model choices, cost estimates, a threat model and an acceptance-test plan **before** any implementation.

## 1. What the owner decided (recorded as given)

- **Primary writer: Anthropic (Claude)** for drafting, dialogue, character and continuity, and suggested shots. **Secondary: OpenAI** for structured shot planning, independent review, and later failover. **Google Gemini** reserved for later visual analysis. DeepSeek and Mistral are optional futures, not planned.
- **Provider-independent.** The film data, Film Memory, Character DNA and production instructions stay CINEMIND's own; a provider is replaceable without rewriting them or moving data.
- **Only made-up test-film text may be sent**, and only in a separately approved live test. Never: the Elmina film or its research, any customer script, personal information, production records, credentials.
- **The owner creates and holds the keys** and adds them as Railway backend service secrets. Never in the repository, the studio, the database, logs, fixtures or chat.
- **Proposed test ceiling: $10 per provider, $20 combined.** This is a proposal, not authority to spend.
- **No automatic fallback** between providers, and no script sent to a second provider without an explicit choice.
- **Release rule:** no merge, deploy, live access or charge under this authorization. Return this design for approval first.

One thing to say plainly: I am Claude, made by Anthropic. Choosing Claude as primary is the owner's call and I have built nothing that favours it. The benchmark in section 8 decides the permanent primary, and the owner (not I) should do the scoring.

## 2. Design

**A common writer interface** that both existing runners already use (`write`, `quote`, `lookup`, `forget`), with one adapter per provider behind it. The runners, the at-most-once rules and the four gates do not change.

- **Names.** The provider name stored on each job becomes the provider (`anthropic_writer`, later `openai_writer`) instead of the single `live_writer`. One add-only migration widens the allowed list. The person chooses the provider per job, as they choose live today.
- **Keys.** One setting per provider (proposed `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`; the owner may prefer other names). Same handling as today: read once at start, memory only, a malformed one stops the start without quoting it, the screen shows only "connected" or "not connected".
- **Fixed address per provider**, written in code, never a setting. Requests use plain `fetch` (no vendor library), `https` only, no redirects followed, no proxy settings read from the environment, a hard timeout and an output-size limit.
- **What an adapter does.** Builds the fixed instruction plus the allowed text (the same shape the stand-in gets today), asks for output in the fixed JSON shape (no tools, no web access, no files), reads the answer's token counts, and returns the parsed answer. The existing output check then accepts or rejects it exactly as now, so a model's text is only ever data. Anything saved is marked "not reviewed" until a person approves it.
- **Failure sorting (the at-most-once rules).** "Never left" (`NotSent`) only when no byte of the request was written: name lookup failed, connection refused, TLS failed before sending. Anything after the request is on the wire (timeout, reset, 5xx, an unreadable body) is "maybe sent" and counts the estimate, with no resend. A clear refusal from the provider before work (for example a rejected key or an over-limit error) is "not sent" only when the provider says so unambiguously; otherwise maybe-sent.
- **Money.** The quote becomes a worst case: estimated input tokens times the input price, plus the **maximum** output tokens we ask for times the output price, in micro-units (1 micro-unit is a millionth of a US dollar). Settling charges the quote as today (the whole estimate when the outcome is unknown). Actual token counts from the answer are recorded for comparison, never used to charge less until the owner decides to allow that. Prices live in versioned code settings the owner confirms; a price the code does not know makes the quote refuse.
- **Spending controls.** The company ceiling already applies to every ledger. New: a ceiling **per provider** (the owner proposed $10 each), an emergency suspension (the company switch off, or removing the key, already stops everything at once; a "suspend all live providers" switch adds one press), a fixed cap on output tokens per job, and the existing retry limit (3, only for never-left).
- **Provenance.** Each job stores provider, model identifier and instruction version. Model identifiers are a setting, never hard-coded in a runner, and a change is a new recorded value.

## 3. Provider capability matrix

What the interface needs from a provider, and what is verified. **Nothing below is verified against a provider yet**; that is part of the terms-and-docs review before any live-test request.

| Need | Anthropic | OpenAI | Verified |
|---|---|---|---|
| Plain HTTPS request/response, no SDK | expected | expected | no |
| Structured JSON answer to a fixed shape | to confirm which mechanism | to confirm which mechanism | no |
| Token counts in the answer | expected | expected | no |
| Hard cap on output tokens | expected | expected | no |
| Clear "request rejected before work" signal | to confirm | to confirm | no |
| Idempotency or request key | to confirm (we do not rely on it) | to confirm (we do not rely on it) | no |
| Data kept after the call, and for how long | to review | to review | no |
| Trained on API data | to review | to review | no |
| Zero-retention option, and its limits | to review | to review | no |
| Current prices and model list | to read from the provider | to read from the provider | no |

## 4. Proposed model selections

Selections are settings, not code, and need the owner's confirmation after the pricing and model list are read from each provider's own page.

- **Drafting and suggested shots, Anthropic:** a mid-tier current Claude model (candidate: `claude-sonnet-5-6`). A larger model only if the benchmark shows a quality gain that justifies its price.
- **Shot planning and independent review, OpenAI:** I have not verified OpenAI's current model names and will not guess one. The owner (or the review step) names it from OpenAI's current list.
- **Gemini, DeepSeek, Mistral:** not selected.

## 5. Cost estimates

Not computed from real prices, because I have not verified them. My searches returned conflicting rate cards, so I will not publish a figure as fact. The method is fixed so it can be filled in once prices are read from the providers' pages:

worst-case cost (USD) = input tokens × input price per million ÷ 1,000,000 + max output tokens × output price per million ÷ 1,000,000.

**Illustration only, with made-up prices of $3 and $15 per million:** a 10,000-character test script is about 3,000 input tokens; allowing 8,000 output tokens gives about $0.009 + $0.12 = **about $0.13** worst case per draft. At that rate a $10 ceiling covers roughly 75 worst-case drafts. Real figures will differ; the quote is what the ceiling actually uses.

I suggest the first supervised test uses a ceiling well under $10 (for example $2 on one provider) and raises it only after the first run's recorded token counts are checked against the estimate. That is the owner's call.

## 6. Security and data governance

Adopted from the owner's authorization: synthetic text only; Elmina 1482 and customer scripts prohibited; server-side access only; no automatic fallback; logging of metadata, token counts and cost only (never text or secrets); model selection configurable, versioned and auditable.

**Terms to review before any live-test request** (the owner reads and accepts these; I summarize and cite, I do not decide): each provider's commercial API terms; data retention, including any default retention for abuse monitoring; whether API data is used for training; any zero-retention programme and what it excludes; intellectual-property provisions for outputs; regional and sub-processor terms. No-training is not the same as no-retention. My searches found leads only (for example, that both providers state API data is not used for training by default, that OpenAI describes default abuse-monitoring logs kept up to 30 days, and that Anthropic describes zero retention as available on request with exclusions) and found conflicting pages on current models and prices. These are **unverified leads from search summaries, not findings**:

- Anthropic: `https://platform.claude.com/docs/en/build-with-claude/api-and-data-retention` and `https://platform.claude.com/docs/en/about-claude/pricing`
- OpenAI: `https://developers.openai.com/api/docs/guides/your-data` and `https://developers.openai.com/api/docs/pricing`

## 7. Threat model

| Threat | Control |
|---|---|
| A key leaks (logs, replies, tests, repo, errors) | Memory only; never returned or logged; tests assert a made-up key never appears; secret scan in CI; a provider's error body is never copied into our errors |
| The wrong text leaves (a real script, Elmina) | Four gates already built (key, company, film mark, per-job choice); only a film an owner marked; terms review before the first live call; a made-up-film rule recorded in the live-test approval |
| The address is changed (redirect, proxy, setting) | Address fixed in code; redirects refused; environment proxy settings ignored; https only |
| Model output acts as instructions | Output is parsed against a fixed shape and validated; it is only ever saved as data marked "not reviewed"; no tools, no browsing, no code run |
| Cost runaway | Worst-case quote, per-provider ceiling, token cap, retry limit, suspension switch |
| A request is sent twice and paid twice | Mark-then-send; one send after any failure that may have left (built) |
| Provider outage or slowness | Hard timeout; a timeout after sending counts as maybe-sent; no automatic fallback; the person may try again or choose the other provider |
| A silent fallback sends a script to a second company | No fallback; the provider is chosen per job and recorded on it |
| Output too large or malformed | Size limit before parsing; existing output checks reject and count the estimate |
| Retained or trained-on data | Synthetic text only until the terms are reviewed and a retention decision is made by the owner |
| Another company's text mixed in | No shared state between jobs; each request built from one film's own data (existing row-level security) |

## 8. Benchmark plan (to choose the permanent primary)

Identical made-up assignments to both providers, scored blind where possible, by the owner or people the owner picks (not by me, since I am one of the contestants). Weights proposed by the owner: screenplay and narrative quality 25%, character and story continuity 20%, cinematic shot quality 20%, structured-output reliability 15%, cost per accepted deliverable 10%, latency and reliability 5%, security and data governance 5%. Security is also a **pass/fail gate**, whatever the score. This needs live calls, so it is a later, separately approved step.

## 9. Acceptance-test plan (local fake servers only, no live calls)

For each adapter, against a local fake server that can misbehave on request:
1. Request shape: right address and method, fixed headers, key sent only in the header the provider expects, text only from the allowed fields, no extra fields.
2. A good answer: parsed, validated, quoted, charged once, token counts recorded, marked "not reviewed".
3. Never-left failures (refused connection, bad name, failed TLS): retried up to three times, charge 0.
4. Maybe-sent failures (timeout after the body, reset mid-answer, 5xx, unreadable body): one send, estimate counted, no retry.
5. Rejected-before-work answers (bad key, over limit): sorted by the rule above, never retried when ambiguous.
6. Malformed, oversized, empty and prompt-injected answers: rejected or saved only as data; nothing executed.
7. Redirect refused; environment proxy variables ignored; non-https refused.
8. The key and the script never appear in any log, error, reply, thrown message or test output; a provider error body is not copied.
9. Per-provider ceiling and suspension switch stop a job before any request; a closed gate at run time stops it.
10. The provider name, model and instruction version are stored on each job.
11. No fallback: with one provider failing and the other available, the failed job fails; nothing is sent to the second.
Each rule broken on purpose, as before.

## 10. Build order after approval

1. Provider names, per-provider keys, model settings, per-provider ceiling and suspension switch (one add-only migration), still with no adapter.
2. The Anthropic adapter against a local fake server, with the acceptance tests above.
3. The OpenAI adapter against its own fake server, after the first is accepted (or now, if the owner prefers both together).
4. The terms-and-prices review document, for the owner to accept.
5. A request for a **supervised live test** (made-up film, small ceiling, owner present). Not started without a separate approval.
6. The benchmark, separately approved.

## 11. Decisions I need from the owner

1. **Per-provider ceilings.** Today there is one ceiling per company. Is one company ceiling of $20 enough for now, or do you want a separate $10 limit per provider (a small schema change)? I recommend per-provider.
2. **Adapter order.** Anthropic first and OpenAI after the first is accepted (recommended), or both together?
3. **First test ceiling.** The proposed $10 per provider, or a smaller first test (I suggest about $2) raised later?
4. **Key setting names.** `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`, or other names?
5. **Who scores the benchmark.** You or people you choose; I will not score it.
6. **Model names.** Confirm after you have seen each provider's current model list and prices; I will not pick OpenAI's.
