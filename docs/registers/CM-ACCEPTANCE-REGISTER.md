# CM acceptance register — increment 1

Baseline PR #4 `71dfd8b3b62f7c3e3ca35339e777516104ab7cce`: independent isolated PostgreSQL 16.16 Vitest 18 files/104 tests passed. Original GitHub Actions run 50964079545 green. These are baseline, not current-commit CI evidence.

Increment 1 working tree: local PostgreSQL 16.16 isolated `cinemind_test`, fixture-only, full Vitest 20 files / 118 tests passed, typecheck passed. Browser runner attempted but blocked at web-server startup by environment Unix IPC socket restriction (EPERM); no Playwright tests locally executed. GitHub Actions on PR head must independently rerun.

| Test IDs | Requirement | Preconditions and input | Expected / observed | Status and source |
|---|---|---|---|---|
| CM-J05A/B/C | D06 | Superseded DNA with revoked old refs; dependent approved shot without DNA approval; expire grant with no sweep and renew; read impact | Clear latest *development* reference usable for creative review; stale old dependent approval not revived; current false immediately, open true until terminal event | PASS `rights-review.test.ts` |
| CM-J03A | D05 | Editor embeds licence on actor; director same request | 403 with no side effects; director allowed/attributed | PASS `cast.test.ts` |
| CM-J07A | D03/D06 | Shot linked to DNA without any live references | 409 missing reference | PASS `rights-review.test.ts` |
| CM-J08A | D02/D04 | Add a dependency to approved shot with upstream/downstream relation and independent shot | Affected approvals stale; independent intact | PASS `propagation.test.ts` |
| CM-J17A/B | D09 | Populated M1 fixture with two tenants and multiple project/script/shot versions; legacy ledger, drift injected | 10 registry entries with original hashes and preserved data; tenant scope; rerun stable; corrupted checksum refused | PASS `migrate-upgrade.test.ts` |
| CM-J20A/B/C | D10 | Prod environment/test bearer; remote/mismatched DB or no reset opt-in | Startup/token rejected; reset refused; valid local isolated test accepted | PASS `dev-safety.test.ts` |
| CM-J21A/B | D11 | Invalid, fractional, negative, non-finite and unsafe amounts/caps, exact boundary | Fail closed, valid boundary allowed | PASS `spend.test.ts` |

Existing suites passed cross-tenant/RLS, duplicate requests, concurrent cycle prevention, approvals, rights revocation, version propagation, mock timeline, asset and no-outbound checks. The isolated baseline and candidate were tested, not a production deploy. The exact submitted commit and Actions evidence are to be recorded on PR #4; source files above are part of this increment.

Outstanding mandatory matrix: purpose/territory, complete shot readiness, frozen historical lineage, explicit production-context approval binding, flashback, targeted screenplay/continuity invalidation, verified decoding and upload/promotion race, populated production-like backup restore, interrupted ingestion, restart recovery, private export and reproduced earlier film manifest. These are NOT passed by this increment.
