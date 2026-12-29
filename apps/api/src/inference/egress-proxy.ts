import { createServer, connect, isIP, type Server, type Socket } from "node:net";
import { Resolver } from "node:dns/promises";

// CM-009A (CM-R46): the worker host's only way out. The worker host firewall lets the worker program reach ONE local address (this proxy). The proxy reads the
// hostname the program asks for from the first TLS message (the "server name"), checks it against an exact list, looks the name up ITSELF, refuses any answer
// that is not a public address, and connects to the address it checked, never to the name again. It never decrypts anything: after the check it only passes
// bytes. What it does NOT do: it cannot tell a real site from another site that shares the same address and serves the same certificate ("domain
// fronting" through a shared content network); that residual risk is recorded in the security contract. A client that hides its server name (encrypted client
// hello) or sends none is refused, because the check would be blind.
export type ProxyLogger = (event: Record<string, unknown>) => void;
export type Limits = { maxHelloBytes: number; helloTimeoutMs: number; idleTimeoutMs: number; maxConnections: number; maxPerSecond: number; connectTimeoutMs: number };
export const DEFAULT_LIMITS: Limits = { maxHelloBytes: 16_384, helloTimeoutMs: 5_000, idleTimeoutMs: 120_000, maxConnections: 64, maxPerSecond: 20, connectTimeoutMs: 10_000 };

export type Hello = { complete: false } | { complete: true; sni: string | null; ech: boolean };
export class NotTls extends Error {}

// A TLS ClientHello, read just far enough for its server name. Anything malformed is "not TLS", never a guess.
export function parseClientHello(b: Buffer): Hello {
  if (b.length < 5) return { complete: false };
  if (b[0] !== 0x16 || b[1] !== 3) throw new NotTls("not a TLS handshake");
  const recLen = b.readUInt16BE(3); if (recLen > 16_384 + 256) throw new NotTls("record too large");
  if (b.length < 5 + recLen) return { complete: false };                    // a hello split over several records is refused below; one record is the norm
  let p = 5; const end = 5 + recLen;
  const need = (n: number) => { if (p + n > end) throw new NotTls("truncated hello"); };
  need(4); if (b[p] !== 0x01) throw new NotTls("not a client hello"); const hl = b.readUIntBE(p + 1, 3); p += 4; if (p + hl > end) throw new NotTls("hello spans records");
  need(2 + 32); p += 2 + 32;
  need(1); p += 1 + b[p]!;                                                 // session id
  need(2); p += 2 + b.readUInt16BE(p);                                     // cipher suites
  need(1); p += 1 + b[p]!;                                                 // compression
  if (p === end) return { complete: true, sni: null, ech: false };
  need(2); const extLen = b.readUInt16BE(p); p += 2; const extEnd = p + extLen; if (extEnd > end) throw new NotTls("extensions overrun");
  let sni: string | null = null, ech = false, names = 0;
  while (p < extEnd) {
    if (p + 4 > extEnd) throw new NotTls("extension header"); const type = b.readUInt16BE(p), len = b.readUInt16BE(p + 2); p += 4; if (p + len > extEnd) throw new NotTls("extension overrun");
    if (type === 0xfe0d || type === 0xfe08) ech = true;                    // encrypted_client_hello (final and draft code points)
    if (type === 0) {
      let q = p; if (q + 2 > p + len) throw new NotTls("sni list"); const ll = b.readUInt16BE(q); q += 2; if (q + ll > p + len) throw new NotTls("sni list overrun");
      while (q < p + 2 + ll) { if (q + 3 > p + len) throw new NotTls("sni entry"); const nt = b[q]!, nl = b.readUInt16BE(q + 1); q += 3; if (q + nl > p + len) throw new NotTls("sni name overrun"); if (nt === 0) { names++; sni = b.subarray(q, q + nl).toString("latin1"); } q += nl; }
    }
    p += len;
  }
  if (names > 1) throw new NotTls("more than one server name");
  return { complete: true, sni, ech };
}

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const normalizeHost = (s: string): string | null => { const h = s.toLowerCase().replace(/\.$/, ""); return HOST.test(h) && !isIP(h) ? h : null; };

// Addresses that are never a place the worker may go, whatever name led there. A name that resolves to one of these is a rebinding attempt or a mistake.
export function publicAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b, c] = ip.split(".").map(Number) as [number, number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;                    // shared (carrier) space
    if (a === 169 && b === 254) return false;                              // link-local and the cloud metadata address
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) return false;
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
  }
  if (isIP(ip) === 6) {
    const x = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x); if (mapped) return publicAddress(mapped[1]!);            // an IPv4 address in IPv6 clothing
    if (x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x) || x.startsWith("2001:db8") || x.startsWith("64:ff9b") || x.startsWith("100:")) return false;
    return /^[23]/.test(x);                                                // global unicast only
  }
  return false;
}

export type ProxyOptions = {
  allow: Readonly<Record<string, readonly number[]>>;                      // exact hostnames -> permitted destination ports (the proxy listens for one; see `port`)
  port?: number;                                                           // destination port; default 443
  resolve?: (host: string) => Promise<string[]>;
  addressOk?: (ip: string) => boolean;                                     // default publicAddress; tests may widen it to reach a local stand-in
  connectTo?: (host: string, port: number) => Socket;
  limits?: Partial<Limits>; log?: ProxyLogger;
};
export type ProxyStats = { accepted: number; refused: Record<string, number>; open: number };
export type Proxy = { server: Server; stats: ProxyStats; close: () => Promise<void> };

// The approved destinations are mapped to the local proxy in the worker's hosts file, and the proxy runs on the same host. getaddrinfo (dns.lookup) reads that file, so the
// proxy would resolve every approved name to loopback and refuse all of it. These calls ask the configured name servers directly and never read the hosts file.
// If no name server answers, nothing resolves and the connection is refused (closed, not open).
export async function resolveWithoutHostsFile(host: string, make: () => Pick<Resolver, "resolve4" | "resolve6"> = () => new Resolver({ timeout: 3000, tries: 2 })): Promise<string[]> {
  const r = make();
  const [a, b] = await Promise.allSettled([r.resolve4(host), r.resolve6(host)]);
  const out = [...(a.status === "fulfilled" ? a.value : []), ...(b.status === "fulfilled" ? b.value : [])];
  if (!out.length) throw new Error("no address from the name servers");
  return out;
}

export function createEgressProxy(o: ProxyOptions): Proxy {
  const L = { ...DEFAULT_LIMITS, ...o.limits }, dport = o.port ?? 443, log = o.log ?? (() => undefined);
  const allow = new Map(Object.entries(o.allow).map(([h, p]) => [h.toLowerCase(), new Set(p)]));
  const resolve = o.resolve ?? resolveWithoutHostsFile;
  const addressOk = o.addressOk ?? publicAddress, dial = o.connectTo ?? ((h, p) => connect({ host: h, port: p }));
  const stats: ProxyStats = { accepted: 0, refused: {}, open: 0 }; const recent: number[] = []; const live = new Set<Socket>();
  const refuse = (c: Socket, why: string, extra: Record<string, unknown> = {}) => { stats.refused[why] = (stats.refused[why] ?? 0) + 1; log({ event: "egress_refused", why, ...extra }); c.destroy(); };
  const server = createServer({ allowHalfOpen: false }, (c) => {
    c.on("error", () => undefined); live.add(c); c.once("close", () => live.delete(c));
    const now = Date.now(); while (recent.length && now - recent[0]! > 1000) recent.shift(); recent.push(now);
    if (stats.open >= L.maxConnections) return refuse(c, "too_many_connections"); if (recent.length > L.maxPerSecond) return refuse(c, "too_fast");
    stats.open++; let closed = false; const done = () => { if (!closed) { closed = true; stats.open--; } }; c.once("close", done);
    const chunks: Buffer[] = []; let total = 0, decided = false;
    const timer = setTimeout(() => { if (!decided) refuse(c, "hello_timeout"); }, L.helloTimeoutMs);
    c.on("data", async function onData(d: Buffer) {
      if (decided) return; chunks.push(d); total += d.length;
      if (total > L.maxHelloBytes) { decided = true; clearTimeout(timer); return refuse(c, "hello_too_large"); }
      const buf = Buffer.concat(chunks); let h: Hello;
      try { h = parseClientHello(buf); } catch { decided = true; clearTimeout(timer); return refuse(c, "not_tls"); }
      if (!h.complete) return;
      decided = true; clearTimeout(timer); c.pause();
      if (h.ech) return refuse(c, "ech");
      if (!h.sni) return refuse(c, "no_server_name");
      const host = normalizeHost(h.sni); if (!host) return refuse(c, "bad_server_name");
      const ports = allow.get(host); if (!ports) return refuse(c, "name_not_allowed", { host });
      if (!ports.has(dport)) return refuse(c, "port_not_allowed", { host });
      let addrs: string[]; try { addrs = await resolve(host); } catch { return refuse(c, "resolve_failed", { host }); }
      if (!addrs.length) return refuse(c, "resolve_failed", { host });
      const bad = addrs.find((a) => !addressOk(a)); if (bad) return refuse(c, "address_not_public", { host });            // ANY bad answer refuses: a name that also points inside is a rebinding attempt
      if (c.destroyed) return;                                                                                       // the worker hung up while the name was being looked up: dial nothing for a client that is gone
      const to = dial(addrs[0]!, dport); live.add(to); to.once("close", () => live.delete(to)); to.setTimeout(L.connectTimeoutMs, () => { if (to.connecting) to.destroy(); }); to.on("error", () => c.destroy());
      to.once("connect", () => { to.setTimeout(L.idleTimeoutMs, () => { to.destroy(); c.destroy(); }); c.setTimeout(L.idleTimeoutMs, () => { to.destroy(); c.destroy(); }); to.write(buf); stats.accepted++; log({ event: "egress_allowed", host }); c.pipe(to); to.pipe(c); c.resume(); });
      c.once("close", () => to.destroy()); to.once("close", () => c.destroy());
    });
  });
  return { server, stats, close: () => new Promise((r) => { server.close(() => r()); for (const s of live) s.destroy(); }) };
}
