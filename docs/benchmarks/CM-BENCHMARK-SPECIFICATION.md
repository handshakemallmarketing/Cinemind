# CM-BENCHMARK-SPECIFICATION: supervised GPU benchmark for the six priority checkpoints

Status: **specification only. Nothing in it has been run.** No GPU is rented, no weights are downloaded and no inference is started by writing or reading this document. Running it needs (1) the license decisions in `CM-PRIORITY-MODEL-DOSSIER.md`, (2) a signed deployment authorization, and (3) a separate written executive authorization that names the provider, the GPU configurations, the total spend cap and the dates. Figures marked PROPOSED are for the executive to accept or change; they are not approved budgets.

## 1. Rules for every run

1. A person supervises the whole session and holds the stop command.
2. Inputs are synthetic or CINEMIND-owned: the Cartographer's Lantern fixtures and rights-cleared reference stills only. No customer material, no real person, no third-party character.
3. One checkpoint is loaded at a time. Its exact repository revision and every file's SHA-256 are recorded before loading and checked against the publisher's LFS hashes in the manifest (`evidence/hf-metadata-*.json`, re-fetched at the pinned revision). A mismatch aborts that checkpoint.
4. Downloads go from the publisher repository over the provider's network to the GPU node only. The worker image has no other egress. Weights and outputs are written to the isolated R2 bucket under a benchmark company id, never to staging or production.
5. All runs use the existing gateway path (`inference_requests`, lease fencing, exposure ledger, termination evidence), so the benchmark exercises the real safeguards. The provider is `synthetic` today; adding a real GPU provider is a separate code change that needs its own review and is not part of this document.
6. Every request carries a per-request estimate; the spend ceiling table caps the company; the node has a wall-clock limit enforced outside the application (section 6).

## 2. Candidate GPU configurations

Prices are not asserted here; the provider quote at authorization time fills the table.

| Config | Purpose | Checkpoints it can host (published or estimated) |
|---|---|---|
| A: 1 × 24 GB (RTX 4090 class) | Wan TI2V-5B at the published floor; Qwen3.5-9B; DeepSeek-14B only if quantized | TI2V-5B (published), Qwen3.5-9B (estimate) |
| B: 1 × 48 GB (L40S / A6000 class) | Headroom for TI2V-5B, Qwen-Image pair, DeepSeek-14B bf16 | TI2V-5B, Qwen-Image-2512, Edit-2511, DeepSeek-14B, Qwen3.5-9B (estimates) |
| C: 1 × 80 GB (A100/H100 class) | Wan I2V-A14B at the published floor | I2V-A14B (published), all others |

Record for each session: provider, region, GPU model and count, driver and CUDA, container image digest, Python and library versions, hourly price, billing granularity.

## 3. Metrics captured for every checkpoint

| Metric | How |
|---|---|
| Peak VRAM, peak system RAM | `nvidia-smi` and cgroup memory sampled at 1 Hz through load, warm-up and generation; peak and 95th percentile |
| Cold start | Time from node ready to first successful output, including weight download and load; weights fetched from the publisher |
| Warm start | Time to first output with weights already on node disk, then with weights resident in VRAM |
| Load / unload | Seconds to load, seconds to unload, VRAM returned to baseline after unload (leak check) |
| Generation time | Wall-clock per request, median and p95 over the sample size below |
| Cost per usable second | (node cost over the run, including load and failed attempts) ÷ (seconds of output that pass the quality gate) |
| Character consistency | Face and costume similarity against the approved reference using the same embedding model and thresholds for every checkpoint, plus human rating on a fixed 1–5 rubric by two reviewers |
| Temporal coherence | Frame-to-frame flicker metric, plus the human rubric (identity drift, object permanence, motion artefacts) |
| Retry rate and failure classes | Counts by class: out-of-memory, timeout, corrupt output, policy refusal, node lost, worker lost; every retry costs and is counted |
| Determinism | Same seed twice; record whether outputs match, and the seed in provenance |

Sample size: 20 requests per configuration per checkpoint after 2 warm-up requests, so medians and p95 are not read from three data points.

## 4. Per-checkpoint plan

| Checkpoint | Configs | Test settings (PROPOSED, to be confirmed against the card at the pinned revision) | Output checked |
|---|---|---|---|
| Wan2.2-TI2V-5B | A, B | 1280×704, 24 fps, 5 s and 10 s clips, text-to-video and image-to-video, published default step count, then half the steps | Clips pass `verifyMedia`; consistency and coherence scores |
| Wan2.2-I2V-A14B | C | 1280×720 and 480p, 24 fps (rate from card at the pinned revision), 5 s, image-to-video from the approved reference | same |
| Qwen-Image-2512 | B, C (A only if it fits) | 16:9 and 1:1 stills, 50 steps, true CFG 4.0 as in the card, then 25 steps | Face match to reference prompts, text rendering, seed determinism |
| Qwen-Image-Edit-2511 | B, C | 40 steps, true CFG 4.0; edit tasks on approved references (change wardrobe, keep face) | Identity preserved after edit; no drift on unedited regions |
| Qwen3.5-9B | A, B | Script-to-shot-spec drafting on the Lantern script; context lengths 8k, 32k and 128k; the serving stack pinned and recorded | Schema-valid shot specs (the existing validator), hallucinated-fact rate against the approved world facts, tokens per second, time to first token |
| DeepSeek-R1-Distill-Qwen-14B | B (A if quantized) | Continuity review of the full Lantern shot list, sampling settings from the card | Contradictions found vs a planted-error set, false-alarm rate |

For language models the "cost per usable second" is replaced by cost per accepted shot spec or per true contradiction found.

## 5. Maximum financial exposure (PROPOSED)

| Level | Proposed cap | Enforced by |
|---|---|---|
| One request | the request's estimate, never more than the node-hour price × the request timeout | gateway estimate, `spend_ceilings`, request deadline |
| One checkpoint session | node-hour price × 2 hours, including download and load | session wall-clock timer, section 6 |
| Whole benchmark | a total chosen by the executive; this document proposes at most 12 node-hours of config B, 6 of A and 4 of C, each node-hour at the provider's quoted price | spend ceiling for the benchmark company, plus the provider's own account limit set before the first rental |
| Uncertain exposure | any request whose worker was lost stays quarantined and counted until termination is evidenced | migration 0050 (`quarantined`, `termination_evidence`) |

The executive authorization must state the currency amount; this document does not.

## 6. Emergency termination and cleanup

Stop conditions (any one): spend ceiling reached; session timer reached; node unreachable for 60 s; unexpected egress; any output that is not a synthetic-fixture derivative; operator says stop.

Procedure:

1. Operator runs the **suspend** step: `SELECT advance_model(<reviewer secret>, <checkpoint id>, 'suspended', <reason>)`. Queued work then refuses at dispatch (proven in `cm-test-003` step 18).
2. Operator **destroys the GPU node at the provider** (console or API), and keeps the provider's termination receipt.
3. Operator records the receipt through `confirmTermination(..., 'node_destroyed' | 'provider_cancel_confirmed' | 'operator_attested', <name>, <detail>)`. Until that is recorded, affected requests stay `quarantined`, the reservation stays held and the money stays counted.
4. Verify the provider shows no running instance, volume or snapshot from the session; export the provider's usage record; reconcile it with the exposure ledger (`reconcile_exposure`).
5. Delete downloaded weights and temporary outputs from the node and from the isolated bucket; revoke the provider API key used.
6. Disable the benchmark company's inference (`spend_ceilings` to zero) and confirm `GET /v1/health/capacity` reports no live worker.

## 7. Exit criteria

Per checkpoint the result is one of `measured – meets floor`, `measured – below floor`, `failed`, `not run`. A checkpoint can be proposed for qualification only with: license decisions recorded, weights verified against publisher hashes, all section 3 metrics captured, zero unreconciled exposure, and a human reviewer's signature. The benchmark does not itself qualify anything.
