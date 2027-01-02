import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// CM-009A (CM-R44, CM-R49): runs a job in a child process the worker can actually stop. A stop is: ask politely (SIGTERM to the whole process group), wait a
// bounded time, then SIGKILL the group, wait again, and look. What comes back is what THIS host observed about ITS child. It is a report, not proof the API can
// check, and it says nothing about anything the child may have started elsewhere or what a provider is charging.
export type Termination = "exited_after_request" | "killed_after_grace" | "could_not_stop";
// parentPid is added by runInChild: the child must know WHICH process is its worker, because by the time a slow start-up reads its own parent it may already have been orphaned.
export type JobSpec = { requestId: string; requestHash: string; kind: string; payload: Record<string, unknown>; scenario: string };
export type Outcome<S> = { done: { path: string; mime: string } } | { failed: { code: string; message: string } } | { stopped: S; termination: Termination };
export const childEnv = (): Record<string, string> => { const e: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" }; for (const k of ["HOME", "TMPDIR", "CM_TEST_SCENARIOS"]) if (process.env[k]) e[k] = process.env[k]!; return e; };

// The job's process group, not only the process we started: a job can leave helpers behind (the synthetic provider runs ffmpeg), and a stop that only counted the
// first process would report "stopped" while one of them kept running. kill(-pid, 0) says whether any member of the group is still there.
const groupAlive = (pid: number) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
const groupGone = async (pid: number, ms: number) => { const end = Date.now() + Math.max(0, ms); while (groupAlive(pid)) { if (Date.now() >= end) return false; await new Promise((r) => setTimeout(r, 25)); } return true; };
export async function runInChild<S>(job: JobSpec, o: { poll: () => Promise<S | null>; pollMs?: number; termGraceMs?: number; killGraceMs?: number; onLine?: (l: string) => void; childFile?: string }): Promise<Outcome<S>> {
  const file = o.childFile ?? fileURLToPath(new URL("./job-child.ts", import.meta.url));
  const child = spawn(process.execPath, file.endsWith(".ts") ? ["--import", "tsx", file] : [file], { detached: true, stdio: ["pipe", "pipe", "pipe"], env: childEnv() });
  const pid = child.pid!;
  let exited = false; let code: number | null = null;
  const exitP = new Promise<void>((res) => child.once("exit", (c) => { exited = true; code = c; res(); }));
  child.stdin.end(JSON.stringify({ ...job, parentPid: process.pid })); child.stderr.resume();
  let buf = "", result: { path: string; mime: string } | null = null, failed: { code: string; message: string } | null = null;
  child.stdout.on("data", (d) => { buf += String(d); let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); o.onLine?.(line);
    if (line.startsWith("RESULT ")) { try { result = JSON.parse(line.slice(7)); } catch { /* ignored */ } } else if (line.startsWith("FAIL ")) { try { failed = JSON.parse(line.slice(5)); } catch { /* ignored */ } } } });
  const groupKill = (sig: NodeJS.Signals) => { try { process.kill(-pid, sig); } catch { try { child.kill(sig); } catch { /* already gone */ } } };
  const waitExit = (ms: number) => Promise.race([exitP.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
  try {
    while (!exited) {
      const stop = await Promise.race([o.poll(), exitP.then(() => null)]);
      if (stop !== null && !exited) {
        const t0 = Date.now(), term = o.termGraceMs ?? 3000;
        groupKill("SIGTERM");
        // Polite stop: the first process AND everything it started must be gone inside the grace period. Anything left is killed, and that is what is reported.
        if ((await waitExit(term)) && (await groupGone(pid, term - (Date.now() - t0)))) return { stopped: stop, termination: "exited_after_request" };
        groupKill("SIGKILL");
        if ((await waitExit(o.killGraceMs ?? 3000)) && (await groupGone(pid, o.killGraceMs ?? 3000))) return { stopped: stop, termination: "killed_after_grace" };
        return { stopped: stop, termination: "could_not_stop" };
      }
      if (exited) break;
      await Promise.race([exitP, new Promise((r) => setTimeout(r, o.pollMs ?? 500))]);
    }
  } finally { if (!exited) groupKill("SIGKILL"); }
  await exitP;
  if (groupAlive(pid)) { groupKill("SIGKILL"); await groupGone(pid, 3000); }                 // a job that ended on its own does not leave helpers running either
  if (result) return { done: result };
  if (failed) return { failed };
  return { failed: { code: "WORKER_ERROR", message: `The job process ended without a result (exit ${code}).` } };
}
