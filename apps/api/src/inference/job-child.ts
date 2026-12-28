import { runSynthetic, SyntheticFailure, type Scenario, type SyntheticKind } from "./synthetic-provider";

// CM-009A: the one process that does a job's actual work, started by the worker and nothing else. It receives the job on standard input and a nearly
// empty environment (the worker's token, control address and every other secret stay in the parent). It reports on standard output, one line each:
//   P <percent>            progress
//   RESULT {"path","mime"} finished; the parent reads the file
//   FAIL {"code","message"} the provider refused
// "stubborn" exists to test a process that ignores a polite stop; it is refused unless CM_TEST_SCENARIOS=1, which no deployment sets.
const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const job = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { requestId: string; requestHash: string; kind: SyntheticKind; payload: Record<string, unknown>; scenario: Scenario | "stubborn" };
// If the worker that started this process disappears (is killed, crashes, loses its machine), this process must not carry on alone.
const parent = process.ppid;
setInterval(() => { if (process.ppid !== parent) process.exit(1); }, 300).unref();
const say = (s: string) => process.stdout.write(s + "\n");
if (job.scenario === "stubborn") {
  if (process.env.CM_TEST_SCENARIOS !== "1") { say(`FAIL ${JSON.stringify({ code: "WORKER_ERROR", message: "test scenario not allowed" })}`); process.exit(1); }
  process.on("SIGTERM", () => say("ignoring SIGTERM"));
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
