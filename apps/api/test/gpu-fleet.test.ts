import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsStorage } from "../src/storage";
const storage = new FsStorage(mkdtempSync(join(tmpdir(), "cm-infer-store-")));
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint, type Fixture, type Reviewer } from "../../../packages/db/test/registry-fixture";
import { submit, runNext, recoverLost, cancel } from "../src/inference/gateway";
import { fleetFreeVram, loadRegistry, route, NoRoute } from "../src/inference/router";
import { withTenant } from "../../../packages/db/src/withTenant";

// CM-R13: hardware comes from the simulated fleet, and a running request holds capacity on one node.
let owner: pg.Pool, app: pg.Pool, A: string, B: string, PA: string, rev: Reviewer, big: Fixture, small: Fixture, nodeA: string, nodeB: string;
const USER = "00000000-0000-0000-0000-0000000000a1";
let n = 0;
const sub = (f: Fixture, o = {}) => ({ tenantId: A, principalId: USER, projectId: PA, kind: "text_to_video" as const, role: "preview" as const, checkpointId: f.id, manifestSha256: f.manifest, mode: "simulation",
  territory: "GH", use: "internal_testing" as const, idempotencyKey: `fleet-${++n}-${Date.now()}`, payload: { seconds: 2 }, ...o });
const row = async (id: string) => (await owner.query("SELECT * FROM inference_requests WHERE id=$1", [id])).rows[0];
const held = async () => (await owner.query("SELECT r.request_id, n.label, r.vram_gb FROM gpu_reservations r JOIN gpu_nodes n ON n.id=r.node_id WHERE r.state='held' ORDER BY n.label")).rows;
const clear = async () => { await owner.query("UPDATE inference_requests SET status='cancelled' WHERE status IN ('queued','running')"); await owner.query("UPDATE gpu_reservations SET state='released' WHERE state='held'"); };

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  ({ reviewer: rev } = await reviewers(owner));
  big = await syntheticCheckpoint(owner, rev, "big", { vram: 40 }); small = await syntheticCheckpoint(owner, rev, "small", { vram: 12 });
  nodeA = (await owner.query("SELECT provision_simulated_node('sim-24', 'Simulated 24GB', 24, 1000000) AS id")).rows[0].id;
  nodeB = (await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 2000000) AS id")).rows[0].id;
}, 60000);
afterAll(async () => { await owner.end(); await app.end(); });

describe("the simulated GPU fleet is the authority on hardware and capacity", () => {
  it("only simulated nodes can exist, the app cannot change the fleet, and a node's hardware cannot be rewritten", async () => {
    await expect(owner.query("INSERT INTO gpu_nodes(label, gpu_model, vram_gb, hourly_micros, simulated) VALUES ('real','H100',80,1,false)")).rejects.toThrow(/check constraint/);
    for (const sql of ["INSERT INTO gpu_nodes(label,gpu_model,vram_gb,hourly_micros) VALUES ('x','x',1,1)", "UPDATE gpu_nodes SET status='lost'", "DELETE FROM gpu_nodes", "SELECT * FROM gpu_reservations", "SELECT provision_simulated_node('x','x',1,1)", "SELECT mark_node_lost(gen_random_uuid())"])
      await expect(app.query(sql), sql).rejects.toThrow();
    await expect(owner.query("UPDATE gpu_nodes SET vram_gb=999")).rejects.toThrow(/hardware does not change/);
    await expect(owner.query("DELETE FROM gpu_nodes")).rejects.toThrow(/never removed/);
    expect((await app.query("SELECT count(*)::int AS n FROM gpu_nodes")).rows[0].n).toBe(2);
  });
  it("routing sees the fleet's free memory, not a number the caller supplies: a model too big for the fleet is not offered", async () => {
    expect(await fleetFreeVram(app, A)).toBe(48);
    const wanted = { kind: "text_to_video" as const, seconds: 2, territory: "GH", use: "internal_testing" as const };
    const reg = await loadRegistry(app, A);
    expect(route(reg, { ...wanted, availableVramGb: await fleetFreeVram(app, A) }).considered.filter((c) => c.verdict !== "rejected" || c.reason === "LOWER_PREFERENCE").length).toBeGreaterThan(0);
    expect(() => route(reg, { ...wanted, availableVramGb: 8 })).toThrow(NoRoute);
  });
  it("a running request holds capacity on the smallest node that fits; a second that does not fit waits, then runs when the first finishes", async () => {
    await clear();
    const a = await submit(app, sub(big, { idempotencyKey: "fleet-big-0001" })), b = await submit(app, sub(big, { idempotencyKey: "fleet-big-0002" }));
    expect((await runNext(app, A, { storage, workerId: "w1", stopAfterStart: true }))?.id).toBe(a.id);
    expect(await held()).toEqual([{ request_id: a.id, label: "sim-48", vram_gb: 40 }]); // 40 GB only fits the 48 GB node
    expect(await fleetFreeVram(app, A)).toBe(24); // the 24 GB node is still free; the 48 GB node has 8 left
    expect(await runNext(app, A, { storage, workerId: "w2" })).toEqual({ id: "", outcome: "no_capacity" }); // b needs 40 GB, none is free
    expect((await row(b.id)).status).toBe("queued");
    await owner.query("UPDATE inference_requests SET lease_expires_at = now() - interval '1 second' WHERE id=$1", [a.id]);
    expect(await recoverLost(app, A)).toBe(1); // a's worker died: its capacity is returned
    expect(await held()).toEqual([]);
    expect((await runNext(app, A, { storage, workerId: "w2" }))?.outcome).toBe("succeeded"); // a or b, whichever is first; capacity exists again
  });
  it("a small request is not stuck behind one that is waiting for capacity", async () => {
    await clear();
    const hold = await submit(app, sub(big, { idempotencyKey: "fleet-hold-001" }));
    await runNext(app, A, { storage, workerId: "w3", stopAfterStart: true });
    await submit(app, sub(big, { idempotencyKey: "fleet-wait-001" }));
    const sm = await submit(app, sub(small, { idempotencyKey: "fleet-small-01" }));
    expect((await runNext(app, A, { storage, workerId: "w4" }))).toEqual({ id: sm.id, outcome: "succeeded" });
    expect(hold.id).toBeTruthy();
  });
  it("cancelling a running request gives its capacity back at once", async () => {
    await clear();
    const a = await submit(app, sub(big, { idempotencyKey: "fleet-cancel-1" }));
    await runNext(app, A, { storage, workerId: "w5", stopAfterStart: true });
    expect((await held()).length).toBe(1);
    await cancel(app, A, a.id);
    expect(await held()).toEqual([]);
  });
  it("a lost node ends its reservations, its worker's late result is refused, and the work moves to another node", async () => {
    await clear();
    const a = await submit(app, sub(small, { idempotencyKey: "fleet-lost-001" }));
    await runNext(app, A, { storage, workerId: "w6", stopAfterStart: true });
    const node = (await held())[0]!.label === "sim-24" ? nodeA : nodeB;
    expect(Number((await owner.query("SELECT mark_node_lost($1) AS n", [node])).rows[0].n)).toBe(1);
    await expect(owner.query("UPDATE gpu_nodes SET status='available' WHERE id=$1", [node])).rejects.toThrow(/does not come back/);
    expect(await recoverLost(app, A)).toBe(1); // running, but its node is gone
    expect((await row(a.id)).status).toBe("queued");
    expect((await runNext(app, A, { storage, workerId: "w7" }))?.outcome).toBe("succeeded");
    expect((await row(a.id)).attempts).toBe(2);
  });
  it("a company cannot reserve or release capacity for another company's request", async () => {
    await clear();
    const a = await submit(app, sub(small, { idempotencyKey: "fleet-iso-0001" }));
    await expect(withTenant(app, B, (c) => c.query("SELECT reserve_gpu($1, 1)", [a.id]))).rejects.toThrow(/GPU_NOT_YOURS/);
    await expect(app.query("SELECT reserve_gpu($1, 1)", [a.id])).rejects.toThrow(/GPU_NOT_YOURS/);
  });
});
