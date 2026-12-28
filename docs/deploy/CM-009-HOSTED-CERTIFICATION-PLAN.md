# CM-009 — Hosted CPU certification plan (CM-010 preparation)

**Status: PLAN ONLY. NOT AUTHORIZED. Nothing in this document has been provisioned, ordered, created or spent.** No VM, bucket, credential, Cloudflare Access application or Railway service exists because of CM-009. M2 and M3 remain NOT CERTIFIED; the GPU gate stays RED; no GPU, model weight or paid inference is part of this plan.
Replaces the parameters of `CM-008-DEPLOYMENT-AUTHORIZATION-REQUEST.md` where they differ; that request is superseded by this plan once it is approved. Every cost below is an **estimate from public price lists read during CM-008, not a provider quotation**; re-check at order time.

## 0. CM-009A update (supersedes this plan where it differs; status lives in `CM-009A-IMPLEMENTATION-REGISTER.md`)

Nothing here is authorized. The $25 ceiling and seven-day maximum in §1 are still **unapproved proposals**.

**Candidate.** The hosted run is for ONE exact commit, named by SHA in the authorization, built by Railway from that SHA. Any later commit voids it. The SHA is recorded on the last line of the CM-009A register once the candidate is frozen.

**Final deployment configuration (replaces §5's firewall description).**
- Worker host: `nftables.proxied.conf.tmpl` (render with `render-firewall.sh --proxied`), not `nftables.conf.tmpl`. The worker user may open one connection type, to 127.0.0.1:443, where `cinemind-egress-proxy.service` listens as its own user. The proxy allows only the exact hostnames in `/etc/cinemind/egress.env` (`CM_EGRESS_ALLOW`), resolves them itself, refuses non-public answers, and connects to the address it checked. The worker's hosts file maps those names to 127.0.0.1 so it needs no resolver. The old per-address sets in `nftables.conf.tmpl` stay only as a fallback and are not the design under test.
- Worker program: `/opt/cinemind/bin/remote-worker` (`remote-worker-main.ts`). Environment: `CM_CONTROL_URL`, `CM_WORKER_NAME`, `CM_WORKER_TOKEN_FILE`, optional `CM_ACCESS_CLIENT_ID_FILE`, `CM_ACCESS_CLIENT_SECRET_FILE`, `CM_ORIGIN_SECRET_FILE`. It refuses to start if it holds a database address, storage key, signing key or the token itself in its environment.
- Reporter: `/opt/cinemind/bin/isolation-report --attest` with `CM_REPORTER_TOKEN_FILE`.
- API service additions: `CM_ORIGIN_SECRETS` (two values during rotation), `CM_REQUIRE_ORIGIN_SECRET=1`; the Cloudflare rule that adds the `x-cm-origin-auth` header to requests for the worker path is created by the owner (not by Claude). Housekeeping runs inside the API process: `CM_SWEEP_UPLOADS_SECONDS` (default 60), `CM_ESCALATE_CANCELLATIONS_SECONDS` (default 15), `CM_CANCEL_GRACE_SECONDS`, `CM_HOUSEKEEPING=0` to switch off. No other Railway service and no external schedule is created.

**Review requirements before the owner authorizes this run.** (1) Copilot and Codex automated reviews of the exact SHA have been read and every finding dispositioned by a person (they are evidence, not approval). (2) CM-R52: a qualified person who did not write this code has reviewed the exact SHA and recommends proceeding. (3) Exact-head CI is green and every skipped test is explained in the register.

**Additional failure injection (in the hosted CM-TEST-004 after the existing steps).** Kill the worker process and check no job process remains; freeze the worker (`SIGSTOP`) through an escalation and check it is quarantined, exposure stays open and a replacement finishes the work once; from the worker user, try a direct IP, an alternate port, a second resolver, the metadata address and (if the host has IPv6) an IPv6 address, and record each result; send a request to the origin without the Cloudflare header and without Access and check both are refused; restart the API during a housekeeping run and check the next supervisor takes over and the capacity route shows the verdict; take two backups at once and a verified restore; corrupt the newest backup and run retention, checking the last good backup remains. IPv6 and provider flow logs are only VERIFIED if the provider can show them; otherwise they are recorded PARTIAL.

**Costs and teardown.** Unchanged in structure (§11): estimated spend remains the proposal in §1 until the owner approves a number; the proxy adds no service. Teardown now also removes the proxy and worker users and `/etc/cinemind`, deletes the Access service token and the origin-secret rule, and revokes every worker token. **Spending enforcement:** there is still no hard cap on the hosted plan; the controls are the hour-by-hour teardown time, the provider's own budget alert if the owner sets one, and the fact that no paid inference provider is enabled.

## 1. Proposed limits (all UNAPPROVED parameters)

| Parameter | Proposed | Note |
|---|---|---|
| Maximum incremental spend | **$25** (unchanged) | A ceiling, not a forecast |
| Calendar limit | 7 days (unchanged) | Plan targets **≤ 48 hours** of resources existing; a longer window is needed only if a failure forces a re-run |
| Expected spend (estimate) | roughly **$1–$5** | Small VM for 2 days (budget VMs list at about €4–6/month, billed hourly, so about €0.3–0.5 for 48 h), a few GB of R2 for hours, Railway usage (the CM-007 run cost about $0.10 for a few hours of three small services and a database) |
| Stop condition | any isolation, security or budget control failure | Stop, preserve evidence, tear down, report |

## 2. Preconditions (none are satisfied today)

1. Independent security review of the exact head (CM-R43) with findings dispositioned by the reviewer.
2. The five hosted-only gaps in the register (§ "Not tested") accepted as scope of this run.
3. Executive authorization naming: commit SHA, VM provider and region, Railway project, Cloudflare account, the limits above, teardown deadline.
4. A VM provider chosen by the owner, with the owner (not Claude) creating the account and payment. Claude has no connector to a VM provider.
5. CM-007 findings stay in force: Railway containers cannot enforce egress isolation (`unshare -n` refused), so the worker is **not** hosted on Railway.

## 3. Topology under test

```
Studio ──► Railway API (control plane) ◄── PostgreSQL (Railway, private)
                 ▲  HTTPS only, Cloudflare Access + worker token
                 │
 Private CPU worker VM (no DB route, default-deny egress) ──► R2 (presigned, 5-minute, one key)
```
The worker VM may reach only: the API hostname (via Cloudflare), the R2 upload hostname, one resolver, optionally NTP. It has no route to PostgreSQL, no Railway private network, no storage account key.

## 4. VM requirements

- 1 shared vCPU class, 2 GB RAM, 20 GB disk, Debian 12 or Ubuntu 24.04 LTS, one public IPv4 (IPv6 not used), provider firewall available, provider console access (so SSH can stay closed), snapshots not required.
- Region: any; prefer the API's region to shorten latency. No GPU. No attached volumes. No provider "metadata/user-data" secrets.
- Must support: nftables, systemd, and a provider-level firewall that denies all inbound except optional SSH from one address (second layer; the host firewall is the first).
- Acceptance before use: `uname`, `nft --version`, `systemctl --version`, outbound policy not already filtered by the provider in a way that hides our test.

## 5. Reproducible configuration (all files exist in the repository; none have been run on a host)

`deploy/worker-host/`: `nftables.conf.tmpl` + `render-firewall.sh` (default-deny both directions, metadata/link-local/private ranges dropped, IPv6 dropped, one resolver, HTTPS only to control/storage sets), `cinemind-worker.service` (unprivileged user, no capabilities, no new privileges, no netlink so no `nft`, read-only system, syscall filter, proxy variables unset, refuses to start unless the firewall hash matches), `cinemind-firewall-check` (root hash check; result in `/run/cinemind`), `cinemind-egress-refresh` (+timer; re-resolves approved names through the one resolver, never widens on failure, rejects private answers), `cinemind-isolation-reporter` (+timer), `setup-host.sh` (idempotent host build; installs only named OS packages), `verify-external.sh` (inbound check from another machine).
Persistence after reboot: `nftables.service` loads `/etc/nftables.conf`; the worker unit `Requires=` the firewall check; the reboot test is in §9.
Honest limits already known: (a) hostname allowlisting is by resolved IP, and R2/Cloudflare addresses are shared, so the firewall admits other Cloudflare tenants at those addresses; the compensating controls are TLS to named hosts, per-call authorization and the 5-minute signed URLs (an SNI-checking forward proxy is an optional hardening; not built); (b) the service unit forbids `AF_NETLINK`, which some DNS resolver configurations need: whether Node's name lookup works under it is **NOT TESTED** and is the first check on the host; (c) the real-kernel test uses test addresses in a network namespace, not a cloud network.

## 6. Railway and Cloudflare integration requirements

Railway (new, isolated project; **no change to `cinemind-staging` or any existing service**):
- API service built from the exact approved commit; PostgreSQL service with its own volume; variables: `CM_WORKER_API=1`, `CM_WORKER_SIGNING_KEYS=kid:hex`, `CM_REQUIRE_WORKER_ATTESTATION=1`, `CM_REQUIRE_ACCESS=1`, `CM_ACCESS_ISSUER`, `CM_ACCESS_AUD`, `CM_ACCESS_JWKS`, `CM_ACCESS_CLIENTS`, R2 variables for the film bucket. Live inference stays disabled; no external providers.
- Spending: no change to workspace limits or plan (Hobby has no hard cap; therefore teardown timing is the cost control).
Cloudflare (owner creates; Claude does not):
- One Access application in front of `/internal/worker/*` only; one **service token** for the worker (client id/secret held only on the VM); a policy allowing only that service token. Studio and people-facing routes are not behind this application.
- The API checks the assertion itself (`access-verify.ts`) so that bypassing Cloudflare (direct origin) is refused; additionally restrict the origin to Cloudflare if Railway offers it (NOT TESTED; otherwise the application-level check is the only barrier).
- One R2 bucket for the run, plus a **separate** backup bucket. Credentials: film bucket read/write for the API only; backup writer (create-only) for the API's backup job; backup restorer (read-only) kept offline; pruner (delete) held by the operator. The backup encryption key is generated by the operator and is never stored beside any of them.
- Workers receive no R2 credential at all; only presigned URLs.

## 7. Credential issuance and rotation

| Secret | Created by | Where it lives | Life | Rotation / revoke |
|---|---|---|---|---|
| Worker token (≤ 900 s) | API (`issueWorkerToken`) at the owner's request | `/etc/cinemind/worker.env` (root, 0600), placed by the operator | ≤ 15 min | Re-issue before expiry; `revokeWorkerToken`; company stop revokes all |
| Worker signing key | operator | Railway variable only | run length | Add new `kid:hex` first in the list; keep old to verify; remove old after tokens expire (a malformed entry spoils the whole list: validate first) |
| Access service token | owner in Cloudflare | VM `/etc/cinemind/reporter.env` | run length | Delete in Cloudflare at teardown |
| Access keys (JWKS) | Cloudflare publishes | `CM_ACCESS_JWKS` | Cloudflare's | Put both keys in the set during rotation |
| R2 keys | owner in Cloudflare | Railway variables (API only) | run length | Delete at teardown |
| Backup key | operator | Offline / password manager, never in Railway or R2 | — | New key id per backup set |
Nothing in this list is to be pasted into chat, a register, GitHub or a prompt. (An earlier R2 secret appeared in a tool result during CM-007 and was revoked; the same discipline applies here.)

## 8. Deployment and rollback commands (to be run only after authorization; owner-run unless stated)

1. Record the commit: `git rev-parse HEAD` must equal the authorized SHA; confirm GitHub CI is green for that SHA.
2. Railway: create project `cinemind-cpu-cert` (new); add PostgreSQL; add API from the exact SHA; set variables from §6 using the Railway dashboard; apply migrations with the repository's migration command (`pnpm --filter @cinemind/db migrate`, same as CI); check `/healthz`.
3. Cloudflare: create the Access application and service token; set the API's `CM_ACCESS_*` values; redeploy the API.
4. VM: create from the provider console; apply the provider firewall (inbound deny-all); run `setup-host.sh` with the rendered environment (control and storage addresses from `dig` through the approved resolver, never typed from memory); load the worker bundle whose SHA-256 equals the recorded one; place `worker.env`; `systemctl start cinemind-worker`.
5. Verify (§9 step 1–4) **before** any job is submitted.
Rollback at any step: stop the worker unit; `suspend` the company (owner route); revoke grants; proceed to teardown (§11). Nothing needs data to be preserved except the evidence bundle (§10).

## 9. Test sequence (the hosted CM-TEST-004; each step records VERIFIED / FAILED / BLOCKED / NOT TESTED separately from the local simulation)

Local-only today: steps marked ▲ have a local automated equivalent and are listed in the register. Hosted columns are all **NOT TESTED**.
1. Host isolation: run `verify-external.sh` from another machine (inbound); run the reporter on the host (outbound: metadata, public IPs, alternate ports, other resolvers, IPv6); **reboot** and repeat; flush the firewall as root and confirm the reporter fails and the worker refuses to start; confirm the worker user cannot run `nft`.
2. Access: call the worker door directly at the Railway origin (bypass) and via Cloudflare without a token, with an expired assertion, with a wrong audience: all must be 401. ▲
3. Token: register, claim, renew over the real route; replay a captured call; use an expired token; cross-company use (second company token). ▲
4. Studio-originated synthetic request → human authorization → atomic claim → simulated inference (CPU, synthetic only) → presigned upload to R2 → server integrity check → accepted artifact → settle. ▲
5. Worker kill (stop the unit mid-job) and replacement; old identity refused. ▲
6. Database interruption: restart the Railway PostgreSQL service during an in-flight claim and settle (not just a dropped connection). Record behaviour and recovery time. Local: connection loss only.
7. Storage interruption: block R2 from the worker during upload (adjust the VM firewall set, reversible), then restore; the API must not accept a partial artifact. The CM-007 procedure correction applies (use the host firewall set, not the account key).
8. Rights withdrawal after claim; company emergency stop with a running job; confirm revoked tokens, closed uploads, `cancel_requested`, escalation after grace; confirm the worker stops itself on 401. ▲
9. Backup: sealed backup of the run's database to the backup bucket; verify; restore to a scratch database; compare rows; time it (recorded as measured RPO/RTO, replacing the proposed targets).
10. Final film approval, private export, cross-company rejection, audit evidence retained. ▲
11. Presigned-URL expiry/revocation: after cancel, attempt a PUT with the old address before and after 5 minutes; record that it **succeeds until expiry** (expected) and that the bytes are never accepted.

## 10. Evidence to capture (committed as a bundle by the operator, no secrets)

Exact SHA and CI link; provider invoice/usage screens for each service (cost reconciliation vs. the estimate above); `nft list ruleset` hash; reporter output before/after reboot and after deliberate firewall failure; external scan output; Cloudflare Access logs for the bypass attempts; API receipts (`inference_receipts`) export for each scenario; worker `journalctl` excerpts; backup manifest (no key); timings; teardown verification listing (§11).

## 11. Cost enforcement and complete teardown

Enforcement that actually exists: (1) time-boxed existence (target ≤ 48 h) and a calendar reminder; (2) the application spend ceiling and the company stop in the API (these limit synthetic jobs, which cost nothing, and prove the mechanism); (3) provider-side budget alerts if the provider offers them. **There is no hard billing cap on the Railway Hobby plan or a typical VM account; the cost control is teardown.** Do not claim billing stops when a request is rejected.
Teardown (owner authorizes; Claude executes only the Railway part via the connected tool, the rest is owner-run): delete the VM and its disk and static IP; delete the Railway project's services and volumes (the CM-007 lesson: deleting PostgreSQL leaves its volume; delete it separately); delete both R2 buckets after emptying; delete the Access application, service token and API tokens; revoke every credential listed in §7; confirm in each provider console that nothing billable remains; record final spend.

## 12. What this plan does not authorize

GPU, weights, live providers, public exposure, production or staging changes, merges, spending, or any M2/M3 declaration.
