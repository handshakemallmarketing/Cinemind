import { createEgressProxy } from "../../src/inference/egress-proxy";
// Test support only: the egress proxy library with the name lookup and address policy replaced so a kernel test namespace (which has no public addresses) can
// use 127.0.0.x stand-ins. The REAL proxy program (egress-proxy-main.ts) uses the real resolver and the real public-address policy.
const to = process.env.RUNNER_RESOLVE_TO ?? "127.0.0.7";
const p = createEgressProxy({ allow: { "control.test": [443] }, resolve: async () => [to], addressOk: () => true, log: (e) => process.stdout.write(JSON.stringify(e) + "\n") });
p.server.listen(443, "127.0.0.1", () => process.stdout.write("LISTENING\n"));
process.on("SIGTERM", () => process.exit(0));
