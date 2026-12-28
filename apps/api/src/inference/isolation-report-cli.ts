import { readFileSync } from "node:fs";
import { isolationReport, readProcessFacts } from "./isolation-report";

// Run on the worker host (as the worker's own user). Reads only its own environment and /proc/self. With --attest it tells the control plane the result
// using the attest-scoped token read from the file CM_REPORTER_TOKEN_FILE; it never prints the token.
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
  const base = env.CM_CONTROL_URL, tokenFile = env.CM_REPORTER_TOKEN_FILE;
  if (!base || !tokenFile) { console.error("CM_CONTROL_URL and CM_REPORTER_TOKEN_FILE are required to attest"); process.exit(2); }
  const rd = (f?: string) => { if (!f) return undefined; try { return readFileSync(f, "utf8").trim() || undefined; } catch { return undefined; } };
  const token = rd(tokenFile); if (!token) { console.error("the reporter token file cannot be read"); process.exit(2); }
  const seq = Date.now() * 1000 + Math.floor(Math.random() * 1000);   // later than any earlier run; the server refuses reuse
  const h: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const id = rd(env.CM_ACCESS_CLIENT_ID_FILE), sec = rd(env.CM_ACCESS_CLIENT_SECRET_FILE), org = rd(env.CM_ORIGIN_SECRET_FILE);
  if (id && sec) { h["cf-access-client-id"] = id; h["cf-access-client-secret"] = sec; } if (org) h["x-cm-origin-auth"] = org;
  const r = await fetch(`${base.replace(/\/$/, "")}/internal/worker/v1/attest`, { method: "POST", headers: h, body: JSON.stringify({ seq, ok: report.ok }), signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!r || r.status !== 200) { console.error(`the control plane did not accept the report (${r ? r.status : "no answer"})`); process.exit(3); }
}
process.exit(report.ok ? 0 : 1);
