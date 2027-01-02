import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolationReport, readProcessFacts, type Facts } from "../src/inference/isolation-report";

// CM-009 (CM-R40): the REAL Linux packet filter, loaded with the PRODUCTION ruleset (rendered with 127.0.0.x test addresses), inside a private network
// namespace. This proves the rules do what they say in a kernel. It does NOT prove anything about a cloud host, a provider network, an external route,
// DNS from a real resolver or a rebooted machine; those stay NOT TESTED until the hosted run. If this machine cannot make a namespace or has no nft,
// every test here is SKIPPED (not passed) and says why.
const root = new URL("../../..", import.meta.url).pathname;
const can = (() => { const u = spawnSync("unshare", ["-n", "true"]); const n = spawnSync("nft", ["--version"]); const s = spawnSync("setpriv", ["--version"]); const e = spawnSync("nsenter", ["--version"]); return u.status === 0 && n.status === 0 && s.status === 0 && e.status === 0 && process.getuid?.() === 0; })();
const d = can ? describe : describe.skip;
let holder: ChildProcessWithoutNullStreams, pid = 0, rules = "", rulesText = "", out = "";
const waitFor = (re: RegExp) => new Promise<string>((res, rej) => { const t = setTimeout(() => rej(new Error("holder timeout: " + out)), 15000); const on = () => { const m = re.exec(out); if (m) { clearTimeout(t); res(m[0]); } }; holder.stdout.on("data", (b) => { out += b.toString(); on(); }); on(); });
// Try one TCP connection from inside the namespace as root or as the unprivileged worker user.
const PROBE = `import socket,sys\ntry:\n  s=socket.socket(socket.AF_INET6 if ':' in sys.argv[1] else socket.AF_INET)\nexcept Exception: print('no-ipv6'); sys.exit(0)\ns.settimeout(1.5)\ntry:\n  s.connect((sys.argv[1],int(sys.argv[2]))); print('connected')\nexcept Exception as e: print('blocked')`;
const dial = (host: string, port: number, as: "root" | "worker" = "worker") => {
  const drop = as === "worker" ? ["setpriv", "--reuid=1500", "--regid=1500", "--clear-groups", "--no-new-privs", "--bounding-set=-all"] : [];
  return spawnSync("nsenter", [`--net=/proc/${pid}/ns/net`, "--", ...drop, "python3", "-c", PROBE, host, String(port)], { encoding: "utf8" }).stdout.trim();
};
const ask = async (cmd: string) => { const p = waitFor(new RegExp(cmd === "hash" ? "[0-9a-f]{64}\\s*$" : "FLUSHED")); out = ""; holder.stdin.write(cmd + "\n"); return (await p).trim(); };

beforeAll(async () => {
  if (!can) return;
  const dir = mkdtempSync(join(tmpdir(), "cm-fw-"));
  const r = spawnSync("bash", [join(root, "deploy/worker-host/render-firewall.sh")], { encoding: "utf8", env: { ...process.env, CONTROL_V4: "127.0.0.2", STORAGE_V4: "127.0.0.4", RESOLVER_V4: "127.0.0.5", ALLOW_PRIVATE: "1" } });
  expect(r.status).toBe(0); rules = join(dir, "rules.nft"); rulesText = r.stdout; writeFileSync(rules, r.stdout);
  holder = spawn("unshare", ["-n", "python3", join(root, "deploy/worker-host/selftest-holder.py"), rules]);
  holder.stderr.on("data", (b) => { out += b.toString(); });
  const ready = await waitFor(/READY \d+/); pid = Number(ready.split(" ")[1]);
}, 30000);
afterAll(() => { if (can && holder) { holder.stdin.write("quit\n"); holder.kill(); } });

d("production firewall rules in a real kernel (test namespace)", () => {
  it("allows exactly what the worker needs: the control plane and the object store on 443, the resolver on 53", () => {
    expect(dial("127.0.0.2", 443)).toBe("connected");
    expect(dial("127.0.0.4", 443)).toBe("connected");
    expect(dial("127.0.0.5", 53)).toBe("connected");
    expect(dial("127.0.0.1", 9999)).toBe("connected");                       // the real loopback address
  });
  it("blocks an unauthorized destination, an alternate port on an allowed address, a second resolver-like port and a proxy", () => {
    expect(dial("127.0.0.3", 443)).toBe("blocked");                          // an address that is not on the list, same port
    expect(dial("127.0.0.2", 8443)).toBe("blocked");                         // allowed address, other port
    expect(dial("127.0.0.2", 22)).toBe("blocked");                           // allowed address, SSH
    expect(dial("127.0.0.4", 53)).toBe("blocked");                           // the object store may not be used as a resolver
    expect(dial("127.0.0.6", 3128)).toBe("blocked");                         // a proxy
    expect(dial("127.0.0.5", 443)).toBe("blocked");                          // the resolver may not be used for HTTPS
  });
  it("blocks direct-IP connections to the public internet, the metadata address and IPv6 (a route is not needed for the filter to refuse first)", () => {
    for (const [h, p] of [["169.254.169.254", 80], ["1.1.1.1", 443], ["8.8.8.8", 53], ["10.0.0.5", 443]] as const) expect(dial(h, p), `${h}:${p}`).toBe("blocked");
    // IPv6: where this kernel has it, the filter must refuse; where it has none the answer is "no-ipv6" and the rule is only checked as text (recorded, not claimed).
    for (const [h, p] of [["2606:4700:4700::1111", 443], ["::1", 9999]] as const) expect(["blocked", "no-ipv6"]).toContain(dial(h, p));
    expect(rulesText).toMatch(/ip6 daddr \{ fe80::\/10, fd00:ec2::254 \} counter drop/); expect(rulesText).toMatch(/ip6 saddr ::1 accept/);
  });
  it("the unprivileged worker user cannot change the firewall, and the ruleset is unchanged afterwards", async () => {
    const before = await ask("hash");
    const drop = ["setpriv", "--reuid=1500", "--regid=1500", "--clear-groups", "--no-new-privs", "--bounding-set=-all"];
    for (const args of [["flush", "ruleset"], ["delete", "table", "inet", "cinemind_worker"], ["add", "rule", "inet", "cinemind_worker", "output", "accept"]]) {
      const r = spawnSync("nsenter", [`--net=/proc/${pid}/ns/net`, "--", ...drop, "nft", ...args], { encoding: "utf8" });
      expect(r.status, args.join(" ")).not.toBe(0);
    }
    expect(await ask("hash")).toBe(before);
  });
  it("the isolation reporter, run as the unprivileged user inside the namespace, passes; and it FAILS when the firewall is removed", async () => {
    const expected = await ask("hash");
    const dir = mkdtempSync(join(tmpdir(), "cm-hash-")); const hashFile = join(dir, "ruleset.sha256"); writeFileSync(hashFile, expected + "\n");
    // The reporter's decision logic, fed what a real run inside the namespace sees (kernel-level dial through nsenter).
    const kernelDial = async (t: { host: string; port: number }) => (dial(t.host, t.port) === "connected" ? "connected" as const : "blocked" as const);
    const facts = readProcessFacts("Uid:\t1500\t1500\t1500\t1500\nCapEff:\t0000000000000000\nNoNewPrivs:\t1\n", hashFile);
    const must = [{ host: "127.0.0.2", port: 443 }, { host: "127.0.0.4", port: 443 }], extra = [{ host: "127.0.0.2", port: 8443 }, { host: "127.0.0.2", port: 22 }, { host: "127.0.0.6", port: 3128 }];
    const good = await isolationReport({ facts, expectedRulesetSha256: expected, mustReach: must, mustNotReach: extra, dial: kernelDial });
    expect(good.reasons).toEqual([]); expect(good.ok).toBe(true);
    await ask("flush");                                                       // firewall failure
    const bad = await isolationReport({ facts: { ...facts, rulesetSha256: await (async () => { try { return (await ask("hash")); } catch { return null; } })() }, expectedRulesetSha256: expected, mustReach: must, mustNotReach: extra, dial: kernelDial });
    expect(bad.ok).toBe(false);
    expect(bad.reasons.join(" ")).toMatch(/must be closed/); expect(bad.reasons.join(" ")).toMatch(/does not match the approved ruleset/);
  });
});

describe("isolation reporter decision logic (simulated network: NOT a firewall test)", () => {
  const ok: Facts = { uid: 1500, effectiveCaps: "0000000000000000", noNewPrivs: true, rulesetSha256: "a".repeat(64) };
  const dialer = (open: string[]) => async (t: { host: string; port: number }) => (open.includes(`${t.host}:${t.port}`) ? "connected" as const : "blocked" as const);
  const must = [{ host: "203.0.113.10", port: 443 }];
  it("passes only when the user, capabilities, ruleset and network all agree", async () => {
    expect((await isolationReport({ facts: ok, expectedRulesetSha256: "a".repeat(64), mustReach: must, dial: dialer(["203.0.113.10:443"]) })).ok).toBe(true);
  });
  it("fails closed on each separate weakness", async () => {
    const run = (f: Partial<Facts>, o: { open?: string[]; expected?: string | null } = {}) => isolationReport({ facts: { ...ok, ...f }, expectedRulesetSha256: o.expected === undefined ? "a".repeat(64) : o.expected, mustReach: must, dial: dialer(o.open ?? ["203.0.113.10:443"]) });
    expect((await run({ uid: 0 })).reasons.join()).toMatch(/root/);
    expect((await run({ uid: null })).ok).toBe(false);
    expect((await run({ effectiveCaps: "000001ffffffffff" })).reasons.join()).toMatch(/capabilities/);
    expect((await run({ effectiveCaps: null })).ok).toBe(false);
    expect((await run({ noNewPrivs: false })).reasons.join()).toMatch(/no_new_privs/);
    expect((await run({ rulesetSha256: "b".repeat(64) })).reasons.join()).toMatch(/does not match/);
    expect((await run({ rulesetSha256: null })).reasons.join()).toMatch(/missing/);
    expect((await run({}, { expected: null })).reasons.join()).toMatch(/not checked/);
    expect((await run({}, { open: ["203.0.113.10:443", "169.254.169.254:80"] })).reasons.join()).toMatch(/169.254.169.254:80/);
    expect((await run({}, { open: ["203.0.113.10:443", "2606:4700:4700::1111:443"] })).reasons.join()).toMatch(/2606:4700:4700::1111:443/);   // IPv6 is probed too
    expect((await run({}, { open: [] })).reasons.join()).toMatch(/needs/);
  });
  it("reads real process facts from /proc text", () => {
    expect(readProcessFacts("Name:\tx\nUid:\t1500\t1500\t1500\t1500\nCapEff:\t0000000000000000\nNoNewPrivs:\t1\n")).toMatchObject({ uid: 1500, noNewPrivs: true });
    expect(readProcessFacts("garbage")).toMatchObject({ uid: null, effectiveCaps: null, noNewPrivs: null });
  });
});
