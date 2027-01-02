# CM-009A — Implementation register (security remediation and independent review)

**This is the single authoritative status register from CM-009A on.** `CM-009-IMPLEMENTATION-REGISTER.md` records what CM-009 reported at `b0526be`; where the two differ, this one is right. Other CM-009 documents describe design and procedure and carry no status.

Branch `claude/cm-oss-002`, baseline verified at the start: head `b0526bea15498c248655bacbf950aaeda9cc1278`, as reported. A draft pull request (base `claude/m2b-design`, the branch this one grows from) carries the candidate; it is not to be merged.

**Gate: RED. M2 and M3: NOT CERTIFIED. "READY FOR AUTHORIZED HOSTED CPU CERTIFICATION": NOT DECLARED.** Reasons, precisely: CM-R52 (an independent security assessment by a person who did not write this code) has not happened; no automated review has been read and dispositioned by a person; every hosted item below is NOT TESTED by construction. Nothing in CM-009A provisioned infrastructure, rented a GPU, downloaded model weights, made a paid call, created a bucket, credential or Cloudflare setting, touched staging or production, merged, or spent money. The $25 and seven-day parameters are still unapproved proposals.

Status words: **VERIFIED LOCALLY** (an automated test on this machine with a local database, local storage and synthetic provider; real processes where stated), **HOSTED VERIFIED** (none), **PARTIAL**, **FAILED**, **BLOCKED**, **NOT TESTED**.

Defect ids CM-R44 to CM-R52 were proposed by the owner; the highest id before CM-009A was CM-R43, so they are adopted as given with no collision.

## 1. Requirement register

| ID | Deliverable | Pri | Status | Where | Evidence and limits |
|---|---|---|---|---|---|
| CM-R44 | Runnable remote worker | P0 | **VERIFIED LOCALLY** (real processes; no hosted run). **Review round 1 corrected this claim:** lost-worker recovery was not actually scheduled (the process test called it by hand); it now runs in the 15-second background job, see §8 | `inference/remote-worker-main.ts`, `remote-worker-config.ts`, `remote-worker.ts`, `supervised-run.ts`, `job-child.ts`, `deploy/worker-host/bin/remote-worker` | `remote-worker-process.test.ts` (15 tests): starts the actual program against a real listening API. Refuses to start with a database address, storage key, signing key or token-in-environment (exit 2, value never printed); plain http only on loopback with an explicit switch; job runs in a separate process group with a nearly empty environment; token never in logs; SIGTERM idle exits 0 and deregisters; SIGTERM mid-job kills the job process and leaves the work queued; SIGKILL of the worker leaves no orphan job process and a replacement finishes it once; a token the API rejects ends the process (exit 4). **Not shown:** systemd supervision, a real host, restart storms |
| CM-R45 | Runnable isolation reporter | P0 | **VERIFIED LOCALLY** as an executable; independent verification **PARTIAL** | `isolation-report-cli.ts`, `isolation-report.ts`, `deploy/worker-host/bin/isolation-report` | `isolation-report-process.test.ts` (6): run as an unprivileged user, no capabilities, no-new-privileges, in a namespace with one local stand-in: exits 0; as root, with a wrong or missing ruleset hash, with an unreachable required address, or an answering forbidden address: exits 1 with the reason; `--attest` records a failing verdict as failing on a real API and never prints the token. Credentials are read from files. **Self-report is still only the worker's word;** the server cannot see the host's network. The independent outside check (`verify-external.sh`, provider flow logs) is NOT TESTED. The reporter now also says when the host has no IPv6 stack (so a "closed" IPv6 result is absence, not a rule) |
| CM-R46 | SNI-checking egress proxy | P0 | **VERIFIED LOCALLY**; hosted **NOT TESTED** | `inference/egress-proxy.ts`, `egress-proxy-main.ts`, `deploy/worker-host/nftables.proxied.conf.tmpl`, `render-firewall.sh --proxied`, `cinemind-egress-proxy.service` | `egress-proxy.test.ts` (11, real TLS handshakes): exact-name allowlist; no name, hidden name (ECH), not-TLS, oversized, stalled and too-fast first messages refused before any connection; the proxy resolves the name itself, refuses every non-public answer (loopback, private, metadata, link-local, IPv4-mapped IPv6, unique-local, a mix) and connects to the address it checked. `egress-proxy-kernel.test.ts` (6, real kernel namespace, skipped where the kernel is not available): the worker user reaches only the proxy; direct connections to the upstream, the metadata address, public addresses and other local ports are blocked; the proxy user reaches only approved HTTPS destinations; neither can edit the rules (ruleset hash unchanged); an end-to-end TLS exchange passes only through the proxy for the listed name. **Residual risk, accepted and written down:** a name hosted on a shared CDN address is only distinguishable by its server name, so a different site behind the same address and name cannot be told apart (domain fronting). The production range list is checked as text only; the test namespace uses a minimal list because it has no public addresses |
| CM-R47 | Cloudflare direct-origin protection | P0 | **VERIFIED LOCALLY** (application level); Cloudflare side **NOT TESTED** | `inference/origin-guard.ts`, `routes/worker-api.ts` (`CM_ORIGIN_SECRETS`, `CM_REQUIRE_ORIGIN_SECRET`), `access-verify.ts` | `origin-guard.test.ts` (7) and the existing `access-verify.test.ts` (9): a request without the secret header, with a wrong one, or when the secret is not configured is refused with the same answer; rotation by listing two; comparison is constant-time on hashes; the origin check runs before anything else. The rule that adds the header in Cloudflare is created by the owner and has not been tested; whether the origin can also be locked to Cloudflare's address ranges on Railway is NOT TESTED. Application checks are the only barrier proven |
| CM-R48 | Housekeeping runs operationally | P0 | **VERIFIED LOCALLY**; real PostgreSQL restart is covered by the CI-only test. **Review round 1:** the per-company time limit did not stop the work; it now enforces database statement and lock timeouts and a closed-pool guard, see §8 | `inference/housekeeping.ts`, `server.ts`, migration 0054, `GET /v1/inference/housekeeping`, `/v1/health/capacity` | `housekeeping.test.ts` (12): defaults 60 s and 15 s and clamping; three supervisors at once run each job once; a dead holder is taken over and its run recorded as abandoned; a stalled holder loses the job; bounded backoff, an alert after three failures, recovery; one company's failure does not stop the others; per-company time limit; start and stop; the capacity answer carries a verdict. No new Railway service or external schedule exists. Housekeeping stops if every API instance is down; that is shown as `overdue` |
| CM-R49 | Running-process termination: separate facts | P0 | **VERIFIED LOCALLY** for what a host can observe; independent confirmation **BLOCKED**; provider spending **NOT ESTABLISHED by design** | `worker-jobs.ts` (`reportTermination`, `stopReport`), `supervised-run.ts`, migration 0054 | The stop report keeps seven facts apart: cancellation requested; acknowledged; process termination (`not_reported` or `reported_by_worker`, always `independently_confirmed: false` unless a person or provider recorded evidence); worker quarantined; late results rejected (each a receipt); financial reservation (open exposure stays counted); provider spending stopped (`not_established`, always). `remote-worker-process.test.ts`: stubborn job (ignores SIGTERM) killed after grace and reported; company stop with tokens cut (worker ends with exit 4, brings its job process down, API says NOT reported); frozen worker (SIGSTOP) escalated, quarantined, exposure kept, and on thaw it stops its job process; malicious late result refused with a receipt; only the worker that held the work may report; a report cannot be changed; quarantined identity gets no work. **Blocked:** proof that a host's process really stopped needs host or provider evidence |
| CM-R50 | IPv6 isolation | P0 | **NOT TESTED** on this machine (PARTIAL at best) | templates drop IPv6; `egress-proxy-kernel.test.ts` last test | This kernel has no IPv6 stack in a new namespace, so no IPv6 packet was ever filtered by a test. The template text drops it by default policy and the reporter probes an IPv6 address, but a text check is not enforcement and is not claimed as such. Needs a host with IPv6 |
| CM-R51 | PR #4 review threads | P1 | **PARTIAL** | `CM-009A-PR4-THREAD-REGISTER.md` | All 34 threads reassessed with a test-title check (21 cite a title found verbatim; 13 do not and are not claimed as test-verified); the cited Vitest files pass at this head. A gap found (credential expiry after a slow lookup) already has a test, now recorded. No thread was resolved or replied to. Every reviewer disposition is **PENDING** |
| CM-R52 | Full independent security assessment | gate | **OPEN — NOT TESTED** | `CM-009A-REVIEW-PACKAGE.md`, `CM-009A-CODEX-REVIEW-REQUEST.md` | Packages prepared (Codex request prepared, **not posted**). Copilot review is requested on the draft pull request. Neither is the assessment |

## 2. Other requirements in the mandate

| Item | Status | Evidence and limits |
|---|---|---|
| Storage security (authorization, reconciliation) | **VERIFIED LOCALLY** (local files; not R2) | `storage-hardening.test.ts` (9): more bytes than authorized; a picture offered as a video; an upload authorized before a cancel, a pending stop or a company stop cannot be registered afterwards; the same upload registered three times at once is accepted once; identical content shares one blob; storage failing mid-accept leaves nothing half-accepted and a retry works; a sweep never touches another company's objects. Limit kept: an issued signed address cannot be recalled before it expires |
| Backup and recovery | **VERIFIED LOCALLY** (in-memory object store, local database; no real bucket) | `backup-safety.test.ts` (8) and `r2-backup-recovery.test.ts`: interrupted upload leaves an orphan nothing uses; half a backup fails as truncated; a corrupted newest backup leaves the newest good one in place; with nothing verifiable, or without a verifier, retention deletes nothing; a backup that goes bad before the delete stops the run; two backups at once both complete; wrong key refused; restore into the source or a non-empty target refused; tenants, approvals, withdrawals, audit history and the stop survive restore. **Defect fixed here:** retention counted unverified backups, so a corrupted newest backup could cost the last good one; it now verifies first |
| Mutation check | **VERIFIED LOCALLY** | `scripts/cm009-mutation-check.py`: **69 controls (16 from CM-009, 13 from CM-009A, 12 from review round 1, 17 from review round 2 and the quarantine release, 11 from review round 3 and the CI failure on `35fc30a`); all 69 GUARDED** across two runs: the complete run gave 62 GUARDED, 5 GAP and 1 bad pattern, all six because migration 0057 replaces the release function that five round-2 controls mutated in 0056 and because the replay-counter statement was reworded; those seven controls were re-pointed at the current text and re-run alone, all GUARDED. The script refuses to report anything for a test file that is already red, names the failing tests, and mutates every layer of a control that exists in more than one place. | |
| Typecheck and lint | **VERIFIED LOCALLY** and in CI | clean |
| Full test suite | Local complete run after the final fix: **1052 passed, 6 skipped (live R2), 0 failed**. Browser suite: **118 passed, 1 skipped, 0 failed** (needs `CHROMIUM_PATH`). CI at the exact head: recorded on the pull request, not here, because a document cannot name the commit that contains it | |
| Playwright | passes locally and in CI | 118 passed, 1 skipped by design (screenshots) |

## 3. Exact-head CI and every skipped test

CI run on `f8d1fc9`: **success** (both the push run and the pull-request run). Vitest: 98 files passed, 2 skipped (files); **1003 tests passed, 21 skipped**. Playwright: 118 passed, 1 skipped. The PostgreSQL restart-and-recover tests ran in CI (`CINEMIND_REQUIRE_PG_RECOVERY=1`).

The 21 skipped tests, with reasons:
- 6 — `r2-live.test.ts`: needs a real bucket and key (they passed hosted in CM-007; none exist now).
- 5 — `host-firewall.test.ts` (kernel firewall): the GitHub runner is not root in a way that allows `unshare`/`nft`/`nsenter`/`setpriv`.
- 6 — `egress-proxy-kernel.test.ts`: same reason.
- 4 — `isolation-report-process.test.ts` (the ones that run under a namespace and an unprivileged user): same reason.

So **the kernel-level evidence in this register comes from this machine only and was not reproduced by CI.** Local full run of the suite before the last two fixes: 1016 passed, 6 skipped, 2 failed (the two since fixed and passing in CI: a scan that forbade network calls in worker files, and the capacity answer gaining a field). The final `HEAD` after this register is committed differs from `f8d1fc9` in documentation only; its CI result is recorded in the closing line below once known.

## 4. Not built, not tested, and proposed

- NOT TESTED hosted: Railway, Cloudflare Access and the origin rule, R2, a VM, reboot persistence, real DNS, provider egress and flow logs, a PostgreSQL service restart on Railway, storage interruption on R2, measured costs.
- NOT TESTED: IPv6 enforcement (CM-R50); an outside check of a host's isolation; process termination on a real host.
- NOT BUILT: worker-side model verification (L7); a cleanup job for unreferenced rejected blobs (minor); signing-key rotation tooling; a studio screen for releasing a quarantined worker (the owner's workflow exists as an API only); a second-person approval (dual control) for a release.
- Proposed (not decided): alert the owner when a worker is quarantined; require a second person to resume after an emergency stop; collect provider flow logs as independent egress evidence.

## 5. Rulings made

- R-A: the worker's HTTPS destinations are reached through one local proxy on 127.0.0.1:443 (so presigned object-store addresses on the default port work), which is why the proxy service holds the one capability to bind a low port. Cost if wrong: one capability on one small program.
- R-B: retention refuses to delete when it cannot verify (no verifier, or nothing verifies). Cost if wrong: backups accumulate until a person looks; that is the safe direction.
- R-C: the termination report is self-reported and recorded as such; only evidence from a person or provider sets `independently_confirmed`. Cost if wrong: stop reports always read as unconfirmed, which understates rather than overstates.
- R-D: `GET /v1/health/capacity` gained one word about the background jobs. It reveals nothing about companies or workers.

## 6. Closing line

**Candidates, in order:** `92503cae` (CI success, both runs) -> `4e7aa29` (round 1 fixes; CI success, both runs; Codex round 2 reviewed this and returned five findings) -> the head of the pull request (round 2 fixes and the quarantine release). Which commit is current, and whether its CI passed on both the push run and the pull-request run, is shown by the pull request itself. **Classification: RED. Independent review is still in progress; M2 and M3 are NOT CERTIFIED; no expenditure is authorized.** IPv6 enforcement and every hosted check remain NOT TESTED and remain certification requirements.

## 7. Independent review log (updated as reviews happen; nothing here is an approval)

Authorization from the owner for this round: Copilot approved; Codex approved; `basetrustlayer` conditional (human review, only if qualified and independent); external security firm NOT approved. Automated reviews are additional evidence, never formal human certification. No finding below has been dispositioned by the person who wrote the code.

| Reviewer | Kind | Status | Reviewed SHA | Findings | Remediation evidence | Approval |
|---|---|---|---|---|---|---|
| GitHub Copilot | automated | NOT YET ASSIGNED. The API call to request it returned no reviewer (it appears unsupported for the bot on this repository); not retried. Manual request: open draft PR #8, Reviewers in the right sidebar, select Copilot | n/a | none | n/a | none |
| OpenAI Codex | automated | see the log line below | see below | none received yet | n/a | none |
| `basetrustlayer` | human | **ELIGIBILITY UNDETERMINED.** Not shown: security expertise (no evidence is available to this work and none is implied by account ownership, repository access or automated reviews). Independence: the account authored no commits in this repository's history as seen here, which is consistent with, but does not establish, independence. The owner must confirm qualification and independence in writing | n/a | n/a | n/a | none |
| External security firm | human | NOT APPROVED; separate authorization needed | n/a | n/a | n/a | none |

PR #8 facts at the time of the request: draft, base `claude/m2b-design` (its tip equals the merge base `45f3205`, so the branch is a clean extension of it), mergeable state clean, no reviews, no review comments.

Log:
- 2026-12-29 00:43 UTC: Codex review requested on PR #8 for head `268a353`, by comment (the supported mechanism for Codex on this repository). Completed 00:51 UTC with **10 findings (six P1, four P2)** and a review summary status "completed, has unresolved findings".
- Copilot: still not assigned (see table). Not retried.
- Remediation of all 10 findings: see `CM-009A-REVIEW-FINDINGS.md`. All were reproduced by a failing test first. Reviewer dispositions: PENDING. Renewed Codex review of the remediated head: requested after the push (see the pull request).

- 2026-12-29 02:24 UTC: Codex completed its second review (of `4e7aa29`) with five findings (one P1, four P2). Remediation and tests in the head that follows; disposition PENDING. Requests for `@codex review` and `@codex security review` on that head are on the pull request.

- 2026-12-29 03:13 UTC: Codex completed its code review of `c029d9a` with six findings (three P1, three P2). Remediation and tests in the head that follows; disposition PENDING.

## 8. Corrections after review round 1 (claims in this register that were wrong or overstated)

1. **CM-R44 / "a replacement finishes the work exactly once":** true only because the process test called recovery by hand. The application never ran recovery on its own, so a worker lost without saying goodbye left its work stuck `running` until someone intervened. Recovery now runs inside the existing 15-second job. Test now relies on the job.
2. **CM-R48 "time limit per company":** the limit abandoned the wait but not the work; a company stuck on a lock kept a connection and could resume later. Now enforced by database statement and lock timeouts and a guard that refuses new work after the limit. Storage calls under way still cannot be cancelled.
3. **CM-R49 independent confirmation:** the flag could be set by automatic fencing of an earlier attempt of synthetic work. It now counts only a person's or provider's evidence for the attempt being stopped.
4. **CM-R49 "process stopped":** counted only the first process of a job; a helper that ignored SIGTERM could survive while the report said clean. Now the whole process group.
5. **Quarantine:** held only for the old incarnation; a new start with the same credential was accepted. Now refused by credential and by worker name. Review round 2 then built the owner's release workflow (see `CM-009A-REVIEW-FINDINGS.md`).
6. **Cancel acknowledgement:** returned a server error after cancelling, losing the acknowledgement and the termination report. Now one step.
7. **Success after a stop:** a settlement that had read the request just before a stop committed could still succeed. Now fenced.
8. **Artifact acceptance:** now rechecks the hold in the transaction that records it.
9. **Upload cleanup:** a failed removal was forgotten; now retried until it succeeds.
10. **Egress proxy:** a client that hung up during name lookup still caused an upstream connection; now none.

**Process-test races found along the way (not Codex findings):** two earlier CI failures traced to a real defect (a job process that started slowly after its worker died never noticed; it now receives the worker's pid from the worker) and a flawed readiness check. Both fixed and reproduced under CPU load.

## 9. Review round 2 (Codex on `4e7aa29`) and the quarantine release

- Round 1 count corrected: the reviewer's labels on `268a353` were **six P1 and four P2** (earlier text said five and five; that was my miscount).
- Codex completed a second review of `4e7aa29` at 02:24 UTC on 2026-12-29 with **five findings (one P1, four P2)**. All five were reproduced by a failing test (one on the old code only by making a fixed bound a parameter; stated in the findings document), fixed, tested, and given switch-off checks. Details in `CM-009A-REVIEW-FINDINGS.md`. Dispositions: **PENDING the reviewer**; none approved or dismissed by the author, no thread resolved or replied to.
- Corrections to this register's claims: (a) lost-worker recovery was said to complete a company stop; it actually abandoned the stop by requeueing (fixed: recovery leaves work with a pending stop to escalation); (b) a retried request could be refused or rerouted by capacity (fixed); (c) a killed or silent restore could be reported as a restore (fixed); (d) an expression picture bypassed the cross-project rule (fixed); (e) cleanup could starve behind failing objects (fixed).
- New: the owner's **quarantine release** workflow (migration 0056). Owner-only (checked in the database too), named-case and replay protected, refused while money is open, owner's statement recorded as evidence, every old credential revoked, exactly one fresh credential. Tested against an unauthorized actor, another company's owner, a stale case, a replay, a stale credential and open money (`quarantine-release.test.ts`, seven tests). Limits: API only (no studio screen), no dual control, and the owner's statement is recorded, not proved.
- Requested next: `@codex review` and `@codex security review` on the final head of the pull request. Copilot cannot be assigned through the methods tried and is NOT retried; `basetrustlayer` remains unverified (qualification and independence not established). Nothing is merged, deployed, provisioned or spent.

## 10. Review round 3 (Codex on `c029d9a`)

- Codex completed its code review of `c029d9a` with **six findings (three P1, three P2)**: another company's quarantine under the same worker name could make a release stale (P1); the application role could clear a quarantine directly (P1); the isolation report and the worker shared one call counter (P1); release ignored earlier incarnations' unsettled work; a call verified just before a revocation or expiry was still accepted, and work could be dispatched after revocation; upload authorizations arriving together could pass the limit. Each was reproduced by a failing test (`review-round3.test.ts`, eight tests, all failing on `c029d9a`), fixed (migration 0057 and four source files), and given switch-off checks. Details in `CM-009A-REVIEW-FINDINGS.md`. Dispositions: **PENDING the reviewer**.
- Four of the six were in the quarantine release built in round 2. That is a plain reading of the round: the new security-critical code had defects the author's own tests did not find, so the author's tests and mutation checks are not evidence it is sound; the reviewer's later answer is.
- The security review (`@codex security review`) has not returned a result for any head. The one answer on `c029d9a` was an error from the reviewer's side. It is requested again on the new head; nothing is claimed from it.
- A set quarantine can no longer be moved or cleared by anyone, so one earlier test that moved it was rewritten to quarantine a second incarnation instead, which is how a case really changes.
- IPv6 enforcement and every hosted check remain NOT TESTED and remain certification requirements. Copilot was not retried. `basetrustlayer` remains unverified.
- CI on `35fc30a`: push run passed, **pull-request run failed** on an intermittent error traced to a real credential-timestamp defect that predates this round (see the findings document). Fixed in the next head with a test that fails on the old code and a switch-off check. The failing run is not hidden or rerun.

- 2026-12-29 13:15 UTC: Codex completed its code review of `b5ef729` with five findings (one P1, four P2). Remediation and tests in the head that follows; disposition PENDING.

## 11. Review round 4 (Codex on `b5ef729`)

- Five findings (R4-1 to R4-5), all reproduced first; details in `CM-009A-REVIEW-FINDINGS.md`. Migration 0058 (add-only).
- Mutation controls: 79 in the manifest; 77 passed in one complete run and the two whose text the round changed were re-pointed and re-run alone (GUARDED). Two new controls first showed GAP and were corrected.
- Local at this head: typecheck clean; full suite 1059 passed, 6 skipped (live R2, not run); Playwright 118 passed, 1 skipped.
- Reviewer dispositions PENDING; security review has not returned. IPv6 and hosted checks NOT TESTED. Copilot unavailable; `basetrustlayer` unverified. Classification unchanged: RED.

- 2026-12-29 14:10 UTC: Codex completed its code review of `109b0bb` with five findings (two P1, three P2). Remediation and tests in the head that follows; disposition PENDING. A security review request on that head returned an error from the reviewer's side.

## 12. Review round 5 (Codex on `109b0bb`)

- Five findings (R5-1 to R5-5); details in `CM-009A-REVIEW-FINDINGS.md`. No new migration.
- Mutation manifest now 84 controls (five added). One complete run of all 84, with no source edits during it: 84 GUARDED, no GAP, no bad mutation. Exit status and a source-restoration hash are still not recorded per control.
- Local: typecheck clean; full suite 1064 passed, 6 skipped (live R2). Two older sweep tests were changed because cleanup is now final only after the signed address expires.
- Classification unchanged: RED.
