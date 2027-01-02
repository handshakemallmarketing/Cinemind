# CM-010-G open-weight model integration package

Status 2026-12-29. **Specification only. No weights were downloaded, no model code ran, no GPU was used, nothing was spent.** All nine real checkpoints are still `discovered` (unqualified) in the registry. This document consolidates and extends `CM-PRIORITY-MODEL-DOSSIER.md` (license reading, hardware statements) and `CM-MODEL-QUALIFICATION-PACKAGE.md`; it does not replace them. Every statement is labelled **VERIFIED** (read from a named source), **CODE** (true of this repository, checked), **ESTIMATE** (reasoned, unmeasured) or **UNKNOWN**.

## 1. Pinned checkpoints (VERIFIED against Hugging Face API on 2026-12-29; heads identical to the 2026-12-28 evidence)

Revisions are repository heads, not human-approved pins; a person must re-pin before any download. Sizes are the publisher's file sizes (`evidence/hf-metadata-2026-12-28.json`), the publisher's LFS hashes, not recomputed from bytes.

| Family | Checkpoint | Head revision | License as published | Repo bytes | Intended role | Status |
|---|---|---|---|---|---|---|
| Wan | Wan-AI/Wan2.2-TI2V-5B | `921dbaf3f167…` (full in evidence file) | `apache-2.0` card tag; no LICENSE file in weights repo | 34.2 GB | preview video (text or image to video) | first benchmark target |
| Wan | Wan-AI/Wan2.2-I2V-A14B | `206a9ee1b7bf…` | same | 126.2 GB | hero image to video | second target |
| Qwen | Qwen/Qwen-Image-2512 | `25468b98e327…` | `apache-2.0` card tag; no LICENSE file | 57.7 GB | stills: character and location references | benchmark candidate |
| Qwen | Qwen/Qwen-Image-Edit-2511 | `6f3ccc0b56e4…` | same | 57.7 GB | edit approved references | benchmark candidate |
| Qwen | Qwen/Qwen3.5-9B | `c20223623576…` | `apache-2.0`, LICENSE file present (base-model terms unread) | 19.3 GB | script and shot-spec drafting | benchmark candidate |
| DeepSeek | deepseek-ai/DeepSeek-R1-Distill-Qwen-14B | `1df8507178af…` | `mit`, LICENSE present (upstream Qwen-2.5 terms unread) | 29.5 GB | reasoning, continuity review | benchmark candidate |
| Hunyuan | tencent/HunyuanVideo-1.5 | `9b49404b3f5d…` | Tencent Hunyuan Community License (`other`); EU, UK, South Korea excluded; output and training restrictions; monthly-active-user clause | 371.8 GB | restricted candidate | **deferred** |
| SkyReels | Skywork/SkyReels-V2-DF-14B-720P | `21bae7ad4dd1…` | `other` (Skywork community terms; scope over SkyReels unclear; revocable; PRC governing law) | 69.0 GB | long-take video | **deferred** |
| SkyReels | Skywork/SkyReels-V3-R2V-14B | `8df04fa97e06…` | same | 51.8 GB | reference-to-video | **deferred** |

Commercial-use finding in the database for every row: `unverified`. Downloadable weights do not by themselves permit unrestricted commercial use; the human decisions listed in the dossier (items 1 to 8) are still open, and **no row can be qualified until items 1, 3 and 4 are decided**.

## 2. Hardware and runtime (VERIFIED where quoted, otherwise labelled)

| Checkpoint | Published statement | Plan for first benchmark (ESTIMATE) | Dependencies |
|---|---|---|---|
| Wan2.2-TI2V-5B | "at least 24GB VRAM" with offload and dtype-conversion flags; 720p = 1280×704 at 24 fps (VERIFIED, card) | 24 GB class, then 48 GB for headroom | PyTorch stack of the Wan2.2 repository (pin by commit before use); ComfyUI node support **UNKNOWN** from the cards read |
| Wan2.2-I2V-A14B | "at least 80GB VRAM" single GPU with offload; multi-GPU FSDP example (VERIFIED) | 80 GB class | as above |
| Qwen-Image-2512 / Edit-2511 | none published | 48 GB or 80 GB | `diffusers`; cards say install from git head, **an unpinned dependency that must be pinned before use** |
| Qwen3.5-9B | none published; native 262,144-token context | 24 GB tight, 48 GB comfortable | Transformers, vLLM, SGLang or KTransformers (cards) |
| DeepSeek-R1-Distill-Qwen-14B | none published for 14B | 48 GB (24 GB only quantized, untested) | vLLM or Transformers; card's sampling recommendations must be followed in the benchmark |
| Hunyuan, SkyReels | not read into this package (deferred) | n/a | n/a |

Quantized or third-party repacks are different checkpoints with their own license and provenance and are **not** approved.

## 3. Workflow contracts (CODE)

`packages/domain/src/comfy-workflow.ts` defines `cm.comfy-workflow.v1`: a hashed graph, caller parameters with limits, custom nodes each pinned to a 40-character commit from an https GitHub repository, model slots filled only from the registry, and typed outputs; literals may not carry paths or URLs. **No workflow contract exists yet for any of these checkpoints**; writing and validating one per family (graph, parameters, pinned nodes) is a CM-012 task and needs the supervised benchmark to learn the real node graph. ComfyUI is therefore **not** claimed to be compatible with any of these models.

## 4. Provider boundary and portability (CODE, with evidence)

The control plane never imports a model runtime. A provider is whatever sits behind the **worker door** (`/internal/worker/v1/*`). The contract, each step enforced server-side and tested:

| Step | Door operation | Rule enforced by the control plane |
|---|---|---|
| Submit | gateway `submit` (route `POST /v1/projects/:id/inference`) | idempotency key; checkpoint approved, licensed, territory, use, manifest unchanged (`assert_checkpoint_usable`); inputs' rights cleared; budget reserved (`inference_accept_gate`) |
| Dispatch | `claim` | one owner; GPU reserved; credential, quarantine and rights re-checked after the fleet lock |
| Progress and liveness | `renew`, `heartbeat` | lease extended; refused for a stale attempt or incarnation; cancel flag returned |
| Artifact | `uploads`, `artifacts` | verified bytes in an immutable namespace, size and type allow-list, decode check, recorded once (replay-safe) |
| Finish | `settle`, `fail` | only the holder of the current attempt and lease; rights asked again; cancellation or company stop refuses a success |
| Cancel | `cancel-ack`, `termination` | cancel requested then acknowledged; if ignored, escalate, cancel and quarantine the worker; GPU released only on confirmed termination |
| Money | `reconcile_exposure` | billing report once; a different figure is a conflict |

Evidence: `worker-http`, `worker-auth`, `concurrency` (lost answers, mid-write database cuts, stale workers, storage failure, orderings), `cm-test-005` (full synthetic film), `db-outage-resilience`, `worker-recovery`. The synthetic provider (`synthetic-provider.ts`) implements the contract with scenarios `ok`, `corrupt`, `fail`, `slow`, `unplayable`, kinds `text`, `image`, `image_edit`, `text_to_video`, `image_to_video`, `video_extension`. **This shows the contract is exercised end to end by a simulated provider; it shows nothing about any real model.**

**Safety rule that matters for real GPUs (CODE, `recoverLost`):** a lost *synthetic* job is requeued with recorded "synthetic fenced" evidence. A lost job of any **other provider** goes to `quarantined` (`WORKER_LOST`) and is not requeued until a person or the provider confirms the computation really stopped (`confirm_termination`), because a real GPU may still be running and billing. CM-012 must keep that rule.

## 5. Input contracts

**Character DNA.** Today (CODE): a shot's context freezes each named character's identity (`character_ids` in the shot spec; Character DNA 2.0 manifest with references) and DNA versions are immutable; reference images are asset versions passed as request `inputs`, whose rights are checked at acceptance, dispatch and settlement. Per-family use (**ESTIMATE, intent not capability**): Wan I2V and Qwen-Image-Edit take reference or first-frame images; text-only models take the DNA text description. **Character consistency is a measurement for CM-012, not a property claimed here.** Required additions before real inference (NOT IMPLEMENTED): the worker payload must carry the DNA version ids and reference asset hashes so provenance can record exactly which identity conditioned a clip; automatic character-to-shot association remains the future design CM-DEC-DNA-001.

**Film Memory.** Today (CODE): an approved fact snapshot is part of the manifest of film approval and render authorization (0060); individual generation requests do not yet carry it. Required addition (NOT IMPLEMENTED): a `film_memory_hash` and the applicable approved facts as text constraints in each request payload, recorded in the receipt, so a later fact change can say which clips were made under which facts. Granular dependency tracking remains the future design CM-DEC-FM-001.

## 6. Output and provenance

Outputs: video `video/mp4`, image `image/png` (or the model's native format re-encoded by the verified-import path), text `text/plain`. Every artifact is checksummed, size- and type-checked, decoded before acceptance, stored under a hash-named immutable key, and linked to its request, attempt, worker incarnation, checkpoint id and manifest hash through receipts and `inference_inputs` lineage; rights of the sources follow the derived file (CM-DEC-RIGHTS-001). **Gaps (NOT IMPLEMENTED):** recording the inference engine and library versions and the sampler seed per artifact; embedding provenance in the media file; a signed provenance statement.

## 7. Cost estimation

Control plane (CODE): money is reserved at acceptance from a fixed table of **simulated** micro-dollar prices (`estimateMicros`: video 150,000 per second, extension 120,000, image 40,000, edit 60,000, text 2,000) and is not a provider quote; the company ceiling is enforced under a lock (exactly one of several racing submissions wins the last of the budget; tested). Real GPU cost model (ESTIMATE, to be replaced by CM-012 measurements):

`cost = seconds_of_clip × wall_seconds_per_generated_second × GPU_price_per_second + model_load_seconds × GPU_price_per_second + storage and egress`

Unknown inputs, all of which the benchmark must measure: wall seconds per generated second for each checkpoint at 480p and 720p, load time from the storage volume, peak VRAM with the published offload flags, failure and retry rate. **No GPU price is asserted here**; prices must come from the supplier's current published rates at the time of an authorized benchmark. Until measurements exist, the $25 ceiling and 7-day maximum remain unapproved parameters.

## 8. Cancellation and recovery

Covered by the table in section 4 and by tests for cancel before claim, cancel behind a waiting claim, company stop, ignored stop with escalation, worker restart, stale delivery, concurrent recovery, storage failure and database cuts. For a real runtime two additions are required (NOT IMPLEMENTED, CM-012): (a) a runtime-specific kill that terminates the whole process group including child GPU processes, with the termination evidence the registry expects; (b) the worker's report of GPU utilisation after cancel, so a cancelled job that keeps a GPU busy is detected.

## 9. What would need approval before any of this runs

A person records license decisions and pins revisions (dossier items 1 to 8); a GPU rental and spend ceiling are authorized (CM-012); weights are downloaded into an isolated bucket with their hashes recomputed against the publisher's; the nine checkpoints are advanced only through `advance_model` by a verified reviewer. None of that is authorized or done.
