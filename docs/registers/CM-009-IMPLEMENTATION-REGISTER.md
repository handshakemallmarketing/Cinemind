# CM-009 — Implementation register (secure worker integration)

> **Superseded for status by `CM-009A-IMPLEMENTATION-REGISTER.md`** (the single authoritative register from CM-009A on). Read this file as the record of what CM-009 reported at head `b0526be`. Items that CM-009A changed: the "NOT BUILT" list in §5 (runnable worker, reporter, egress proxy, scheduling of the two jobs), CM-R40 and CM-R42 (extended), and §4 (the mutation check now has 29 controls). Where this file and the CM-009A register differ, the CM-009A register is right.

Branch `claude/cm-oss-002`. CM-008 baseline reported as head `3a84fb1` (code `90964cd`); verified at the start of CM-009: the branch head was `3a84fb1`. **Final head for CM-009: see the closing line of this file, written last (§9).** No PR is open for this branch.
Nothing in CM-009 provisioned infrastructure, rented a GPU, downloaded a model, called a paid service, created a bucket or credential, touched staging or production, or merged. The CM-007 hosted results are unchanged. The gate is **RED**; M2 and M3 are **NOT CERTIFIED**; "READY FOR SUPERVISED GPU BENCHMARKING" is not declared.
Status words: **VERIFIED LOCALLY** (an automated test on this machine, with a local database, local file storage and synthetic provider), **HOSTED VERIFIED** (none yet), **FAILED**, **BLOCKED**, **NOT TESTED**.
Defect ids CM-R37 to CM-R43 were proposed by the owner; the repository register's highest id before CM-009 was CM-R36, so they are adopted as given with no collision.

## 1. Milestone verdict

**READY FOR AUTHORIZED HOSTED CPU CERTIFICATION: NOT DECLARED.** Implementation prerequisites are complete locally. Blockers that remain (precisely): (1) **CM-R43** independent security review has not happened — this is a release gate and only a person other than the author can satisfy it; (2) the CM-008/CM-009 hosted items below are NOT TESTED by construction; (3) owner decisions: VM provider/account, Cloudflare Access application, executive authorization of the plan in `docs/deploy/CM-009-HOSTED-CERTIFICATION-PLAN.md`; (4) the two unscheduled housekeeping functions (L3) should be scheduled or explicitly accepted. Exact-head CI result is in §9.

## 2. Requirement register

| ID | Deliverable | Pri | Status | Where | Evidence |
|---|---|---|---|---|---|
| CM-R37 | Authenticated HTTP job claim and settlement: registration, capabilities, heartbeat, claim, lease renewal, progress, cancellation acknowledgement, artifact registration, success and failure settlement, deregistration/recovery | P0 | **VERIFIED LOCALLY** | `inference/worker-jobs.ts`, `routes/worker-api.ts`, `gateway.ts` (`claimNext`, `settleClaim`, `renewLease`), migration 0053; `inference/remote-worker.ts` is a worker with no database client | `worker-http.test.ts` (24 tests): atomic concurrent claim; idempotent/duplicate settlement; stolen/crossed identities and companies; ignored caller-supplied company; expired lease; stale incarnation; replay; expired/revoked/narrow tokens; rights withdrawal after claim; API restart; lost database connection; remote worker end to end and under stop/cancel. Source-reading test proves the remote worker imports no database or process environment |
| CM-R38 | Worker-scoped storage access | P0 | **VERIFIED LOCALLY** (local file storage, not R2) | `worker-jobs.ts`, `storage.ts`, `r2-client.ts` (`presignPut`, pre-existing), migration 0053 `worker_uploads` | per-upload row bound to company/request/attempt/worker/type/size/5 min; size, type, checksum, decode, measured length; temporary vs accepted namespaces; cross-company and cross-worker refusal; abandoned sweep; provenance immutable (trigger). **Presigned URLs are not revocable and the contract says so** (security contract §6). R2 presign behavior NOT TESTED |
| CM-R39 | Cloudflare Access verification at the API | P0 | **VERIFIED LOCALLY** (own test keys; not Cloudflare) | `inference/access-verify.ts`, `server.ts`, `worker-api.ts` | `access-verify.test.ts` (9 tests): forged signature, unknown key, `none`/HS256 confusion, tampered claims, wrong issuer/audience, expired, not-yet-valid, missing identity, person assertion; key rotation; bad config; direct-origin bypass; assertion without token; token without assertion; Access ≠ company authorization; required-but-unconfigured fails closed. Production Access NOT enabled. Origin lock-down at Railway NOT TESTED |
| CM-R40 | Host firewall and worker-side isolation verification | P0 | **VERIFIED LOCALLY** for the packet filter in a test namespace; **NOT TESTED** on a host | `deploy/worker-host/*`, `inference/isolation-report*.ts` | `host-firewall.test.ts`: production ruleset in a real kernel: allowed set connects; unlisted address, alternate port, SSH, wrong-service port, proxy, public IPs, metadata, RFC1918 blocked; non-root worker with no capabilities cannot flush/delete/add rules; reporter passes then fails when firewall removed. IPv6 not testable here (namespace had none; rule text checked only). Reboot persistence, real DNS, provider-level egress, unit sandboxing, and name resolution without netlink: NOT TESTED. VM not provisioned |
| CM-R41 | Encrypted R2 backup and recovery adapter | P1 | **VERIFIED LOCALLY** (in-memory object store; no real R2) | `packages/db/src/r2-vault.ts`, `apps/api/src/r2-object-store.ts` | `r2-backup-recovery.test.ts` (7 tests): sealed objects show nothing readable and never contain the key; create-only; completeness check; corruption/truncation/missing half; wrong key; restore refused into source or non-empty or non-scratch; after restore tenants, rights withdrawal, job + artifact reference, full receipt trail and the company stop all match, forced row security and triggers present, companies still isolated, stopped company still refuses new work; retention; S3 adapter semantics with a fake sender |
| CM-R42 | Emergency stop against running workloads | P0 | **VERIFIED LOCALLY**; process termination **NOT PROVABLE by the API** | `gateway.ts` (`suspendInference`, `escalateCancellations`), migrations 0052/0053 | `worker-http.test.ts` "CM-R42": new work refused; queue held; tokens cut and new ones refused; open uploads closed; running work flagged; late success refused (HTTP and in-process); bounded escalation cancels, keeps the estimate as open exposure and quarantines the worker; no auto-resume; per-request cancel wins over a late result. "Result rejected" ≠ "process stopped" and "billing stopped" is not claimed |
| CM-R43 | Independent security and integration review | gate | **OPEN — NOT TESTED** | `CM-009-SECURITY-REVIEW-PACKAGE.md` | Package prepared. Nothing in CM-009 counts as this review |

## 3. Local evidence

| Check | Result |
|---|---|
| Typecheck, lint | pass |
| Full unit/integration suite (`pnpm test`) | 91 files passed, 1 skipped (the live-R2 file, see below); **944 tests passed, 6 skipped** |
| Playwright (browser) suite | see §9 |
| New CM-009 tests | worker-http 24, access-verify 9, host-firewall 8, r2-backup-recovery 7 (48) |
| Mutation check (control switched off, tests must fail) | see §4 |
| PostgreSQL restart-and-recover test | not run locally (needs `PG_BIN` and `CINEMIND_REQUIRE_PG_RECOVERY=1`); required in CI — see §9 |
| Skipped tests | the 6 live R2 tests need a real bucket and key (they passed hosted in CM-007); no CM-009 test is skipped on this machine. The host-firewall tests self-skip, and say why, on a machine without root, `nft`, `unshare`, `nsenter` or `setpriv` (a CI runner may skip them; compare the CI log) |

## 4. Mutation check (controls deliberately disabled)

`python3 scripts/cm009-mutation-check.py` edits the source to switch off one control, runs the guarding test file, and restores the file. Result: **16 of 16 GUARDED**. The first run found **two gaps**, both fixed before this register was written: the binding of an upload to its worker and attempt (no test would have failed — a test was added) and the firewall's default deny (the output chain denies twice over, by policy and by a final rule, so removing one was not observable; the check now removes both). Controls covered: grant-bound identity, stop refusing late success, forged-artifact decoding, upload type list, upload size limit, upload binding, lease required to settle, escalation, replay counter, Access audience, Access signature, Access required at the door, firewall default deny, firewall port restriction, backup checksum, backup create-only. Controls not covered are listed in the review package (L8).

## 5. Not built / not tested (by name)

- NOT TESTED hosted: everything in the hosted plan (Railway, Cloudflare Access, R2, a VM, reboot persistence, real DNS, provider egress, PostgreSQL service restart, storage interruption on R2, measured costs).
- NOT BUILT: scheduling of `sweepUploads` and `escalateCancellations` (L3); an SNI-checking egress proxy (L4); Cloudflare origin lock-down; worker-side model verification (L7); provider flow-log collection; a runnable `remote-worker` bundle entrypoint (`/opt/cinemind/bin/remote-worker` and `isolation-report` are named in the unit files but only the library and CLI source exist); signing-key rotation runbook beyond the plan's table.
- The CM-008 design item "worker-scoped storage credentials" is delivered as presigned per-upload addresses, not as scoped R2 API tokens (those would need a Cloudflare account call and are not created).

## 6. Proposed requirements (labelled; not derived from defect titles)

- P-1 (proposed): schedule the two housekeeping jobs under the same supervisor as the in-process worker, with a receipt each run.
- P-2 (proposed): alert the owner when `escalateCancellations` quarantines a worker.
- P-3 (proposed): require a second person to resume after an emergency stop.
- P-4 (proposed): provider flow logs as independent egress evidence in the hosted run.

## 7. Recovery objectives

**Proposed targets (not measured on real data): RPO 24 hours (one sealed backup per day), RTO 4 hours (restore to a scratch database, verify, then switch).** Local measurement on a half-megabyte database with an in-memory store: backup 228 ms, restore 828 ms. These numbers say the code is not slow; they say nothing about production-size data or R2 latency. The hosted plan replaces them with measured values.

## 8. Rulings made

- R-1: a company stop revokes tokens, so cancel acknowledgement cannot arrive by that route; escalation by timeout is the bounded fallback. Cost if wrong: a compliant worker cannot confirm it stopped; the API treats the money as spent until evidenced.
- R-2: settle references an accepted artifact (upload row), not worker-supplied hashes. Cost: one more call per job.
- R-3: worker failure codes are restricted to a fixed set so a worker cannot fabricate a studio-meaningful code.
- R-4: no real Cloudflare or R2 configuration is read from the repository; configuration comes from environment only.

## 9. Final evidence and head

- Last commit that changed code, tests, deploy files or scripts: `a4c0634`. The full suite (91 files passed, 1 skipped; 944 tests passed, 6 skipped), typecheck, lint, the mutation check (16/16 guarded) and the Playwright suite (**118 passed, 1 skipped** — the one skip is the pre-existing skipped scenario, unchanged from CM-008) were run on that code. Later commits on the branch change documents only.
- Playwright needed `CHROMIUM_PATH` pointed at the browser installed on this machine because the project's pinned browser build is absent.
- Exact-head GitHub Actions result: a document cannot contain its own commit hash, so the head SHA and its CI result are reported in the closing message and visible as the check on the branch head. If they ever disagree with this file, the GitHub check wins.
- **GitHub CI on head `1e94573` passed, but its log shows the 5 real-kernel firewall tests were SKIPPED there** (the runner has no root or network namespaces): CI ran 939 passed, 11 skipped (6 live R2 + 5 kernel firewall). So the kernel-level firewall evidence exists only from the local run recorded in §3 and is not repeated by CI. The 3 decision-logic tests of the reporter did run in CI.
- Independent review (CM-R43): OPEN.
