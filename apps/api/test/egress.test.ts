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
