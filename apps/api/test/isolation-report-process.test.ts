import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { spawnSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { issueWorkerToken, keysFrom } from "../src/inference/worker-auth";

// CM-009A (CM-R45): the ACTUAL isolation-report executable, started as a process, reads the facts about ITSELF from the kernel (/proc/self/status): the user,
// the capabilities, no-new-privileges. What it cannot do here is see a real cloud firewall. The "network" in these runs is a kernel namespace with no network
// at all, so every outside address refuses; that stands in for a deny-everything firewall and is NOT the production ruleset (that is tested in
// host-firewall.test.ts, and on a real host not at all). A report that passes here shows the executable works, not that a host is isolated.
const can = (() => { const u = spawnSync("unshare", ["-n", "true"]); const s = spawnSync("setpriv", ["--version"]); return u.status === 0 && s.status === 0 && process.getuid?.() === 0; })();
const d = can ? describe : describe.skip;
const dir = mkdtempSync(join(tmpdir(), "cm-iso-")); const HASH = "a".repeat(64);
chmodSync(dir, 0o755); const hashFile = join(dir, "ruleset.sha256"); writeFileSync(hashFile, HASH + "\n", { mode: 0o644 });
const DROP = ["setpriv", "--reuid=1500", "--regid=1500", "--clear-groups", "--no-new-privs", "--bounding-set=-all"];
const cli = "apps/api/src/inference/isolation-report-cli.ts";
const run = (cmd: string[], env: Record<string, string> = {}) => { const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8", env: { PATH: process.env.PATH!, HOME: "/tmp", CM_FIREWALL_HASH_FILE: hashFile, CM_FIREWALL_EXPECTED_SHA256: HASH, CM_PROBE_TIMEOUT_MS: "800", ...env }, timeout: 60000 });
  let report: any = null; try { report = JSON.parse(r.stdout.trim().split("\n").pop() ?? ""); } catch { /* none */ } return { code: r.status, report, err: r.stderr }; };
// The attest tests talk to an API that lives in THIS process, so the reporter must run without blocking it.
const runAsync = (cmd: string[], env: Record<string, string> = {}) => new Promise<{ code: number | null; report: any; err: string }>((res) => {
  const p = spawn(cmd[0]!, cmd.slice(1), { env: { PATH: process.env.PATH!, HOME: "/tmp", CM_FIREWALL_HASH_FILE: hashFile, CM_FIREWALL_EXPECTED_SHA256: HASH, CM_PROBE_TIMEOUT_MS: "800", ...env } });
  let out = "", err = ""; p.stdout.on("data", (x) => (out += x)); p.stderr.on("data", (x) => (err += x));
  p.on("exit", (code) => { let report = null; try { report = JSON.parse(out.trim().split("\n").pop() ?? ""); } catch { /* none */ } res({ code, report, err }); });
});
const isolated = (inner: string[]) => ["unshare", "-n", "--", ...inner];
// A network namespace with only a loopback that is up and one listener on it (the "address the worker needs"). Everything else in it has no route at all.
const PY = "import socket,fcntl,struct,subprocess,sys,threading\ns=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)\nfl=struct.unpack('16sH',fcntl.ioctl(s,0x8913,struct.pack('16sH',b'lo',0)))[1]\nfcntl.ioctl(s,0x8914,struct.pack('16sH',b'lo',fl|1))\nl=socket.socket()\nl.bind(('127.0.0.1',45443))\nl.listen(8)\nthreading.Thread(target=lambda:[l.accept()[0].close() for _ in iter(int,1)],daemon=True).start()\nsys.exit(subprocess.run(sys.argv[1:]).returncode)";
const withListener = (inner: string[]) => ["unshare", "-n", "--", "python3", "-c", PY, ...inner];
const node = ["node", "--import", "tsx", cli];

d("CM-R45: the isolation reporter as a real process", () => {
  it("run as an unprivileged user with no capabilities and no-new-privileges, with the approved ruleset hash, it reports ok and exits 0", () => {
    const r = run(withListener([...DROP, ...node]), { CM_REQUIRE_REACH: "127.0.0.1:45443" });
    expect(r.err).toBe(""); expect(r.code).toBe(0); expect(r.report.ok).toBe(true); expect(r.report.reasons).toEqual([]);
    expect(r.report.facts).toMatchObject({ uid: 1500, noNewPrivs: true, rulesetSha256: HASH }); expect(r.report.facts.effectiveCaps).toMatch(/^0+$/);
    expect(r.report.egress.refused).toBeGreaterThan(0); expect(r.report.egress.reached).toBe(1);
    expect(r.report.notes.join(" ")).toMatch(/no IPv6 at all/);                                   // said out loud: here the IPv6 result is absence, not a rule
  }, 90000);
  it("as root it fails and says so, and exits 1", () => {
    const r = run(withListener(node), { CM_REQUIRE_REACH: "127.0.0.1:45443" }); expect(r.code).toBe(1); expect(r.report.ok).toBe(false); expect(r.report.reasons).toEqual(expect.arrayContaining([expect.stringMatching(/runs as root/)]));
  }, 90000);
  it("with a firewall that does not match the approved one, or no approved hash at all, it fails", () => {
    const wrong = run(withListener([...DROP, ...node]), { CM_REQUIRE_REACH: "127.0.0.1:45443", CM_FIREWALL_EXPECTED_SHA256: "b".repeat(64) }); expect(wrong.code).toBe(1); expect(wrong.report.reasons.join(" ")).toMatch(/does not match the approved ruleset/);
    const none = run(withListener([...DROP, ...node]), { CM_REQUIRE_REACH: "127.0.0.1:45443", CM_FIREWALL_EXPECTED_SHA256: "" }); expect(none.code).toBe(1); expect(none.report.reasons.join(" ")).toMatch(/no approved firewall ruleset hash/);
    const missing = run(withListener([...DROP, ...node]), { CM_REQUIRE_REACH: "127.0.0.1:45443", CM_FIREWALL_HASH_FILE: join(dir, "absent") }); expect(missing.code).toBe(1); expect(missing.report.reasons.join(" ")).toMatch(/ruleset hash is missing/);
  }, 120000);
  it("an address that must be reachable but is not makes it fail, and an address that must be closed but answers makes it fail", async () => {
    const reach = run(isolated([...DROP, ...node]), { CM_REQUIRE_REACH: "127.0.0.1:443" }); expect(reach.code).toBe(1); expect(reach.report.reasons.join(" ")).toMatch(/must be reachable|could not reach|cannot reach/i);
    // an address the reporter is told must be closed, but which answers, makes it fail (this sandbox has direct internet access, so even the built-in forbidden list trips)
    const srv = (await import("node:net")).createServer().listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r)); const port = (srv.address() as { port: number }).port;
    const open = await new Promise<ReturnType<typeof run>>((res) => { const p = spawn(DROP[0]!, [...DROP.slice(1), ...node], { env: { PATH: process.env.PATH!, HOME: "/tmp", CM_FIREWALL_HASH_FILE: hashFile, CM_FIREWALL_EXPECTED_SHA256: HASH, CM_PROBE_TIMEOUT_MS: "800", CM_FORBID_EXTRA: `127.0.0.1:${port}` } }); let out = "", err = ""; p.stdout.on("data", (x) => (out += x)); p.stderr.on("data", (x) => (err += x)); p.on("exit", (code) => { let report = null; try { report = JSON.parse(out.trim().split("\n").pop()!); } catch { /* none */ } res({ code, report, err }); }); });
    srv.close(); expect(open.report.reasons.join(" ")).toMatch(/must be closed/); expect(open.code).toBe(1);
  }, 120000);
});

describe("CM-R45: attesting to the control plane", () => {
  let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, url = "", A = "", tokenFile = "";
  const keys = keysFrom(`h1:${randomBytes(32).toString("hex")}`)!;
  beforeAll(async () => {
    ({ owner, app } = await freshDb()); app.on("error", () => undefined);
    A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
    srv = await buildServer({ pool: app, allowTestSessions: true, storage: new FsStorage(dir), workerApi: true, workerKeys: keys, housekeeping: false });
    await srv.listen({ port: 0, host: "127.0.0.1" }); url = `http://127.0.0.1:${(srv.server.address() as { port: number }).port}`;
    const t = await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: "reporter", scopes: ["attest"], ttlSeconds: 600, issuedBy: "t" }); tokenFile = join(dir, "reporter.token"); writeFileSync(tokenFile, t.token, { mode: 0o600 });
  }, 60000);
  afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });
  it("a failing report is recorded as failing (never as passing) and the process exits 1; the token never appears in its output", async () => {
    // run as root on this sandbox's own network: the report fails (root, and the sandbox has direct internet access), and the verdict is sent to the real API
    const r = await runAsync(node.concat("--attest"), { CM_CONTROL_URL: url, CM_REPORTER_TOKEN_FILE: tokenFile, CM_FIREWALL_EXPECTED_SHA256: HASH });
    expect(r.code).toBe(1); expect(r.report.ok).toBe(false);
    expect(r.err).not.toMatch(/cmw_/);
    return owner.query("SELECT egress_ok, egress_attested_at FROM worker_token_grants WHERE tenant_id=$1", [A]).then((q) => { expect(q.rows[0].egress_ok).toBe(false); expect(q.rows[0].egress_attested_at).not.toBeNull(); });
  }, 90000);
  it("it refuses to attest without the file, and says so when the control plane cannot be reached", async () => {
    expect((await runAsync(node.concat("--attest"), { CM_CONTROL_URL: url })).code).toBe(2);
    expect((await runAsync(node.concat("--attest"), { CM_CONTROL_URL: "http://127.0.0.1:9", CM_REPORTER_TOKEN_FILE: tokenFile })).code).toBe(3);
  }, 90000);
});
