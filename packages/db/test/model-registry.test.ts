import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "./helpers";

let owner: pg.Pool, app: pg.Pool, id: string, other: string;
const REV = "a".repeat(40), SUM = "b".repeat(64), EV = "Checked against the publisher's page by the owner.";
const advance = (to: string, ev = EV, mid = id) => owner.query("SELECT advance_model($1,$2,$3,'the owner')", [mid, to, ev]);
const facts = (c: Record<string, string>, ev = EV, mid = id) => owner.query("SELECT record_model_facts($1,$2,'the owner',$3)", [mid, ev, JSON.stringify(c)]);
const row = async (mid = id) => (await owner.query("SELECT * FROM model_checkpoints WHERE id=$1", [mid])).rows[0];
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  id = (await owner.query("SELECT id FROM model_checkpoints WHERE publisher_id='Wan-AI/Wan2.2-TI2V-5B'")).rows[0].id;
  other = (await owner.query("SELECT id FROM model_checkpoints WHERE publisher_id='tencent/HunyuanVideo-1.5'")).rows[0].id;
});
afterAll(async () => { await owner.end(); await app.end(); });

describe("the model registry in the database", () => {
  it("starts with nine candidates, all just discovered, with every unverified fact left empty", async () => {
    const r = await owner.query("SELECT lifecycle, artifact_revision, artifact_checksum, license_name, usage_restrictions, commercial_use, benchmark_status FROM model_checkpoints");
    expect(r.rowCount).toBe(9);
    for (const m of r.rows) expect(m).toEqual({ lifecycle: "discovered", artifact_revision: null, artifact_checksum: null, license_name: null, usage_restrictions: null, commercial_use: "unverified", benchmark_status: "none" });
    expect((await owner.query("SELECT also_roles FROM model_checkpoints WHERE publisher_id='Qwen/Qwen3.5-9B'")).rows[0].also_roles).toEqual(["suggest"]);
  });
  it("the app can read the registry and cannot change it or call either change function", async () => {
    expect((await app.query("SELECT 1 FROM model_checkpoints")).rowCount).toBe(9);
    await expect(app.query("UPDATE model_checkpoints SET lifecycle='production_approved'")).rejects.toThrow();
    await expect(app.query("INSERT INTO model_checkpoints(publisher_id,family,role) VALUES ('x/yyy','wan','hero')")).rejects.toThrow();
    await expect(app.query("SELECT advance_model($1,'license_review','some evidence here','app')", [id])).rejects.toThrow();
    await expect(app.query("SELECT record_model_facts($1,'some evidence here','app','{\"commercial_use\":\"allowed\"}')", [id])).rejects.toThrow();
    await expect(app.query("DELETE FROM model_checkpoints")).rejects.toThrow();
  });

  describe("adversarial: ways round the rules", () => {
    it("a row cannot be inserted already approved, licensed, pinned or benchmarked", async () => {
      for (const extra of ["lifecycle='production_approved'", "commercial_use='allowed'", "benchmark_status='passed'", "artifact_revision='" + REV + "'", "artifact_checksum='" + SUM + "'", "license_name='x'", "usage_restrictions='none'"]) {
        const [col, val] = extra.split("=");
        await expect(owner.query(`INSERT INTO model_checkpoints(publisher_id,family,role,${col}) VALUES ('evil/${col}','wan','hero',${val})`), extra).rejects.toThrow(/enters the registry as discovered/);
      }
      expect((await owner.query("SELECT count(*)::int AS n FROM model_checkpoints")).rows[0].n).toBe(9);
    });
    it("nothing in the registry, its history or the live switch can be deleted or emptied, even by the owner", async () => {
      for (const sql of ["DELETE FROM model_checkpoints", "TRUNCATE model_checkpoints CASCADE", "TRUNCATE model_lifecycle_events", "DELETE FROM inference_gate", "TRUNCATE inference_gate"])
        await expect(owner.query(sql), sql).rejects.toThrow(/never deleted from or emptied/);
      expect((await owner.query("SELECT count(*)::int AS n FROM inference_gate")).rows[0].n).toBe(1);
    });
    it("facts and benchmark results cannot be written without evidence and a name, and a plain update is refused", async () => {
      for (const sql of ["UPDATE model_checkpoints SET commercial_use='allowed'", "UPDATE model_checkpoints SET license_name='Apache-2.0'", "UPDATE model_checkpoints SET benchmark_status='passed'", "UPDATE model_checkpoints SET usage_restrictions='none'"])
        await expect(owner.query(`${sql} WHERE id='${id}'`), sql).rejects.toThrow(/written evidence/);
      await expect(facts({ commercial_use: "allowed" }, "short")).rejects.toThrow();
      await expect(facts({ not_a_fact: "x" })).rejects.toThrow(/not a fact/);
      await expect(facts({})).rejects.toThrow(/at least one fact/);
      expect((await row()).commercial_use).toBe("unverified");
    });
    it("a benchmark cannot be marked passed before it was planned, at the wrong step, or without being approved for it", async () => {
      await expect(facts({ benchmark_status: "passed" })).rejects.toThrow(/in order/);
      await expect(facts({ benchmark_status: "planned" })).rejects.toThrow(/in order/);
    });
  });

  it("a step needs written evidence: a plain update of the step is refused", async () => {
    await expect(owner.query("UPDATE model_checkpoints SET lifecycle='license_review' WHERE id=$1", [id])).rejects.toThrow(/written evidence/);
    await expect(advance("license_review", "short")).rejects.toThrow();
  });
  it("a model moves one step at a time, forward, and each step is recorded", async () => {
    await expect(advance("simulation_approved")).rejects.toThrow(/one step at a time/);
    await advance("license_review");
    await expect(advance("discovered")).rejects.toThrow(/one step at a time/);
    expect((await owner.query("SELECT kind, from_state, to_state, actor FROM model_lifecycle_events WHERE checkpoint_id=$1", [id])).rows).toEqual([{ kind: "step", from_state: "discovered", to_state: "license_review", actor: "the owner" }]);
  });
  it("technical review needs the license facts, and a restricted license cannot reach simulation", async () => {
    await expect(advance("technical_review")).rejects.toThrow(/license name, version/);
    await facts({ license_name: "Example License", license_version: "1.0", commercial_use: "restricted", artifact_revision: REV, artifact_checksum: SUM });
    await advance("technical_review");
    await expect(advance("simulation_approved")).rejects.toThrow(/allowed commercial-use finding/);
  });
  it("simulation approval also needs the pinned revision and the usage and territory limits written down", async () => {
    await facts({ commercial_use: "allowed" });
    await expect(advance("simulation_approved")).rejects.toThrow(/usage and territory limits/);
    await facts({ usage_restrictions: "None stated in the license text reviewed; territory limits: none." });
    await advance("simulation_approved");
  });
  it("every fact change is in the history with its evidence, naming only the facts that changed", async () => {
    const ev = (await owner.query("SELECT changes, evidence FROM model_lifecycle_events WHERE checkpoint_id=$1 AND kind='facts' ORDER BY id", [id])).rows;
    expect(ev.length).toBe(3);
    expect(Object.keys(ev[0].changes).sort()).toEqual(["artifact_checksum", "artifact_revision", "commercial_use", "license_name", "license_version"]);
    expect(Object.keys(ev[1].changes)).toEqual(["commercial_use"]);
    expect(ev[2].evidence).toBe(EV);
  });
  it("after simulation approval the revision, checksum and license facts are frozen", async () => {
    for (const c of [{ artifact_revision: "c".repeat(40) } as Record<string, string>, { artifact_checksum: "d".repeat(64) }, { license_version: "2.0" }, { commercial_use: "forbidden" }, { usage_restrictions: "changed" }])
      await expect(facts(c), JSON.stringify(c)).rejects.toThrow(/cannot have its revision/);
  });
  it("qualification needs a passed benchmark, which needs a planned one first", async () => {
    await expect(advance("benchmark_approved")).rejects.toThrow(/planned first/);
    await facts({ benchmark_status: "planned" });
    await advance("benchmark_approved");
    await expect(advance("qualified")).rejects.toThrow(/passed benchmark/);
    await facts({ benchmark_status: "passed" });
    await expect(facts({ benchmark_status: "none" })).rejects.toThrow(/in order/);
    await advance("qualified");
    await advance("production_approved");
    expect((await owner.query("SELECT count(*)::int AS n FROM model_lifecycle_events WHERE checkpoint_id=$1 AND kind='step'", [id])).rows[0].n).toBe(6);
  });
  it("a suspended model goes back only to license review, and its passed benchmark does not survive", async () => {
    await advance("suspended");
    await expect(advance("production_approved")).rejects.toThrow(/only go back to license review/);
    await advance("license_review");
    expect((await row()).benchmark_status).toBe("none");
    await expect(advance("technical_review")).resolves.toBeDefined();
    await expect(advance("simulation_approved")).resolves.toBeDefined();
    await expect(advance("benchmark_approved")).rejects.toThrow(/planned first/);
  });
  it("while suspended the facts can be corrected for re-review, with evidence, and are recorded", async () => {
    await advance("suspended");
    await facts({ license_version: "1.1" });
    expect((await row()).license_version).toBe("1.1");
    expect((await owner.query("SELECT changes FROM model_lifecycle_events WHERE checkpoint_id=$1 AND kind='facts' ORDER BY id DESC LIMIT 1", [id])).rows[0].changes).toEqual({ license_version: "1.1" });
  });
  it("a retired model never returns and its facts cannot be changed", async () => {
    await advance("retired");
    await expect(advance("license_review")).rejects.toThrow(/cannot come back/);
    await expect(facts({ license_version: "9" })).rejects.toThrow(/cannot come back or be changed/);
  });
  it("another model is not affected by any of this", async () => {
    expect((await row(other)).lifecycle).toBe("discovered");
    await expect(advance("license_review", EV, other)).resolves.toBeDefined();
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
