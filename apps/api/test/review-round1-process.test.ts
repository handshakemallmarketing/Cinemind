import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInChild } from "../src/inference/supervised-run";

// CM-009A, independent review round 1 [finding 6]: a stop is not "done" while anything the job started is still running.
const dir = mkdtempSync(join(tmpdir(), "cm-cr1p-"));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// A job whose first process obeys SIGTERM but which has left a helper behind that ignores it (the way a media tool might). The helper shares the job's process group.
const script = join(dir, "child.mjs");
writeFileSync(script, `import { spawn } from "node:child_process";
const h = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], { stdio: "ignore" });
console.log("HELPER " + h.pid); process.stdin.resume();`);
const job = { requestId: "x", requestHash: "y", kind: "text", payload: {}, scenario: "ok" };

describe("CM-009A review round 1 [finding 6]: process termination covers everything the job started", () => {
  it("a job that exits on SIGTERM but leaves a helper that ignores it is NOT reported as exited cleanly; the helper is killed", async () => {
    let helper = 0; let stop = false; setTimeout(() => { stop = true; }, 700);
    const out = await runInChild(job, { childFile: script, poll: async () => (stop ? "stop" : null), pollMs: 50, termGraceMs: 500, killGraceMs: 2000, onLine: (l) => { if (l.startsWith("HELPER ")) helper = Number(l.slice(7)); } });
    expect(out).toMatchObject({ stopped: "stop", termination: "killed_after_grace" });                   // the first process left politely; the group did not, so it had to be killed
    expect(helper).toBeGreaterThan(0); await new Promise((r) => setTimeout(r, 200)); expect(alive(helper)).toBe(false);
  }, 20000);

  it("a job that finishes on its own does not leave its helper running either", async () => {
    const quick = join(dir, "quick.mjs");
    writeFileSync(quick, `import { spawn } from "node:child_process";
const h = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" }); console.log("HELPER " + h.pid);
console.log('RESULT {"path":"/dev/null","mime":"text/plain"}'); process.exit(0);`);
    let helper = 0; const out = await runInChild(job, { childFile: quick, poll: async () => null, pollMs: 50, onLine: (l) => { if (l.startsWith("HELPER ")) helper = Number(l.slice(7)); } });
    expect("done" in out).toBe(true); expect(helper).toBeGreaterThan(0); await new Promise((r) => setTimeout(r, 300)); expect(alive(helper)).toBe(false);
  }, 20000);
});
