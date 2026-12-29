# CM-010 rights-state enforcement matrix

Written from the code and the tests as they are, not from a proposed policy. Evidence levels: **TESTED** (a test at the commit named below asserts it), **CODE-ONLY** (follows from the shared rule in `apps/api/src/rights.ts` or the route, no test for that exact cell), **NOT BUILT**, **POLICY QUESTION** (needs an owner decision; nothing was changed). Local runs use a filesystem storage adapter; **no live object-store test of any link has run**.

## What the rights model actually has

A rights record names a subject (an actor or an asset version), a term (start, optional end), the uses it grants (purposes) and the places (regions). It can be revoked by a later event. Consent verification by a second person is required for every use **except** `internal_review`. There is **no "disputed" state** and no separate "pending" state: "pending verification" means the record exists but consent is not yet verified, which blocks every use other than internal review. "Unrecorded" means the subject has no rights record at all.

The export that exists today is a **private export of a synthetic film** and is checked against `internal_review` coverage. A public or commercial release step is **not built** (the policy engine says so: `private_export` and final export are marked not available for release). So nothing in the system can yet publish a film outside the company, and the commercial column of the proposed policy is not implemented anywhere, not even as a refusal for unrecorded rights.

## Operations by rights state (private-preview and private-export scope only)

| Operation | Unrecorded | Pending verification | Active | Expired | Revoked | Disputed |
|---|---|---|---|---|---|---|
| Render a new film (private preview) | Allowed (long-standing studio rule; render and 60-second-fixture suites depend on it) CODE+TESTED | Allowed for internal review CODE-ONLY | Allowed | Refused 409, same predicate as revoked CODE-ONLY | **Refused 409 TESTED** (cm-test-005) | no such state |
| Reuse a cached film | As above | As above | Allowed TESTED | Refused CODE-ONLY | **Refused 409 TESTED** | no such state |
| Stream the film (`/film`) | Allowed | Allowed | Allowed | Refused CODE-ONLY | **Refused 409 TESTED** | no such state |
| New film link (`/url`) | Allowed | Allowed | Allowed | Refused CODE-ONLY | **Refused 409 TESTED** | no such state |
| Film link issued BEFORE the change | Remains valid until it expires (300 s) | same | same | same | **Remains valid until it expires. The stored file is not touched by revocation (TESTED that the object is still readable); a real signed address was NOT exercised** | no such state |
| Film approval | Refused unless the clip is a simulation import with no records (then allowed) CODE-ONLY | Allowed for internal-review coverage | Allowed | Refused CODE-ONLY | **Refused 409 TESTED** | no such state |
| Private export, and its download | Same rule as film approval | Same | Allowed | Refused CODE-ONLY | **Download refused 409 TESTED** (also CM-TEST-003 step 15) | no such state |
| Asset link (`GET /v1/assets/:id/url`) | Allowed | Allowed | Allowed | **Allowed (no rights check) CODE-ONLY** | **Allowed, observed 200 TESTED as an observation** | no such state |
| Inference artifact link (`.../inference/:rid/artifact`) | Allowed | Allowed | Allowed | Allowed | **Allowed, observed 200 (synthetic output)** | no such state |
| Commercial or public release | NOT BUILT | NOT BUILT | NOT BUILT | NOT BUILT | NOT BUILT | NOT BUILT |
| External publication integrations | NOT BUILT | | | | | |

## What revocation prevents and what it does not

- **Prevented from the moment of revocation (through this API):** making a new film from the clip, reusing a cached film, streaming it, getting a new link to it, approving it, downloading its export.
- **Not prevented:** a link issued before the revocation keeps working until its own expiry. The delivery design uses short-lived signed addresses (`URL_TTL_SECONDS` = 300), so the **maximum exposure window is 300 seconds** (5 minutes), plus any clock difference at the storage provider. That window is by design, not enforced away. It was **not** tested against a real signed address (the local adapter returns a placeholder), so the figure is the configured value, not a measurement. Live R2 verification belongs in CM-011.
- **Not preventable:** anything already downloaded or viewed. Revocation here stops future access; it cannot recall a copy.
- If the owner wants immediate revocation, the options are: stream every film through the API (the `/film` route already does and is revocable immediately, but it is capped at 64 MiB), shorten the signed-address lifetime, or add a revocable delivery token in front of storage. Each has a cost; none was built.

## Questions for the owner (nothing here was changed)

1. **Asset link and inference artifact link ignore rights.** After rights on a clip are revoked, `GET /v1/assets/:id/url` and the inference artifact link still hand out a signed address. Is that intended (for example, so a person can still fetch a file to remove it), or should they refuse like the film routes? This is a new rights rule, so I did not make it.
2. **Unrecorded media in a private preview.** Today it is allowed and a simulation import with no records is also exempt for approval and export. The proposed table says private preview of unrecorded media is "conditionally permitted". Please say what the condition is (for example, a visible "rights not recorded" label on the film and a block on anything that leaves the company).
3. **Commercial release is not built.** When it is, the proposed rule (unrecorded, pending, expired, revoked and disputed all denied) is stricter than the current internal-review cover and needs its own approved rights cover. A "disputed" state does not exist and would need a design.
