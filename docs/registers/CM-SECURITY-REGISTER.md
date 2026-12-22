# CM security register — increment 1

- Existing tenant isolation uses row-level security; regression suite covers cross-tenant access. Production data was not accessed.
- Owner/director rights grant restriction applies to embedded actor creation as well as standalone grants; editor synthetic draft creation remains allowed. Separate rights submission/verification lifecycle remains absent.
- Current creative approval read now checks own and relevant upstream identity rights immediately; lapse resolution persists stale events even when no DNA approval exists. Impact distinguishes open record from current eligibility. Production policy remains unimplemented.
- `NODE_ENV=production` refuses test-auth server startup and rejects test bearer parsing. Studio does not inject development bearer in a production build. Development reset requires `CINEMIND_ISOLATED_DEV=1`, local owner/app database URLs targeting the same `cinemind_dev`, and no URL overrides. In development, use the explicit flag only on a disposable isolated PostgreSQL instance; never set it on Railway.
- Actual user identity/OIDC, revocation, service identity, project-scoped membership, audit trail, secure session cookies, media quarantine and safe worker isolation still need independent verification.
- No real credentials, provider secrets, paid calls or deployment in this increment. No live authentication enabled.

Increment 2: review found and local tests correct coverage gaps with pre-scheduled renewals. Rights continuity is considered per approval, independent of a sweep. Draft production contexts use forced RLS, same-project validation on insert and append-only app-role grants. Caller-provided manifest/hash are rebuilt from authoritative registry data by DB trigger. These contexts cannot authorize generation/export; full human/service auth and per-project membership remain absent.

Increment 3: decision timestamp follows tenant lock acquisition, rather than transaction BEGIN; grant and revoke timestamps reflect their decision point. Approval with elapsed expiry during contention is refused before write. Real lock regression tests pass. This remains creative-review safety, not full production authorization.

Increment 4: local media upload snapshot is streamed to a private temporary file, exact size and SHA-256 compared, and linked atomically into immutable storage. Upload paths cannot sign or write blob keys; preexisting final content is checked and never overwritten. Source cleanup after transaction commit; failure injection proved retry after DB rollback. Remaining media safety gaps include actual decoding, worker isolation, persistent rejection and cleanup reconciliation, object storage adapter and historical media verification.
