import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { runNext, recoverLost } from "../src/inference/gateway";
import { assembleFilm, FilmRefused } from "../src/inference/film";
import { verifyMedia } from "../src/media";

// CM-TEST-001, "The Cartographer's Lantern": 3 scenes, 12 shots, SYNTHETIC. Every shot is a labelled test pattern made by the synthetic
// provider; no model ran. The workflow goes through HTTP, the gateway, the fleet and storage, then a film is assembled and decoded.
// It does NOT yet cover Character DNA, Film Memory or the timeline editor: those stages are not part of this path (see the register).
const storage = new FsStorage(mkdtempSync(join(tmpdir(), "cm-film-store-")));
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, P: string;
const BOSS = "00000000-0000-0000-0000-0000000000a1";
const h = () => ({ authorization: `Bearer test:${A}:${BOSS}` });
const SCENES = [
  { heading: "INT. MAP ROOM - NIGHT", beats: [{ purpose: "Ines finds the lantern", action: "Ines lifts a dusty lantern from the map table." }] },
  { heading: "EXT. HARBOUR - DAWN", beats: [{ purpose: "Tomas reads the chart", action: "Tomas unrolls a chart as the lantern glows." }] },
  { heading: "INT. LIGHTHOUSE - DAY", beats: [{ purpose: "They light it together", action: "Ines and Tomas set the lantern in the lamp room." }] },
];
const row = async (id: string) => (await owner.query("SELECT status, error_code, output_key, output_sha256, attempts FROM inference_requests WHERE id=$1", [id])).rows[0];
const shot = (scene: number, n: number, o: Record<string, unknown> = {}) => srv.inject({ method: "POST", url: `/v1/projects/${P}/inference`,
  headers: { ...h(), "idempotency-key": `film-s${scene}-shot${n}-v1` }, payload: { kind: "text_to_video", territory: "GH", use: "internal_testing", payload: { seconds: 1, scene, shot: n, label: "CM-TEST-001 synthetic", ...o } } as never });
const drain = async () => { for (let i = 0; i < 200; i++) { const r = await runNext(app, A, { storage, workerId: `film-${i % 3}` }); if (!r || r.outcome === "no_capacity") return; } };

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all')", [A, BOSS]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  await owner.query("SELECT provision_simulated_node('sim-24', 'Simulated 24GB', 24, 1), provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  await syntheticCheckpoint(owner, reviewer, "film-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage });
  P = (await srv.inject({ method: "POST", url: "/v1/projects", headers: h(), payload: { brief: "CM-TEST-001 The Cartographer's Lantern (synthetic)" } as never })).json().id;
}, 90000);
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

describe("CM-OSS-T17 / CM-TEST-001: a synthetic film from screenplay to a playable file", { timeout: 180_000 }, () => {
  const ids: string[] = [];
  it("a three-scene screenplay is saved", async () => {
    const r = await srv.inject({ method: "POST", url: `/v1/projects/${P}/screenplay/revisions`, headers: h(), payload: { base_revision: 0, scenes: SCENES } as never });
    expect(r.statusCode).toBe(201);
  });
  it("twelve shots are requested over HTTP, four per scene, each routed to an approved model", async () => {
    for (let s = 1; s <= 3; s++) for (let n = 1; n <= 4; n++) { const r = await shot(s, n); expect(r.statusCode).toBe(202); expect(r.json().model.family).toBe("wan"); ids.push(r.json().id); }
    expect(ids.length).toBe(12);
  });
  it("a worker dies holding shot 3, another worker takes over after the lease runs out, and every shot still finishes once", async () => {
    expect((await runNext(app, A, { storage, workerId: "doomed", stopAfterStart: true }))?.outcome).toBe("abandoned");
    await owner.query("UPDATE inference_requests SET lease_expires_at = now() - interval '1 second' WHERE status='running'");
    expect(await recoverLost(app, A)).toBe(1);
    await drain();
    const rows = await Promise.all(ids.map(row));
    expect(rows.map((r) => r.status)).toEqual(Array(12).fill("succeeded"));
    expect((await owner.query("SELECT count(*)::int AS n FROM gpu_reservations WHERE state='held'")).rows[0].n).toBe(0); // nothing still holds a GPU
    expect(new Set(rows.map((r) => r.output_sha256)).size).toBe(12); // twelve different files, not one repeated
  });
  it("the film is assembled from the twelve stored shots, decodes, and is the sum of their lengths", async () => {
    const film = await assembleFilm(app, storage, { tenantId: A, projectId: P, requestIds: ids });
    expect(film).toMatchObject({ shots: 12, seconds: 12 });
    const v = await storage.withLocalFile(film.key, (p) => verifyMedia(p, "video/mp4"));
    expect(v.ok).toBe(true);
    if (v.ok) { expect(v.probe.durationSeconds).toBeGreaterThan(10); expect(v.probe.durationSeconds).toBeLessThan(14); expect(v.probe.streams.some((s) => s.type === "video" && s.codec === "h264")).toBe(true); }
    expect(film.key.endsWith(film.sha256)).toBe(true);
  });
  it("failure scenarios: an unfinished shot, a cancelled shot, a corrupt provider result and a tampered stored shot each stop the film", async () => {
    const failing = (await shot(1, 5, { synthetic_scenario: "corrupt" })).json().id as string;
    const toCancel = (await shot(1, 6)).json().id as string;
    await srv.inject({ method: "POST", url: `/v1/projects/${P}/inference/${toCancel}/cancel`, headers: h() });
    await drain();
    expect((await row(failing)).error_code).toBe("ARTIFACT_CHECKSUM_MISMATCH");
    for (const bad of [failing, toCancel]) await expect(assembleFilm(app, storage, { tenantId: A, projectId: P, requestIds: [ids[0]!, bad] })).rejects.toThrow(FilmRefused);
    // Tamper with a stored shot: the film must refuse to join a file that is not what was recorded. The stored file is read-only, so we copy
    // a real, different video over the recorded key's checksum record instead: the record now claims a checksum the file does not have.
    await owner.query("ALTER TABLE inference_requests DISABLE TRIGGER USER");
    await owner.query("UPDATE inference_requests SET output_sha256=$2 WHERE id=$1", [ids[0], "f".repeat(64)]);
    await owner.query("ALTER TABLE inference_requests ENABLE TRIGGER USER");
    await expect(assembleFilm(app, storage, { tenantId: A, projectId: P, requestIds: [ids[0]!] })).rejects.toMatchObject({ code: "SHOT_CHANGED" });
  });
});
