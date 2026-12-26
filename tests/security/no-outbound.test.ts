import { describe, it, expect, beforeAll, afterAll } from "vitest";
import net from "node:net";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { FsStorage } from "../../apps/api/src/storage";
import { createHash } from "node:crypto";
import { media } from "../../apps/api/test/media-fixtures";
import { freshDb } from "../../packages/db/test/helpers";
import { buildServer } from "../../apps/api/src/server";

// Deny rule (allow-list: this machine only, by name, loopback address or unix socket): any socket to a host other than this machine is recorded and refused.
const attempts: string[] = [];
const realConnect = net.Socket.prototype.connect;
function isLocal(host: unknown) { return host === undefined || host === "localhost" || host === "127.0.0.1" || host === "::1"; }
beforeAll(() => {
  (net.Socket.prototype as any).connect = function (...args: any[]) {
    // Node's own net.createConnection passes its arguments as one normalized array: [options, callback].
    const a = Array.isArray(args[0]) ? args[0][0] : args[0];
    const isPath = typeof a === "string" || (a && typeof a === "object" && "path" in a);
    const host = isPath ? undefined : typeof a === "object" ? a.host : args[1];
    if (!isLocal(host)) { attempts.push(String(host)); throw new Error(`outbound connection blocked: ${host}`); }
    return realConnect.apply(this, args as any);
  };
});
afterAll(() => { net.Socket.prototype.connect = realConnect; });

describe("zero-spend guarantee (M1)", () => {
  it("makes no outbound connection while creating a project, script and asset", async () => {
    const { owner, app } = await freshDb();
    const t = (await owner.query("INSERT INTO tenants(name) VALUES ('T') RETURNING id")).rows[0].id;
    const p = "00000000-0000-0000-0000-0000000000c1";
    await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner')", [t, p]);
    const store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-noout-")));
    const srv = await buildServer({ pool: app, allowTestSessions: true, storage: store });
    const h = { authorization: `Bearer test:${t}:${p}` };
    const proj = (await srv.inject({ method: "POST", url: "/v1/projects", headers: h, payload: { brief: "b" } })).json();
    await srv.inject({ method: "POST", url: `/v1/projects/${proj.id}/scripts`, headers: h, payload: { content: "INT. ROOM", base_revision: 0 } });
    // A real PNG, because the decoder now rejects bytes that are not valid media.
    const data = media("png", 99);
    const up = (await srv.inject({ method: "POST", url: "/v1/assets/uploads", headers: h, payload: { mime: "image/png", bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") } })).json();
    await store.putBytes(up.object_key, data);
    expect((await srv.inject({ method: "POST", url: `/v1/assets/uploads/${up.upload_id}/complete`, headers: h })).statusCode).toBe(201);
    await srv.close(); await owner.end(); await app.end();
    expect(attempts).toEqual([]);
  });
  it("proves the deny rule itself works, including through net.createConnection", () => {
    expect(() => new net.Socket().connect({ host: "example.com", port: 443 })).toThrow(/blocked/);
    expect(() => net.createConnection({ host: "example.org", port: 443 })).toThrow(/blocked/);
    attempts.length = 0;
  });
  it("has no paid-provider hostnames anywhere in the source", () => {
    const banned = /runwayml\.com|byteplus|klingai|heygen\.com|elevenlabs\.io|aiplatform\.googleapis/i;
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        if (["node_modules", ".git", ".next", ".superpowers", "docs"].includes(f)) continue;
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|sql|json|yml)$/.test(f) && f !== "no-outbound.test.ts" && banned.test(readFileSync(p, "utf8"))) hits.push(p);
      }
    };
    walk(process.cwd());
    expect(hits).toEqual([]);
  });
});
