import { readFileSync } from "node:fs";

// CM-009A (CM-R44): everything the runnable worker needs, read from its environment, checked before it does anything, and nothing else. The worker
// holds ONE credential (a short-lived token it re-reads from a file, so it can be rotated without a restart). It must hold no database address or
// password, no storage account key, no token-signing key and no server-side origin secret: a process that has any of those is refused at startup,
// because a worker is meant to be replaceable and possibly compromised.
export class ConfigRefused extends Error {}
export const FORBIDDEN_ENV = ["DATABASE_URL", "DATABASE_PRIVATE_URL", "DATABASE_PUBLIC_URL", "POSTGRES_URL", "PGHOST", "PGPASSWORD", "PGUSER", "PGDATABASE", "PGPASSFILE",
  "R2_SECRET_ACCESS_KEY", "R2_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID", "CM_WORKER_SIGNING_KEYS", "CM_ORIGIN_SECRETS", "CM_ACCESS_JWKS", "CM_BACKUP_KEY", "TENANT_ID"] as const;
export type WorkerConfig = {
  controlUrl: string; tokenFile: string; accessIdFile?: string; accessSecretFile?: string; originSecretFile?: string;
  name: string; vramGb: number; kinds: string[]; heartbeatMs: number; idleMs: number; shutdownMs: number; pollMs: number; termGraceMs: number; killGraceMs: number;
  scenario: string; testFsDir?: string;
};
const int = (env: NodeJS.ProcessEnv, k: string, d: number, lo: number, hi: number) => { const raw = env[k]; if (raw === undefined || raw === "") return d; const n = Number(raw); if (!Number.isInteger(n) || n < lo || n > hi) throw new ConfigRefused(`${k} must be a whole number from ${lo} to ${hi}.`); return n; };
const isLoopback = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";

export function loadWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  const held = FORBIDDEN_ENV.filter((k) => env[k] !== undefined && env[k] !== "");
  if (held.length) throw new ConfigRefused(`This process must not hold ${held.join(", ")}. A worker has a token and nothing else; remove ${held.length === 1 ? "it" : "them"} from its environment.`);
  const raw = env.CM_CONTROL_URL; if (!raw) throw new ConfigRefused("CM_CONTROL_URL is not set.");
  let u: URL; try { u = new URL(raw); } catch { throw new ConfigRefused("CM_CONTROL_URL is not a web address."); }
  if (u.username || u.password || u.search || u.hash) throw new ConfigRefused("CM_CONTROL_URL must be a plain address with no sign-in details in it.");
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname) && env.CM_ALLOW_LOOPBACK_HTTP === "1")) throw new ConfigRefused("CM_CONTROL_URL must be https. (Plain http is allowed only to this same machine, and only when CM_ALLOW_LOOPBACK_HTTP=1.)");
  if (env.CM_WORKER_TOKEN) throw new ConfigRefused("Put the token in a file and set CM_WORKER_TOKEN_FILE. A token in the environment shows up in process listings and crash dumps.");
  const tokenFile = env.CM_WORKER_TOKEN_FILE; if (!tokenFile) throw new ConfigRefused("CM_WORKER_TOKEN_FILE is not set.");
  try { if (!readFileSync(tokenFile, "utf8").trim()) throw new Error("empty"); } catch { throw new ConfigRefused("CM_WORKER_TOKEN_FILE cannot be read, or is empty."); }
  const name = env.CM_WORKER_NAME ?? ""; if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(name)) throw new ConfigRefused("CM_WORKER_NAME must be 2 to 41 characters: lowercase letters, digits and hyphens.");
  const kinds = (env.CM_WORKER_KINDS ?? "text,image,text_to_video").split(",").map((s) => s.trim()).filter(Boolean);
  const allowed = new Set(["text", "image", "image_edit", "text_to_video", "image_to_video", "video_extension"]); if (!kinds.length || kinds.some((k) => !allowed.has(k))) throw new ConfigRefused("CM_WORKER_KINDS names a kind of work this system does not have.");
  const scenario = env.CM_WORKER_SCENARIO ?? "ok";
  if (!["ok", "fail", "slow", "stubborn"].includes(scenario)) throw new ConfigRefused("CM_WORKER_SCENARIO must be ok, fail, slow or stubborn.");
  if ((scenario === "stubborn" || env.CM_TEST_FS_STORAGE_DIR) && env.CM_TEST_SCENARIOS !== "1") throw new ConfigRefused("That setting exists only for tests (CM_TEST_SCENARIOS=1) and is refused otherwise.");
  return {
    controlUrl: u.origin + u.pathname.replace(/\/$/, ""), tokenFile, accessIdFile: env.CM_ACCESS_CLIENT_ID_FILE, accessSecretFile: env.CM_ACCESS_CLIENT_SECRET_FILE, originSecretFile: env.CM_ORIGIN_SECRET_FILE,
    name, vramGb: int(env, "CM_WORKER_VRAM_GB", 24, 1, 1024), kinds, heartbeatMs: int(env, "CM_HEARTBEAT_MS", 5000, 200, 60_000), idleMs: int(env, "CM_IDLE_MS", 1000, 50, 60_000),
    shutdownMs: int(env, "CM_SHUTDOWN_MS", 30_000, 100, 600_000), pollMs: int(env, "CM_POLL_MS", 1000, 50, 30_000), termGraceMs: int(env, "CM_TERM_GRACE_MS", 5000, 50, 60_000), killGraceMs: int(env, "CM_KILL_GRACE_MS", 5000, 50, 60_000),
    scenario, testFsDir: env.CM_TEST_FS_STORAGE_DIR,
  };
}
