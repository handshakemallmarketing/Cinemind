import { afterEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import type { FastifyRequest } from "fastify";
import { buildServer } from "../../apps/api/src/server";
import { sessionFromRequest } from "../../apps/api/src/auth";
import { assertIsolatedDevReset } from "../../apps/api/src/dev-safety";

const owner = "postgres://postgres@127.0.0.1:54329/cinemind_dev";
const app = "postgres://cinemind_app@127.0.0.1:54329/cinemind_dev";
afterEach(() => vi.unstubAllEnvs());

describe("CM-D10: isolated development safety", () => {
  it("refuses destructive development initialization without a deliberate opt-in and in production", () => {
    expect(() => assertIsolatedDevReset({}, owner, app)).toThrow(/explicit isolated/);
    expect(() => assertIsolatedDevReset({ NODE_ENV: "production", CINEMIND_ISOLATED_DEV: "1" }, owner, app)).toThrow(/disabled in production/);
  });
  it("refuses nonlocal targets, different databases, connection overrides and mismatched clusters", () => {
    const env = { NODE_ENV: "test", CINEMIND_ISOLATED_DEV: "1" };
    for (const bad of [owner.replace("127.0.0.1", "remote.example"), owner.replace("cinemind_dev", "cinemind_prod"), `${owner}?host=remote.example`, owner.replace("54329", "5432")]) {
      expect(() => assertIsolatedDevReset(env, bad, app)).toThrow();
    }
    expect(() => assertIsolatedDevReset(env, owner, app)).not.toThrow();
    expect(() => assertIsolatedDevReset(env, "postgres://postgres@%2Ftmp:54329/cinemind_dev", "postgres://cinemind_app@%2Ftmp:54329/cinemind_dev")).not.toThrow();
  });
  it("refuses startup with test sessions in production and never accepts a test bearer there", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await expect(buildServer({ pool: {} as Pool, allowTestSessions: true })).rejects.toThrow(/disabled in production/);
    const req = { headers: { authorization: "Bearer test:00000000-0000-0000-0000-0000000000a1:00000000-0000-0000-0000-0000000000a2" } } as FastifyRequest;
    expect(sessionFromRequest(req, true)).toBeNull();
    vi.stubEnv("NODE_ENV", "test");
    expect(sessionFromRequest(req, true)).not.toBeNull();
  });
});
