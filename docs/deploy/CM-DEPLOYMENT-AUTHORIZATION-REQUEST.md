# CM-DEPLOYMENT-AUTHORIZATION-REQUEST: isolated certification environment

Status: **REQUEST ONLY. Nothing described here has been created, deployed or changed.** No Railway or Cloudflare resource was touched by writing it. Approval is needed from the account owner before any step in section 2 runs. Existing staging (`cinemind-staging`) and production are not part of this request and must not be read, written or reused.

## 1. What is being asked

| Item | Value |
|---|---|
| Candidate commit | The head of `claude/cm-oss-002` at the moment of approval; the approver writes the full 40-character SHA here before signing: `____________________________________________`. Services are connected pinned to that SHA, and a redeploy from a branch is refused. |
| Account | The owner's own Railway account and Cloudflare account. Not the account that hosts the CRM. |
| New Railway project | `cinemind-cert` (new), environment `cert`. |
| New Railway services | `postgres` (Railway PostgreSQL template, **version 16** to match the tested version; staging's 18 is a known difference), `api` (`apps/api/src/main.ts`), `worker` (`apps/api/src/inference/worker-main.ts`, one replica), `studio` (Next.js). No volume attached to `api` or `worker`. |
| New Cloudflare resources | One R2 bucket `cinemind-cert-<date>`, private, no public domain, no lifecycle rule; one R2 API token scoped to that bucket only, Object Read and Write, 7-day expiry. |
| Existing resources modified | None. |

## 2. Steps after approval (Phase D list)

1. Create the project, database, services and bucket above; set variables (names in section 4).
2. Deploy the pinned SHA; run migrations as the database owner; confirm `GET /v1/health/live`, `/ready`, `/capacity`.
3. Check API, studio and worker communicate: sign-in is **off** in this environment; use the test-only session path only if it exists in the build, otherwise the check is a server-side script that creates a company through the same API.
4. Run `r2-live.test.ts` (six tests) per `r2-isolated-test-procedure.md`.
5. Create two companies; prove each cannot read the other's artifacts (listing, download, import, export) with the bucket and the API.
6. Prove Railway database backup and restore: enable a backup, take one, restore into a **new scratch database service**, compare table row counts and checksums of artifact records with the source.
7. Verify hosted network-egress isolation: with `CM_REQUIRE_EGRESS_ISOLATION=1`, run the media decode tests on the worker. Expected results are either a verified "network-namespace" answer on `/v1/health/ready`, or a refusal and a closed gate. If the platform refuses namespaces, **stop and keep the gate closed**; the fallback is section 6.
8. Test worker termination (restart the worker service while a request runs), database interruption (restart the Postgres service), and storage interruption (revoke the R2 token for 2 minutes, then restore it). Record state transitions from the worker log and `/v1/inference/workers`.
9. Confirm approvals, exposure ledger and artifact checksums are identical before and after each interruption.
10. Disable inference (`spend_ceilings` to zero and checkpoint suspension) and confirm no request dispatches.
11. Clean up (section 5) and record evidence in `CM-CERTIFICATION-EVIDENCE.md`.

## 3. Network policy and database isolation

- `postgres`: private network only, no TCP proxy, no public domain.
- `api`: private network; public exposure only through `studio`, as in staging. No public domain on `api`.
- `worker`: no public domain; outbound access limited to the database and R2 by Railway private networking and, where the platform allows, an egress allow-list. If Railway cannot restrict worker egress, that is recorded as a finding and the hosted network-isolation gate stays closed.
- No inference provider key exists in this environment; the only provider is the synthetic one. No Hugging Face token, no GPU provider token.
- Database: a **new** PostgreSQL service with new credentials; nothing is copied from staging or production; test companies are synthetic.

## 4. Scoped credentials

| Credential | Scope | Held where | Lifetime |
|---|---|---|---|
| R2 token | one bucket, Object Read & Write | Railway variables of `api` and `worker` only | 7 days, deleted at cleanup |
| App database account | `cinemind_app` (no superuser, forced row-level security) | Railway variables | project lifetime |
| Owner database URL | migration step only; unset after migration | Railway variable removed after deploy | minutes |
| Railway API access for this session | the workspace's existing connector | already connected | per approval |

No secret is typed into chat, written to the repository or logged.

## 5. Expected cost and spending limit

I cannot quote prices from here. The approver should expect: four small Railway services plus a database for about a week (a few dollars to low tens of dollars on usage billing, to be confirmed in the Railway billing page), and R2 storage of well under 1 GB (effectively free; R2 charges no egress fees). **Proposed limit:** set a hard usage limit in Railway for the workspace at the amount the owner chooses before step 1 (suggest not more than 25 USD for the week), and stop if it is reached. These are proposals, not quotes.

## 6. Backup, restoration, rollback, cleanup

- **Backup and restore:** step 6 above; the local method is already tested in `packages/db/test/backup-restore.test.ts`.
- **Rollback:** the environment holds no customer data, so rollback is redeploy of the previous known-good SHA or deletion of the project. No change is made to staging or production, so there is nothing to roll back there.
- **Emergency stop:** set `spend_ceilings` to zero, suspend checkpoints, scale `worker` to zero, revoke the R2 token.
- **Cleanup:** delete the Railway project `cinemind-cert` (removes database, services, variables); empty and delete the R2 bucket; delete the R2 token; confirm in both dashboards that nothing remains; record the date and who did it.
- **If hosted isolation cannot be enforced:** keep the readiness gate closed and propose a private inference-worker architecture: the GPU worker runs in an environment with no route to the internet except the object store and the control-plane API over an authenticated private link (for example a provider VPC or a Cloudflare Tunnel to the API, no inbound ports), pulling weights only from a pre-verified mirror in R2 with checksums, so no weight download happens on a node that has general egress.

## 7. Approval

| Approver | Date | Candidate SHA | Spending limit | Decision |
|---|---|---|---|---|
| | | | | |


## Approval recorded

Approved by William Adofo on 2026-12-28: commit b7d0c50d2d6b07953959aae5d25c174a03123991, maximum $25 incremental spend, seven days. Executed and cleaned up the same day; see docs/registers/CM-007-HOSTED-CERTIFICATION-RESULT.md. Deletion of the Railway services was separately authorized in writing.
