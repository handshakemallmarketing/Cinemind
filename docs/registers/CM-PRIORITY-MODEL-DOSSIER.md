# CM-PRIORITY-MODEL-DOSSIER: six priority candidates and the license-review decision package

Written 2026-12-28 (CM-007 Phase B). Evidence is **read-only**: Hugging Face repository metadata and text files, and public GitHub raw files. **No weights were downloaded, no model code was run, no GPU was used.** All nine registry checkpoints remain `discovered`. Nothing here is a human license approval; the decisions William must make are at the end.

Raw metadata (revisions, every file with size and publisher LFS SHA-256): `evidence/hf-metadata-2026-12-28.json`. Hugging Face file manifests are the publisher's own hashes; they were **not** re-computed from downloaded bytes.

Hunyuan (`tencent/HunyuanVideo-1.5`) and SkyReels (V2-DF-14B-720P, V3-R2V-14B) stay in the registry and are **deferred** from the first benchmark stack. They are not enabled.

## Evidence read, with hashes

| Document | Source | SHA-256 of the text as fetched |
|---|---|---|
| Wan2.2 code repository LICENSE.txt (Apache 2.0, unmodified text) | `raw.githubusercontent.com/Wan-Video/Wan2.2/main/LICENSE.txt`, branch `main` (not commit-pinned) | `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4` |
| Wan2.2 TI2V-5B model card | HF `raw/main/README.md` | `e357cb3ac077f8739755b0fb38fe8424c76534b19b4a84f6138856abb00abf69` |
| Wan2.2 I2V-A14B model card | same | `a33829d5da207fbe420ee5a34ae3ad2d3439b1951bac0f67820f36f5e86def6b` |
| Qwen-Image code repository LICENSE (Apache 2.0) | `raw.githubusercontent.com/QwenLM/Qwen-Image/main/LICENSE` | `b907c8234b565e5ecefff8232dbb6f1d603fbf9a47a3176db734dcae27175d08` |
| Qwen-Image-2512 model card | HF `raw/main/README.md` | `db371596007403d9588e0d78d9798ecafa59bf7772fbdc12952e581b1562920b` |
| Qwen-Image-Edit-2511 model card | same | `9724c194bef2a6d821090f0cd65774962e8f77e3acbfb2a7cbbdd58c92049902` |
| Qwen3.5-9B model card | same | `c5f5a8c2dddab69cfbf05279235aa5fddb137939a06539c4c7637aa900fef6d0` |
| DeepSeek-R1-Distill-Qwen-14B model card | same | `d26d26ddb518fee60c6c6bf7a708bd751b1619d93a4944f188143693d956c77f` |
| SkyReels V2-DF-14B-720P `LICENSE` (a model-card notice) | HF `raw/main/LICENSE` | `62fd7840fe6fa183a9dfce39a427233e8b90b849f96b724e949a09c1c30ca643` |
| SkyReels V3-R2V-14B `LICENSE` | same | `89479612798f44f483721f83eba366aec5ab4d10137811de79df37766a6fc26d` |
| Skywork Community License, 4-page PDF | `raw.githubusercontent.com/SkyworkAI/Skywork/main/Skywork Community License.pdf` | `3b81e9d526827a175f780508a3a61a7a615ef7272dfd01d6652c4519d0c09e9e` |

## The six priority candidates

Revisions are the repository heads on 2026-12-28; the head can move, so the revision must be re-pinned by a person before any download. "Weights bytes" adds the `.safetensors`/`.pth` files in that repository.

| # | Checkpoint | Publisher | Head revision | License evidence | Weights bytes |
|---|---|---|---|---|---|
| 1 | Wan2.2-TI2V-5B | Wan-AI | `921dbaf3f167…` | Card `license: apache-2.0`. **No LICENSE file in the weights repository.** Code repo LICENSE.txt is Apache 2.0. | 34.18 GB |
| 2 | Wan2.2-I2V-A14B | Wan-AI | `206a9ee1b7bf…` | Same as above. | 126.18 GB |
| 3 | Qwen3.5-9B | Qwen | `c20223623576…` | Card `license: apache-2.0` with `license_link` to the repository's own LICENSE file, which exists. Declared base model `Qwen/Qwen3.5-9B-Base`, whose own terms were not read. | 19.31 GB |
| 4 | Qwen-Image-2512 | Qwen | `25468b98e327…` | Card `apache-2.0`. **No LICENSE file in the weights repository.** Code repo LICENSE is Apache 2.0. | 57.70 GB (transformer + 4-shard text encoder + VAE) |
| 5 | Qwen-Image-Edit-2511 | Qwen | `6f3ccc0b56e4…` | Card `apache-2.0`, card text "Qwen-Image is licensed under Apache 2.0". **No LICENSE file in the weights repository.** | 57.70 GB |
| 6 | DeepSeek-R1-Distill-Qwen-14B | deepseek-ai | `1df8507178af…` | `license: mit`, MIT LICENSE file present. Card §7 says the model derives from Qwen-2.5 (Apache 2.0 upstream; that upstream text was not read). | 29.54 GB |

**Restrictions and notices recorded from what was read**

- Wan 2.2 card: the Apache 2.0 license applies, "We claim no rights over your generated contents", and the user is "fully accountable" for use that must not share unlawful or harmful content, disseminate personal information intended for harm, spread misinformation or target vulnerable populations. The card points to LICENSE.txt "for a complete list of restrictions". The Apache 2.0 text in the code repository contains no such list of use restrictions; whether the card's sentence adds binding terms for the weights is for the license reviewer.
- Apache 2.0 obligations that apply on redistribution: keep the license text and NOTICE, state changes. CINEMIND does not redistribute weights (it runs them), so these are notice items for any model-card or about page.
- Nothing read gives a geographic restriction for the six priority candidates. That is absence of evidence in the documents read, not a confirmation that none exists.
- DeepSeek-R1-Distill-Qwen-14B: MIT permits commercial use and distillation; the upstream Qwen license and the training-data position were not examined.

**Missing weights LICENSE file: not treated as prohibition or as permission.** For Wan and both Qwen-Image repositories the only license statement in the weights repository is the card's `apache-2.0` tag and prose. Qwen3.5-9B and the DeepSeek distill ship a LICENSE file. A person must decide whether the card metadata plus the publisher's code-repository Apache 2.0 file is sufficient for commercial use (decision 1 below).

### Technical profile

| Checkpoint | Published hardware statement (quoted from the card) | Precision as shipped / documented | Role proposed | Dependencies and ComfyUI |
|---|---|---|---|---|
| Wan2.2-TI2V-5B | "can run on a GPU with at least 24GB VRAM (e.g., RTX 4090)" with `--offload_model True --convert_model_dtype --t5_cpu`; at 80 GB the offload flags can be removed. 720p = 1280×704, 24 fps. | DiT 3 safetensors shards; T5-XXL encoder shipped as bf16 `.pth`; VAE `.pth`. | Preview video (text or image to video) | Card lists "ComfyUI integration" as done and links the ComfyUI Wan2.2 tutorial. Reference code is the Wan repository's `generate.py` (PyTorch). Exact ComfyUI node and custom-node versions were **not** established. |
| Wan2.2-I2V-A14B | "This command can run on a GPU with at least 80GB VRAM" (single GPU, offload flags). Multi-GPU example uses 8 GPUs with FSDP. 480p and 720p. | Two 14B experts (`high_noise_model`, `low_noise_model`) in 6 shards each, plus bf16 T5. | Image-to-video, hero shots | Same as above. |
| Qwen-Image-2512 | **None found in the card.** | Diffusers pipeline; transformer 5 shards, text encoder 4 shards. Card example: 50 steps, true CFG 4.0. | Stills: character and location references | `diffusers` (card says install from git head, i.e. an unpinned dependency). ComfyUI support **not established** from sources read. |
| Qwen-Image-Edit-2511 | **None found in the card.** | Diffusers `QwenImageEditPlusPipeline`; card example 40 steps, true CFG 4.0. | Editing approved references | `diffusers` from git head. ComfyUI **not established**. |
| Qwen3.5-9B | **None found in the card** (checked). Context 262,144 tokens native. Card says compatible with Transformers, vLLM, SGLang, KTransformers. | Architecture `Qwen3_5ForConditionalGeneration` (includes a vision part); 4 weight shards. | Script and shot-spec drafting | Serving stack, not ComfyUI. Version pins not established. |
| DeepSeek-R1-Distill-Qwen-14B | **None found for the 14B**; the card's example serves the 32B with tensor-parallel 2. Config: `bfloat16`, 48 layers, 131,072 max positions. | bf16, 4 shards. | Reasoning and continuity review | vLLM/Transformers. Card recommends specific sampling settings; benchmark must follow them. |

### Estimated requirements (NOT MEASURED)

Planning figures to size the benchmark. They are derived from shipped file sizes and the published statements above; the benchmark exists to replace them with measurements.

| Checkpoint | Storage needed to hold the repository | Plausible GPU class to try first | Why |
|---|---|---|---|
| Wan2.2-TI2V-5B | about 35 GB | 24 GB (published) and 48 GB | Published figure plus headroom for 1280×704 clips |
| Wan2.2-I2V-A14B | about 127 GB | 80 GB (published); 48 GB only with quantization, untested | Two 14B experts; published single-GPU minimum is 80 GB |
| Qwen-Image-2512 | about 58 GB | 48 GB and 80 GB; 24 GB only if offloading or quantized | About 58 GB of bf16-class weights in total, no published figure |
| Qwen-Image-Edit-2511 | about 58 GB | as above | same |
| Qwen3.5-9B | about 20 GB | 24 GB (tight at long context), 48 GB comfortable | 19.3 GB of weights before key-value cache |
| DeepSeek-R1-Distill-Qwen-14B | about 30 GB | 48 GB; 24 GB only with quantization | 29.5 GB of bf16 weights |

System RAM and quantization options (fp8, GGUF, bitsandbytes) were not documented in the cards read; the benchmark specification lists them as things to measure, and no quantized third-party repack is approved (a repack is a different checkpoint with its own license and provenance).

## SkyReels: what the license documents say (not enabled)

Both Hugging Face `LICENSE` files are the same notice (they differ only by a trailing newline). They are not a license: they declare that Skywork models must not be used for activities that threaten national or societal security or are unlawful, ask users not to deploy to internet services "without appropriate security reviews and records", disclaim responsibility, and point to the Skywork Community License PDF, which was read in full (4 pages).

Skywork Community License, key terms:

- Grant: non-exclusive, worldwide, non-transferable, non-sublicensable, **revocable**, royalty-free copyright license; commercial use allowed. The licensor claims no rights over outputs or derivatives.
- Restrictions: no military or unlawful purposes; use must not violate any national law or third-party rights; must give third parties the source and a copy of the agreement; derivatives must state their modifications; no use of the licensor's marks; open-source derivatives and leaderboard submissions must be labelled "Skywork Inside".
- "Model Derivatives" includes training other models on the model's outputs, "synthetic data" included. Distribution includes "providing the Model as a hosted service such as APIs or web interface".
- The licensee indemnifies the licensor for losses; the licensor may take legal action and "report to relevant authorities"; **governing law is the law of mainland China**; the licensor holds "the final right to interpret" the terms.
- It treats the model as containing personal information and requires compliance with China's Personal Information Protection Law, including data-export rules.
- **Ambiguity:** the agreement defines "Skywork Model" as "the Skywork-13B model". Whether it governs SkyReels V2/V3 is not stated in anything read. That needs counsel or written confirmation from the licensor.

Effect: SkyReels stays deferred. Hosted use, the derivative-training clause, revocability, PRC governing law and the scope ambiguity each need a human decision.

## Hunyuan: state unchanged

PR #7's corrected evidence stands: license identical at the pinned revision and at head (`c38236952096107a…`); EU, UK and South Korea territory exclusion, output-use restrictions, no training of other models on outputs, and the monthly-active-user clause. Not the default engine; restricted candidate.

## License-review decision package for William

Nothing below is approved. Each line is a decision only a person can take; a recorded approval needs a name, a date and the revision it applies to.

1. **Are card-only Apache 2.0 statements enough** for Wan2.2 (both repos) and Qwen-Image-2512 / Edit-2511, given the weights repositories contain no LICENSE file? Options: (a) accept the card plus the publisher's code-repository license for commercial use, recorded as a documented risk; (b) ask each publisher in writing to confirm the weights license; (c) hold those four back. *Engineering view, not an approval:* (a) with a written note is the usual practice; (b) is cheap and gives a document.
2. **Wan2.2 card's "must not involve sharing…" sentence:** does it bind CINEMIND's users beyond Apache 2.0? Needs reading by whoever owns terms-of-service. CINEMIND already blocks unlawful content in its own rules; confirm that is enough.
3. **Qwen3.5-9B base-model terms and DeepSeek's upstream Qwen-2.5 terms:** read and confirm no extra restriction. Neither upstream text was read here.
4. **Unpinned dependencies:** Qwen-Image cards tell users to install `diffusers` from git head. Approve a pinned release or commit before any benchmark; the benchmark must record what was used.
5. **First video engine:** accept Wan2.2-TI2V-5B (24 GB published) as the first benchmark target and I2V-A14B (80 GB published) as the second, with Hunyuan and SkyReels deferred. *Engineering view:* yes, because they have the fewest open license questions and the lowest published hardware floor.
6. **SkyReels:** keep deferred until counsel answers the scope and hosted-use questions above.
7. **Territory and use limits** for each approved checkpoint to be entered in the registry by a person (none were found for the six, which is absence of evidence).
8. **Notices:** approve where Apache/MIT attribution will live (product about page and export credits).

Until items 1, 3 and 4 are decided, no priority checkpoint can move from `discovered` to a qualified state, and none is eligible for supervised GPU benchmarking.
