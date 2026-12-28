# CM-008 deployment authorization request (CPU certification stage only)

Written 2026-12-28. **Not approved. Nothing here has been provisioned or spent.** This document asks for permission; it does not give it. GPU rental, model weights, paid AI calls, public exposure and production changes are NOT requested and remain forbidden. M2 and M3 stay NOT CERTIFIED; the gate is RED.

## 1. What is being asked

Run `CM-TEST-004` (see `CM-TEST-004-HOSTED-SCENARIO.md`) once, on CPU only, against a private worker host, to prove the private-worker design: isolated network, worker authentication, recovery, artifact integrity, encrypted backup and restore, studio forwarding, and emergency stop. This replaces CM-007's blocked items; it does not reuse CM-007's approval, which was spent.

## 2. Do not approve yet: prerequisites that cost nothing

Approval should wait until these are built, tested in CI at one exact commit, and read by someone other than the author:

1. Worker claim and settle over the worker door, with no database access for the worker.
2. Worker-scoped storage credentials (one company, one run), or a documented reason the CPU stage may use a single test-bucket key with synthetic data only.
3. API-side check of the Cloudflare Access assertion on `/internal/worker/*`.
4. An R2 adapter for the backup vault, and a scheduled backup job.
5. The worker-side reporter loop (runs the probe, posts to `/attest`) and the host rule files (firewall and proxy), reviewed.

I can build 1, 3, 4 and 5's code now without any spend. Item 5's host rules and everything marked "hosted" can only be proven on a real host.

## 3. Recommended infrastructure and exact resources

| Resource | Spec | Purpose | Account |
|---|---|---|---|
| Railway project (new, `cinemind-cert-2`) | Postgres 16 with 1 GB volume; API; studio. 0.5 vCPU / 0.5 GB limit each | Control plane at the exact approved commit, no public domain except the one the worker door needs (see below) | Existing Railway account; no plan change |
| Private worker host | One small Linux VM: 2 vCPU, 4 GB, 40 GB disk, CPU only, own provider account | Runs the worker behind a default-deny firewall and an allowlist proxy; no inbound ports | **Owner chooses the provider and gives access.** I have no connector to a VM provider, so the owner (or a connected account the owner adds) creates it |
| Cloudflare R2 bucket 1 | Private, new | Artifacts | Existing Cloudflare account |
| Cloudflare R2 bucket 2 | Private, new | Encrypted database backups | same |
| R2 tokens | Bucket-scoped Object Read/Write, expiry at most 7 days; one per bucket | Least privilege | same |
| Cloudflare Access application and service token | Covers `/internal/worker/*` on one hostname | Edge check before the app check | same; free tier believed sufficient (unverified) |
| Backup encryption key | 32 random bytes, kept only in the owner's password manager and the backup job's secret store | Decrypts backups | owner |

Commit: one exact SHA, named in the approval. No branch-following.

Railway's own database backups need a Pro workspace (public pricing page: Pro is 20 dollars a month and includes 20 dollars of usage). **This request does not ask to change the plan.** The off-volume encrypted backup replaces it for this test; upgrading is a separate owner decision.

## 4. Estimated cost and enforceable spending controls

| Item | Estimate | Basis |
|---|---|---|
| Railway, three small services for up to 3 days | about 1 to 3 dollars | CM-007 measured about 0.10 dollars of extra workspace usage for four small services over about six hours. Longer runs are extrapolation, not measurement |
| Worker VM, up to 3 days | under 2 euros | Budget providers list roughly 4 to 6 euros a month for this size, billed hourly with a monthly cap; sources disagree, recheck at order |
| R2 storage and operations | cents | A few MB of synthetic data, free-tier sized |
| Cloudflare Access | 0 dollars | believed free-tier; unverified |
| **Total request ceiling** | **25 dollars incremental, hard** | The estimate is far below it so a mistake does not reach it |

Controls that actually bind:

1. **Provider side:** the VM is billed hourly with a monthly cap; no prepaid balance above 10 dollars is added to that account for this run.
2. **Railway:** no hard workspace cap exists on this plan and I will not change the owner's spending limits (that would touch other apps). Spend is bounded by construction: three services with tiny limits, one small volume, a seven-day maximum, and a bill reading at every step boundary.
3. **Stop line:** if any reading projects above 10 dollars incremental, the run stops and teardown begins.
4. **Time bomb:** teardown of everything at the end of day 3, whether tests finished or not. A scheduled reminder is created for that moment.
5. **Emergency stop:** company stop plus token revocation (tested locally), then power off the VM from the provider console.

## 5. Duration

Day 0: create, deploy, probe. Days 1 to 2: run the 11 steps and repeat any that failed for a reason that is not a defect. Day 3: teardown and reconcile. Hard maximum seven days.

## 6. Rollback and teardown

Rollback during the run: redeploy nothing; delete and recreate from the pinned commit. Teardown, in order: revoke worker tokens and the company stop; revoke R2 tokens; empty and delete both buckets; delete the Access application and service token; delete the VM; delete the Railway project's services and volumes (the project shell cannot be deleted by my tools and costs nothing); read the bill; verify the other Railway projects and the other R2 bucket are untouched; record the result in the registers.

## 7. Approval

| Field | Value |
|---|---|
| Commit approved | (to be filled by the approver) |
| Provider and account for the worker VM | (to be filled) |
| Incremental spend ceiling | (proposed: 25 dollars) |
| Latest teardown date | (proposed: 3 days after start; hard limit 7) |
| Approved by, date | (blank) |

Outstanding independent of this request: license decisions 1 to 8 in the dossier, an independent code and security review, and a separate authorization for any GPU stage.
