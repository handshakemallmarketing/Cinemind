# CM-OSS-001 — Open-weight strategy and fixture increment 1

Status: **approved architectural direction; disconnected fixture candidate; M2 NOT CERTIFIED; M3 NOT CERTIFIED**.
Owner approved the recommendations on 2026-12-27. The approved direction supersedes the provider preference in the 2026-12-27 commercial live-writer design, but not its safeguards. No production provider, API credentials, runtime wiring, new routes, migration or spend authorized. The separately proposed $50 benchmark is **not authorized**.

## Baseline and scope

- PR #4 exact baseline: 45f320570e142a50ec856ab97834d8065522160f; CI run 52159196135 successful.
- Railway staging studio and API track claude/m2b-design. Both were SUCCESS in a read-only inventory, no pending environment changes. Avoid pushing to that branch; use an isolated topic branch and no PR preview deployment.
- 34 unresolved review threads, 16 not marked outdated; reconcile individual findings with exact-head tests before certification. These counts do not prove 34 active bugs.
- GitHub ruleset list empty; branch protection query 403. Governance is not certified. No settings changed.
- CM-001 milestone sequencing and CM-002 rights, memory, media, approval, spend and release controls remain authoritative.

## Proposed model registry

| Checkpoint | Role | Admission |
|---|---|---|
| Qwen/Qwen3.5-9B | Draft and shot suggestions | Candidate only |
| deepseek-ai/DeepSeek-R1-Distill-Qwen-14B | Critique | Candidate only |
| Qwen/Qwen-Image-2512 and Qwen/Qwen-Image-Edit-2511 | Storyboard references | Candidate only |
| Wan-AI/Wan2.2-TI2V-5B | 5-second previews | Candidate only |
| Wan-AI/Wan2.2-I2V-A14B | Hero shots | Candidate only |
| tencent/HunyuanVideo-1.5 | Alternate video | License hold |
| Skywork/SkyReels-V2-DF-14B-720P and Skywork/SkyReels-V3-R2V-14B | Alternate/extension research | License hold |

Publisher checkpoint identifiers are not immutable artifact hashes or qualified runtime profiles. No models have been fetched or tested. License references: https://github.com/Wan-Video/Wan2.2 ; https://huggingface.co/Qwen/Qwen3.5-9B ; https://github.com/deepseek-ai/DeepSeek-R1 ; https://huggingface.co/Qwen/Qwen-Image-2512 ; https://huggingface.co/Qwen/Qwen-Image-Edit-2511 ; https://github.com/Tencent-Hunyuan/HunyuanVideo-1.5/blob/main/LICENSE ; https://github.com/SkyworkAI/SkyReels-V2/blob/main/LICENSE.txt ; https://github.com/SkyworkAI/SkyReels-V3/blob/main/LICENSE.txt .

## OSS-01 fixture evidence

The pure domain module packages/domain/src/open-weight-fixture.ts is not imported by any application runtime. It has no endpoint, network client, database, GPU or provisioning interface. It only accepts one named synthetic fixture with fixed typed parameters; no raw script, asset, files, URL, credential or arbitrary graph can be submitted. Fixed 120 timeline frames for preview/hero and zero frames for non-video are fixture constraints, not model capability claims. Result is a simulated descriptor, not film media or approved output. There is no fallback. The bounded in-memory map tests replay and mismatch handling; it is deliberately not durable or safe as a production ledger.

The hypothetical GPU forecast is isolated from the zero-cost fixture quote. It rounds upward using integer micro-USD arithmetic, includes boot per attempt, rejects unknown/malformed/overflow prices and caps simulated attempts at three. It is not a runtime quote, reservation or budget increase.

Local Node 24 standalone smoke harness: 10/10 checks passed for the pure module. Repository Vitest tests are supplied; exact-head CI and independent review still required. Full local repo regression was not run: Git clone unable to establish trusted TLS from this environment. No TLS verification bypass attempted.

## Remaining work

1. OSS-00: disposition review findings, protected branch verification, PG16/18 migration/restore proof, media sandbox, storage and authorized Elmina evidence, independent M2 review.
2. OSS-01: integrate fixture contracts with existing gateway through a gated, reviewed extension only after M2 closure; retain simulated-only database allowlist and zero cap. No production routes/worker changes in this increment.
3. OSS-02: implement fake broker/fleet lease fencing, duplicate provisioning protection, uncertain exposure reconciliation and egress denial; test all negative paths without real services.
4. M4: request separate supervised synthetic benchmark authorization, pinned models/licenses/SBOM, host data terms, rate card and firm max budget; no customer/Elmina assets. No commercial writer fallback.
5. M5/M6: verified private assembly, then historical pilot with independently approved rights, research and quality evidence.

No merge, deploy, rental, model generation, data transfer, provider activation or cost incurred.

## OSS-02a — disconnected GPU fleet fixture

The pure domain FleetFixture uses fixed synthetic job and worker identifiers, an explicit logical clock, bounded map and integer micro-USD hypothetical cap. A reservation is idempotent for matching input; collisions, rival workers and expired leases are rejected. Lost provisioning, running or stopping leases retain exposure; new reservations and claims pause until synthetic reconciliation. Cancellation before provisioning settles zero; cancellation after intent does not release forecast. A matching stop receipt is required, and conflicting receipts or actual overruns cannot silently free capacity. Actual charge is always zero. No cloud SDK, network, application wiring or external provider exists.

Local Node 24 smoke harness: 7/7 scenario checks passed. Seven repository Vitest cases also supplied, including an accessor-receipt rejection assertion. Full exact-head CI remains required. The map, worker labels, logical clock and self-supplied synthetic receipts are intentionally not production-grade durability, authentication, fencing or provider billing attestations. Next gated increment must demonstrate transactional persistence, independent authenticated reconciliation and network-denial tests in non-live integration; it must not provision any GPU.
