import { describe, it, expect } from "vitest";
import { loadServerConfig, ConfigError } from "../src/config";
import { Oidc } from "../src/oidc";

const base = { DATABASE_URL: "postgres://cinemind_app:pw@db.example.test:5432/cinemind", STORE_DIR: "/var/lib/cinemind" };
const sign = { OIDC_ISSUER: "https://films.eu.auth0.com/", OIDC_CLIENT_ID: "id", OIDC_CLIENT_SECRET: "s", OIDC_REDIRECT_URI: "https://studio.example.test/api/v1/auth/callback", APP_ORIGIN: "https://studio.example.test" };
const bad = (env: Record<string, string | undefined>, re: RegExp) => { let e: unknown; try { loadServerConfig(env); } catch (x) { e = x; } expect(e).toBeInstanceOf(ConfigError); expect((e as Error).message).toMatch(re); };

describe("the live writer key setting", () => {
  // Built from pieces so no key-shaped text sits in the source: this is a made-up value, never a real key.
const KEY = ["made-up", "test", "value", "0123456789abcdef"].join("-");
  it("is optional, and a usable one is kept", () => {
    expect(loadServerConfig(base).writerKey).toBeUndefined();
    expect(loadServerConfig({ ...base, WRITER_API_KEY: "" }).writerKey).toBeUndefined();
    expect(loadServerConfig({ ...base, WRITER_API_KEY: KEY }).writerKey).toBe(KEY);
  });
  it("stops the start, without quoting the value, when it is too short, too long or has a space", () => {
    for (const k of ["short-key", "x".repeat(401), "has a space in it 0123456789"]) {
      let e: unknown; try { loadServerConfig({ ...base, WRITER_API_KEY: k }); } catch (x) { e = x; }
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toMatch(/WRITER_API_KEY/);
      expect((e as Error).message).not.toContain(k);
    }
  });
});

describe("the real server's settings", () => {
  it("start with sign-in off when none is set, and with it on when all are", () => {
    const off = loadServerConfig(base); expect(off.oidc).toBeUndefined(); expect([off.host, off.port]).toEqual(["127.0.0.1", 4000]);
    const on = loadServerConfig({ ...base, ...sign }); expect(on.oidc?.cfg.issuer).toBe("https://films.eu.auth0.com/"); expect(on.appOrigin).toBe("https://studio.example.test");
  });
  it("stop, in words, when the database or store is missing", () => {
    bad({ STORE_DIR: "x" }, /DATABASE_URL is not set/); bad({ DATABASE_URL: base.DATABASE_URL }, /Nowhere to keep uploaded files/); bad({ ...base, DATABASE_URL: "nonsense" }, /not a valid database address/);
  });
  it("refuse an administrator database account, which ignores company separation", () => {
    for (const u of ["postgres", "Postgres", "root", "admin"]) bad({ ...base, DATABASE_URL: `postgres://${u}@db.example.test/cinemind` }, /administrator account/);
  });
  it("refuse a port that is not one", () => { for (const p of ["0", "70000", "abc", "1.5"]) bad({ ...base, PORT: p }, /PORT/); });
  it("need the studio's address, as https with no path, when sign-in is on", () => {
    bad({ ...base, ...sign, APP_ORIGIN: undefined }, /APP_ORIGIN is not set/);
    bad({ ...base, ...sign, APP_ORIGIN: "http://studio.example.test" }, /plain http is only allowed for localhost/);
    bad({ ...base, ...sign, APP_ORIGIN: "https://studio.example.test/app" }, /no path/);
    bad({ ...base, ...sign, APP_ORIGIN: "studio" }, /not a valid address/);
  });
  it("allow plain http for this machine only, on both the studio's address and its return address", () => {
    for (const o of ["http://localhost:3000", "http://127.0.0.1:3000"]) {
      const c = loadServerConfig({ ...base, ...sign, APP_ORIGIN: o, OIDC_REDIRECT_URI: `${o}/api/v1/auth/callback` });
      expect(c.appOrigin).toBe(o); expect(c.oidc?.cfg.issuer).toBe(sign.OIDC_ISSUER);
    }
  });
  it("refuse plain http for anything that only looks like this machine", () => {
    for (const o of ["http://localhost.evil.test", "http://127.0.0.1.evil.test", "http://localhost@evil.test", "http://evil.test/localhost", "http://0.0.0.0:3000", "http://[::1]:3000", "http://localhost.:3000"])
      bad({ ...base, ...sign, APP_ORIGIN: o, OIDC_REDIRECT_URI: `${o}/cb` }, /plain http is only allowed|no path|not a valid/);
  });
  it("still keep the return address on the studio's own address when that is a localhost one", () => {
    for (const r of ["https://evil.example.test/cb", "http://localhost:4000/cb", "http://127.0.0.1:3000/cb"])
      bad({ ...base, ...sign, APP_ORIGIN: "http://localhost:3000", OIDC_REDIRECT_URI: r }, /same address as APP_ORIGIN/);
  });
  it("keep the provider itself on https even when the studio is on this machine", () => {
    bad({ ...base, ...sign, APP_ORIGIN: "http://localhost:3000", OIDC_REDIRECT_URI: "http://localhost:3000/cb", OIDC_ISSUER: "http://dev.example.test/" }, /https/);
  });
  it("keep a plain-http studio from being reached by other machines", () => {
    const e = { ...base, ...sign, APP_ORIGIN: "http://localhost:3000", OIDC_REDIRECT_URI: "http://localhost:3000/cb" };
    bad({ ...e, HOST: "0.0.0.0" }, /listen only on this machine/); bad({ ...e, HOST: "192.168.1.5" }, /listen only on this machine/);
    expect(loadServerConfig({ ...e, HOST: "localhost" }).host).toBe("localhost");
    // https with a public listener is unaffected
    expect(loadServerConfig({ ...base, ...sign, HOST: "0.0.0.0" }).host).toBe("0.0.0.0");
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
    expect(Object.keys(c).sort()).toEqual(["appOrigin", "databaseUrl", "host", "oidc", "port", "storage", "writerKey"]);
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

  describe("where files are kept", () => {
    const r2 = { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_BUCKET: "films-test", R2_ACCESS_KEY_ID: "AKIDEXAMPLE", R2_SECRET_ACCESS_KEY: "hunter2-not-real" };
    const { STORE_DIR: _, ...noFolder } = base;
    it("is a folder when STORE_DIR is set, and an R2 bucket when the four R2 settings are", () => {
      expect(loadServerConfig(base).storage).toEqual({ kind: "folder", dir: "/var/lib/cinemind" });
      expect(loadServerConfig({ ...noFolder, ...r2 }).storage).toEqual({ kind: "r2", r2: { accountId: r2.R2_ACCOUNT_ID, bucket: "films-test", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "hunter2-not-real" } });
    });
    it("refuses both at once, instead of quietly choosing one", () => { bad({ ...base, ...r2 }, /Both STORE_DIR and the R2 settings are set/); });
    it("treats an empty STORE_DIR as not set", () => {
      expect(loadServerConfig({ ...noFolder, ...r2, STORE_DIR: "  " }).storage.kind).toBe("r2");
      bad({ ...noFolder, STORE_DIR: "" }, /Nowhere to keep uploaded files/);
    });
    it("refuses half of R2, naming the missing setting", () => {
      for (const name of Object.keys(r2)) bad({ ...noFolder, ...r2, [name]: undefined }, new RegExp(`${name} is not set`));
      bad({ ...noFolder, R2_BUCKET: "films-test" }, /R2_ACCOUNT_ID is not set/);
    });
    it("refuses an account id or bucket name that cannot be right", () => {
      bad({ ...noFolder, ...r2, R2_ACCOUNT_ID: "nope" }, /32-character account id/); bad({ ...noFolder, ...r2, R2_BUCKET: "Bad_Name" }, /bucket name/);
    });
    it("never puts the R2 key or secret in an error", () => {
      for (const env of [{ ...noFolder, ...r2, R2_BUCKET: "X" }, { ...base, ...r2 }, { ...noFolder, ...r2, R2_ACCOUNT_ID: "hunter2" }, { ...noFolder, R2_SECRET_ACCESS_KEY: "hunter2-not-real" }]) {
        let e: unknown; try { loadServerConfig(env); } catch (x) { e = x; }
        expect(e).toBeInstanceOf(ConfigError); expect(String(e)).not.toContain("hunter2"); expect(String(e)).not.toContain("AKIDEXAMPLE");
      }
    });
  });
});
