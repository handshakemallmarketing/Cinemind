import pg from "pg";
import { randomBytes } from "node:crypto";

// Test-only. Builds a SYNTHETIC checkpoint (publisher "cinemind-fixture/...") the way the registry's own functions require: a verified
// reviewer, evidence, a sealed manifest, every step in order. It never touches the nine real candidates, which stay "discovered".
const EV = "Synthetic fixture for software tests only; no real license or benchmark exists.";
const REV = "a".repeat(40), SUM = (c: string) => c.repeat(64);
export type Reviewer = { principal: string; secret: string };
export async function reviewers(owner: pg.Pool): Promise<{ admin: Reviewer; reviewer: Reviewer }> {
  const make = async (subject: string, role: "reviewer" | "administrator"): Promise<Reviewer> => {
    const principal = (await owner.query("INSERT INTO person_identities(issuer, subject) VALUES ('https://fixture.example/', $1) RETURNING principal_id", [subject])).rows[0].principal_id;
    const secret = randomBytes(32).toString("hex");
    await owner.query("INSERT INTO person_sessions(principal_id, secret_hash, mfa, created_at, expires_at) VALUES ($1,$2,true, now() - interval '1 minute', now() + interval '2 hours')", [principal, secret]);
    await owner.query("INSERT INTO registry_reviewers(principal_id, role) VALUES ($1,$2)", [principal, role]);
    return { principal, secret };
  };
  return { admin: await make("fixture-admin", "administrator"), reviewer: await make("fixture-reviewer", "reviewer") };
}
export type Fixture = { id: string; manifest: string };
export async function syntheticCheckpoint(owner: pg.Pool, who: Reviewer, name: string, o: { modes?: string[]; role?: string; territories?: string[]; uses?: string[]; maxSeconds?: number; family?: string; vram?: number; alsoRoles?: string[] } = {}): Promise<Fixture> {
  const q = (sql: string, a: unknown[]) => owner.query(sql, a);
  const id = (await q("SELECT register_model($1,$2,$5,$3,true,$4) AS id", [who.secret, `cinemind-fixture/${name}`, o.role ?? "preview", EV, o.family ?? "wan"])).rows[0].id as string;
  const facts = { license_name: "Fixture License", license_version: "1.0", commercial_use: "allowed", source_repo: "fixture/source", artifact_revision: REV, manifest_runtime: { engine: "fixture-engine", engine_version: "1.0", precision: "fp16" },
    usage_restrictions: "Fixture only.", rules_status: "structured", permitted_uses: o.uses ?? ["internal_testing"], excluded_territories: o.territories ?? ["KP"], min_vram_gb: o.vram ?? 12, engines: ["fixture-engine"], precisions: ["fp16"],
    modes: o.modes ?? ["text_to_video", "image_to_video"], max_seconds: o.maxSeconds ?? 10, ...(o.alsoRoles ? { also_roles: o.alsoRoles } : {}) };
  await q("SELECT record_model_facts($1,$2,$3,$4)", [who.secret, id, EV, JSON.stringify(facts)]);
  await q("SELECT add_manifest_file($1,$2,'weights','model.safetensors',$3,1000,'fixture/source',$4)", [who.secret, id, SUM("1"), REV]);
  await q("SELECT add_manifest_file($1,$2,'config','config.json',$3,1000,'fixture/source',$4)", [who.secret, id, SUM("2"), REV]);
  const manifest = (await q("SELECT seal_manifest($1,$2,$3) AS h", [who.secret, id, EV])).rows[0].h as string;
  for (const to of ["license_review", "technical_review", "simulation_approved"]) await q("SELECT advance_model($1,$2,$3,$4)", [who.secret, id, to, EV]);
  return { id, manifest };
}
