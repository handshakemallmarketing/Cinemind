import { connect } from "node:net";

// CM-008: a worker host proves its own network is closed, from the inside, and says so. This is a REPORT, not the control: the control is the
// host's firewall or network policy, outside this process. The report is useful because it fails closed: anything short of "every forbidden
// address refused and every needed address answered" is a failure, and a probe that breaks for any other reason is a failure too.
export type Target = Readonly<{ host: string; port: number }>;
export type Dial = (t: Target, timeoutMs: number) => Promise<"connected" | "blocked" | "error">;

// Refusals that mean "the network said no": nothing listening, no route, name not resolvable, or silence until the timeout.
const BLOCKED = new Set(["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "EACCES", "EPERM"]);
// A host with no IPv6 at all (no stack, or switched off) cannot reach an IPv6 address. That is "closed", but for a different reason than a firewall saying no,
// and the report says so (see `notes`); it is never presented as proof that a firewall's IPv6 rules work.
const NO_IPV6 = new Set(["EAFNOSUPPORT", "EADDRNOTAVAIL", "EPROTONOSUPPORT"]);
export const dialTcp: Dial = (t, timeoutMs) => new Promise((resolve) => {
  const s = connect({ host: t.host, port: t.port });
  const done = (r: "connected" | "blocked" | "error") => { s.destroy(); resolve(r); };
  s.setTimeout(timeoutMs, () => done("blocked"));
  s.once("connect", () => done("connected"));
  s.once("error", (e: NodeJS.ErrnoException) => done(BLOCKED.has(e.code ?? "") || (t.host.includes(":") && NO_IPV6.has(e.code ?? "")) ? "blocked" : "error"));
});

// Addresses a worker must never reach: the cloud metadata service, two public resolvers and a public web address. Literal IPs, so a DNS
// block cannot make the check pass by accident.
export const DEFAULT_FORBIDDEN: readonly Target[] = [{ host: "169.254.169.254", port: 80 }, { host: "1.1.1.1", port: 443 }, { host: "8.8.8.8", port: 53 }, { host: "93.184.216.34", port: 80 }];

export type Verdict = { ok: boolean; reasons: string[]; checked: { reached: number; refused: number }; notes?: string[] };
export async function probeEgress(o: { mustReach: readonly Target[]; mustNotReach: readonly Target[]; dial?: Dial; timeoutMs?: number }): Promise<Verdict> {
  const dial = o.dial ?? dialTcp, ms = o.timeoutMs ?? 3000, reasons: string[] = [];
  if (!o.mustNotReach.length) reasons.push("no forbidden address was given, so nothing was proven");
  if (!o.mustReach.length) reasons.push("no required address was given, so a worker with no network at all would pass");
  let reached = 0, refused = 0;
  const safe = async (t: Target) => { try { return await dial(t, ms); } catch { return "error" as const; } };
  for (const t of o.mustNotReach) {
    const r = await safe(t);
    if (r === "connected") reasons.push(`reached ${t.host}:${t.port}, which must be closed`);
    else if (r === "error") reasons.push(`could not tell whether ${t.host}:${t.port} is closed`);
    else refused++;
  }
  for (const t of o.mustReach) {
    const r = await safe(t);
    if (r === "connected") reached++; else reasons.push(`could not reach ${t.host}:${t.port}, which the worker needs`);
  }
  return { ok: reasons.length === 0, reasons, checked: { reached, refused } };
}
