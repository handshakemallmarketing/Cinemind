# CM-009 — Worker security contract

Status: implemented and tested locally (synthetic provider, local PostgreSQL, local file storage). Nothing here has run on a hosted network. M2 and M3 remain NOT CERTIFIED.
This is the one authoritative description of what a private inference worker may ask the API and what the API will and will not do. Architecture and options are in `CM-008-PRIVATE-WORKER-ARCHITECTURE.md`; token and grant internals are in `CM-008-IMPLEMENTATION-REGISTER.md`. Test names below are in `apps/api/test/worker-http.test.ts` (WH), `access-verify.test.ts` (AV), `host-firewall.test.ts` (HF), `r2-backup-recovery.test.ts` (BR).

## 1. Principle

The worker is a replaceable, possibly compromised program. It has **no database address, no database password and no storage account key** (`remote-worker.ts` imports no database client; WH "never touches a database" reads the source to prove it). It holds one token of at most 15 minutes. It never decides who a company is, what a job costs, whether an approval stands, who owns a lease, or whether a result is accepted. Those are decided by the API from database rows.

## 2. Order of checks on every call (`routes/worker-api.ts`)

1. **Network identity** (only when `CM_REQUIRE_ACCESS=1`): a valid Cloudflare Access assertion in `Cf-Access-Jwt-Assertion`, checked against operator-supplied keys, issuer, audience, expiry, and an allowed service-client name. Failure is the same 401 as everything else. If Access is required but not configured the door refuses everything (AV "not configured").
2. **Application identity**: bearer token `cmw_…`, signed (HMAC-SHA256, rotating key ids), carrying company, worker base name, scopes, expiry (≤ 900 s, also a database CHECK), with a database row that can be revoked. A per-call number (`seq`) must exceed every earlier one for that token; the database bumps it atomically, so replays and parallel copies are refused, and a refused call still uses its number.
3. **Scope** for the route (below).
4. **Identity of this process**: the `identity` string (`<name>#<8hex>`) must be one **this very grant** registered, still current (not superseded by a newer start of the same name), not quarantined.
5. **The database's own rules**: lease owner, attempt number, lease expiry, GPU hold, company-wide stop, cancellation, rights, size, type, checksum, decoding.

A valid Cloudflare identity authorizes nothing about any company or job (AV "does not authorize any company or job"). A valid token without Access is refused when Access is required (AV "direct-origin bypass"). Calls refused before step 2 do not use up the real token's call numbers (AV "valid assertion with no worker token").

The company is **only** read from the token. A body field naming a company is ignored (WH "stolen credentials").

## 3. Routes (`/internal/worker/v1/…`, all POST, JSON, every body carries `seq`)

| Route | Scope | Meaning | Notable refusals |
|---|---|---|---|
| `register` | register | New incarnation of this token's worker name; earlier incarnations of the name stop being valid. Returns `identity`. | 401 |
| `capabilities` | register | Declares `vram_gb` and the kinds of work. Required before claiming. | 422 bad values |
| `heartbeat` | heartbeat | Liveness. With `CM_REQUIRE_WORKER_ATTESTATION=1` also needs a fresh passing attestation. | 403 other name |
| `attest` | attest | Worker's own isolation result (evidence, not a control). | |
| `claim` | claim | Atomically leases the oldest queued request that fits the declared capabilities. The server picks the lease length (10–300 s). | 409 `CAPABILITIES_REQUIRED`; `job:null` when halted, nothing fits, or no capacity |
| `renew` | claim | Renews the lease, reports progress, returns `cancel_requested`. | 409 `LEASE_LOST`, 409 `CANCELLED` |
| `cancel-ack` | claim | Acknowledges a cancellation that the API asked for. Cannot cancel anything by itself. | 409 `NOT_REQUESTED` |
| `uploads` | settle | Authorizes ONE upload: this company, request, attempt, worker, exact type and size, 5 minutes. Returns the signed address. | 413 size, 422 type, 409 stopped/cancelled/not yours, 429 too many open |
| `artifacts` | settle | Worker names the checksum; **the server** reads the bytes, checks size and checksum, decodes the media, measures its length, and records the accepted artifact content-addressed under the company. | 422 `ARTIFACT_CHECKSUM_MISMATCH` / `ARTIFACT_NOT_PLAYABLE` / `SIZE_MISMATCH`, 409 `UPLOAD_EXPIRED` / `UPLOAD_CLOSED` |
| `settle` | settle | Marks the request succeeded, referencing an **accepted** artifact. Re-asks rights. Idempotent for the same artifact. | 409 `NO_ACCEPTED_ARTIFACT`, `LEASE_LOST`, `CANCEL_REQUESTED`, `INFERENCE_SUSPENDED`, `ALREADY_SETTLED` |
| `fail` | settle | Reports failure. Code is restricted to a fixed set; message is stripped and cut to 200 characters. | 409 `ALREADY_SETTLED` |
| `deregister` | register | Retires this identity and runs lost-work recovery. | |

Idempotency: repeated `settle` with the same accepted artifact returns the same answer and writes one receipt (WH "repeated settlement"); a different result for a settled request is refused. Repeated `artifacts` with the same checksum returns the accepted key.

## 4. What the worker must do (obligations, enforced by the API's refusals)

- On **any 401/403**: stop all work immediately and do not retry on its own. The company may be stopped, the token revoked or expired, the identity superseded. (`remote-worker.ts`, WH "a stop reaches the worker as a refusal".)
- On **409 `LEASE_LOST` / `CANCELLED`**: abandon that attempt; its result will not be accepted anyway.
- Report progress at least every lease interval; the API tells it about cancellations in that reply.
- Never reuse a call number; use a larger one for every call.

## 5. Concurrency, fencing, restarts

- Claim is one database statement with row locking; N parallel claims on one request give exactly one winner (WH "concurrent claims").
- The attempt number is the fence: results carry the attempt they were started under; a later attempt makes earlier ones unusable.
- A request in `running` with a lapsed lease is recovered by `recoverLost` (re-queued up to 5 attempts, or quarantined for non-synthetic providers).
- All state is in PostgreSQL. An API restart loses nothing; the same token, lease and counter work against a new process and replays stay refused (WH "API restart"). Dropped database connections do not duplicate a result (WH "lost database connection"); this is connection loss, **not** a PostgreSQL restart (that is the separate recovery test).

## 6. Storage authorization (CM-R38)

- Workers get no bucket credential. Each upload has a database row (`worker_uploads`) that is the authority: object keys in the bucket mean nothing unless an `accepted` row refers to them.
- The signed address is bound to one exact key (`tenant/<company>/<upload id>`), content type and size, and lives 5 minutes (`URL_TTL_SECONDS`). The temporary namespace (`tenant/<company>/<uuid>`) and the accepted namespace (`tenant/<company>/blobs/<sha256>`) are different and only the server moves bytes between them, after checking them (`verifyAndPromote`), so a worker can never write into the accepted namespace. Accepted blobs are never replaced.
- Provenance columns (company, request, attempt, worker, type, size, issue and expiry time) cannot be changed once written, and a settled upload cannot change again (database trigger; WH "an authorized upload is bound…").
- Abandoned uploads are closed and their temporary objects removed by `sweepUploads`; a company stop closes all open uploads at once. The sweep is a function; it is **not yet scheduled** by any process (see register, limitation L3).
- **Revocation is not immediate and is not claimed to be.** A presigned URL already issued cannot be recalled by us or by R2; it works until it expires (≤ 5 minutes) whatever happens to the token or request. What changes on cancel/stop/revocation is that the **upload row is closed**, so the bytes can never be accepted, and the API returns `revocable: false` with every address. The residual risk is bounded: an attacker holding a leaked address can place bytes in one temporary key of one company for ≤ 5 minutes; those bytes are never readable through the product, never accepted, and are swept. Hosted R2 behavior of expiry and `Content-Length` signing is NOT TESTED.
- Cross-company: upload ids, keys and blob paths are scoped by company in key and by row-level security in the database (WH "one company's upload id…").

## 7. Emergency stop (CM-R42)

Owner action `POST /v1/inference/suspension`:
- rejects new requests (database trigger and gateway);
- queued work cannot start (trigger and claim);
- every worker token for the company is revoked, and new tokens are refused while stopped;
- open uploads are closed (their temporary objects are removed by the next sweep);
- running requests get `cancel_requested_at` and a `cancel_requested` receipt;
- a late `settle` / `artifacts` / `uploads` is refused (even through the in-process path).
`escalateCancellations` cancels, after a grace period, requests whose stop was not acknowledged, keeps their estimate counted as open exposure, and puts the worker out of service (`quarantined_at`). **The API cannot terminate a process on someone else's host.** "Result rejected" and "computation stopped" are different facts; only the second one stops provider charges, and it is evidenced by the worker host/provider (`confirmTermination`). Because the stop revokes the token, a worker learns of it from the 401, not from a cancel flag. Lifting the stop does not resume anything: cancelled requests stay cancelled, revoked tokens stay revoked, quarantined workers stay out. The escalation function is not yet scheduled (L3).

## 8. What this contract does NOT claim

Hosted behavior of Railway, Cloudflare Access, R2 or any VM; real inference; billing stopping; that a compromised worker host cannot waste its own CPU time until the lease lapses (it can; the API only refuses its output); worker-side model-file verification (needs weights; not authorized).
