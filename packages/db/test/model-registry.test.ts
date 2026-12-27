import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "./helpers";

let owner: pg.Pool, app: pg.Pool, id: string;
const REV = "a".repeat(40), SUM = "b".repeat(64);
const advance = (to: string, ev = "Checked against the publisher's page by the owner.") => owner.query("SELECT advance_model($1,$2,$3,'the owner')", [id, to, ev]);
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  id = (await owner.query("SELECT id FROM model_checkpoints WHERE publisher_id='Wan-AI/Wan2.2-TI2V-5B'")).rows[0].id;
});
afterAll(async () => { await owner.end(); await app.end(); });

describe("the model registry in the database", () => {
  it("starts with nine candidates, all just discovered, with every unverified fact left empty", async () => {
    const r = await owner.query("SELECT lifecycle, artifact_revision, artifact_checksum, license_name, commercial_use, benchmark_status FROM model_checkpoints");
    expect(r.rowCount).toBe(9);
    for (const m of r.rows) expect(m).toEqual({ lifecycle: "discovered", artifact_revision: null, artifact_checksum: null, license_name: null, commercial_use: "unverified", benchmark_status: "none" });
  });
  it("the app can read the registry and cannot change it or call the step function", async () => {
    expect((await app.query("SELECT 1 FROM model_checkpoints")).rowCount).toBe(9);
    await expect(app.query("UPDATE model_checkpoints SET lifecycle='production_approved'")).rejects.toThrow();
    await expect(app.query("INSERT INTO model_checkpoints(publisher_id,family,role) VALUES ('x/yyy','wan','hero')")).rejects.toThrow();
    await expect(app.query("SELECT advance_model($1,'license_review','some evidence here','app')", [id])).rejects.toThrow();
  });
  it("a step needs written evidence: a plain update of the step is refused", async () => {
    await expect(owner.query("UPDATE model_checkpoints SET lifecycle='license_review' WHERE id=$1", [id])).rejects.toThrow(/written evidence/);
    await expect(advance("license_review", "short")).rejects.toThrow();
  });
  it("a model moves one step at a time, forward, and each step is recorded", async () => {
    await expect(advance("simulation_approved")).rejects.toThrow(/one step at a time/);
    await advance("license_review");
    await expect(advance("discovered")).rejects.toThrow(/one step at a time/);
    expect((await owner.query("SELECT from_state, to_state, actor FROM model_lifecycle_events WHERE checkpoint_id=$1", [id])).rows).toEqual([{ from_state: "discovered", to_state: "license_review", actor: "the owner" }]);
  });
  it("technical review needs the license facts, and a restricted or forbidden license cannot reach simulation", async () => {
    await expect(advance("technical_review")).rejects.toThrow(/license name, version/);
    await owner.query("UPDATE model_checkpoints SET license_name='Example License', license_version='1.0', commercial_use='restricted', artifact_revision=$2, artifact_checksum=$3 WHERE id=$1", [id, REV, SUM]);
    await advance("technical_review");
    await expect(advance("simulation_approved")).rejects.toThrow(/allowed commercial-use finding/);
  });
  it("simulation approval needs a pinned revision and checksum as well", async () => {
    await owner.query("UPDATE model_checkpoints SET commercial_use='allowed', artifact_revision=NULL WHERE id=$1", [id]);
    await expect(advance("simulation_approved")).rejects.toThrow(/pinned revision/);
    await owner.query("UPDATE model_checkpoints SET artifact_revision=$2 WHERE id=$1", [id, REV]);
    await advance("simulation_approved");
  });
  it("after simulation approval the revision, checksum and license facts are frozen", async () => {
    for (const set of ["artifact_revision='" + "c".repeat(40) + "'", "artifact_checksum='" + "d".repeat(64) + "'", "license_version='2.0'", "commercial_use='forbidden'"])
      await expect(owner.query(`UPDATE model_checkpoints SET ${set} WHERE id=$1`, [id]), set).rejects.toThrow(/cannot have its revision/);
  });
  it("qualification needs a passed benchmark, which needs a planned one first", async () => {
    await expect(advance("benchmark_approved")).rejects.toThrow(/planned first/);
    await owner.query("UPDATE model_checkpoints SET benchmark_status='planned' WHERE id=$1", [id]);
    await advance("benchmark_approved");
    await expect(advance("qualified")).rejects.toThrow(/passed benchmark/);
    await owner.query("UPDATE model_checkpoints SET benchmark_status='passed' WHERE id=$1", [id]);
    await advance("qualified");
    await advance("production_approved");
    expect((await owner.query("SELECT count(*)::int AS n FROM model_lifecycle_events WHERE checkpoint_id=$1", [id])).rows[0].n).toBe(6);
  });
  it("a suspended model goes back only to license review, and a retired one never returns", async () => {
    await advance("suspended");
    await expect(advance("production_approved")).rejects.toThrow(/only go back to license review/);
    await advance("license_review");
    await advance("retired");
    await expect(advance("license_review")).rejects.toThrow(/cannot come back/);
  });
  it("the history cannot be edited or removed", async () => {
    await expect(owner.query("UPDATE model_lifecycle_events SET evidence='changed after the fact' WHERE checkpoint_id=$1", [id])).rejects.toThrow(/cannot be changed/);
    await expect(owner.query("DELETE FROM model_lifecycle_events")).rejects.toThrow(/cannot be changed/);
  });
  it("live inference is off and the database refuses to store it as on, even for the owner", async () => {
    expect((await app.query("SELECT live_inference FROM inference_gate")).rows).toEqual([{ live_inference: false }]);
    await expect(owner.query("UPDATE inference_gate SET live_inference=true")).rejects.toThrow();
    await expect(owner.query("INSERT INTO inference_gate(singleton, live_inference) VALUES (false, true)")).rejects.toThrow();
  });
});
