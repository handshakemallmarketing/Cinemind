# CM-007-CERTIFICATION-PACKAGE

Written 2026-12-28. **Gate status: RED. READY FOR SUPERVISED GPU BENCHMARKING is NOT declared.** M2 and M3 are NOT CERTIFIED. Classes: VERIFIED (evidence in this repository and CI), FAILED, BLOCKED (needs an approval, a person or an environment that does not exist yet), NOT TESTED.

## 1. Initial versus final gap matrix (CM-R31 to CM-R36)

| ID | Initial gap (baseline b36e343) | Now | Class | Evidence |
|---|---|---|---|---|
| R31 | Worker could only use a folder; API and worker opened storage differently | One opener for both; hosted without R2 refuses to start; immutable checksum-addressed objects shared through one bucket in a two-service test | VERIFIED locally; hosted NOT TESTED | `shared-storage.test.ts` (6) |
| R31 | R2 live behaviour | Six live tests skipped; procedure written | BLOCKED (bucket and scoped key) | `r2-isolated-test-procedure.md` |
| R32 | Worker id reusable; old process could pulse and finish under a new one's name | Incarnation identity; superseded heartbeat refused; stale lease owner string cannot finish; real processes: older copy exits 3 | VERIFIED locally | `worker-identity.test.ts`, `worker-recovery.test.ts`; mutation: removing the supersede check fails a test |
| R33 | Stale heartbeat released GPU and money | Synthetic work requeued with evidence; other work quarantined; only `confirm_termination` with person/provider evidence releases; database trigger refuses any other exit | VERIFIED locally for synthetic. Real provider path **NOT TESTED** (no provider exists) | `worker-identity.test.ts`; two mutations (skip quarantine; remove trigger guard) each fail a test |
| R34 | One health answer, database only | live / ready / capacity, public, no company or worker data | VERIFIED locally; on Railway NOT TESTED | `health.test.ts` (4) |
| R35 | Worker died on database error; no backoff | recovering state, bounded backoff, SIGTERM exit 0, supersede exit 3, survived real Postgres SIGKILL and restart | VERIFIED locally. One failure seen once in a full local run and not reproduced in 5 later runs; diagnostics added | `worker-recovery.test.ts` (3), `backoff` unit test |
| R36 | Qualification package contradicted itself | Current status stated at the top; old statements labelled historical; operations readiness updated | VERIFIED by reading; no test | this commit |

## 2. Model eligibility matrix (no checkpoint is eligible yet)

| Checkpoint | Priority | License evidence | Human license decision | Hardware | Eligible for supervised benchmark |
|---|---|---|---|---|---|
| Wan2.2-TI2V-5B | 1 | card Apache 2.0; no weights LICENSE file | NOT RECORDED | published 24 GB | No: decision 1 pending |
| Wan2.2-I2V-A14B | 2 | same | NOT RECORDED | published 80 GB | No |
| Qwen3.5-9B | 3 | Apache 2.0 file present; base-model terms unread | NOT RECORDED | none published | No: decision 3 |
| Qwen-Image-2512 | 4 | card Apache 2.0; no LICENSE file | NOT RECORDED | none published | No: decisions 1, 4 |
| Qwen-Image-Edit-2511 | 5 | same | NOT RECORDED | none published | No |
| DeepSeek-R1-Distill-Qwen-14B | 6 | MIT file present; upstream Qwen unread | NOT RECORDED | none published | No: decision 3 |
| HunyuanVideo-1.5 | deferred | read in full; territory and output restrictions | restricted candidate | n/a | Deferred |
| SkyReels V2-DF / V3-R2V | deferred | Community License read; scope ambiguous (defines "Skywork-13B"); PRC law; revocable | NOT RECORDED | n/a | Deferred |

Details: `CM-PRIORITY-MODEL-DOSSIER.md`.

## 3. Phase status

| Phase | Item | Class |
|---|---|---|
| A | R31–R36 code and local tests | VERIFIED locally (see above) |
| B | Revision, license text, publisher hashes, restrictions, hardware statements for six candidates | VERIFIED as read-only evidence |
| B | Both SkyReels licenses read | VERIFIED |
| B | ComfyUI workflow compatibility and dependency pins | NOT TESTED (Wan: card says integrated, nodes unverified; Qwen-Image: not established) |
| B | License approvals | BLOCKED on William |
| C | Benchmark specification | VERIFIED as a document; **not run** |
| C | Executive spend cap, provider | BLOCKED |
| D | Deployment authorization request | Approved 2026-12-28 by the account owner (commit b7d0c50, $25, seven days); executed and torn down the same day |
| D | Six live R2 tests (hosted, real bucket) | **VERIFIED** (the sixth failed first on a defect in the committed test, fixed in d48cd7f; passed on rerun) |
| D | Hosted company isolation | **VERIFIED at database and storage level only.** The API-level cross-company checks inside the end-to-end test did not run (blocked below) |
| D | Hosted network-egress isolation | **FAILED on Railway.** The container cannot create a network namespace; readiness reports 503; the control held and was not weakened |
| D | API-to-worker shared storage, artifact checksum and approval integrity across recovery | **BLOCKED** by the egress failure: no artifact could be produced hosted |
| D | Worker termination and recovery | **PARTIAL.** Restart, supersede and zero duplicate successes seen hosted; completion of recovered work not seen |
| D | Database interruption | **PARTIAL.** Postgres restart: worker recovered in about 5 seconds, API stayed live. No in-flight work was involved |
| D | Storage interruption | **PARTIAL.** Wrong-secret injection (reversible): the new API deployment refused to start and the previous one kept serving; the "storage down" readiness answer was not observed; secret restored |
| D | Emergency suspension and dispatch prevention | **PARTIAL.** Spend-ceiling path verified hosted (409 BUDGET_EXHAUSTED); model suspension not exercised hosted. Company-wide stop is new in CM-008 and local only |
| D | Railway database backup and independent scratch restore | **BLOCKED** (manual backups need a Pro workspace; plan not changed). Local restore tests pass |
| D | Studio forwarding | **NOT TESTED** (studio service was used as the test runner) |
| D | Teardown and cost | Cloudflare token revoked, bucket deleted; Railway services and volume deleted (empty project shell remains). Workspace usage $3.29 to $3.39, about $0.10, an estimate not an itemized charge |
| E | 34 PR #4 findings reconciled to tests | VERIFIED as a document (`CM-PR4-REVIEW-DISPOSITION.md`) |
| E | Independent code and security review | **BLOCKED** (must be done by someone other than the author; self-review is not counted) |
| E | Deliberate-break checks | VERIFIED for CM-006/007 protections (see section 1) |
| F | Registers | updated here and in `CM-CERTIFICATION-EVIDENCE.md` |

## 4. Security and tenant isolation results

Company separation (forced row-level security) is covered by the existing suites; migration 0049–0051 tables are forced-RLS (checked by the backup/restore test's forced-RLS table list, which is compared between source and restored copy). `fleet_capacity()` is a security-definer function returning one word; `health.test.ts` asserts no company name, worker name or id appears in any public health body. Hosted tenant and storage isolation across companies: NOT TESTED.

## 5. Executive approvals outstanding

1. William: license decisions 1–8 in the dossier.
2. ~~Account owner: signature on the deployment request~~ Done 2026-12-28 for that run only; it has been used and does not carry over.
3. ~~R2 test bucket and scoped key~~ Done and removed. A new run needs a new authorization (CM-008 request).
4. Executive: separate written authorization for GPU rental and weight download (provider, configs, spend cap, dates).
5. A reviewer independent of the author: code and security review.

## 6. Rollback and emergency stop

Local code: revert the commit range on `claude/cm-oss-002`; migrations 0049–0051 are add-only apart from the receipt and status check constraints, which are widened (older code that never writes `quarantined` is unaffected). Emergency stop of any future GPU work: `docs/benchmarks/CM-BENCHMARK-SPECIFICATION.md` section 6. Hosted: `CM-DEPLOYMENT-AUTHORIZATION-REQUEST.md` section 6.

## 7. Why the gate stays RED

Supervised GPU benchmarking needs, at minimum: a recorded license decision for at least one checkpoint per needed role; a verified hosted environment (isolation, backup, R2, interruptions) or an accepted private-worker architecture; an independent review; and the executive's authorization. None exists yet.


## 8. Hosted results and where CM-008 continues (added 2026-12-28)

Full hosted table: `CM-007-HOSTED-CERTIFICATION-RESULT.md`. The previous partial tests are not operational certification. The gate stays RED for these reasons, in this order: (1) hosted egress isolation FAILED on Railway; (2) no hosted artifact was produced end to end; (3) hosted backup restore was not done; (4) studio forwarding not tested; (5) no license decisions; (6) no independent review. CM-008 (`CM-008-PRIVATE-WORKER-ARCHITECTURE.md`) designs a private inference worker so (1) and (2) can be tested without weakening the requirement. Nothing in CM-008 has been provisioned.
