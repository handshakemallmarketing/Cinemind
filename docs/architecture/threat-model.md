# Threat model (proposed baseline)

Status: Proposed. Covers M0/M1; revisit at each milestone.

| Threat | Control now | Where it is tested | Gap |
|---|---|---|---|
| One company reading another's data | Row-level security forced on every tenant table; composite tenant keys; tenant taken only from the session | `packages/db/test/rls.test.ts`, API tests for 404 on other tenants | People's sign-in built against a stand-in provider only; test sessions are for development only |
| Duplicate or runaway spending | Spend cap 0; guard rejects NaN, negative and fractional amounts; no provider code | `packages/domain/test/spend.test.ts`, `tests/security/no-outbound.test.ts` | Reservation ledger and gateway arrive in M3 |
| Duplicate requests | Idempotency keys with a per-key lock; revision checks on edits | `apps/api/test/scripts.test.ts` | Restore has no key |
| Tampered or wrong uploads | Size and hash verified before an asset exists; verified bytes moved to a content-addressed key; type allow-list | `apps/api/test/assets.test.ts` | Real storage adapter and malware scan not built |
| Stolen credentials | No provider keys exist yet; secret scan in CI | CI | Secret store arrives with the gateway |
| Forged webhooks | No webhooks yet | | M3 |
| Prompt injection from imported scripts | No model calls yet | | M2 onwards |
| Unauthorized likeness or voice | Rights records planned | | M2 |
| Insider approval abuse | Roles checked from the members table on each request; version tables append-only for the app role | API tests | Approvals arrive in M2 |
| Data loss | Versions never overwritten | | Backups and restore drills not set up |

Open items belong in the register; nothing here is certified.
