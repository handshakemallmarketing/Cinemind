import { writeFileSync } from "node:fs";
import { runSynthetic, SyntheticFailure, type Scenario, type SyntheticKind } from "./synthetic-provider";

// CM-009A: the one process that does a job's actual work, started by the worker and nothing else. It receives the job on standard input and a nearly
// empty environment (the worker's token, control address and every other secret stay in the parent). It reports on standard output, one line each:
//   P <percent>            progress
//   RESULT {"path","mime"} finished; the parent reads the file
//   FAIL {"code","message"} the provider refused
// "stubborn" exists to test a process that ignores a polite stop; it is refused unless CM_TEST_SCENARIOS=1, which no deployment sets.
const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const job = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { requestId: string; requestHash: string; kind: SyntheticKind; payload: Record<string, unknown>; scenario: Scenario | "stubborn"; parentPid?: number };
// If the worker that started this process disappears (is killed, crashes, loses its machine), this process must not carry on alone.
// Compare against the worker's own pid (sent with the job), not against whatever our parent is by the time we have started: a slow start-up after the worker has
// already died would otherwise record the new parent (init) as "the" parent and never notice the loss.
const parent = job.parentPid ?? process.ppid;
if (process.ppid !== parent) process.exit(1);
setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 300).unref();
const say = (s: string) => process.stdout.write(s + "\n");
if (job.scenario === "stubborn") {
  if (process.env.CM_TEST_SCENARIOS !== "1") { say(`FAIL ${JSON.stringify({ code: "WORKER_ERROR", message: "test scenario not allowed" })}`); process.exit(1); }
  // Ignoring a polite stop means doing nothing at all. (An earlier version printed a line here; if the worker had already closed its end of the pipe that write
  // failed and the process died on its own, which made the test report "exited" instead of "killed after the grace period" on a slow machine.)
  process.stdout.on("error", () => {}); process.on("SIGTERM", () => {});
  // Test hook: once the handler is really in place, say so by creating a file the test names, so a test never stops the process before it is stubborn.
  if (typeof job.payload.ready_file === "string") writeFileSync(job.payload.ready_file, "ready");
  say("P 25"); setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 300);   // never finishes, never exits on SIGTERM; does follow its parent out
} else {
  try {
    const out = await runSynthetic({ ...job, scenario: job.scenario }, async (pct) => { say(`P ${pct}`); }, async (ms) => { await new Promise((r) => setTimeout(r, ms)); });
    say(`RESULT ${JSON.stringify({ path: out.path, mime: out.mime })}`); process.exit(0);
  } catch (e) {
    const code = e instanceof SyntheticFailure ? e.code : "WORKER_ERROR";
    say(`FAIL ${JSON.stringify({ code, message: e instanceof Error ? e.message.slice(0, 200) : "failed" })}`); process.exit(1);
  }
}
