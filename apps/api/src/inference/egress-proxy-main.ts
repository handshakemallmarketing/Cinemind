import { createEgressProxy } from "./egress-proxy";

// CM-009A (CM-R46): the runnable egress proxy. It runs as its own user on the worker host (see deploy/worker-host/cinemind-egress-proxy.service), listens on
// the loopback address only, and allows exactly the hostnames in CM_EGRESS_ALLOW. It holds no credentials and reads none.
const allow = (process.env.CM_EGRESS_ALLOW ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const port = Number(process.env.CM_EGRESS_PORT ?? 443), listenHost = process.env.CM_EGRESS_LISTEN ?? "127.0.0.1";
const log = (e: Record<string, unknown>) => process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");
if (!allow.length) { console.error("CM_EGRESS_ALLOW must list at least one hostname; an empty list would make a proxy that allows nothing"); process.exit(2); }
if (!Number.isInteger(port) || port < 1 || port > 65535) { console.error("CM_EGRESS_PORT must be a port from 1 to 65535"); process.exit(2); }
if (!["127.0.0.1", "::1"].includes(listenHost) && process.env.CM_EGRESS_TEST_LISTEN_ANY !== "1") { console.error("the proxy listens on the loopback address only"); process.exit(2); }
const p = createEgressProxy({ allow: Object.fromEntries(allow.map((h) => [h, [443]])), log });
p.server.listen(port, listenHost, () => log({ event: "listening", host: listenHost, port, names: allow.length }));
const stop = () => { void p.close().then(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); };
process.on("SIGTERM", stop); process.on("SIGINT", stop);
