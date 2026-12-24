// What a real (not development) server needs from its environment, checked in one place so a mistake stops the start with a
// sentence an owner can act on, instead of showing up later as a sign-in that quietly does not work. Nothing here prints a value:
// the database address and the sign-in secret may hold passwords.
import { oidcFromEnv, type Oidc } from "./oidc";

export type ServerConfig = { databaseUrl: string; host: string; port: number; storeDir: string; appOrigin?: string; oidc?: Oidc };
export class ConfigError extends Error {}

export function loadServerConfig(env: Record<string, string | undefined>): ServerConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new ConfigError("DATABASE_URL is not set. It must be the address of the database for the app's own account.");
  let user = "";
  try { user = decodeURIComponent(new URL(databaseUrl).username); } catch { throw new ConfigError("DATABASE_URL is not a valid database address."); }
  // Row-level security is what keeps one company's films from another's, and a superuser account walks straight past it.
  if (["postgres", "root", "admin"].includes(user.toLowerCase())) throw new ConfigError("DATABASE_URL uses an administrator account, which ignores company separation. Use the app's own database account.");
  const storeDir = env.STORE_DIR;
  if (!storeDir) throw new ConfigError("STORE_DIR is not set. It is the folder where uploaded files are kept until an object store is chosen.");
  const port = env.PORT ? Number(env.PORT) : 4000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ConfigError("PORT must be a whole number from 1 to 65535.");

  let oidc: Oidc | undefined;
  try { oidc = oidcFromEnv(env); } catch (e) { throw new ConfigError((e as Error).message); }
  let appOrigin: string | undefined;
  if (oidc) {
    if (!env.APP_ORIGIN) throw new ConfigError("APP_ORIGIN is not set. With sign-in on it must be the studio's own address, for example https://studio.example.com, so requests from other websites are refused.");
    let u: URL;
    try { u = new URL(env.APP_ORIGIN); } catch { throw new ConfigError("APP_ORIGIN is not a valid address."); }
    if (u.protocol !== "https:") throw new ConfigError("APP_ORIGIN must start with https://.");
    if (u.pathname !== "/" || u.search || u.hash) throw new ConfigError("APP_ORIGIN must be just the address, with no path, for example https://studio.example.com.");
    appOrigin = u.origin;
    // The provider sends people back to this address; if it were another site, a sign-in could be completed somewhere we do not control.
    if (new URL(env.OIDC_REDIRECT_URI!).origin !== appOrigin) throw new ConfigError("OIDC_REDIRECT_URI must be on the same address as APP_ORIGIN.");
  }
  // Test sessions (Bearer test:...) are deliberately not readable from the environment: they exist only in the dev server.
  return { databaseUrl, host: env.HOST ?? "127.0.0.1", port, storeDir, appOrigin, oidc };
}
