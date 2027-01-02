# CM-008 private inference worker: architecture

Written 2026-12-28. **Design plus local controls. Nothing here is provisioned.** M2 and M3 are NOT CERTIFIED. The gate is RED. "Proposed" marks a requirement that is new in this document; it is not taken from any earlier defect title.

## 1. Why this exists

The CM-007 hosted run showed Railway containers cannot create a network namespace, so the media check that keeps decoders off the network cannot run there (CM-007 result, hosted egress isolation FAILED). The requirement stays as it is. This design moves only the inference worker to a host where the network boundary is enforced outside the application. Railway keeps the studio, API, Postgres and approvals; Cloudflare keeps R2 and the edge. Vercel is not used.

## 2. Requirements (the ones you set, each with what proves it)

| # | Requirement | Local evidence now | Hosted evidence |
|---|---|---|---|
| R1 | Default-deny egress enforced outside the worker process | Reporter and probe code (`egress-probe.ts`); fails closed | NOT TESTED. The control is the host's firewall; only a hosted probe proves it |
| R2 | Authenticated, encrypted worker-to-control-plane traffic | Token layer (`worker-auth.ts`), HTTP door (`routes/worker-api.ts`) | NOT TESTED. Encryption is TLS at the edge; Access check not yet implemented |
| R3 | Short-lived, least-privilege worker credentials | 15-minute cap in code and database, per-scope, per-worker, replay-proof, revocable, key rotation | NOT TESTED |
| R4 | Tenant-scoped artifact access | Company-scoped keys exist (`shared-storage.test.ts`); worker-scoped storage credentials **not implemented** | NOT TESTED |
| R5 | Checksum-verified model manifests | Registry pins manifest hash and the gateway refuses a changed one (`inference-gateway.test.ts`); worker-side check of loaded files **not implemented** | NOT TESTED; no weights exist |
| R6 | Heartbeat, lease fencing, crash recovery | Done and tested locally (`worker-identity`, `worker-process`, `worker-recovery`) | Partly seen hosted (restart, supersede) |
| R7 | Explicit job authorization and cost reservation | Gateway rights, model, budget checks; database repeats them | Spend-ceiling refusal seen hosted |
| R8 | Emergency suspension and credential revocation | New company-wide stop (`suspendInference`), database triggers, token revocation | NOT TESTED hosted |
| R9 | No public worker administration endpoint | The worker listens on nothing: it only dials out (design) | NOT TESTED |
| R10 | Encrypted off-volume database backup and independent restore | `backup-vault.ts`, 8 tests (vault is a folder); R2 adapter **not implemented** | NOT TESTED; Railway-native backup BLOCKED (Pro plan) |

## 3. Threat model (what we defend against, and what we do not claim)

| Threat | Defence | Residual |
|---|---|---|
| A decoder or model plugin tries to send data out | Host firewall denies everything except a small proxy; worker runs as a user with no route elsewhere | If the host is misconfigured the probe reports it, but a report is not a control |
| Stolen worker token | 15-minute life, one worker name, named scopes, number-per-call (replay refused), revoked by emergency stop | Within 15 minutes a thief with a live token can make calls up to its scopes |
| Recorded request replayed | Per-grant call counter updated in the same statement that checks the grant; parallel copies: one wins | None known |
| Worker for company A reads company B | Token names one company; database row security; keys scoped by company prefix | R4 gap: until worker-scoped storage credentials exist the worker would use a bucket key; so the CPU stage uses synthetic data only |
| Late result from a replaced or partitioned worker | Attempt counter fence, superseded heartbeat refused, receipts show one success | None known |
| Forged or swapped artifact | Checksum recomputed on import; unplayable media discarded; manifest pinned | Worker-side model file check not built |
| Approval or rights withdrawn mid-run | Rights asked again before a result is accepted; artifact discarded | None known |
| Control plane compromised | Out of scope here. A compromised API can mint worker tokens | The signing key is the crown jewel: keep it only in the API environment |
| Provider says "private networking" | Treated as a claim, never as evidence. Only our probe plus the host rules count | A provider could change rules silently; re-probe before each paid run and every five minutes while running |

## 4. How a worker connects (design)

```
 Railway (control plane)                          Private worker host (separate provider)
 +-----------------------------+                  +----------------------------------+
 | studio  api  postgres       |<---- HTTPS ------|  egress proxy (hostname allowlist)|
 | /internal/worker/v1/*       |  Cloudflare edge |      ^ only route out            |
 +-----------------------------+  Access: service |  worker (no other route)         |
                                  token + cmw_     +----------------------------------+
                                  token                       |
                                                   Cloudflare R2 (scoped, via proxy)
```

1. The worker only dials out. It has no listening port, no SSH from the internet (operators use the provider console or a tunnel).
2. Hostname allowlist at an egress proxy running as a different user: the control-plane hostname and the R2 endpoint only. Both sit behind Cloudflare's changing addresses, so the allowlist is by name at the proxy, and the host firewall allows only the proxy.
3. Each call carries two proofs: a Cloudflare Access service token (checked at the edge on the `/internal/worker/*` path; **proposed**, API-side check of the Access assertion **not implemented**) and the application worker token.
4. The worker reports its own network posture every few minutes (`probeEgress`, then `/attest`). When attestation is required, work-taking calls are refused without a fresh passing report.
5. Heartbeat and attempt fencing as already built. Claim and settle over HTTP are **not implemented**: today `runNext` talks to Postgres directly, which a private worker must not do. That is the main engineering item left and is stage 1 of the plan below.

## 5. Infrastructure options

All ratings are a design-time view. None was verified against a provider by this work. Prices come from public pages read on 2026-12-28 and must be rechecked at order time.

| | A. Plain Linux VM with our own firewall and proxy | B. Managed serverless GPU or container platform with a provider "block network" setting | C. Cloudflare Containers | D. Railway worker with an in-process allowlist |
|---|---|---|---|---|
| Egress isolation | **Ours to enforce and to probe**: nftables default-deny plus an allowlist proxy. Strongest evidence, most work | Provider-asserted; only believable after our probe passes on that provider | Setting may exist; **unverified**; probe needed | **Rejected.** Isolation inside the same process is the control that failed hosting; this weakens the requirement |
| GPU later | Yes on providers that rent GPU VMs; same pattern | Usually yes, the point of the product | No GPUs known; CPU stage only | n/a |
| Security | Highest control, we patch the host | Shared platform; less control, less patching | Fits the Cloudflare standard | Lowest |
| Operational complexity | Highest (we run a host) | Lowest | Low to medium | Lowest |
| Cost, CPU stage | A small VM is roughly 4 to 6 euros a month on the budget provider searched (sources disagree; billed hourly, capped monthly, so a few days costs cents to a euro or two) | Per second; unknown until a quote | Per use; unknown until a quote | Already running (rejected) |
| Fits "Railway and Cloudflare standard" | Adds one more provider | Adds one more provider | Yes | Yes |

**Recommendation.** Use **A** for the CPU certification stage: it is the only option where we can prove the boundary ourselves, and it costs almost nothing. Evaluate **B** or **C** only if, at the GPU stage, they pass the same probe and the same hosted scenario. A winner is chosen by evidence, never by brochure.

## 6. What is implemented now (CM-008, local, synthetic)

| Piece | File | Tests |
|---|---|---|
| Worker tokens, verification, revocation, replay counter | `apps/api/src/inference/worker-auth.ts`, migration 0052 | `worker-auth.test.ts` |
| Worker door (register, heartbeat, attest) | `apps/api/src/routes/worker-api.ts` | same |
| Isolation report, fails closed | `apps/api/src/inference/egress-probe.ts` | same |
| Company stop and restart, database-enforced | `gateway.ts` (`suspendInference`), `routes/inference.ts`, migration 0052 | same, `cm-test-004.test.ts` |
| Sealed backup, independent restore | `packages/db/src/backup-vault.ts` | `backup-vault.test.ts` |

Attack cases covered: unauthenticated and wrong-kind credentials, other company, other worker, expired, replayed (including simultaneous), forged scope, edited claims, over-long lifetime, retired key, revoked, company stopped, stale worker (existing tests), forged artifact (existing checksum test), rights withdrawn during work (existing test), duplicate execution (existing exactly-once receipts), prohibited outbound addresses (probe, with a fake network and with real local ports).

## 7. What is specified but not built (so it cannot be mistaken for done)

1. Claim and settle over the worker door; a worker with no database access.
2. Worker-scoped storage credentials (per-company, per-run) instead of a shared bucket key.
3. API-side check of the Cloudflare Access assertion on `/internal/worker/*`.
4. An R2 adapter for the backup vault, and a scheduled backup job.
5. The worker-side reporter that runs `probeEgress` and posts to `/attest` on a timer, and the host rules themselves (nftables and proxy), which can only be tested on a real host.
6. Worker-side verification of model files against the pinned manifest. Needs weights; not authorized.
7. Rotation procedure for the signing key, as a runbook with a drill.
