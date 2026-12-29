# CM-011 hosted certification: execution package

**Status: PLAN ONLY. NOT AUTHORIZED. Nothing in this document has been provisioned, ordered, created, deployed or spent.** Written 2026-12-29 under CM-010 R6 section 11 and the "Final Engineering Stretch" directive. It consolidates and updates `CM-009-HOSTED-CERTIFICATION-PLAN.md` (topology, VM requirements, firewall files, teardown), `r2-isolated-test-procedure.md` and `CM-TEST-004-HOSTED-SCENARIO.md`; where they differ this document governs the order of work and the authorization list, and they govern the technical detail. M2 and M3 stay NOT CERTIFIED. Classification stays RED / NOT READY. **Railway staging (project `cinemind-staging`, tracks `claude/m2b-design`) is not used and not touched.**

## 1. Gates (not collapsed into one READY)

| Gate | Meaning | Today |
|---|---|---|
| A | CM-010 engineering complete | in progress: see the acceptance register |
| B | Independent review complete | blocked: Codex usage limit (external); no human reviewer; self-review is not approval |
| C | Authorization to execute hosted certification | not requested; this package is the request's content |
| D | CM-011 hosted certification passed | not started |
| E | Authorization for supervised GPU benchmarking | not requested; depends on D, on license decisions and on a spend ceiling |

The owner decides C and E. Claude does not provision under A or B.

## 2. What hosted certification must prove (and local tests cannot)

| # | Requirement | Why local evidence is insufficient | Pass criterion |
|---|---|---|---|
| H1 | Real systemd enforcement of the worker unit: unprivileged user, `ExecStartPre=+` firewall preflight refuses to start without rules, sandbox directives | unit text is not operational enforcement | `systemd-analyze security` score recorded; unit refuses to start with firewall rules removed; worker process runs as the unprivileged user; no capability beyond the list |
| H2 | IPv4 and IPv6 egress isolation on a real host | the namespace test was IPv4 only | reporter attests both families: only control plane, storage upload host and resolver reachable; metadata, link-local, private ranges and the database unreachable over v4 and v6 |
| H3 | DNS and egress proxy behaviour with real resolvers | tests used fake resolvers | rebinding, CNAME chain, loopback, private, link-local and metadata answers refused; resolver failure fails closed; hosts file ignored; check and connect use one resolved address |
| H4 | Live Cloudflare R2: create-only keys, immutable namespace, presigned PUT limits, tenant prefix | storage was a filesystem stand-in | `r2-live.test.ts` (6 tests, currently skipped without credentials) passes; overwrite of a blob key refused; upload larger or different than declared refused |
| H5 | **Signed URL revocation window** | the 300 s window is design, never observed | measure: issue a link, revoke rights, then (a) a new link request is refused (409) immediately, (b) the already issued URL keeps working up to its expiry: record the observed seconds; document that revocation is not instantaneous for URLs already in hand |
| H6 | Live storage failure and recovery | simulated store outage only | block the R2 host from the API for a bounded window: registration answers 5xx, upload stays open, nothing recorded; after the block is lifted the retry is accepted once |
| H7 | Database recovery on the real engine | local engines were community or distro builds | Railway PostgreSQL (version recorded exactly): dump with matching client tools, restore into a second empty database, run the reconciliation script (21 queries, same as the local rehearsal); record live decisions, approvals, estimates, receipts, artifact references |
| H8 | Worker recovery after restoration | not exercised anywhere | point a worker at the API running on the restored copy: claims, renews, registers an artifact, settles once; stale pre-restore worker refused |
| H9 | Authentication on the real identity provider | local sessions are test sessions | person sign-in and second factor through the real Auth0 tenant (domain and client id are supplied at run time by the owner and never written to the repository); session expiry and revocation |
| H10 | Multi-instance API behaviour | local "two instances" share one process space | two Railway replicas: concurrent film approvals and render authorizations produce one live decision (re-run the 0061 matrix over HTTP) |
| H11 | Teardown | n/a | every created resource is deleted; an inventory diff before and after shows nothing left; spend recorded |

Simulated provider execution only: the worker runs the synthetic provider. No model weights, no GPU.

## 3. Resource inventory (proposed, all new, all named `cm011-*`)

| Resource | Purpose | Notes |
|---|---|---|
| Railway project `cm011-cert`, one environment | control-plane API (2 replicas for H10), isolated PostgreSQL, no link to staging or production | built by Railway from **one exact commit SHA** named in the authorization; any later commit voids the run |
| Railway PostgreSQL service (new) | isolated database, plus a second empty database for the restore rehearsal | version recorded at run time; no data copied from any other environment |
| Cloudflare R2 bucket `cm011-cert-<date>` and a scoped token | live storage tests | create-only for the worker's prefix; token scoped to the bucket; deleted at teardown; secrets never in the repository, registers, chat or GitHub |
| Cloudflare Access application and service token | the worker's door | owner creates the origin-secret rule; deleted at teardown |
| Cloudflare DNS record `cm011-api.<owner domain>` | stable control-plane name | owner supplies the zone |
| One small CPU VM (1 vCPU, 2 GB, Ubuntu 24.04 or Debian 12, public IPv4 and, for H2, IPv6) at a provider the **owner** chooses and pays for | worker host for H1 to H3 | Railway containers cannot enforce egress isolation (CM-007), so the worker is not hosted on Railway; Claude has no connector to a VM provider |
| Auth0 application (existing tenant, owner-controlled) | H9 | Claude never handles the client secret |

## 4. Authorization boundaries (what Claude may and may not do under Gate C)

May, only after Gate C is granted and only on the named SHA and named resources: create the `cm011-*` Railway project and services, run the repository's deployment and certification drivers (`docs/deploy/cert-drivers`), run the tests, collect evidence, tear down.

May not, ever, under this package: touch staging or production or the other Railway account; use production credentials or data; handle the Auth0 client secret or a database password in chat or files; spend beyond the approved ceiling; rent a GPU or download weights; change repository settings; merge. **Owner-only actions:** create the VM account and payment, create the Cloudflare rule that adds the origin header, supply Auth0 values at run time, and approve the SHA.

Exact items needing additional authorization: (1) the SHA; (2) the Railway project and its two replicas; (3) the R2 bucket and token; (4) Cloudflare Access application and DNS record; (5) the VM and its provider; (6) the spend ceiling and calendar limit; (7) permission to run H9 against the owner's Auth0 tenant; (8) permission to extend the environment's network allow-list to hosts the run needs (the PostgreSQL package host is already allowed from CM-010).

## 5. Expenditure

Proposed ceiling **$25** and **7 days** (UNAPPROVED parameters carried from CM-009; the plan targets 48 hours of resources). Expected spend roughly **$1 to $5** (**ESTIMATE from public price lists read during CM-008, not a provider quotation; prices must be re-read at authorization time**): a small VM for two days, a few gigabytes of R2 for hours, Railway usage for a few hours. Stop condition: any isolation, security or budget control failure, or spend reaching 80% of the ceiling, whichever first: stop, preserve evidence, tear down, report. **Actual expenditure incurred by CM-010 so far: $0** (no resource was provisioned; the environment allow-list change cost nothing).

## 6. Order of execution

1. Preflight (no spend): confirm the SHA is frozen, CI green on both runs, mutation suite green on it, the reviewer package delivered.
2. Create Railway project, database, two API replicas; apply migrations 0001 to 0061; run `GET /v1/health/ready`.
3. Create R2 bucket and token (owner) and run `r2-live.test.ts` (H4, H5, H6).
4. Bring up the worker VM from `deploy/worker-host/` (proxied firewall template); run the reporter (H1, H2, H3).
5. Run the hosted scenario drivers (`cert-hosted.driver.ts`): the CM-TEST-004 steps plus the CM-009A additions (kill the worker process and check no job process remains; freeze with SIGSTOP through an escalation; replacement worker finishes once).
6. H10: two-replica approval race over HTTP.
7. H7 and H8: dump, restore into the second database, reconcile, point a worker at the restored API.
8. H9 with the owner present.
9. Teardown (section 8), inventory diff, spend statement.

## 7. Rollback

Nothing hosted is production, so rollback is deletion. If a step fails: stop, take the evidence (logs, reporter output, database dump of the cert database only), do not retry silently, record the failure in the register, and either tear down or fix and re-run from step 1 on a **new SHA**; evidence from two different SHAs is never presented as one exact-head result.

## 8. Teardown and verification

Delete: Railway project (services, volumes, databases), the R2 bucket after emptying it and revoking the token, Access application and service token, DNS record, VM and its firewall and snapshots, the Auth0 test application or its test users. Verify by listing each provider's resources afterwards and attaching the empty lists; revoke any credential created; scrub the worker host of `/etc/cinemind` and the unprivileged users if the VM is kept. Record cost from each provider's own billing page.

## 9. Evidence collection

For every H-item: command, exact output, tool versions, UTC time, SHA; reporter attestation files; the reconciliation outputs source versus restore; `r2-live` test log; screenshots only where a console is the only evidence. Stored under `docs/registers/evidence/cm011-<date>/` with a manifest of SHA-256 hashes, committed to the working branch; secrets are redacted before anything is written.

## 10. Known limits this plan does not remove

A single VM at one provider is not a fleet; IPv6 enforcement is tested on one host; the Railway database version may differ from the versions tested locally; hosted success would still not qualify any model or establish film quality; Gate B (independent review) is separate and not satisfied by hosted success.
