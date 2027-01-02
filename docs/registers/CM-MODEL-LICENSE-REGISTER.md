# CM-MODEL-LICENSE-REGISTER

Status: **leads only. No license is verified.** Written 2026-12-27 for CM-OSS-002 phase B.

A lead is something a search summary said. It is not a finding. A model's commercial-use finding in the database stays `unverified` until a person reads the license text at the exact artifact revision and records the name, version and finding. The database refuses to move a model past license review without them (migration 0036).

| Checkpoint | What the fixture claimed | What a search summary said on 2026-12-27 | Database finding |
|---|---|---|---|
| Wan-AI/Wan2.2-TI2V-5B, Wan-AI/Wan2.2-I2V-A14B | Apache-2.0 | Mirrors and derivative pages say Apache-2.0. The official repository page's own license field was not retrieved. | unverified |
| tencent/HunyuanVideo-1.5 | Tencent community terms | Secondary sources say the Tencent Hunyuan Community License excludes the European Union, the United Kingdom and South Korea, and needs separate permission above 100 million monthly active users. The exact wording for 1.5 was not retrieved; the earlier HunyuanVideo license text does contain the territory exclusion. | unverified, held |
| Skywork/SkyReels-V2-DF-14B-720P, Skywork/SkyReels-V3-R2V-14B | Skywork community terms | The V2 license file points to the Skywork Community License and describes commercial use as allowed under its terms; it is not an OSI-approved license. No official license file was found for V3. | unverified, held |
| Qwen/Qwen3.5-9B, Qwen/Qwen-Image-2512, Qwen/Qwen-Image-Edit-2511 | Apache-2.0 | Not searched this increment. | unverified |
| deepseek-ai/DeepSeek-R1-Distill-Qwen-14B | MIT with Apache-2.0 upstream | Not searched this increment. | unverified |

Sources to read directly: https://huggingface.co/tencent/HunyuanVideo-1.5 ; https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B ; https://huggingface.co/Skywork/SkyReels-V2-T2V-14B-720P-Diffusers/blob/main/LICENSE ; the SkyworkAI/SkyReels-V3 repository license file.

A territory exclusion matters for CINEMIND: if the platform or a customer is in an excluded territory, the model is not usable there whatever its technical quality. That is a reason to record territory limits per model, and not only a yes or no.
