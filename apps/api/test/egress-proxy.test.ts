import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer as tlsServer, connect as tlsConnect, type Server as TlsServer } from "node:tls";
import { connect, type AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEgressProxy, parseClientHello, publicAddress, normalizeHost, type Proxy } from "../src/inference/egress-proxy";

// CM-009A (CM-R46): the name-checking egress proxy, with REAL TLS handshakes. A local TLS server stands in for the control plane; the "internet" is this
// machine. What this proves: only the exact names on the list are connected; a missing name, a hidden name (ECH), a name on no list, a name that resolves to
// an inside address and oversized or malformed first messages are all refused before any connection is made. What it does not prove: that a real network
// path is closed (that is the host firewall test), or that a name on a shared content network can't be used to reach a different site on that network.
const dir = mkdtempSync(join(tmpdir(), "cm-eg-"));
const gen = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "k"), "-out", join(dir, "c"), "-days", "2", "-subj", "/CN=control.test", "-addext", "subjectAltName=DNS:control.test,DNS:other.test"], { encoding: "utf8" });
const can = gen.status === 0; const d = can ? describe : describe.skip;
let upstream: TlsServer, uPort = 0, proxies: Proxy[] = [];
const connectsToUpstream: string[] = [];

// A proxy whose "internet" is the stand-in server: the allowed name resolves to 127.0.0.1, which the default policy would refuse, so tests widen the address
// policy ONLY where they are testing something else, and test the default policy separately below.
const mk = async (o: Partial<Parameters<typeof createEgressProxy>[0]> = {}) => {
  const p = createEgressProxy({ allow: { "control.test": [443] }, resolve: async () => ["127.0.0.1"], addressOk: () => true, connectTo: (h) => { connectsToUpstream.push(h); return connect({ host: h, port: uPort }); }, ...o });
  await new Promise<void>((r) => p.server.listen(0, "127.0.0.1", r)); proxies.push(p); return { p, port: (p.server.address() as AddressInfo).port };
};
// a real TLS client, as the worker's HTTP library would be, talking THROUGH the proxy as if it were the destination (the host file points names at it)
const tlsVia = (port: number, servername?: string) => new Promise<{ ok: boolean; err?: string }>((res) => {
  const s = tlsConnect({ host: "127.0.0.1", port, servername, ca: readFileSync(join(dir, "c")), rejectUnauthorized: false, ...(servername ? {} : { servername: "" }) });
  s.setTimeout(4000, () => { s.destroy(); res({ ok: false, err: "timeout" }); }); s.once("secureConnect", () => { s.write("hi"); s.once("data", () => { s.destroy(); res({ ok: true }); }); }); s.once("error", (e) => res({ ok: false, err: e.message })); s.once("close", () => res({ ok: false, err: "closed" }));
});

beforeAll(async () => { if (!can) return; upstream = tlsServer({ key: readFileSync(join(dir, "k")), cert: readFileSync(join(dir, "c")) }, (s) => { s.on("data", () => s.write("pong")); s.on("error", () => undefined); }); await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r)); uPort = (upstream.address() as AddressInfo).port; });
afterAll(async () => { for (const p of proxies) await p.close(); upstream?.close(); });

d("CM-R46: only listed names get through", () => {
  it("a listed name completes a real TLS handshake through the proxy and passes data both ways", async () => {
    const { p, port } = await mk(); const r = await tlsVia(port, "control.test"); expect(r).toEqual({ ok: true }); expect(p.stats.accepted).toBe(1);
  });
  it("name matching is exact and case-insensitive: a sibling, a parent, a longer name and a trailing-dot or upper-case spelling of the same name", async () => {
    const { p, port } = await mk();
    const b0 = connectsToUpstream.length;
    for (const n of ["other.test", "test", "x.control.test", "control.test.evil.test", "controltest"]) expect((await tlsVia(port, n)).ok, n).toBe(false);
    expect(connectsToUpstream.length).toBe(b0);
    const b = connectsToUpstream.length; expect((p.stats.refused.name_not_allowed ?? 0) + (p.stats.refused.bad_server_name ?? 0)).toBe(5); expect(connectsToUpstream.length).toBe(b);
    expect((await tlsVia(port, "CONTROL.test")).ok).toBe(true);                                      // SNI is sent as given; the check lower-cases
  });
  it("a client with no server name, or one that hides it, never reaches the upstream", async () => {
    const before = connectsToUpstream.length; const { p, port } = await mk();
    expect((await tlsVia(port, undefined)).ok).toBe(false); expect(p.stats.refused.no_server_name).toBeGreaterThanOrEqual(1);
    // hand-built hello with the encrypted_client_hello extension (0xfe0d) and a (decoy) server name
    const ext = (t: number, body: Buffer) => Buffer.concat([Buffer.from([t >> 8, t & 255, body.length >> 8, body.length & 255]), body]);
    const name = Buffer.from("control.test"); const sniBody = Buffer.concat([Buffer.from([0, name.length + 3, 0, name.length >> 8, name.length & 255]), name]);
    const exts = Buffer.concat([ext(0, sniBody), ext(0xfe0d, Buffer.from([0, 0, 0, 0]))]);
    const body = Buffer.concat([Buffer.from([3, 3]), Buffer.alloc(32, 1), Buffer.from([0]), Buffer.from([0, 2, 0x13, 0x01]), Buffer.from([1, 0]), Buffer.from([exts.length >> 8, exts.length & 255]), exts]);
    const hs = Buffer.concat([Buffer.from([1, body.length >> 16, (body.length >> 8) & 255, body.length & 255]), body]);
    const rec = Buffer.concat([Buffer.from([0x16, 3, 1, hs.length >> 8, hs.length & 255]), hs]);
    expect(parseClientHello(rec)).toMatchObject({ complete: true, sni: "control.test", ech: true });
    const closed = await new Promise<boolean>((res) => { const s = connect({ host: "127.0.0.1", port }); s.once("connect", () => s.write(rec)); s.once("close", () => res(true)); s.on("error", () => undefined); setTimeout(() => res(false), 3000); });
    expect(closed).toBe(true); expect(p.stats.refused.ech).toBe(1); expect(connectsToUpstream.length).toBe(before);
  });
  it("not TLS at all (a plain HTTP request, a proxy CONNECT line, random bytes) is refused and nothing is forwarded", async () => {
    const before = connectsToUpstream.length; const { p, port } = await mk();
    for (const payload of ["GET / HTTP/1.1\r\nHost: control.test\r\n\r\n", "CONNECT control.test:443 HTTP/1.1\r\n\r\n", "\x00\x01\x02garbage-garbage"]) {
      await new Promise<void>((res) => { const s = connect({ host: "127.0.0.1", port }); s.once("connect", () => s.write(payload)); s.once("close", () => res()); s.on("error", () => undefined); });
    }
    expect(p.stats.refused.not_tls).toBe(3); expect(connectsToUpstream.length).toBe(before);
  });
  it("an oversized or never-finished first message is cut off", async () => {
    const { p, port } = await mk({ limits: { maxHelloBytes: 600, helloTimeoutMs: 400 } });
    await new Promise<void>((res) => { const s = connect({ host: "127.0.0.1", port }); s.once("connect", () => s.write(Buffer.concat([Buffer.from([0x16, 3, 1, 0x3f, 0xff]), Buffer.alloc(700, 1)]))); s.once("close", () => res()); s.on("error", () => undefined); });
    expect(p.stats.refused.hello_too_large).toBe(1);
    await new Promise<void>((res) => { const s = connect({ host: "127.0.0.1", port }); s.once("connect", () => s.write(Buffer.from([0x16, 3, 1, 0x00, 0x80, 1]))); s.once("close", () => res()); s.on("error", () => undefined); });   // promises 128 bytes, sends 1
    expect(p.stats.refused.hello_timeout).toBe(1);
  });
  it("too many at once, or too fast, is refused", async () => {
    const { p, port } = await mk({ limits: { maxPerSecond: 3 } });
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => tlsVia(port, "control.test"))); expect(rs.filter((r) => r.ok).length).toBeLessThanOrEqual(3); expect(p.stats.refused.too_fast).toBeGreaterThanOrEqual(2);
  });
});

d("CM-R46: a good name that leads somewhere bad is refused (rebinding, metadata, inside addresses)", () => {
  it("with the DEFAULT address policy, an allowed name that resolves to loopback, a private range, the metadata address, link-local, or any mix containing one, is refused", async () => {
    for (const answers of [["127.0.0.1"], ["10.1.2.3"], ["169.254.169.254"], ["192.168.0.5"], ["172.16.0.9"], ["::1"], ["fd00:ec2::254"], ["::ffff:169.254.169.254"], ["93.184.216.34", "10.0.0.1"], []]) {
      const before = connectsToUpstream.length; const { p, port } = await mk({ addressOk: undefined, resolve: async () => answers });
      expect((await tlsVia(port, "control.test")).ok, answers.join()).toBe(false); expect(Object.keys(p.stats.refused).some((k) => ["address_not_public", "resolve_failed"].includes(k))).toBe(true); expect(connectsToUpstream.length).toBe(before);
    }
  });
  it("the address check is a list of what is public: ordinary public IPv4 and global IPv6 pass, everything inside fails", () => {
    for (const ok of ["93.184.216.34", "1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "2a00:1450:4001::200e"]) expect(publicAddress(ok), ok).toBe(true);
    for (const bad of ["0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "127.9.9.9", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "192.0.2.1", "198.18.0.1", "203.0.113.5", "224.0.0.1", "255.255.255.255", "::", "::1", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1", "2001:db8::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "not an ip", ""]) expect(publicAddress(bad), bad).toBe(false);
  });
  it("the name itself is checked: IP literals, empty labels, spaces, control characters and over-long names are not names", () => {
    for (const bad of ["1.2.3.4", "[::1]", "a..b.test", " control.test", "control.test\r\n", "control", "a".repeat(300) + ".test", "-x.test", "exa mple.test", "control.test:443"]) expect(normalizeHost(bad), JSON.stringify(bad)).toBeNull();
    expect(normalizeHost("Control.Test.")).toBe("control.test");
  });
  it("it connects to the address it checked, not to the name again: the proxy never calls the resolver a second time", async () => {
    let calls = 0; const { port } = await mk({ resolve: async () => { calls++; return ["127.0.0.1"]; } }); expect((await tlsVia(port, "control.test")).ok).toBe(true); expect(calls).toBe(1);
  });
});

d("CM-R46: ClientHello parsing is strict", () => {
  it("parses what real TLS clients send, and refuses truncations and lies without throwing anything but a refusal", async () => {
    const seen = await new Promise<Buffer>((res) => { const s = createServerCapture(res); s.listen(0, "127.0.0.1", () => { const t = tlsConnect({ host: "127.0.0.1", port: (s.address() as AddressInfo).port, servername: "control.test", rejectUnauthorized: false }); t.on("error", () => undefined); }); });
    expect(parseClientHello(seen)).toEqual({ complete: true, sni: "control.test", ech: false });
    for (let n = 0; n < seen.length; n += 7) { const r = (() => { try { return parseClientHello(seen.subarray(0, n)); } catch (e) { return (e as Error).constructor.name; } })(); expect(r === "NotTls" || (typeof r === "object" && r.complete === false)).toBe(true); }
    const lie = Buffer.from(seen); lie.writeUInt16BE(0xffff, 3); expect(() => parseClientHello(lie)).toThrow();
  });
});
d("CM-009A review round 1 [finding 7]: a worker that hangs up while its name is being looked up costs the proxy nothing", () => {
  it("no upstream connection is opened for a client that has already gone, and the open count and sockets return to zero", async () => {
    const hello = await new Promise<Buffer>((res) => { const s = createServerCapture(res); s.listen(0, "127.0.0.1", () => { const t = tlsConnect({ host: "127.0.0.1", port: (s.address() as AddressInfo).port, servername: "control.test", rejectUnauthorized: false }); t.on("error", () => undefined); }); });
    const waiting: Array<() => void> = [];
    const { p, port } = await mk({ limits: { maxConnections: 1 }, resolve: () => new Promise<string[]>((r) => { waiting.push(() => r(["127.0.0.1"])); }) });
    const before = connectsToUpstream.length;
    for (let i = 0; i < 3; i++) {                                                                  // three workers in a row: each sends an allowed hello and resets before the lookup returns
      const c = connect({ host: "127.0.0.1", port }); c.on("error", () => undefined); await new Promise<void>((r) => c.once("connect", () => r()));
      c.write(hello); await new Promise((r) => setTimeout(r, 80)); c.destroy(); await new Promise((r) => setTimeout(r, 80));
    }
    expect(p.stats.open).toBe(0);
    for (const release of waiting) release();                                                      // the lookups now return
    await new Promise((r) => setTimeout(r, 300));
    expect(connectsToUpstream.length).toBe(before);                                                // nothing was dialled for clients that were gone
    expect(p.stats.accepted).toBe(0);
  });
});

import { createServer as netServer } from "node:net";
function createServerCapture(res: (b: Buffer) => void) { return netServer((c) => { c.once("data", (b) => { res(b); c.destroy(); }); c.on("error", () => undefined); }); }
