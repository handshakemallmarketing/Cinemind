# CM-MODEL-QUALIFICATION-PACKAGE

Status (current, 2026-12-28, CM-007): **No checkpoint is qualified, none is enabled, and nothing was downloaded.** All nine real checkpoints stay `discovered`. Read-only Hugging Face access was authorized and used; revisions, license texts read, publisher file manifests and published hardware statements are in `CM-PRIORITY-MODEL-DOSSIER.md` and `evidence/hf-metadata-2026-12-28.json`. Still open: human license decisions, measured hardware, ComfyUI/dependency pins.

The sections below keep the dated CM-005-R1 record. Where they say Hugging Face was unreachable or that revisions and manifests were not obtained, that was true on the date written and is **superseded** by the dossier.

## Historical (CM-005-R1, superseded): what could and could not be done from that environment

| Needed | Result |
|---|---|
| License text of the **code repository** | Read from `raw.githubusercontent.com` (reachable). Recorded below with the SHA-256 of the text as fetched, branch `main`, **not pinned to a commit** (the GitHub API is refused for these repositories in this session). |
| License text of the **model weights at an exact Hugging Face revision** | **Not obtained.** `huggingface.co` returns HTTP 403 from this environment's network allow-list. |
| Exact official revision (commit SHA) of each checkpoint, file manifest and sizes, per-file hashes | **Not obtained**, same reason. |
| Hardware requirements measured on a real GPU | **Not obtained**, and not permitted: no GPU rental or model execution. |
| ComfyUI node and dependency list per workflow | **Not obtained.** |

A code-repository license is not the weights license. A repository can carry Apache-2.0 while the weights ship under another file. Nothing below may be recorded in the registry as a verified commercial-use finding until a person reads the weights license at the exact revision.

## License texts actually read (code repositories)

| Repository | File | SHA-256 of text fetched | What it says (my reading, not legal advice) |
|---|---|---|---|
| Wan-Video/Wan2.2 | `LICENSE.txt` | `c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4` | Apache License 2.0. |
| QwenLM/Qwen-Image | `LICENSE` | `b907c8234b565e5ecefff8232dbb6f1d603fbf9a47a3176db734dcae27175d08` | Apache License 2.0. |
| deepseek-ai/DeepSeek-R1 | `LICENSE` | `1c8f573e830ca9b3ebfeb7ace1823146e22b66f99ee223840e7637c9e745e1c7` | MIT. The distilled Qwen-14B weights inherit the upstream Qwen terms as well; not read here. |
| Tencent-Hunyuan/HunyuanVideo-1.5 | `LICENSE` | `c38236952096107a4adbc164f44cd1768745b0a20090ea858e0954c96a6b8391` | Tencent Hunyuan Community License. **Does not apply in the European Union, United Kingdom or South Korea**; use of the works *or any output* outside the Territory is unlicensed (section 5(c)); outputs may not be used to improve unrelated AI models (section 5(b), except Tencent Hunyuan and its Model Derivatives); a licence must be requested above 100 million monthly active users; no trademark licence. |
| SkyworkAI/SkyReels-V2 | `LICENSE.txt` | `a934fa971cc25520e17e30d529b71fc3c5c9a66fc6a744487017005f05356b9f` | A model-card file that states use is under the Skywork Community License (a PDF in another repository, **not read**) and says commercial use is supported under its terms. The terms themselves are unread. |
| Qwen/Qwen3.5-9B, Qwen/Qwen-Image-Edit-2511 | — | — | Not read. |

## Official HunyuanVideo-1.5 weights-repository license review — 2026-12-28

External read-only inspection of Tencent's official Hugging Face repository located an immutable license document:
- Repository: `tencent/HunyuanVideo-1.5`
- Evidence revision: `6c23f069af0211f41a32decd56f2275d4fc92334`
- [License at that revision](https://huggingface.co/tencent/HunyuanVideo-1.5/blob/6c23f069af0211f41a32decd56f2275d4fc92334/LICENSE)
- [Publisher code-repository license](https://github.com/Tencent-Hunyuan/HunyuanVideo-1.5/blob/main/LICENSE)
- Tencent Hunyuan Community License, release 2025-11-21. This is a geographically restricted open-weight candidate, not an unrestricted commercial license.

| Provision | Operational interpretation |
|---|---|
| 1(l), 2, 5(c) | Excludes EU member states, UK and South Korea. Restrictions cover generated output too, not solely model hosting. |
| 5(a), Exhibit A | Apply the use restrictions and applicable laws, including trade compliance, to downstream usage. |
| 5(b) | Do not use Hunyuan-generated material to improve unrelated models; the provision excepts Hunyuan and its derivatives. |
| 3(a), (b), (d), (e) | Applicable distribution conditions include conveying the license, change notices, distribution notice and accurate service-provider/non-endorsement disclosures. |
| 4 | Separate Tencent authorization is required if the threshold of over 100 million monthly active users is met under the release-date measurement rule. |
| 6(d) | Tencent does not assert ownership of generated output; users remain responsible for it and later use. |

Evidence scope: the license page was read through an external read-only connector, not downloaded in the engineering runtime. No raw-byte hash or complete checkpoint manifest was independently calculated here. The evidence revision is not necessarily the eventual selected checkpoint. Keep all real model revisions unqualified and commercial use unverified until a human reviewer binds the exact candidate revision, license hash, component terms, territorial rules and file manifest. For a global release or uncertain destination, deny this candidate; restricted-region usage or distribution must not be enabled merely because inference occurs in an allowed country. Keep the internal synthetic test territory KP distinct from the publisher-specific Hunyuan exclusions and from trade-compliance checks.

## Consequences for the pilot

- Elmina 1482 is in Ghana. The Hunyuan territory does not exclude Ghana. It does exclude the EU, UK and South Korea, and it restricts where **outputs** may be used. A film made with it could not be shown in those places. If any customer, partner or viewer is there, Hunyuan is not eligible for that work. The registry already supports a territory limit per model; the limit must be entered by a person after reading the weights license.
- The Hunyuan rule on improvement of unrelated AI models means its outputs must not enter CINEMIND cross-model training or distillation datasets. Preserve provenance through editing and export.
- Eligibility of exactly one checkpoint per critical role cannot be shown yet. The leading candidates by license alone are Wan 2.2 (Apache-2.0 on the code; weights unverified) and Qwen-Image (same).

## Historical (CM-005-R1): to finish this package. Steps 1–2 were since done, see the dossier; step 3 is `docs/benchmarks/CM-BENCHMARK-SPECIFICATION.md`

1. Obtain approval for scoped read-only access to official Hugging Face model-repository metadata, license files and file manifests. No weights, remote code execution or inference. The external license-page evidence above does not establish that the engineering runtime has network access.
2. Then, for each checkpoint, record the exact commit SHA, the license file at that SHA with its hash, the file list with sizes, and the declared hardware figure, as `registry` rows. Leave `commercial_use` as `unverified` until a person signs the finding.
3. Qualification for GPU benchmarking additionally needs the benchmark protocol approved. That is outside this package.


## Hugging Face metadata read 2026-12-28 (CM-006, read-only; no weights downloaded)

Access: `huggingface.co` allowed by the owner for license, revision, configuration and manifest reading only. Only the repository metadata API and files named LICENSE or NOTICE (under 300 KB) were fetched. Full manifests with per-file sizes and LFS SHA-256 hashes are in `evidence/hf-metadata-2026-12-28.json`. The revision is the repository head at read time, not a revision anyone has approved.

| Checkpoint | Head revision read | License per card | License files at that revision (SHA-256 prefix) | Manifest |
|---|---|---|---|---|
| Wan-AI/Wan2.2-TI2V-5B | `921dbaf3f1674a56f47e83fb80a34bac8a8f203e` | apache-2.0 | none in repo (card metadata only) | 23 files, 34.2 GB |
| Wan-AI/Wan2.2-I2V-A14B | `206a9ee1b7bfaaf8f7e4d81335650533490646a3` | apache-2.0 | none in repo (card metadata only) | 33 files, 126.2 GB |
| tencent/HunyuanVideo-1.5 | `9b49404b3f5df2a8f0b31df27a0c7ab872e7b038` | other / tencent-hunyuan-community | `LICENSE` `c38236952096107a…`; `NOTICE` `534cc588b1883900…` | 46 files, 371.8 GB |
| Skywork/SkyReels-V2-DF-14B-720P | `21bae7ad4dd1335500988ce7ad56d6c532fc8a44` | other / skywork-license | `LICENSE` `62fd7840fe6fa183…` | 19 files, 69.0 GB |
| Skywork/SkyReels-V3-R2V-14B | `8df04fa97e062099633b366d19a6b0b2dabd5a69` | other / skywork-license | `LICENSE` `89479612798f44f4…` | 21 files, 51.8 GB |
| Qwen/Qwen3.5-9B | `c202236235762e1c871ad0ccb60c8ee5ba337b9a` | apache-2.0 | `LICENSE` `bbedc3fda3305820…` | 16 files, 19.3 GB |
| Qwen/Qwen-Image-2512 | `25468b98e3276ca6700de15c6628e51b7de54a26` | apache-2.0 | none in repo (card metadata only) | 30 files, 57.7 GB |
| Qwen/Qwen-Image-Edit-2511 | `6f3ccc0b56e431dc6a0c2b2039706d7d26f22cb9` | apache-2.0 | none in repo (card metadata only) | 35 files, 57.7 GB |
| deepseek-ai/DeepSeek-R1-Distill-Qwen-14B | `1df8507178afcc1bef68cd8c393f61a886323761` | mit | `LICENSE` `1c8f573e830ca9b3…` | 13 files, 29.5 GB |

Findings:
- **Hunyuan:** the license text at head `9b49404…` is byte-identical to the text at the reviewer's pinned revision `6c23f06…` (SHA-256 `c38236952096107a…`). Territory, output-use and training restrictions above stand. Recommendation accepted: Hunyuan stays a restricted candidate, not a default.
- **Wan 2.2 (both):** the card says `apache-2.0` but the repositories contain **no LICENSE file**. The grant rests on card metadata, which is weaker than a license file. Needs a person's decision.
- **SkyReels V2 and V3:** the card says `other / skywork-license`; the LICENSE file is a model-card page that points to the Skywork Community License PDF, whose terms remain **unread**. The two files differ, so each must be read.
- **Qwen3.5-9B, DeepSeek R1 distill:** license files present (Apache-2.0 and MIT texts). The R1 distill is derived from Qwen2.5; the upstream Qwen license obligations are not read.
- **Qwen-Image-2512 and Edit-2511:** `apache-2.0` on the card, no license file in the repository.
- Component licenses (VAE, text encoder, tokenizer inside each repository) and hardware requirements beyond what each model card states have **not** been assessed. No checkpoint advances from `discovered`.
