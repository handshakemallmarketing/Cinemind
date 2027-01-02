# CM-009A — Independent review package (risk ordered)

**This is a package FOR reviewers. It is not a review and certifies nothing.** GitHub Copilot and Codex output are additional automated evidence. They do not satisfy CM-R52 (the full independent security assessment), which needs a qualified person who did not write this code. M2 and M3 stay NOT CERTIFIED. Status words are defined in `CM-009A-IMPLEMENTATION-REGISTER.md`, which is the one authoritative status document; this file points into it and holds no status of its own.

Repository `handshakemallmarketing/Cinemind`. Candidate branch `claude/cm-oss-002` (a draft pull request into `claude/m2b-design`, the branch it grows from; it is not to be merged). **Exact candidate: the SHA on the last line of the CM-009A register.** Review that SHA, not a branch name.

## Reproduce

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm exec vitest run                                  # needs the local test database that the global setup starts
python3 scripts/cm009-mutation-check.py               # switches controls off one at a time; each guarding test file must then FAIL
```

Tests that need root, `nft`, `unshare`, `nsenter` and `setpriv` skip themselves and say so when those are missing. A skipped test is not a passed test. The GitHub runner may skip the kernel tests; compare its log with `CM-009A-IMPLEMENTATION-REGISTER.md` §4.

## Risk order, what to read, what the tests show, what they do not

| # | Risk | Read | Local evidence | NOT proven |
|---|---|---|---|---|
| 1 | Network and origin: can the worker reach anything except the control plane and the object store? Can anyone reach the API without Cloudflare Access? | `inference/egress-proxy.ts`, `egress-proxy-main.ts`, `deploy/worker-host/nftables.proxied.conf.tmpl`, `render-firewall.sh --proxied`, `inference/origin-guard.ts`, `access-verify.ts`, `routes/worker-api.ts` | `egress-proxy.test.ts` (real TLS handshakes), `egress-proxy-kernel.test.ts` (real kernel: worker user can reach only the proxy; proxy user only approved public HTTPS; neither can edit rules), `origin-guard.test.ts`, `access-verify.test.ts` | Any real host or provider network. IPv6 (this kernel has none in a new namespace). Domain fronting on shared CDN addresses. Cloudflare's own configuration. DNS from a real resolver |
| 2 | Authentication and replay | `worker-auth.ts`, `worker-api.ts` | `worker-auth.test.ts`, `worker-http.test.ts` | Key custody and clock skew on a real host |
| 3 | Worker authorization and fencing: lease, attempt, identity, quarantine | `gateway.ts`, `worker-jobs.ts`, migrations 0050, 0053, 0054 (`inference_transition`) | `worker-http.test.ts`, `remote-worker-process.test.ts` (real processes: a killed worker's replacement finishes once; a quarantined identity is refused) | Behaviour under a real network partition |
| 4 | Emergency cancellation, as seven separate facts | `worker-jobs.ts` (`stopReport`, `reportTermination`), `supervised-run.ts`, `housekeeping.ts` | `remote-worker-process.test.ts`: stubborn job process killed after grace; frozen worker; company stop; malicious late result | The API can only record the worker's own report of its process; it cannot see a host. Provider spending stopped is never claimed (`not_established`) |
| 5 | Financial exposure | `gateway.ts` (`escalateCancellations`, `reconcile_exposure`), migration 0044/0050/0054 | exposure stays open on every stop path in the tests above | Real provider settlement |
| 6 | Tenant isolation | forced row security on all tenant tables; `housekeeping_tenants()` | `housekeeping.test.ts` (sweep per company, one company's failure isolated), `storage-hardening.test.ts` (a sweep never touches another company's objects), `r2-backup-recovery.test.ts` | Pooled hosted connections |
| 7 | Storage authorization | `worker-jobs.ts` (`authorizeUpload`, `registerArtifact`, `sweepUploads`), `storage.ts` | `storage-hardening.test.ts`, `worker-http.test.ts` | Real R2. An issued signed address cannot be recalled (documented, ≤ 300 s) |
| 8 | Database: the housekeeping lease and the schema guards | `housekeeping.ts`, migration 0054 | `housekeeping.test.ts` (three supervisors, dead holder, stalled holder, backoff) | A real PostgreSQL restart mid-run is covered by the CI-only recovery test |
| 9 | Backup and recovery | `backup-vault.ts`, `r2-vault.ts` (`applyRetention`) | `backup-safety.test.ts`, `r2-backup-recovery.test.ts` | A real bucket and real key custody |
| 10 | Approval invalidation | rights and approval modules (PR #4 scope) | `rights-review.test.ts`, `rights-use.test.ts` | — |
| 11 | Artifact provenance | `worker-jobs.ts`, `storage.ts` | content-addressed blobs, server-measured length, decode check | Model provenance (no real model has run) |
| 12 | PR #4 review debt | `CM-009A-PR4-THREAD-REGISTER.md` | 34 threads listed with test-title checks | Every disposition column is PENDING the reviewer |

## Declared weaknesses (so you do not have to find them)

- A rejected, non-playable upload leaves its checksum-named blob in the company's own namespace, unreferenced. It is not served. A cleanup job for those blobs does not exist. Minor.
- Rate limits and connection limits in the egress proxy are per process, not per host.
- The proxy cannot tell two sites on one shared address apart if both present the same certificate name to it (see risk 1).
- Housekeeping runs in the API process. If every API instance is down nothing escalates; that is by instruction (no extra services) and is shown on the capacity route as `overdue`.
- The termination report is self-reported. `independently_confirmed` is true only after a person or provider records evidence through `confirm_termination()`.
