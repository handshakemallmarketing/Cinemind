import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";
import { freshDb, OWNER_URL } from "./helpers";
import { manifestHash, type Manifest } from "../../domain/src/model-manifest";

let owner: pg.Pool, app: pg.Pool, reg: pg.Client;
let admin: Who, rev: Who, rev2: Who, outsider: Who, noMfa: Who, expired: Who, revoked: Who;
type Who = { principal: string; secret: string; session: string };
const EV = "Checked against the publisher's page and the license text by the reviewer.";
const REV = "a".repeat(40), SUM = (c: string) => c.repeat(64);

async function person(subject: string, o: { mfa?: boolean; expiresIn?: string; revoked?: boolean } = {}): Promise<Who> {
  const principal = (await owner.query("INSERT INTO person_identities(issuer, subject) VALUES ('https://test.example/', $1) RETURNING principal_id", [subject])).rows[0].principal_id;
  const secret = randomBytes(32).toString("hex");
  const session = (await owner.query("INSERT INTO person_sessions(principal_id, secret_hash, mfa, created_at, expires_at, revoked_at) VALUES ($1,$2,$3, now() - interval '2 hours', now() + $4::interval, $5) RETURNING id",
    [principal, secret, o.mfa ?? true, o.expiresIn ?? "1 hour", o.revoked ? new Date() : null])).rows[0].id;
  return { principal, secret, session };
}
const call = (sql: string, args: unknown[]) => reg.query(sql, args);
const advance = (who: Who, id: string, to: string, ev = EV) => call("SELECT advance_model($1,$2,$3,$4)", [who.secret, id, to, ev]);
const facts = (who: Who, id: string, c: Record<string, unknown>, ev = EV) => call("SELECT record_model_facts($1,$2,$3,$4)", [who.secret, id, ev, JSON.stringify(c)]);
const row = async (id: string) => (await owner.query("SELECT * FROM model_checkpoints WHERE id=$1", [id])).rows[0];
const file = (who: Who, id: string, kind: string, path: string, c = "1") => call("SELECT add_manifest_file($1,$2,$3,$4,$5,$6,$7,$8)", [who.secret, id, kind, path, SUM(c), 1000, "fixture/source", REV]);
const manifestFor = (): Manifest => ({ sourceRepo: "fixture/source", revision: REV, runtime: { engine: "fixture-engine", engine_version: "1.0", precision: "fp16" },
  files: [{ kind: "config", path: "config.json", sha256: SUM("2"), bytes: 1000, sourceRepo: "fixture/source", sourceRevision: REV }, { kind: "weights", path: "model.safetensors", sha256: SUM("1"), bytes: 1000, sourceRepo: "fixture/source", sourceRevision: REV }] });
// A synthetic checkpoint, taken as far as a step asks. Real candidates are never moved by tests.
async function synthetic(name: string, upTo: "discovered" | "simulation_approved" | "benchmark_approved" | "qualified" = "simulation_approved"): Promise<string> {
  const id = (await call("SELECT register_model($1,$2,'wan','preview',true,$3) AS id", [rev.secret, `cinemind-fixture/${name}`, EV])).rows[0].id;
  if (upTo === "discovered") return id;
  await facts(rev, id, { license_name: "Fixture License", license_version: "1.0", commercial_use: "allowed", source_repo: "fixture/source", artifact_revision: REV,
    manifest_runtime: { engine: "fixture-engine", engine_version: "1.0", precision: "fp16" }, usage_restrictions: "Fixture only; no real use.", rules_status: "structured",
    permitted_uses: ["internal_testing"], excluded_territories: ["KP"], min_vram_gb: 12, engines: ["fixture-engine"], precisions: ["fp16"], modes: ["text_to_video"] });
  await file(rev, id, "weights", "model.safetensors", "1"); await file(rev, id, "config", "config.json", "2");
  await call("SELECT seal_manifest($1,$2,$3)", [rev.secret, id, EV]);
  await advance(rev, id, "license_review"); await advance(rev, id, "technical_review"); await advance(rev, id, "simulation_approved");
  if (upTo === "simulation_approved") return id;
  await call("SELECT plan_benchmark($1,$2,'wf-1','fixture-set',$3,$4,$5)", [rev.secret, id, SUM("9"), JSON.stringify({ character_consistency: { min: 0.8 }, failure_rate: { max: 0.1 } }), EV]);
  await advance(rev, id, "benchmark_approved");
  if (upTo === "benchmark_approved") return id;
  const plan = (await owner.query("SELECT id FROM benchmark_plans WHERE checkpoint_id=$1 ORDER BY created_at DESC LIMIT 1", [id])).rows[0].id;
  await call("SELECT record_benchmark($1,$2,$3,$4,$5,$6)", [rev.secret, plan, '{"gpu":"fixture"}', '{"runtime":"fixture"}', '{"character_consistency":0.9,"failure_rate":0.05}', EV]);
  await advance(rev, id, "qualified");
  return id;
}

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  reg = new pg.Client({ connectionString: OWNER_URL }); await reg.connect(); await reg.query("SET ROLE cinemind_registry");
  admin = await person("admin"); rev = await person("reviewer"); rev2 = await person("reviewer2"); outsider = await person("outsider");
  noMfa = await person("nomfa", { mfa: false }); expired = await person("expired", { expiresIn: "-1 minute" }); revoked = await person("revoked", { revoked: true });
  // The first administrator is added by the database owner; everyone after that is added by an administrator, through a function.
  await owner.query("INSERT INTO registry_reviewers(principal_id, role) VALUES ($1,'administrator')", [admin.principal]);
  await call("SELECT grant_registry_role($1,$2,'reviewer',$3)", [admin.secret, rev.principal, EV]);
  await call("SELECT grant_registry_role($1,$2,'reviewer',$3)", [admin.secret, rev2.principal, EV]);
  for (const w of [noMfa, expired, revoked]) await owner.query("INSERT INTO registry_reviewers(principal_id, role) VALUES ($1,'reviewer')", [w.principal]);
}, 60000);
afterAll(async () => { await reg.end(); await owner.end(); await app.end(); });

describe("the model registry: what the database enforces", () => {
  it("starts with nine real candidates, all just discovered, nothing verified, and a sound integrity check", async () => {
    const r = await owner.query("SELECT c.lifecycle, c.artifact_revision, c.artifact_checksum, c.license_name, c.rules_status, c.commercial_use, c.benchmark_status, m.is_synthetic FROM model_checkpoints c JOIN models m ON m.id=c.model_id WHERE m.publisher_id NOT LIKE 'cinemind-fixture/%'");
    expect(r.rowCount).toBe(9);
    for (const x of r.rows) expect(x).toEqual({ lifecycle: "discovered", artifact_revision: null, artifact_checksum: null, license_name: null, rules_status: "unreviewed", commercial_use: "unverified", benchmark_status: "none", is_synthetic: false });
    expect((await owner.query("SELECT * FROM registry_integrity_check()")).rows).toEqual([]);
  });

  describe("OSS-R05: who is asking is proven, not typed", () => {
    const id = () => owner.query("SELECT id FROM model_checkpoints WHERE publisher_id='Wan-AI/Wan2.2-TI2V-5B'").then((r) => r.rows[0].id as string);
    it("a missing, unknown, expired, revoked or second-step-less session, and a person with no registry role, are all refused", async () => {
      const target = await id();
      for (const [name, secret] of [["none", null], ["short", "abc"], ["unknown", SUM("e")], ["no second step", noMfa.secret], ["expired", expired.secret], ["revoked", revoked.secret], ["no role", outsider.secret]] as const)
        await expect(call("SELECT advance_model($1,$2,'license_review',$3)", [secret, target, EV]), name).rejects.toThrow();
      expect((await row(target)).lifecycle).toBe("discovered");
    });
    it("a reviewer cannot do administrator things, and nobody grants themselves access", async () => {
      await expect(call("SELECT grant_registry_role($1,$2,'reviewer',$3)", [rev.secret, outsider.principal, EV])).rejects.toThrow(/not allowed/);
      await expect(call("SELECT grant_registry_role($1,$2,'administrator',$3)", [admin.secret, admin.principal, EV])).rejects.toThrow(/themselves/);
      await call("SELECT grant_registry_role($1,$2,'reviewer',$3)", [admin.secret, noMfa.principal, EV]); // an administrator may; the session check still fails for them
    });
    it("a plain update or insert, even by the database owner, is refused: only the registry functions write", async () => {
      const target = await id();
      await expect(owner.query("UPDATE model_checkpoints SET lifecycle='license_review' WHERE id=$1", [target])).rejects.toThrow(/written evidence/);
      await expect(owner.query("UPDATE model_checkpoints SET commercial_use='allowed' WHERE id=$1", [target])).rejects.toThrow(/written evidence/);
      await expect(owner.query("INSERT INTO model_lifecycle_events(checkpoint_id,from_state,to_state,evidence,actor) VALUES ($1,'discovered','qualified','forged history','nobody')", [target])).rejects.toThrow(/registry functions/);
    });
    it("history names the verified person and session, never a typed name", async () => {
      const cid = await synthetic("who-did-it", "discovered");
      const e = (await owner.query("SELECT principal_id, session_id, actor FROM model_lifecycle_events WHERE checkpoint_id=$1", [cid])).rows[0];
      expect(e).toEqual({ principal_id: rev.principal, session_id: rev.session, actor: `principal:${rev.principal}` });
    });
  });

  describe("OSS-R08: roles, privileges and tampering", () => {
    it("the app can read the registry and the checks, and can change nothing and call no change function", async () => {
      expect((await app.query("SELECT 1 FROM model_checkpoints")).rowCount).toBeGreaterThan(8);
      for (const sql of ["UPDATE model_checkpoints SET lifecycle='production_approved'", "DELETE FROM model_checkpoints", "TRUNCATE model_checkpoints", "INSERT INTO models(publisher_id,family) VALUES ('x/yyy','wan')", "SELECT * FROM registry_reviewers"])
        await expect(app.query(sql), sql).rejects.toThrow();
      await expect(app.query("SELECT advance_model($1,$2,'license_review',$3)", [rev.secret, SUM("0").slice(0, 0) || "00000000-0000-0000-0000-000000000000", EV])).rejects.toThrow();
      expect((await app.query("SELECT * FROM registry_integrity_check()")).rows).toEqual([]);
    });
    it("the registry role has no direct write on any registry table and cannot switch a protection off", async () => {
      for (const sql of ["UPDATE model_checkpoints SET version=version", "DELETE FROM model_lifecycle_events", "TRUNCATE model_lifecycle_events", "INSERT INTO benchmark_runs(plan_id) VALUES (gen_random_uuid())",
        "ALTER TABLE model_checkpoints DISABLE TRIGGER model_checkpoints_guard", "DROP TRIGGER model_checkpoints_guard ON model_checkpoints", "UPDATE inference_gate SET live_inference=true"])
        await expect(reg.query(sql), sql).rejects.toThrow();
    });
    it("nothing in the registry, its history or the live switch can be deleted or emptied, even by the owner", async () => {
      for (const sql of ["DELETE FROM model_checkpoints", "TRUNCATE model_checkpoints CASCADE", "TRUNCATE model_lifecycle_events", "DELETE FROM models", "TRUNCATE models CASCADE", "DELETE FROM inference_gate", "TRUNCATE inference_gate", "DELETE FROM benchmark_runs", "TRUNCATE benchmark_plans CASCADE"])
        await expect(owner.query(sql), sql).rejects.toThrow();
    });
    it("a superuser who edits or deletes history, or switches a protection off, is caught by the integrity check", async () => {
      const cid = await synthetic("tamper", "discovered");
      await facts(rev, cid, { known_limitations: "Added so the history has an event after the first." });
      const head = (await owner.query("SELECT * FROM registry_chain_head()")).rows[0];
      expect(head.head).toMatch(/^[a-f0-9]{64}$/);
      const o = await owner.connect();
      try {
        await o.query("ALTER TABLE model_lifecycle_events DISABLE TRIGGER model_events_frozen");
        const last = (await o.query("SELECT id FROM model_lifecycle_events WHERE checkpoint_id=$1 ORDER BY id DESC LIMIT 1", [cid])).rows[0].id;
        await o.query("UPDATE model_lifecycle_events SET evidence='rewritten by someone with owner rights' WHERE id=$1", [last]);
        const problems = (await o.query("SELECT problem FROM registry_integrity_check()")).rows.map((r) => r.problem);
        expect(problems.some((p) => /switched off: model_events_frozen/.test(p))).toBe(true);
        expect(problems.some((p) => /was altered/.test(p))).toBe(true);
        await o.query("DELETE FROM model_lifecycle_events WHERE id=$1", [(await o.query("SELECT id FROM model_lifecycle_events WHERE checkpoint_id=$1 ORDER BY id LIMIT 1", [cid])).rows[0].id]);
        expect((await o.query("SELECT problem FROM registry_integrity_check()")).rows.some((r) => /chain broken/.test(r.problem))).toBe(true);
        // Removing the newest event leaves a chain that still checks out; only a head written down elsewhere shows it.
        await o.query("DELETE FROM model_lifecycle_events WHERE id=(SELECT max(id) FROM model_lifecycle_events)");
        expect(Number((await o.query("SELECT events FROM registry_chain_head()")).rows[0].events)).toBeLessThan(Number(head.events) + 0);
      } finally { o.release(); }
      // This test has damaged the shared history on purpose; the remaining tests use a fresh database.
      await reg.end(); await owner.end(); await app.end();
      ({ owner, app } = await freshDb()); reg = new pg.Client({ connectionString: OWNER_URL }); await reg.connect(); await reg.query("SET ROLE cinemind_registry");
      admin = await person("admin"); rev = await person("reviewer"); rev2 = await person("reviewer2");
      await owner.query("INSERT INTO registry_reviewers(principal_id, role) VALUES ($1,'administrator')", [admin.principal]);
      await call("SELECT grant_registry_role($1,$2,'reviewer',$3)", [admin.secret, rev.principal, EV]); await call("SELECT grant_registry_role($1,$2,'reviewer',$3)", [admin.secret, rev2.principal, EV]);
      expect((await owner.query("SELECT * FROM registry_integrity_check()")).rows).toEqual([]);
    }, 60000);
    it("the live inference switch is off and the database refuses to store it as on, even for the owner", async () => {
      expect((await app.query("SELECT live_inference FROM inference_gate")).rows).toEqual([{ live_inference: false }]);
      await expect(owner.query("UPDATE inference_gate SET live_inference=true")).rejects.toThrow();
      await expect(owner.query("INSERT INTO inference_gate(singleton, live_inference) VALUES (false, true)")).rejects.toThrow();
    });
  });

  describe("OSS-R01 and REG-01: nothing enters approved", () => {
    it("a row cannot be inserted already approved, licensed, pinned, sealed or with rules, even by the owner", async () => {
      const mid = (await owner.query("SELECT id FROM models LIMIT 1")).rows[0].id, base = await owner.query("SELECT publisher_id, family FROM models WHERE id=$1", [mid]);
      for (const extra of ["lifecycle='production_approved'", "commercial_use='allowed'", "benchmark_status='passed'", "artifact_revision='" + REV + "'", "artifact_checksum='" + SUM("b") + "'", "license_name='x'",
        "usage_restrictions='none'", "rules_status='structured'", "manifest_sealed_at=now()", "version=5", "source_repo='a/b'"]) {
        const [col, val] = extra.split("=");
        await expect(owner.query(`INSERT INTO model_checkpoints(model_id,publisher_id,family,role,revision_label,${col}) VALUES ($1,$2,$3,'hero','evil',${val})`, [mid, base.rows[0].publisher_id, base.rows[0].family]), extra).rejects.toThrow();
      }
      await expect(owner.query("INSERT INTO model_checkpoints(model_id,publisher_id,family,role,revision_label) VALUES ($1,'someone/else','wan','hero','x')", [mid])).rejects.toThrow(/same publisher and family/);
    });
  });

  describe("OSS-R02: a model and its revisions are separate things", () => {
    it("one model has several checkpoints, each governed on its own; the same revision cannot be pinned twice", async () => {
      const a = await synthetic("two-revisions");
      const mid = (await owner.query("SELECT model_id FROM model_checkpoints WHERE id=$1", [a])).rows[0].model_id;
      const b = (await call("SELECT add_checkpoint($1,$2,'second',$3) AS id", [rev.secret, mid, EV])).rows[0].id;
      expect([(await row(a)).lifecycle, (await row(b)).lifecycle]).toEqual(["simulation_approved", "discovered"]);
      await expect(facts(rev, b, { artifact_revision: REV })).rejects.toThrow(/duplicate|unique/i);
      await facts(rev, b, { artifact_revision: "c".repeat(40) });
      await expect(call("SELECT add_checkpoint($1,$2,'second',$3)", [rev.secret, mid, EV])).rejects.toThrow();
      await expect(call("SELECT register_model($1,'cinemind-fixture/two-revisions','wan','hero',true,$2)", [rev.secret, EV])).rejects.toThrow();
      await advance(rev, a, "suspended"); expect((await row(b)).lifecycle).toBe("discovered"); // suspending one revision leaves the other alone
    });
  });

  describe("OSS-R09: the manifest covers every file and is sealed", () => {
    it("sealing needs the repository, the pinned revision, the runtime, weights and config, and the hash equals the one computed in code", async () => {
      const id = await synthetic("manifest-order", "discovered");
      await expect(call("SELECT seal_manifest($1,$2,$3)", [rev.secret, id, EV])).rejects.toThrow(/repository, the pinned revision/);
      await facts(rev, id, { source_repo: "fixture/source", artifact_revision: REV, manifest_runtime: { engine: "e", engine_version: "1" } });
      await expect(call("SELECT seal_manifest($1,$2,$3)", [rev.secret, id, EV])).rejects.toThrow(/engine, its version and the precision/);
      await facts(rev, id, { manifest_runtime: { engine: "fixture-engine", engine_version: "1.0", precision: "fp16" } });
      await expect(call("SELECT seal_manifest($1,$2,$3)", [rev.secret, id, EV])).rejects.toThrow(/weights file and one configuration/);
      await file(rev, id, "config", "config.json", "2"); await file(rev, id, "weights", "model.safetensors", "1");
      await expect(file(rev, id, "weights", "../escape.bin")).rejects.toThrow(); await expect(file(rev, id, "other", "/abs.bin")).rejects.toThrow();
      await expect(call("SELECT add_manifest_file($1,$2,'weights','bad.bin','nothex',10,'a/b',$3)", [rev.secret, id, REV])).rejects.toThrow();
      const h = (await call("SELECT seal_manifest($1,$2,$3) AS h", [rev.secret, id, EV])).rows[0].h;
      expect(h).toBe(manifestHash(manifestFor())); // files were added in the opposite order to the sort: the hash does not depend on it
      expect((await row(id)).artifact_checksum).toBe(h);
    });
    it("after sealing, no file can be added, removed or changed, the checksum cannot be typed in, and the revision is frozen", async () => {
      const id = await synthetic("sealed");
      await expect(file(rev, id, "adapter", "extra.bin", "5")).rejects.toThrow(/sealed/);
      await expect(owner.query("DELETE FROM manifest_files WHERE checkpoint_id=$1", [id])).rejects.toThrow();
      await expect(facts(rev, id, { artifact_revision: "d".repeat(40) })).rejects.toThrow(/cannot have its revision|cannot be changed|sealed manifest cannot/);
      await expect(owner.query("UPDATE model_checkpoints SET artifact_checksum=$2 WHERE id=$1", [id, SUM("f")])).rejects.toThrow();
      await expect(call("SELECT seal_manifest($1,$2,$3)", [rev.secret, id, EV])).rejects.toThrow(/already sealed/);
    });
    it("a manifest edited behind the registry's back no longer matches its hash, and the integrity check says so", async () => {
      const id = await synthetic("tampered-manifest");
      const o = await owner.connect();
      try {
        await o.query("ALTER TABLE manifest_files DISABLE TRIGGER manifest_files_guard");
        await o.query("UPDATE manifest_files SET sha256=$2 WHERE checkpoint_id=$1 AND kind='weights'", [id, SUM("c")]);
        expect((await o.query("SELECT problem FROM registry_integrity_check()")).rows.some((r) => /no longer matches its hash/.test(r.problem))).toBe(true);
        await o.query("UPDATE manifest_files SET sha256=$2 WHERE checkpoint_id=$1 AND kind='weights'", [id, SUM("1")]);
        await o.query("ALTER TABLE manifest_files ENABLE TRIGGER manifest_files_guard");
      } finally { o.release(); }
      expect((await owner.query("SELECT * FROM registry_integrity_check()")).rows).toEqual([]);
    });
  });

  describe("OSS-R03: license rules are structured, complete, and frozen after approval", () => {
    it("simulation approval needs allowed use, structured rules, a permitted use, a sealed manifest and written limits; ambiguous rules fail closed", async () => {
      const id = await synthetic("rules", "discovered");
      await facts(rev, id, { license_name: "L", license_version: "1", commercial_use: "allowed", source_repo: "fixture/source", artifact_revision: REV, manifest_runtime: { engine: "e", engine_version: "1", precision: "fp16" } });
      await file(rev, id, "weights", "w.safetensors", "1"); await file(rev, id, "config", "c.json", "2"); await call("SELECT seal_manifest($1,$2,$3)", [rev.secret, id, EV]);
      await advance(rev, id, "license_review"); await advance(rev, id, "technical_review");
      await expect(advance(rev, id, "simulation_approved")).rejects.toThrow(/structured license rules/);
      await facts(rev, id, { rules_status: "ambiguous", permitted_uses: ["internal_testing"], usage_restrictions: "The license wording on territories is unclear." });
      await expect(advance(rev, id, "simulation_approved")).rejects.toThrow(/structured license rules/);
      await facts(rev, id, { rules_status: "structured", permitted_uses: [] });
      await expect(advance(rev, id, "simulation_approved")).rejects.toThrow(/structured license rules/);
      await facts(rev, id, { permitted_uses: ["internal_testing"] }); await advance(rev, id, "simulation_approved");
    });
    it("rules and every capability fact are frozen once approved; only the limitations note stays editable, with a record", async () => {
      const id = await synthetic("frozen");
      for (const c of [{ excluded_territories: [] }, { permitted_uses: ["commercial_film_production"] }, { prohibited_uses: ["research"] }, { rules_status: "ambiguous" }, { commercial_use: "forbidden" }, { usage_restrictions: "changed" },
        { min_vram_gb: 4 }, { engines: ["other"] }, { precisions: ["fp8"] }, { modes: ["image_to_video"] }, { max_resolution: "4k" }, { max_seconds: 600 }, { role: "hero" }, { also_roles: ["hero"] }, { license_version: "2" }, { artifact_revision: "d".repeat(40) }, { source_repo: "x/y" }])
        await expect(facts(rev, id, c), JSON.stringify(c)).rejects.toThrow(/cannot have its revision|cannot be changed|sealed manifest cannot/);
      await facts(rev, id, { known_limitations: "Fixture only." });
      expect((await owner.query("SELECT changes FROM model_lifecycle_events WHERE checkpoint_id=$1 AND kind='facts' ORDER BY id DESC LIMIT 1", [id])).rows[0].changes).toEqual({ known_limitations: "Fixture only." });
      await expect(facts(rev, id, { not_a_fact: 1 })).rejects.toThrow(/not a fact/); await expect(facts(rev, id, {})).rejects.toThrow(/at least one/);
      await expect(owner.query("UPDATE model_checkpoints SET min_vram_gb=1 WHERE id=$1", [id])).rejects.toThrow(/written evidence/);
    });
    it("eligibility is by structured rules: an excluded territory, an unlisted or prohibited use, and an unknown country are refused", async () => {
      const id = await synthetic("eligibility");
      const ok = (t: string, u: string) => app.query("SELECT assert_checkpoint_usable($1,'preview',$2,$3,NULL,'simulation')", [id, t, u]);
      await ok("GH", "internal_testing");
      await expect(ok("KP", "internal_testing")).rejects.toThrow(/MODEL_TERRITORY/);
      for (const t of ["", "gh", "XXX"]) await expect(ok(t, "internal_testing"), t).rejects.toThrow(/MODEL_TERRITORY/);
      await expect(ok("GH", "commercial_film_production")).rejects.toThrow(/MODEL_USE/);
      await expect(ok("GH", "anything")).rejects.toThrow(/MODEL_USE/);
    });
  });

  describe("OSS-R04: a benchmark is evidence, planned first and run against that plan", () => {
    it("the result cannot be typed in; a plan needs thresholds; benchmark approval needs a plan for the current manifest", async () => {
      const id = await synthetic("bench-a");
      await expect(owner.query("UPDATE model_checkpoints SET benchmark_status='passed' WHERE id=$1", [id])).rejects.toThrow();
      await expect(facts(rev, id, { benchmark_status: "passed" })).rejects.toThrow(/not a fact/);
      await expect(advance(rev, id, "benchmark_approved")).rejects.toThrow(/planned, with its thresholds/);
      for (const bad of ['{}', '{"x":1}', '{"x":{}}', '{"x":{"min":"high"}}', '[]'])
        await expect(call("SELECT plan_benchmark($1,$2,'wf','set',$3,$4,$5)", [rev.secret, id, SUM("9"), bad, EV]), bad).rejects.toThrow();
      await call("SELECT plan_benchmark($1,$2,'wf','set',$3,$4,$5)", [rev.secret, id, SUM("9"), '{"character_consistency":{"min":0.8}}', EV]);
      expect((await row(id)).benchmark_status).toBe("planned");
      await advance(rev, id, "benchmark_approved");
    });
    it("a failed run does not qualify; a passed run does; a run is recorded once, against its plan, and cannot be changed", async () => {
      const id = await synthetic("bench-b", "benchmark_approved");
      const plan = (await owner.query("SELECT id FROM benchmark_plans WHERE checkpoint_id=$1", [id])).rows[0].id;
      await expect(advance(rev, id, "qualified")).rejects.toThrow(/passed benchmark run/);
      await expect(call("SELECT record_benchmark($1,$2,'{}','{"+'"r":1'+"}','{"+'"failure_rate":0.05'+"}',$3)", [rev.secret, plan, EV])).rejects.toThrow(/GPU configuration/);
      const out = (await call("SELECT record_benchmark($1,$2,$3,$4,$5,$6) AS o", [rev.secret, plan, '{"gpu":"fixture"}', '{"rt":"fixture"}', '{"character_consistency":0.5,"failure_rate":0.05}', EV])).rows[0].o;
      expect(out).toBe("failed"); expect((await row(id)).benchmark_status).toBe("failed");
      await expect(advance(rev, id, "qualified")).rejects.toThrow(/passed benchmark run/);
      await expect(call("SELECT record_benchmark($1,$2,$3,$4,$5,$6)", [rev.secret, plan, '{"gpu":"x"}', '{"rt":"x"}', '{"character_consistency":0.99}', EV])).rejects.toThrow(); // one run per plan
      await expect(owner.query("UPDATE benchmark_runs SET outcome='passed'")).rejects.toThrow(/cannot be changed/);
      await expect(owner.query("DELETE FROM benchmark_runs")).rejects.toThrow();
      const plan2 = (await call("SELECT plan_benchmark($1,$2,'wf','set',$3,$4,$5) AS id", [rev.secret, id, SUM("9"), '{"character_consistency":{"min":0.8}}', EV])).rows[0].id;
      await expect(call("SELECT record_benchmark($1,$2,'{\"g\":1}','{\"r\":1}','{\"character_consistency\":0.9}',$3)", [rev.secret, plan2, EV])).resolves.toBeDefined();
      await advance(rev, id, "qualified");
    });
    it("a result missing a threshold's measure fails; a run binds to the exact manifest and the model's synthetic flag", async () => {
      const id = await synthetic("bench-c", "benchmark_approved");
      const plan = (await owner.query("SELECT id, manifest_sha256, synthetic FROM benchmark_plans WHERE checkpoint_id=$1", [id])).rows[0];
      expect(plan.synthetic).toBe(true); expect(plan.manifest_sha256).toBe((await row(id)).artifact_checksum);
      expect((await call("SELECT record_benchmark($1,$2,'{\"g\":1}','{\"r\":1}','{\"other_metric\":1}',$3) AS o", [rev.secret, plan.id, EV])).rows[0].o).toBe("failed");
      const real = await owner.query("SELECT id FROM model_checkpoints WHERE publisher_id='Wan-AI/Wan2.2-TI2V-5B'");
      await expect(call("SELECT plan_benchmark($1,$2,'wf','set',$3,'{\"a\":{\"min\":1}}',$4)", [rev.secret, real.rows[0].id, SUM("9"), EV])).rejects.toThrow(/simulation-approved model with a sealed manifest/);
    });
    it("after a suspension, an earlier pass no longer counts: the model needs a new plan and a new run", async () => {
      const id = await synthetic("bench-d", "qualified");
      await advance(rev, id, "suspended"); await advance(rev, id, "license_review");
      expect((await row(id)).benchmark_status).toBe("none");
      await advance(rev, id, "technical_review"); await advance(rev, id, "simulation_approved");
      await expect(advance(rev, id, "benchmark_approved")).rejects.toThrow(/planned, with its thresholds/);
    });
  });

  describe("OSS-R07: a suspension takes effect for work in flight", () => {
    it("the re-check refuses at once after suspension, after the manifest hash it was given no longer matches, for another role, and for live use", async () => {
      const id = await synthetic("revoked", "qualified"), sum = (await row(id)).artifact_checksum;
      const use = (extra: Partial<{ role: string; manifest: string | null; mode: string }> = {}) => app.query("SELECT assert_checkpoint_usable($1,$2,'GH','internal_testing',$3,$4)", [id, extra.role ?? "preview", extra.manifest === undefined ? sum : extra.manifest, extra.mode ?? "simulation"]);
      await use();
      await expect(use({ manifest: SUM("0") })).rejects.toThrow(/MODEL_MANIFEST_CHANGED/);
      await expect(use({ role: "hero" })).rejects.toThrow(/MODEL_ROLE/);
      await expect(use({ mode: "live" })).rejects.toThrow(/LIVE_INFERENCE_DISABLED/);
      await expect(app.query("SELECT assert_checkpoint_usable('00000000-0000-0000-0000-000000000000','preview','GH','internal_testing',NULL,'simulation')")).rejects.toThrow(/MODEL_UNKNOWN/);
      await advance(rev, id, "suspended");
      await expect(use()).rejects.toThrow(/MODEL_NOT_APPROVED/);
    });
    it("a suspension waits for work that is being accepted, then wins: nothing accepted after it can use the model", async () => {
      const id = await synthetic("race");
      const a = await app.connect();
      try {
        await a.query("BEGIN"); await a.query("SELECT assert_checkpoint_usable($1,'preview','GH','internal_testing',NULL,'simulation')", [id]); // holds a shared lock until it ends
        let done = false; const suspend = advance(rev2, id, "suspended").then(() => { done = true; });
        await new Promise((r) => setTimeout(r, 400)); expect(done).toBe(false); // blocked behind the in-flight acceptance
        await a.query("COMMIT"); await suspend; expect(done).toBe(true);
        await expect(app.query("SELECT assert_checkpoint_usable($1,'preview','GH','internal_testing',NULL,'simulation')", [id])).rejects.toThrow(/MODEL_NOT_APPROVED/);
      } finally { a.release(); }
    });
    it("a change to any governed fact raises the checkpoint's version, so a cached copy can be told apart from the current one", async () => {
      const id = await synthetic("versions", "discovered"); const v1 = (await row(id)).version;
      await facts(rev, id, { license_name: "L2" }); expect(Number((await row(id)).version)).toBeGreaterThan(Number(v1));
    });
  });

  describe("steps", () => {
    it("a model moves one step at a time, forward; production approval and retirement need an administrator", async () => {
      const id = await synthetic("steps", "qualified");
      await expect(advance(rev, id, "production_approved")).rejects.toThrow(/not allowed/);
      await advance(admin, id, "production_approved");
      await expect(advance(rev, id, "discovered")).rejects.toThrow(/one step at a time/);
      await advance(rev, id, "suspended");
      await expect(advance(admin, id, "production_approved")).rejects.toThrow(/only go back to license review/);
      await expect(advance(rev, id, "retired")).rejects.toThrow(/not allowed/);
      await advance(admin, id, "retired");
      await expect(advance(admin, id, "license_review")).rejects.toThrow(/cannot come back/);
      await expect(facts(rev, id, { license_version: "9" })).rejects.toThrow(/cannot come back or be changed/);
    });
    it("every step and fact change is in the history with its evidence, and the chain is sound", async () => {
      expect((await owner.query("SELECT count(*)::int AS n FROM model_lifecycle_events WHERE kind='step'")).rows[0].n).toBeGreaterThan(5);
      expect((await owner.query("SELECT * FROM registry_integrity_check()")).rows).toEqual([]);
      await expect(owner.query("UPDATE model_lifecycle_events SET evidence='changed after the fact'")).rejects.toThrow(/cannot be changed/);
    });
  });
});
