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
| D | Deployment authorization request | Written; **BLOCKED on approval** |
| D | Deploy, R2 live, backup on Railway, hosted isolation, interruption tests, cleanup | NOT TESTED (no authorization) |
| E | 34 PR #4 findings reconciled to tests | VERIFIED as a document (`CM-PR4-REVIEW-DISPOSITION.md`) |
| E | Independent code and security review | **BLOCKED** (must be done by someone other than the author; self-review is not counted) |
| E | Deliberate-break checks | VERIFIED for CM-006/007 protections (see section 1) |
| F | Registers | updated here and in `CM-CERTIFICATION-EVIDENCE.md` |

## 4. Security and tenant isolation results

Company separation (forced row-level security) is covered by the existing suites; migration 0049–0051 tables are forced-RLS (checked by the backup/restore test's forced-RLS table list, which is compared between source and restored copy). `fleet_capacity()` is a security-definer function returning one word; `health.test.ts` asserts no company name, worker name or id appears in any public health body. Hosted tenant and storage isolation across companies: NOT TESTED.

## 5. Executive approvals outstanding

1. William: license decisions 1–8 in the dossier.
2. Account owner: signature on `CM-DEPLOYMENT-AUTHORIZATION-REQUEST.md` (SHA, spend limit).
3. Account owner: create the R2 test bucket and scoped key (or authorize me to), for the six live tests.
4. Executive: separate written authorization for GPU rental and weight download (provider, configs, spend cap, dates).
5. A reviewer independent of the author: code and security review.

## 6. Rollback and emergency stop

Local code: revert the commit range on `claude/cm-oss-002`; migrations 0049–0051 are add-only apart from the receipt and status check constraints, which are widened (older code that never writes `quarantined` is unaffected). Emergency stop of any future GPU work: `docs/benchmarks/CM-BENCHMARK-SPECIFICATION.md` section 6. Hosted: `CM-DEPLOYMENT-AUTHORIZATION-REQUEST.md` section 6.

## 7. Why the gate stays RED

Supervised GPU benchmarking needs, at minimum: a recorded license decision for at least one checkpoint per needed role; a verified hosted environment (isolation, backup, R2, interruptions) or an accepted private-worker architecture; an independent review; and the executive's authorization. None exists yet.
