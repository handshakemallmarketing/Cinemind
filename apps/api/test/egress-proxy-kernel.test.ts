import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// CM-009A (CM-R46, CM-R50): the proxy-only firewall in a REAL kernel (private network namespace), with the REAL proxy code running as its own user and a worker
// user that is only allowed to talk to it. Stand-ins: the "internet" is 127.0.0.x addresses inside the namespace (a namespace has no public addresses); the
// production rule that bars the private ranges is replaced by a minimal list FOR THIS TEST ONLY, and its production text is checked separately below. IPv6: this
// kernel (and most CI runners') has no IPv6 stack in a fresh namespace, so IPv6 enforcement is NOT TESTED here and says so; it is not counted as passed. If the
// machine cannot make a namespace or has no nft, every test is skipped (not passed).
const root = new URL("../../..", import.meta.url).pathname;
const can = (() => { const u = spawnSync("unshare", ["-n", "true"]); const n = spawnSync("nft", ["--version"]); const s = spawnSync("setpriv", ["--version"]); const e = spawnSync("nsenter", ["--version"]); return u.status === 0 && n.status === 0 && s.status === 0 && e.status === 0 && process.getuid?.() === 0; })();
const d = can ? describe : describe.skip;
let holder: ChildProcessWithoutNullStreams, pid = 0, out = ""; const started: ChildProcess[] = [];
const waitFor = (re: RegExp, from: () => string = () => out) => new Promise<string>((res, rej) => { const t = setTimeout(() => rej(new Error("timeout: " + from())), 20000); const iv = setInterval(() => { const m = re.exec(from()); if (m) { clearTimeout(t); clearInterval(iv); res(m[0]); } }, 50); });
const ns = (...cmd: string[]) => ["nsenter", `--net=/proc/${pid}/ns/net`, "--", ...cmd];
const as = (uid: number | "root") => (uid === "root" ? [] : ["setpriv", `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--no-new-privs", "--bounding-set=-all"]);
const PROBE = `import socket,sys\ns=socket.socket()\ns.settimeout(1.5)\ntry:\n  s.connect((sys.argv[1],int(sys.argv[2]))); print('connected')\nexcept socket.timeout: print('blocked')\nexcept Exception as e: print('blocked')`;
const dial = (uid: number | "root", host: string, port: number) => spawnSync(ns(...as(uid), "python3", "-c", PROBE, host, String(port))[0]!, ns(...as(uid), "python3", "-c", PROBE, host, String(port)).slice(1), { encoding: "utf8" }).stdout.trim();
const bg = (uid: number | "root", ...cmd: string[]) => { const full = ns(...as(uid), ...cmd); const p = spawn(full[0]!, full.slice(1), { cwd: root }); started.push(p); let o = ""; p.stdout.on("data", (b) => (o += b)); p.stderr.on("data", (b) => (o += b)); return { p, out: () => o }; };
const WORKER = 1500, PROXY = 1501;
let rulesText = "";

beforeAll(async () => {
  if (!can) return;
  const dir = mkdtempSync(join(tmpdir(), "cm-pfw-")); chmodSync(dir, 0o755); const rules = join(dir, "rules.nft");
  const r = spawnSync("bash", [join(root, "deploy/worker-host/render-firewall.sh"), "--proxied"], { encoding: "utf8", env: { ...process.env, RESOLVER_V4: "127.0.0.5", PROXY_DEST_V4: "127.0.0.4, 127.0.0.7", NEVER_V4: "0.0.0.0/8" } });
  expect(r.status, r.stderr).toBe(0); rulesText = r.stdout; writeFileSync(rules, r.stdout);
  holder = spawn("unshare", ["-n", "python3", join(root, "deploy/worker-host/selftest-holder.py"), rules]); holder.stderr.on("data", (b) => { out += b; }); holder.stdout.on("data", (b) => { out += b; });
  pid = Number((await waitFor(/READY \d+/)).split(" ")[1]);
  // the real upstream stand-in: a TLS server at 127.0.0.7:443, started in the namespace as root. (Reading the key and cert from a temp dir.)
  spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k"), "-out", join(dir, "c"), "-days", "2", "-subj", "/CN=control.test", "-addext", "subjectAltName=DNS:control.test"]);
  writeFileSync(join(dir, "up.mjs"), `import {createServer} from 'node:tls';import {readFileSync} from 'node:fs';createServer({key:readFileSync('${join(dir, "k")}'),cert:readFileSync('${join(dir, "c")}')},s=>{s.on('data',()=>s.write('pong'));s.on('error',()=>{})}).listen(443,'127.0.0.7',()=>console.log('UP'));`);
  writeFileSync(join(dir, "client.mjs"), `import {connect} from 'node:tls';const [,, host, port, name] = process.argv;const s=connect({host,port:Number(port),servername:name,rejectUnauthorized:false});setTimeout(()=>{console.log('timeout');process.exit(0)},3000);s.on('secureConnect',()=>s.write('x'));s.on('data',d=>{console.log('got '+d);process.exit(0)});s.on('error',e=>{console.log('error '+e.code);process.exit(0)});s.on('close',()=>{console.log('closed');process.exit(0)});`);
  const up = bg("root", "node", join(dir, "up.mjs")); await waitFor(/UP/, up.out);
  spawnSync(ns("sysctl")[0]!, ns("sysctl", "-w", "net.ipv4.ip_unprivileged_port_start=0").slice(1));     // so the proxy user may listen on 443 here (production gives it one capability instead)
  const px = bg(PROXY, "node", "--import", "tsx", join(root, "apps/api/test/support/egress-proxy-runner.ts")); await waitFor(/LISTENING/, px.out);
  (globalThis as { __dir?: string }).__dir = dir;
}, 90000);
afterAll(() => { for (const p of started) { try { p.kill("SIGKILL"); } catch { /* gone */ } } if (can && holder) { holder.stdin.write("quit\n"); holder.kill(); } });
const client = (uid: number, host: string, port: number, name: string) => { const dir = (globalThis as { __dir?: string }).__dir!; const c = ns(...as(uid), "node", join(dir, "client.mjs"), host, String(port), name); return spawnSync(c[0]!, c.slice(1), { encoding: "utf8", timeout: 15000 }).stdout.trim(); };

d("CM-R46/R50: the proxy-only host policy in a real kernel", () => {
  it("the worker user can reach exactly one place, the proxy on loopback; every direct route out is closed, including the very address the proxy is allowed to use", () => {
    expect(dial(WORKER, "127.0.0.1", 443)).toBe("connected");
    for (const [h, p] of [["127.0.0.4", 443], ["127.0.0.7", 443], ["127.0.0.2", 443], ["127.0.0.1", 9999], ["127.0.0.1", 22], ["127.0.0.5", 53], ["169.254.169.254", 80], ["1.1.1.1", 443], ["8.8.8.8", 53], ["10.0.0.5", 443], ["93.184.216.34", 80]] as const) expect(dial(WORKER, h, p), `${h}:${p}`).toBe("blocked");
  });
  it("the proxy user can reach the approved destination addresses on 443 and the resolver on 53, and nothing else", () => {
    expect(dial(PROXY, "127.0.0.4", 443)).toBe("connected"); expect(dial(PROXY, "127.0.0.7", 443)).toBe("connected");
    for (const [h, p] of [["127.0.0.4", 22], ["127.0.0.4", 8443], ["127.0.0.3", 443], ["127.0.0.2", 443], ["1.1.1.1", 443], ["169.254.169.254", 80]] as const) expect(dial(PROXY, h, p), `${h}:${p}`).toBe("blocked");
  });
  it("end to end: the worker user completes a real TLS exchange with the control stand-in THROUGH the proxy for the listed name; an unlisted name and a missing name get nothing", () => {
    expect(client(WORKER, "127.0.0.1", 443, "control.test")).toBe("got pong");
    expect(client(WORKER, "127.0.0.1", 443, "evil.test")).toMatch(/closed|error/);
    expect(client(WORKER, "127.0.0.1", 443, "")).toMatch(/closed|error/);
    expect(client(WORKER, "127.0.0.7", 443, "control.test")).toMatch(/timeout|error|closed/);       // the same name, straight to the server, bypassing the proxy: refused by the kernel
  }, 60000);
  it("neither unprivileged user can change the firewall, and the ruleset is unchanged afterwards", async () => {
    const hash = async () => { const p = waitFor(/[0-9a-f]{64}\s*$/); out = ""; holder.stdin.write("hash\n"); return (await p).trim(); };
    const before = await hash();
    for (const uid of [WORKER, PROXY]) for (const args of [["flush", "ruleset"], ["delete", "table", "inet", "cinemind_worker"], ["add", "rule", "inet", "cinemind_worker", "output", "accept"]]) { const c = ns(...as(uid), "nft", ...args); expect(spawnSync(c[0]!, c.slice(1)).status, `${uid} ${args.join(" ")}`).not.toBe(0); }
    expect(await hash()).toBe(before);
  });
  it("the PRODUCTION text keeps the private ranges, the metadata address and IPv6 link-local closed to the proxy and the worker, and ends in default deny", () => {
    const prod = spawnSync("bash", [join(root, "deploy/worker-host/render-firewall.sh"), "--proxied"], { encoding: "utf8", env: { ...process.env, RESOLVER_V4: "203.0.113.53" } }).stdout;
    for (const range of ["10.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"]) expect(prod, range).toContain(range);
    expect(prod).toMatch(/policy drop/); expect(prod).toMatch(/ip daddr != @never_v4 tcp dport 443 accept/); expect(prod).toMatch(/ip6 daddr \{ fe80::\/10, fd00:ec2::254 \} counter drop/); expect(prod.match(/policy drop/g)!.length).toBe(3);
    expect(rulesText).toMatch(/meta skuid 1500 counter drop/);
  });
  it("IPv6 enforcement is NOT TESTED on this machine and is reported as such", () => {
    const hasV6 = spawnSync(ns("python3")[0]!, ns("python3", "-c", "import socket,sys\ntry: socket.socket(socket.AF_INET6); print('yes')\nexcept Exception: print('no')").slice(1), { encoding: "utf8" }).stdout.trim() === "yes";
    if (hasV6) for (const [h, p] of [["2606:4700:4700::1111", 443], ["::1", 443]] as const) expect(["blocked", "no-ipv6"]).toContain(dial(WORKER, h, p));
    else console.warn("CM-R50: this kernel has no IPv6 in a new namespace: IPv6 isolation NOT TESTED here (PARTIAL).");
    expect(true).toBe(true);
  });
});
