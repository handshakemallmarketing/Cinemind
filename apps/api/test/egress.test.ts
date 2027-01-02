import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { egressIsolation, sandboxed } from "../src/media";

// CM-R22: a render or media child process must not be able to reach the network, including this machine's own listening ports.
describe("network egress from media and render child processes", () => {
  it("is isolated in a network namespace on this host, and a child cannot connect to a listening local port", async () => {
    const mode = await egressIsolation();
    // Where the host refuses to create a namespace the isolation is unproven there, and must be required at deploy time instead
    // (CM_REQUIRE_EGRESS_ISOLATION=1 makes the child refuse to start). Set CM_EXPECT_EGRESS_ISOLATION=1 to make this test fail in that case.
    if (mode === "none") { expect(process.env.CM_EXPECT_EGRESS_ISOLATION).not.toBe("1"); return; }
    expect(mode).toBe("network-namespace");
    const srv = createServer((s) => s.end()); await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      // Control: an unwrapped process on this machine can connect to it.
      const { execFile } = await import("node:child_process"); const { promisify } = await import("node:util");
      await expect(promisify(execFile)("bash", ["-c", `exec 3<>/dev/tcp/127.0.0.1/${port}`])).resolves.toBeDefined();
      // The sandboxed child cannot.
      await expect(sandboxed("bash", ["-c", `exec 3<>/dev/tcp/127.0.0.1/${port}`])).rejects.toThrow();
    } finally { srv.close(); }
  });
});

// Fail closed: when the host cannot isolate (simulated with CM_EGRESS_ISOLATION=off), a required-isolation setting refuses to start the child.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
describe("when isolation is unavailable", () => {
  const dir = mkdtempSync(join(tmpdir(), "cm-egress-")); const file = join(dir, "probe.mts");
  writeFileSync(file, `import { egressIsolation, sandboxed } from ${JSON.stringify(join(process.cwd(), "apps/api/src/media.ts"))};
const m = await egressIsolation();
try { await sandboxed("true", []); console.log("RAN " + m); } catch (e) { console.log("REFUSED " + m + " " + String((e as Error).message).slice(0, 40)); }`);
  const run = (env: Record<string, string>) => spawnSync(process.execPath, [join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), file], { env: { PATH: process.env.PATH!, CM_EGRESS_ISOLATION: "off", ...env }, encoding: "utf8", cwd: dir });
  it("refuses to start the child when isolation is required", () => {
    const r = run({ CM_REQUIRE_EGRESS_ISOLATION: "1" });
    expect(r.stdout, r.stderr).toContain("REFUSED none EGRESS_ISOLATION_UNAVAILABLE");
  });
  it("reports 'none' rather than pretending, when isolation is not required", () => {
    const r = run({});
    expect(r.stdout, r.stderr).toContain("RAN none");   // runs, but the health answer says media_network_isolation is none
  });
});
