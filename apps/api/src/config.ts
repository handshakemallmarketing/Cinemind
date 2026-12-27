// What a real (not development) server needs from its environment, checked in one place so a mistake stops the start with a
// sentence an owner can act on, instead of showing up later as a sign-in that quietly does not work. Nothing here prints a value:
// the database address and the sign-in secret may hold passwords.
import { oidcFromEnv, type Oidc } from "./oidc";
import { anyR2Set, r2ConfigFromEnv, R2ConfigError, type R2Config } from "./r2-config";

export type ServerConfig = { databaseUrl: string; host: string; port: number; storage: { kind: "folder"; dir: string } | { kind: "r2"; r2: R2Config }; appOrigin?: string; oidc?: Oidc; writerKey?: string };
export class ConfigError extends Error {}

// The live writer's key. Only its presence is ever shown; a wrong one is described without quoting it.
export function readWriterKey(env: Record<string, string | undefined>): string | undefined {
  const k = env.WRITER_API_KEY;
  if (k === undefined || k === "") return undefined;
  if (k.length < 20 || k.length > 400 || /\s/.test(k)) throw new ConfigError("WRITER_API_KEY is not a usable key: it must be 20 to 400 characters with no spaces. Remove it to run without a live writer.");
  return k;
}

export function loadServerConfig(env: Record<string, string | undefined>): ServerConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new ConfigError("DATABASE_URL is not set. It must be the address of the database for the app's own account.");
  let user = "";
  try { user = decodeURIComponent(new URL(databaseUrl).username); } catch { throw new ConfigError("DATABASE_URL is not a valid database address."); }
  // Row-level security is what keeps one company's films from another's, and a superuser account walks straight past it.
  if (["postgres", "root", "admin"].includes(user.toLowerCase())) throw new ConfigError("DATABASE_URL uses an administrator account, which ignores company separation. Use the app's own database account.");
  // Files go either to a folder on this machine (trying it out) or to a Cloudflare R2 bucket. Setting both is refused rather than
  // quietly choosing one, because the one that is ignored would look configured.
  const storeDir = env.STORE_DIR?.trim() || undefined;
  let storage: ServerConfig["storage"];
  if (anyR2Set(env)) {
    if (storeDir) throw new ConfigError("Both STORE_DIR and the R2 settings are set. Use one: remove STORE_DIR to keep files in R2, or remove the R2 settings to keep them in a folder.");
    try { storage = { kind: "r2", r2: r2ConfigFromEnv(env) }; } catch (e) { if (e instanceof R2ConfigError) throw new ConfigError(`${e.message}. R2 needs R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, all four.`); throw e; }
  } else {
    if (!storeDir) throw new ConfigError("Nowhere to keep uploaded files. Set STORE_DIR (a folder, for trying it out) or the four R2 settings (a Cloudflare R2 bucket).");
    storage = { kind: "folder", dir: storeDir };
  }
  const host = env.HOST ?? "127.0.0.1";
  const port = env.PORT ? Number(env.PORT) : 4000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("PORT must be a whole number from 1 to 65535.");

  let oidc: Oidc | undefined;
  try { oidc = oidcFromEnv(env); } catch (e) { throw new ConfigError((e as Error).message); }
  let appOrigin: string | undefined;
  if (oidc) {
    if (!env.APP_ORIGIN) throw new ConfigError("APP_ORIGIN is not set. With sign-in on it must be the studio's own address, for example https://studio.example.com, so requests from other websites are refused.");
    let u: URL;
    try { u = new URL(env.APP_ORIGIN); } catch { throw new ConfigError("APP_ORIGIN is not a valid address."); }
    // Plain http is allowed for one case only: trying it on your own machine. Browsers treat localhost as safe for the session cookie,
    // and the provider accepts localhost return addresses. The check is on the parsed host, so "localhost.evil.test" or "localhost@evil.test" do not pass.
    const onThisMachine = u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
    if (u.protocol !== "https:" && !onThisMachine) throw new ConfigError("APP_ORIGIN must start with https:// (plain http is only allowed for localhost or 127.0.0.1, to try it on your own machine).");
    // An http address is only for this machine, so the server must not also be listening to other machines.
    if (onThisMachine && !["127.0.0.1", "localhost", "::1"].includes(host)) throw new ConfigError("With a plain http APP_ORIGIN the server must listen only on this machine; set HOST to 127.0.0.1.");
    if (u.pathname !== "/" || u.search || u.hash) throw new ConfigError("APP_ORIGIN must be just the address, with no path, for example https://studio.example.com.");
    appOrigin = u.origin;
    // The provider sends people back to this address; if it were another site, a sign-in could be completed somewhere we do not control.
    if (new URL(env.OIDC_REDIRECT_URI!).origin !== appOrigin) throw new ConfigError("OIDC_REDIRECT_URI must be on the same address as APP_ORIGIN.");
  }
  // Test sessions (Bearer test:...) are deliberately not readable from the environment: they exist only in the dev server.
  const writerKey = readWriterKey(env);
  return { databaseUrl, host, port, storage, appOrigin, oidc, writerKey };
}
