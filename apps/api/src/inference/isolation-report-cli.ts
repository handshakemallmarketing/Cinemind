import { readFileSync } from "node:fs";
import { isolationReport, readProcessFacts } from "./isolation-report";

// Run on the worker host (as the worker's own user). Reads only its own environment and /proc/self. With --attest it tells the control plane the result
// using the attest-scoped token in CM_REPORTER_TOKEN; it never prints the token.
//   CM_REQUIRE_REACH="203.0.113.10:443,198.51.100.7:443"   CM_FORBID_EXTRA="203.0.113.10:8443,203.0.113.10:22"
//   CM_FIREWALL_EXPECTED_SHA256, CM_FIREWALL_HASH_FILE (default /run/cinemind/ruleset.sha256)
const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((s) => { const i = s.lastIndexOf(":"); return { host: s.slice(0, i).replace(/^\[|\]$/g, ""), port: Number(s.slice(i + 1)) }; });
const env = process.env;
const report = await isolationReport({
  facts: readProcessFacts(readFileSync("/proc/self/status", "utf8"), env.CM_FIREWALL_HASH_FILE ?? "/run/cinemind/ruleset.sha256"),
  expectedRulesetSha256: env.CM_FIREWALL_EXPECTED_SHA256 ?? null, mustReach: list(env.CM_REQUIRE_REACH), mustNotReach: list(env.CM_FORBID_EXTRA), timeoutMs: Number(env.CM_PROBE_TIMEOUT_MS ?? 3000),
});
console.log(JSON.stringify(report));
if (process.argv.includes("--attest")) {
  const base = env.CM_CONTROL_URL, token = env.CM_REPORTER_TOKEN;
  if (!base || !token) { console.error("CM_CONTROL_URL and CM_REPORTER_TOKEN are required to attest"); process.exit(2); }
  const seq = Math.floor(Date.now() / 1000) * 1000 + Math.floor(Math.random() * 1000);   // monotone enough across runs; the server refuses reuse
  const r = await fetch(`${base.replace(/\/$/, "")}/internal/worker/v1/attest`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(env.CM_ACCESS_CLIENT_ID ? { "cf-access-client-id": env.CM_ACCESS_CLIENT_ID, "cf-access-client-secret": env.CM_ACCESS_CLIENT_SECRET ?? "" } : {}) }, body: JSON.stringify({ seq, ok: report.ok }) });
  if (r.status !== 200) { console.error(`the control plane did not accept the report (${r.status})`); process.exit(3); }
}
process.exit(report.ok ? 0 : 1);
