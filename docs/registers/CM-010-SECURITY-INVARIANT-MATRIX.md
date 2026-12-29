# CM-010 security invariant matrix (skeleton)

Not complete. The mandate asks for sixteen invariants checked at every mutation endpoint. Only what has been read and tested is stated; every other cell is NOT MAPPED.

Endpoints: register, claim, renew, upload authorization, artifact acceptance, settlement, import, export, cancellation, deregistration, quarantine release.

| Invariant | Where it is checked (known) | Test | State |
|---|---|---|---|
| Worker identity | `identityOk` binds identity to grant and base worker; rollover moves it explicitly | `review-round4.test.ts`, `worker-http.test.ts` | PARTIAL |
| Credential scope, expiry, revocation | `verifyWorkerCall` (lock first, then judge, atomic counter update); dispatch re-checks the grant | `review-round3.test.ts` | PARTIAL |
| Worker quarantine | database trigger (cannot be cleared), dispatch and identity check across incarnations, owner-only audited release | `quarantine-release.test.ts`, `review-round3.test.ts`, `review-round4.test.ts` | PARTIAL |
| Replay protection | separate counters for worker and reporter scopes | `review-round3.test.ts` | PARTIAL |
| Request deadline | renewal and settlement | `review-round4.test.ts` | PARTIAL |
| Emergency suspension, financial exposure, termination evidence | earlier rounds | earlier suites | NOT RE-VERIFIED |
| Tenant and project isolation, rights, approvals, artifact integrity, resource allocation | existing row-level security and gateway checks | existing suites | NOT MAPPED per endpoint |

The per-endpoint grid is not built. It should be built before any claim that the invariants are tested.
