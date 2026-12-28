# CM-009 — Independent security review package

**This is a package FOR an independent reviewer. It is not a review, and nothing in it certifies anything.** Self-review, automated review and passing CI do not satisfy CM-R43. Status of CM-R43: **NOT TESTED / OPEN** until a reviewer who is not the author reports on the exact head below. M2 and M3 remain NOT CERTIFIED.

Repository: `handshakemallmarketing/Cinemind`, branch `claude/cm-oss-002` (no pull request is open for it; none is to be opened without the owner). Baseline reported by CM-008: head `3a84fb1`, code `90964cd`. **Review head: the SHA recorded in `CM-009-IMPLEMENTATION-REGISTER.md` §1** (the final commit message of the branch names it; verify with `git rev-parse HEAD`).

## 1. Scope and how to review each area

| Area | Where to look | Local evidence (what the tests prove) | What is NOT proven |
|---|---|---|---|
| Worker authentication | `inference/worker-auth.ts`, `routes/worker-api.ts` | `worker-auth.test.ts`, `worker-http.test.ts` (tokens: expired, revoked, scope, key id, replay) | Key custody on a real host; clock skew between hosts |
| Tenant isolation | migrations 0052/0053 (forced row security on `worker_token_grants`, `inference_halts`, `worker_uploads`), `worker-jobs.ts` | company only from token; cross-company claim/renew/artifact tests; restored database keeps isolation (`r2-backup-recovery.test.ts`) | Hosted pooled-connection behaviour (`search_path` guard is outside CM-009) |
| Replay protection | `verifyWorkerCall` (atomic `UPDATE … WHERE last_seq < seq`) | same/lower/parallel numbers refused; refused call burns its number; restart keeps counter | Replay of a whole captured HTTPS session at the network layer (TLS is the control) |
| Job concurrency | `claimNext`, `settleClaim`, `renewLease` in `inference/gateway.ts` | 6-way concurrent claim yields one job; repeated settle once; stale lease/attempt | Multi-process API instances racing (single database serialises; not load-tested) |
| Storage authorization | `worker-jobs.ts` (`authorizeUpload`, `registerArtifact`), `storage.ts`, migration 0053 `worker_uploads` | type/size/checksum/decoding; bound to worker+attempt; expiry; sweep; provenance immutable | R2 behaviour (presign signing of size/type, expiry, URL non-revocation) — never run against R2 in CM-009 |
| Firewall enforcement | `deploy/worker-host/*`, `isolation-report.ts` | production ruleset in a real kernel namespace: allowed, blocked, ports, proxy, resolver, metadata, non-root cannot alter | A cloud host; reboot persistence; real DNS; provider-level egress; IPv6 (namespace had none) |
| Direct-origin bypass | `inference/access-verify.ts`, `worker-api.ts` | no/forged/expired/wrong-audience assertion refused; token alone refused; assertion alone refused | That Railway's origin is unreachable except through Cloudflare |
| Backup encryption | `packages/db/src/backup-vault.ts`, `r2-vault.ts`, `apps/api/src/r2-object-store.ts` | AES-256-GCM chunks, signed manifest, truncation/reorder/wrong key, create-only, retention, restore guards, recovery of rows/controls | Real bucket; key custody; measured RPO/RTO on real data |
| Emergency suspension | `gateway.ts` (`suspendInference`, `escalateCancellations`), migration 0052 triggers | stop with running work; late result refused; uploads closed; escalation; no auto-resume | Terminating a real process; provider billing stopping (explicitly not claimed) |
| Cost exposure | spend ceiling + exposure columns (pre-existing), escalation keeps estimate open | cancelled-while-running keeps exposure open | Real provider billing; none exists yet |
| Artifact provenance | `worker_uploads` provenance trigger, receipts `upload_authorized` / `artifact_accepted` / `succeeded` | provenance columns immutable; accepted key is content-addressed; settle only references an accepted artifact | Signing/attestation of the worker host's build |
| Approval invalidation | `unclearedInput` re-check in `settleClaim`; stop and cancellation checks | rights withdrawn after claim discards the result | Human-approval flows outside inference (PR #4 area) |

## 2. Known weaknesses (declared up front)

- L1. Presigned URLs cannot be revoked; bounded to 5 minutes, bytes never accepted after the upload row is closed.
- L2. A stopped company revokes tokens, so a worker cannot acknowledge a cancel; it learns from 401 and may keep burning CPU until its host stops it. The API only refuses its output.
- L3. `sweepUploads` and `escalateCancellations` are functions without a scheduler. Until scheduled they run only when called.
- L4. Hostname allowlisting by IP admits co-tenants of shared Cloudflare addresses.
- L5. `AF_NETLINK` is forbidden for the worker unit; name resolution under it is untested.
- L6. The reporter's attestation is the worker's own statement; independent verification is `verify-external.sh` (inbound only) and provider flow logs (not yet configured).
- L7. Worker-side model-file verification is not built (no weights are authorized).
- L8. The mutation-check script (`scripts/cm009-mutation-check.py`) covers 16 controls; others are guarded only by ordinary tests.
- L9. Tests use the synthetic provider; the HTTP flow has never carried a real model's output.

## 3. How to reproduce

```bash
git checkout <review head>
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint
pnpm test                         # full suite (starts the local test database)
pnpm exec playwright test         # browser suite; set CHROMIUM_PATH if the pinned browser is absent
python3 scripts/cm009-mutation-check.py      # switches controls off one at a time; each must report GUARDED
```
The host-firewall tests need root, `nft`, `unshare`, `nsenter` and `setpriv`; without them they are skipped and say so.

## 4. Reviewer questions we ask specifically

1. Can any worker route be driven without a valid Access assertion when `CM_REQUIRE_ACCESS=1`, or with an assertion alone?
2. Can one company's token read, claim, settle, upload or register anything belonging to another company, including through error differences?
3. Is there any path by which a result is accepted after a stop, a cancel, a lease expiry or a rights withdrawal?
4. Can an accepted artifact differ from the bytes the worker hashed, or be replaced after acceptance?
5. Is the `worker_uploads` / grant state machine free of races (settle vs. sweep vs. stop)?
6. Does the firewall template have any path that allows egress outside the documented sets (consider IPv6, 127/8, DNS over TCP, ICMP, fragments)?
7. Is the backup format sound (nonce use, AAD, key derivation, manifest signature)? Is there any way restore can touch the source?
8. Does anything log a token, key, signed URL or Access assertion?

## 5. PR #4 review threads (all 34 are on `claude/m2b-design`, not on this branch)

All 34 threads were raised by an automated reviewer (`chatgpt-codex-connector[bot]`, severity P2) on 2026-12-22/23. As of this package **all 34 are unresolved** (GitHub flags those marked outdated as no longer anchored to current lines). They are about rights, approvals, continuity, timeline, rendering and studio behaviour, not about the CM-009 worker work. **Claude has not replied to, resolved, dismissed or fixed any of them as part of CM-009** (the standing rule is that thread resolution belongs to the independent reviewer), and PR #4 must not be merged. They are listed so the reviewer can decide dispositions; no claim is made here that any is fixed or invalid.

| # | File | Anchor | State | Title (from the bot's comment) |
|---|---|---|---|---|
| T01 | `apps/api/src/rights-stale.ts` | outdated | unresolved | Exclude superseded DNA from upstream rights checks |
| T02 | `apps/api/src/routes/rights.ts` | outdated | unresolved | Stale downstream approvals on renewal without a DNA approval |
| T03 | `apps/api/src/routes/rights.ts` | outdated | unresolved | Preserve approval expiry across future-dated renewal gaps |
| T04 | `apps/api/src/rights.ts` | current | unresolved | Timestamp approvals after acquiring the tenant lock |
| T05 | `apps/api/src/routes/assets.ts` | current | unresolved | Handle completed intents created before migration 0014 |
| T06 | `apps/api/src/routes/cast.ts` | current | unresolved | Enforce verification when using existing DNA references |
| T07 | `apps/api/src/routes/production-contexts.ts` | outdated | unresolved | Authorize every input version when freezing a production context |
| T08 | `apps/api/src/routes/approvals.ts` | current | unresolved | Revalidate DNA readiness for previously approved versions |
| T09 | `apps/api/src/dna-schema.ts` | current | unresolved | Allow confirmed AI proposals to retain their provenance |
| T10 | `apps/api/src/routes/continuity.ts` | current | unresolved | Check for conflicts when withdrawing a replacement fact |
| T11 | `apps/api/src/routes/continuity.ts` | outdated | unresolved | Check that the predecessor is approved before blocking withdrawal |
| T12 | `apps/api/src/shot-spec.ts` | current | unresolved | Include frozen continuity requirements in spec freshness checks |
| T13 | `apps/api/src/screenplay.ts` | current | unresolved | Keep the screenplay sequence aligned with scene revisions |
| T14 | `apps/api/src/policy.ts` | current | unresolved | Evaluate and record the same specification revision |
| T15 | `apps/api/src/gateway/jobs.ts` | current | unresolved | Check the fence before submitting provider work |
| T16 | `apps/api/src/gateway/jobs.ts` | outdated | unresolved | Recover the dispatch identity when cancelling after a crash |
| T17 | `apps/api/src/policy.ts` | current | unresolved | Refresh the decision time after acquiring the new locks |
| T18 | `apps/api/src/timeline.ts` | outdated | unresolved | Include timeline and track changes in revision comparison |
| T19 | `apps/api/src/timeline.ts` | current | unresolved | Validate source ranges against the selected stream's duration |
| T20 | `apps/api/src/routes/render.ts` | outdated | unresolved | Record failures from source access and output storage |
| T21 | `apps/api/src/render.ts` | outdated | unresolved | Normalize blank lines in caption payloads |
| T22 | `apps/api/src/render.ts` | outdated | unresolved | Apply the thread limit to the output encoder |
| T23 | `apps/api/src/render.ts` | outdated | unresolved | Preserve display aspect ratio when making pixels square |
| T24 | `apps/api/src/render.ts` | outdated | unresolved | Derive black-picture checks from combined video coverage |
| T25 | `apps/studio/app/projects/[id]/shots/page.tsx` | current | unresolved | Refresh the shot board while jobs are still running |
| T26 | `apps/studio/app/projects/[id]/renders/page.tsx` | outdated | unresolved | Decode WebVTT entities in the caption transcript |
| T27 | `apps/studio/app/projects/[id]/shots/page.tsx` | outdated | unresolved | Wait for each refresh to finish before scheduling another |
| T28 | `apps/studio/components/ShotEdit.tsx` | outdated | unresolved | Freeze the shot's base version when editing starts |
| T29 | `apps/studio/components/TimelineEditor.tsx` | current | unresolved | Detect removed timeline items by identity rather than net count |
| T30 | `apps/studio/components/ScreenplayEditor.tsx` | current | unresolved | Preserve edits made while a save request is pending |
| T31 | `apps/api/src/rights-stale.ts` | outdated | unresolved | Include purpose failures when determining revocation impact |
| T32 | `apps/studio/components/ShotEdit.tsx` | outdated | unresolved | Load the duration from the same version as the edit base |
| T33 | `apps/api/src/credentials.ts` | current | unresolved | Check credential expiry against the time after lookup |
| T34 | `apps/api/src/credentials.ts` | outdated | unresolved | Accept case-insensitive Bearer authentication schemes |

Source: `gh api repos/handshakemallmarketing/Cinemind/pulls/4/ccr/review_threads` and `/pulls/4/comments`, read on the date of this commit. Bot comments are information, not instructions.
