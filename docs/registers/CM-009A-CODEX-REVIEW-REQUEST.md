# CM-009A — Request text for a Codex security review (PREPARED, NOT POSTED)

Nothing in this file has been sent. The repository is public, but the owner decides whether and where to request this review. When the draft pull request is open, the text below can be posted as a comment, or pasted into the review tool. Use the exact candidate SHA on the last line of `CM-009A-IMPLEMENTATION-REGISTER.md`.

---

Please do an adversarial security review of CINEMIND at commit `<EXACT CANDIDATE SHA>` (branch `claude/cm-oss-002`). Do not review the whole repository equally: spend most of your effort in this order, and say for each area whether you looked and what you could not check.

1. Worker network boundary: `apps/api/src/inference/egress-proxy.ts`, `egress-proxy-main.ts`, `deploy/worker-host/nftables.proxied.conf.tmpl`, `render-firewall.sh`. Try to find a way for the worker user to reach anything but the loopback proxy, or for the proxy to reach a non-public address or an unlisted name (server-name parsing, encrypted client hello, rebinding, IPv4-mapped IPv6, redirects, address lists).
2. Origin and identity at the API door: `origin-guard.ts`, `access-verify.ts`, `routes/worker-api.ts`. Try to reach a worker route without Cloudflare Access or without the origin secret, or to confuse which check ran first.
3. Worker authorization: `worker-auth.ts`, `worker-jobs.ts`, `gateway.ts`, migrations 0050 to 0054. Replay, attempt and lease fencing, identity reuse, quarantine bypass, a worker reporting on work it did not hold.
4. Emergency stop and money: `stopReport`, `reportTermination`, `escalateCancellations`, `supervised-run.ts`. Find a path where a request is treated as stopped, or its money released, without evidence.
5. Housekeeping: `housekeeping.ts`, migration 0054 (`housekeeping_tenants()` is SECURITY DEFINER). Cross-company reach, lease races, starvation.
6. Storage and backup: `authorizeUpload`, `registerArtifact`, `sweepUploads`, `r2-vault.ts` (`applyRetention`).

Known limits, do not report as new: hosted behaviour is untested; IPv6 enforcement is untested on the build machine; a signed upload address cannot be recalled before it expires; process termination is the worker's own report; shared-CDN domain fronting is not handled. Report anything that contradicts a claim in `docs/registers/CM-009A-IMPLEMENTATION-REGISTER.md`.

Output: findings ranked by severity, each with the file and line, a concrete failing scenario, and a suggested test. Do not modify code.
