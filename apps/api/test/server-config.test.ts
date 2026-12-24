import { describe, it, expect } from "vitest";
import { loadServerConfig, ConfigError } from "../src/config";
import { Oidc } from "../src/oidc";

const base = { DATABASE_URL: "postgres://cinemind_app:pw@db.example.test:5432/cinemind", STORE_DIR: "/var/lib/cinemind" };
const sign = { OIDC_ISSUER: "https://films.eu.auth0.com/", OIDC_CLIENT_ID: "id", OIDC_CLIENT_SECRET: "s", OIDC_REDIRECT_URI: "https://studio.example.test/api/v1/auth/callback", APP_ORIGIN: "https://studio.example.test" };
const bad = (env: Record<string, string | undefined>, re: RegExp) => { let e: unknown; try { loadServerConfig(env); } catch (x) { e = x; } expect(e).toBeInstanceOf(ConfigError); expect((e as Error).message).toMatch(re); };

describe("the real server's settings", () => {
  it("start with sign-in off when none is set, and with it on when all are", () => {
    const off = loadServerConfig(base); expect(off.oidc).toBeUndefined(); expect([off.host, off.port]).toEqual(["127.0.0.1", 4000]);
    const on = loadServerConfig({ ...base, ...sign }); expect(on.oidc?.cfg.issuer).toBe("https://films.eu.auth0.com/"); expect(on.appOrigin).toBe("https://studio.example.test");
  });
  it("stop, in words, when the database or store is missing", () => {
    bad({ STORE_DIR: "x" }, /DATABASE_URL is not set/); bad({ DATABASE_URL: base.DATABASE_URL }, /STORE_DIR is not set/); bad({ ...base, DATABASE_URL: "nonsense" }, /not a valid database address/);
  });
  it("refuse an administrator database account, which ignores company separation", () => {
    for (const u of ["postgres", "Postgres", "root", "admin"]) bad({ ...base, DATABASE_URL: `postgres://${u}@db.example.test/cinemind` }, /administrator account/);
  });
  it("refuse a port that is not one", () => { for (const p of ["0", "70000", "abc", "1.5"]) bad({ ...base, PORT: p }, /PORT/); });
  it("need the studio's address, as https with no path, when sign-in is on", () => {
    bad({ ...base, ...sign, APP_ORIGIN: undefined }, /APP_ORIGIN is not set/);
    bad({ ...base, ...sign, APP_ORIGIN: "http://studio.example.test" }, /https/);
    bad({ ...base, ...sign, APP_ORIGIN: "https://studio.example.test/app" }, /no path/);
    bad({ ...base, ...sign, APP_ORIGIN: "studio" }, /not a valid address/);
  });
  it("refuse a sign-in return address on any other site", () => {
    bad({ ...base, ...sign, OIDC_REDIRECT_URI: "https://evil.example.test/api/v1/auth/callback" }, /same address as APP_ORIGIN/);
  });
  it("pass on a half-set sign-in and an insecure provider as errors, not crashes", () => {
    bad({ ...base, OIDC_ISSUER: sign.OIDC_ISSUER }, /half set up/);
    bad({ ...base, ...sign, OIDC_ISSUER: "http://films.example.test/" }, /https/);
  });
  it("never read test sessions from the environment", () => {
    const c = loadServerConfig({ ...base, ALLOW_TEST_SESSIONS: "1", allowTestSessions: "true" }) as Record<string, unknown>;
    expect(Object.keys(c).sort()).toEqual(["appOrigin", "databaseUrl", "host", "oidc", "port", "storeDir"]);
  });
  it("never put a password or secret in an error message", () => {
    // Each of these stops the start; the second is half-set sign-in, which passes the provider's own message through.
    for (const env of [{ ...base, DATABASE_URL: "postgres://postgres:hunter2@db.example.test/x" }, { ...base, DATABASE_URL: "postgres://app:hunter2@[not-an-address/x" }, { ...base, OIDC_CLIENT_SECRET: "hunter2" }, { ...base, ...sign, OIDC_CLIENT_SECRET: "hunter2", OIDC_ISSUER: "http://films.example.test/" }]) {
      let msg = ""; try { loadServerConfig(env); } catch (e) { msg = (e as Error).message; }
      expect(msg).not.toBe(""); expect(msg).not.toContain("hunter2");
    }
  });
});

describe("a provider that writes its address with a closing slash", () => {
  const disc = (issuer: string) => async () => new Response(JSON.stringify({ issuer, authorization_endpoint: "https://p.test/a", token_endpoint: "https://p.test/t", jwks_uri: "https://p.test/k" }));
  const mk = (issuer: string, said: string) => new Oidc({ issuer, clientId: "c", redirectUri: "https://s.test/cb", fetch: disc(said) as unknown as typeof fetch });
  it("is accepted configured with the slash, and refused without it with a sentence that says why", async () => {
    await expect(mk("https://films.test/", "https://films.test/").discovery()).resolves.toBeTruthy();
    await expect(mk("https://films.test", "https://films.test/").discovery()).rejects.toThrow(/writes it with a closing slash, so configure it exactly that way/);
    await expect(mk("https://films.test/", "https://films.test").discovery()).rejects.toThrow(/writes it without a closing slash, so configure it exactly that way/);
    await expect(mk("https://films.test/", "https://other.test/").discovery()).rejects.toThrow(/^issuer in discovery does not match the configured issuer$/);
  });
});
