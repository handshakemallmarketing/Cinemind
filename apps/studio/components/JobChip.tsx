export type Job = { id: string; status: string; attempts: number; max_attempts: number; simulated: boolean; last_error: string | null };

// Plain words for where a take's job is. Every job here is simulated, and the board says so beside each one.
const WORDS: Record<string, string> = { queued: "Waiting to run", leased: "Running", submitted: "Running", succeeded: "Finished", failed: "Failed, will try again", cancelled: "Cancelled", dead: "Stopped, needs a look" };

export function JobChip({ job }: { job: Job | null }) {
  if (!job) return <span className="chip">No job started</span>;
  const bad = job.status === "dead" || job.status === "failed";
  return <span className={`chip ${job.simulated ? "sim" : ""} ${bad ? "fail" : job.status === "succeeded" ? "pass" : ""}`} title={job.last_error ?? undefined}>{job.simulated ? "Simulated: " : ""}{WORDS[job.status] ?? job.status}</span>;
}
