import { existsSync, readFileSync } from "node:fs";
import { probeEgress, DEFAULT_FORBIDDEN, type Target, type Dial } from "./egress-probe";

// CM-009 (CM-R40): what the worker host says about its own isolation, from the inside. It is EVIDENCE, not the control: the control is the host firewall
// and the service's own restrictions (deploy/worker-host). A host that is broken or lying can say "ok"; that is why the control plane also expects an
// independent outside check (deploy/worker-host/verify-external.sh) before trusting any of this. The report fails closed: anything unreadable is a failure.
export type Facts = { uid: number | null; effectiveCaps: string | null; noNewPrivs: boolean | null; rulesetSha256: string | null };
export type IsolationReport = { ok: boolean; reasons: string[]; notes: string[]; facts: Facts; egress: { reached: number; refused: number } };

export function readProcessFacts(statusText: string, rulesetFile?: string): Facts {
  const pick = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, "m").exec(statusText)?.[1]?.trim() ?? null;
  const uid = pick("Uid"); const caps = pick("CapEff"); const nnp = pick("NoNewPrivs");
  let sha: string | null = null;
  if (rulesetFile) { try { sha = readFileSync(rulesetFile, "utf8").trim() || null; } catch { sha = null; } }
  return { uid: uid ? Number(uid.split(/\s+/)[0]) : null, effectiveCaps: caps, noNewPrivs: nnp === null ? null : nnp === "1", rulesetSha256: sha };
}

export async function isolationReport(o: {
  facts: Facts; expectedRulesetSha256: string | null; mustReach: readonly Target[]; mustNotReach?: readonly Target[]; dial?: Dial; timeoutMs?: number; ipv6Present?: boolean;
}): Promise<IsolationReport> {
  const reasons: string[] = [];
  const f = o.facts;
  if (f.uid === null) reasons.push("could not tell which user the worker runs as");
  else if (f.uid === 0) reasons.push("the worker runs as root");
  if (f.effectiveCaps === null) reasons.push("could not read the worker's capabilities");
  else if (!/^0+$/.test(f.effectiveCaps)) reasons.push(`the worker holds Linux capabilities (${f.effectiveCaps})`);
  if (f.noNewPrivs !== true) reasons.push("the worker could still gain privileges (no_new_privs is not set)");
  if (!o.expectedRulesetSha256) reasons.push("no approved firewall ruleset hash was given, so the firewall was not checked");
  else if (!f.rulesetSha256) reasons.push("the firewall ruleset hash is missing: the root check did not run");
  else if (f.rulesetSha256 !== o.expectedRulesetSha256) reasons.push("the loaded firewall does not match the approved ruleset");
  const forbidden: Target[] = [...DEFAULT_FORBIDDEN, { host: "2606:4700:4700::1111", port: 443 }, ...(o.mustNotReach ?? [])];   // includes an IPv6 public address
  const v = await probeEgress({ mustReach: o.mustReach, mustNotReach: forbidden, dial: o.dial, timeoutMs: o.timeoutMs });
  reasons.push(...v.reasons);
  const notes: string[] = [];
  if (!(o.ipv6Present ?? existsSync("/proc/net/if_inet6"))) notes.push("This host has no IPv6 at all, so the IPv6 'closed' result shows that IPv6 is absent, not that a firewall rule works.");
  return { ok: reasons.length === 0, reasons, notes, facts: f, egress: v.checked };
}
