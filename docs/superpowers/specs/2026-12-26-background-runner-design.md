# Background runs for drafts and suggestions: design

Status: **approved by the owner on 2026-12-26.** Nothing here is built. No provider is enabled, no key exists and nothing real is spent. This is step 1 of `2026-12-26-real-writer-options.md`.

## Intent and why

Today pressing "Draft" or "Suggest shots" holds the web request open until the writer has answered. That is fine for the instant stand-in and wrong for a real writer, which can take a minute or more and can be cut off by the host's request time limit. The page also says "You can leave this page" while leaving the page cancels nothing but shows nothing either. This step makes the request return at once and the work finish behind it, proved entirely with the simulated writer. It changes no money rule and connects nothing.

## Goals

1. Starting a draft or suggestion returns at once (202) with its id and status `queued`; the writer is asked after the reply has gone.
2. The page shows progress by asking for the status every two seconds until it is finished, and shows the same progress if the person leaves and comes back.
3. Nothing changes about what is saved, charged, reserved or marked: the same all-or-nothing save, one charge, one job per Idempotency-Key.
4. A job that is cut off (a restart mid-run) is still stopped and its spend given back, as today.

## Non-goals and anti-goals

- No real provider, no key, no change to the money rules, no new table.
- Not a durable queue. A restart between the reply and the start of the run, or during a run, ends in the existing stop-and-give-back, and the person starts again. Said plainly on screen.
- Anti-goal: a run that is started twice, or two runs of one job charging twice. Anti-goal: a person's text or a reply in a log.

## Approaches considered

- **A. Start the run in the same server process after replying (recommended).** A small runner object holds the jobs in flight, runs at most 2 at a time (the rest wait their turn, still `queued`), and on shutdown waits briefly for those running. No new table, no new cross-company access. A restart loses what was waiting or running; the existing 15-minute stop gives the spend back.
- **B. A durable loop that finds queued jobs across all companies.** Survives a restart between reply and start. Needs a new database function that lists other companies' queued job ids, which is a new cross-company reach for a small gain with one server instance.
- **C. A separate worker service on the host.** The usual shape for a real product. A second paid service, more setup, and nothing to gain until there is real traffic.

A is chosen for now; B or C can replace the runner later without changing the routes or the page.

## The design

### What the person sees
```
[ Send the scenes and suggest shots ]
Working on it. You can leave this page. (status: queued → running → done)
```
When it finishes, the same notes as today ("Added 3 suggested shots…", or the one-sentence failure). Leaving and returning shows the job still running or its result. A "Cancel" stays available while it is `queued` only, as today.

### Rules
1. `POST …/drafts` and `POST …/shots/suggestions` return **202** (new job) or **200** (same key again, with the job's current status) and the job's id and status. Reserve and record still happen in one transaction before the reply.
2. A runner in the server process starts the job after the reply. At most **2** jobs run at once; others wait, status `queued`, and can still be cancelled.
3. Starting a job is the existing atomic `queued → running` update, so two runners can never run one job.
4. The info routes (`…/screenplay/drafting`, `…/shots/suggesting`) report the film's **active job** (id and status) so a returning page can follow it.
5. On shutdown the server stops taking new starts and waits up to 10 seconds for running jobs; anything still running is left to the existing stop-and-give-back.
6. The scenario test lever on the simulated writer still works (tests only). A new "slow" scenario waits long enough to prove the request does not.
7. **Tests mostly stay as they are**: a server option `runInBackground` (on in the real server, off in the existing test servers, so their one-call behaviour stays). New tests run the background mode: 202 at once with a slow writer, polling to done, double press makes one job, the cap of 2, cancel while queued, shutdown waits, a run that fails saves and charges nothing, no text in any log.

### Parts
- `apps/api/src/runner.ts` (new): the in-process runner (queue, cap, drain).
- Routes for drafts and suggestions: reply 202 and hand the job to the runner when the option is on.
- Info routes: add the active job.
- Panels: poll while the job is queued or running; rejoin an active job on load.
- Docs: the "known limits" lines and registers updated; the 15-minute stop stays.

### Left to the builder
Names, the polling code, wording. Every rule above stays.

## Open decisions for the owner (not blocking)
- Whether the page should also tell a person when a job is lost to a restart ("the server restarted, start again") rather than only showing the existing stopped message. Proposed: yes, the existing sentence already says "for example because the server restarted".

## How it will be proved
Each rule gets a test and is broken on purpose: reply not waiting for the writer, a job started twice, the cap, cancel while waiting, shutdown draining, the active job on the info route, the poll in the browser, and no text in a log. It is proved only against the simulated writer.
