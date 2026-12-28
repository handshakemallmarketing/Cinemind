> **Update (CM-009):** the "specified but not built" items for worker claim/settle over HTTP, worker-scoped storage, the Access check, the host firewall spec and the R2 backup adapter are now implemented and tested locally; see `CM-009-IMPLEMENTATION-REGISTER.md`. Hosted evidence for every CM-008 item is still NOT TESTED.

# CM-008 implementation register

Written 2026-12-28 on `claude/cm-oss-002`. Status per item: **DONE (local)** = built and passing local tests, not hosted; **SPECIFIED** = in the architecture, not built; **BLOCKED** = needs an external decision or authorization. Requirements marked *proposed* are new in CM-008. Nothing is provisioned, deployed or spent. M2 and M3 NOT CERTIFIED; gate RED.

## 1. CM-007 reconciliation

| Item | State |
|---|---|
| Certification package updated with hosted results | DONE (`CM-007-CERTIFICATION-PACKAGE.md` section 3 and 8) |
| Hosted result table, cleanup and spend | DONE (`CM-007-HOSTED-CERTIFICATION-RESULT.md`) |
| Operations readiness | DONE (new final section; the old "unverified on Railway" line is resolved as "not permitted") |
| Acceptance matrix | DONE (CM-J128 to J132, CM-H01..H12) |
| Evidence register and implementation register | DONE |
| Railway cleanup | Verified independently by the account owner on 2026-12-28 (zero services, volumes, buckets; staging 3 of 3 online) |
| Cloudflare cleanup | Reported by me and rechecked read-only by me: only the unrelated bucket remains, no CINEMIND token |
| Spend | About 0.10 dollars of workspace usage (3.29 to 3.39). An estimate, not an itemized charge |
| Outstanding failures | Hosted egress isolation FAILED; artifact delivery, hosted backup restore BLOCKED; studio forwarding, model suspension hosted NOT TESTED |

Previous partial tests (worker restart, Postgres restart, wrong-secret storage injection, spend-ceiling refusal) are recorded PARTIAL and are not operational certification.

## 2. Build items

| ID | Item | Class | Evidence |
|---|---|---|---|
| CM8-01 | Worker tokens: signed, max 15 minutes (code and database), one company and worker, scopes, database clock expiry, key rotation | DONE (local) | `worker-auth.test.ts` |
| CM8-02 | Replay refusal: per-grant call number, atomic; parallel copies, one wins | DONE (local) | same |
| CM8-03 | Revocation, including company-wide on stop | DONE (local) | same |
| CM8-04 | Worker HTTP door: register, heartbeat, attest; off unless switched on and keyed; uniform 401 | DONE (local) | same |
| CM8-05 | Isolation report that fails closed, optionally required for work-taking and heartbeat | DONE (local) | same. The control itself is the host's; NOT TESTED hosted |
| CM8-06 | Company emergency stop, database-enforced (insert and start refused), owner-only route | DONE (local), *proposed requirement* | `worker-auth.test.ts`, `cm-test-004.test.ts` |
| CM8-07 | Sealed off-volume backup, independent restore with guards | DONE (local); vault is a folder | `backup-vault.test.ts` |
| CM8-08 | CM-TEST-004 local simulation of control-plane steps 2, 3, 4, 8 | DONE (local) | `cm-test-004.test.ts` |
| CM8-09 | Worker claim and settle over the worker door, no worker database access | SPECIFIED | architecture section 7.1 |
| CM8-10 | Worker-scoped storage credentials | SPECIFIED | 7.2 |
| CM8-11 | Cloudflare Access assertion check in the API | SPECIFIED | 7.3 |
| CM8-12 | R2 adapter for the backup vault; scheduled backups | SPECIFIED | 7.4 |
| CM8-13 | Worker-side reporter loop; host firewall and proxy rules | SPECIFIED (hosted-only proof) | 7.5 |
| CM8-14 | Worker-side model-file verification | SPECIFIED; BLOCKED on weights, which are not authorized | 7.6 |
| CM8-15 | Signing-key rotation runbook and drill | SPECIFIED | 7.7 |
| CM8-16 | Hosted CM-TEST-004 | BLOCKED: approval, prerequisites, a worker host account | `CM-008-DEPLOYMENT-AUTHORIZATION-REQUEST.md` |

## 3. Findings during this work (not from earlier defect titles)

1. The 6th live R2 test used a key shape its own client refuses. Fixed in d48cd7f.
2. A bad storage secret makes a new API deployment fail to start, so the platform keeps serving the old one. That is safe but means "storage down" is not observable through readiness during a deploy; a mid-run outage test must remove reachability, not rotate the secret (reflected in step 6 of CM-TEST-004).
3. A refused worker call still consumes its call number. That is intended (a refused call must not be retriable), and a test says so.

## 4. Test results at the final commit

Run locally on 2026-12-28 against code commit 6c27914 (this register's own text was added after, in the commit that records these numbers). Local PostgreSQL 16, no hosted anything.

| Check | Result |
|---|---|
| `pnpm typecheck` and `pnpm lint` | pass |
| `pnpm test` | 87 files passed, 1 skipped; 896 tests passed, 6 skipped |
| Skipped | The six live R2 tests (`r2-live.test.ts`): they need a real bucket and key, which do not exist now. They passed hosted on 2026-12-28 (CM-007) |
| `pnpm playwright test --trace off` | 118 passed, 1 skipped. Needed `CHROMIUM_PATH` to point at the pre-installed Chromium; the default browser build the project asks for is not on this machine |
| Not run locally | The real-Postgres restart test needs `PG_BIN` and `CINEMIND_REQUIRE_PG_RECOVERY=1` as CI sets; here it ran in whatever mode the default gave (no failure) |
| CI (GitHub Actions) on head 90964cd | success (typecheck, full tests with the real-Postgres restart test required, secret scan, browser tests) |
