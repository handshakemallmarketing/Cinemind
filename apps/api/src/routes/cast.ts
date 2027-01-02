import { unverifiedAmong } from "../media-evidence";
import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { insertRights, type RightsInput } from "../rights";
import { sha256 } from "../idempotency";
import { registerVersion } from "../graph";
import { crossProjectProblems, referenceTypeProblems } from "../dna-checks";
import { validateManifest, identityPart } from "../dna-schema";
import { authorizeProject, authorize, requireSession, type Ctx } from "./projects";

export function registerCast(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/actors", async (req, reply) => {
    const s = requireSession(req, ctx);
    const b = (req.body ?? {}) as { identity_type?: string; name?: string; description?: string; rights?: RightsInput };
    if (!["synthetic", "licensed"].includes(b.identity_type ?? "")) throw new Problem(422, "INVALID", "identity_type must be synthetic or licensed");
    if (!b.name || !b.name.trim()) throw new Problem(422, "INVALID", "A name is required");
    if (b.identity_type === "licensed" && !b.rights) throw new Problem(422, "INVALID", "A licensed actor needs a rights record", "Add the licence or consent that lets you use this person.");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      // Supplying rights here grants them immediately, just like POST /v1/rights.
      // Editors can create synthetic draft actors, but cannot grant rights by
      // embedding a rights record in the actor-creation payload.
      await authorize(req, c, s, b.rights ? ["owner", "director"] : ["owner", "director", "editor"]);
      const a = await c.query("INSERT INTO actors(tenant_id, identity_type, name, description, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id", [s.tenantId, b.identity_type, b.name, b.description ?? null, s.principalId]);
      const id = a.rows[0].id as string;
      if (b.rights) await insertRights(c, s.tenantId, s.principalId, { kind: "actor", id }, b.rights);
      return { id };
    });
    return reply.code(201).send(out);
  });

  app.post("/v1/projects/:id/characters", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { actor_id?: string; role_name?: string; motivation?: string; narrative_age?: string; constraints?: object };
    if (!b.actor_id || !b.role_name || !b.role_name.trim()) throw new Problem(422, "INVALID", "actor_id and role_name are required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      if (!(await c.query("SELECT 1 FROM actors WHERE id=$1", [b.actor_id])).rowCount) throw new Problem(404, "NOT_FOUND", "Actor not found");
      const r = await c.query(
        "INSERT INTO characters(tenant_id, project_id, actor_id, role_name, motivation, narrative_age, constraints, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
        [s.tenantId, id, b.actor_id, b.role_name, b.motivation ?? null, b.narrative_age ?? null, b.constraints ?? {}, s.principalId]);
      return { id: r.rows[0].id as string };
    });
    return reply.code(201).send(out);
  });

  // The cast of one film, for choosing who speaks a line. Same exposure as reading one character: role, and the actor's name and kind.
  app.get("/v1/projects/:id/characters", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      const r = await c.query("SELECT c.id, c.role_name, a.name AS actor_name, a.identity_type FROM characters c JOIN actors a ON a.tenant_id=c.tenant_id AND a.id=c.actor_id WHERE c.project_id=$1 ORDER BY c.role_name, c.created_at, c.id", [id]);
      return { characters: r.rows as { id: string; role_name: string; actor_name: string; identity_type: string }[] };
    });
  });

  app.post("/v1/characters/:id/dna-versions", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { base_version?: number; parent_version_id?: string; manifest?: unknown; reference_asset_version_ids?: string[] };
    if (!Number.isInteger(b.base_version) || (b.base_version as number) < 0) throw new Problem(422, "INVALID", "base_version is required");
    if (!b.manifest || typeof b.manifest !== "object" || Array.isArray(b.manifest)) throw new Problem(422, "INVALID", "manifest must be an object");
    const refs = [...new Set(b.reference_asset_version_ids ?? [])];
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { character: id });
      if (!(await c.query("SELECT 1 FROM characters WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Character not found");
      const checked = validateManifest(b.manifest);
      if (!checked.ok) throw new Problem(422, "INVALID_MANIFEST", "The character details are not valid", "Fix the listed fields and save again.", { problems: checked.problems });
      const manifest = checked.value;
      // The pictures a manifest names are the pictures that shape the character; the list in the request cannot disagree.
      const named = [...new Set(manifest.references.map((r) => r.asset_version_id.toLowerCase()))].sort();
      const asked = [...new Set((b.reference_asset_version_ids ?? []).map((x) => String(x).toLowerCase()))].sort();
      if (JSON.stringify(named) !== JSON.stringify(asked)) throw new Problem(422, "INVALID_MANIFEST", "The character details are not valid", "reference_asset_version_ids must list exactly the files the manifest's references name.", { problems: [{ path: "/references", message: "Does not match reference_asset_version_ids" }] });
      const leaks = await crossProjectProblems(c, id, manifest);
      if (leaks.length) throw new Problem(422, "REFERENCE_LEAK", "A reference belongs to another project", "Use files that belong to this project's own cast.", { problems: leaks });
      const badTypes = await referenceTypeProblems(c, manifest);
      if (badTypes.length) throw new Problem(422, "INVALID_MANIFEST", "The character details are not valid", "A reference has the wrong kind of file for its role.", { problems: badTypes });
      // Same tenant lock as saves and approvals, so the version number and the stale marks cannot interleave.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${s.tenantId}`]);
      const cur = await c.query("SELECT COALESCE(max(version_no),0)::int v FROM identity_versions WHERE character_id=$1", [id]);
      if (cur.rows[0].v !== b.base_version) throw new Problem(409, "REVISION_CONFLICT", "The character changed since you opened it", `Latest version is ${cur.rows[0].v}`);
      const found = refs.length ? await c.query("SELECT id, sha256 FROM asset_versions WHERE id = ANY($1::uuid[])", [refs]) : { rows: [], rowCount: 0 };
      if (found.rowCount !== refs.length) throw new Problem(404, "NOT_FOUND", "A reference image was not found");
      // A reference that was never decoded may not be a picture at all, so it cannot shape a character.
      const unverified = await unverifiedAmong(c, refs);
      if (unverified.length) throw new Problem(422, "MEDIA_UNVERIFIED", "A reference image has not been checked yet", "Re-verify it before using it for a character.", { unverified });
      if (b.parent_version_id) {
        const par = await c.query("SELECT 1 FROM identity_versions WHERE id=$1 AND character_id=$2", [b.parent_version_id, id]);
        if (!par.rowCount) throw new Problem(422, "INVALID", "The parent version belongs to a different character");
      }
      const versionNo = cur.rows[0].v + 1;
      const hash = sha256(JSON.stringify({ manifest: canonical(identityPart(manifest)), refs: found.rows.map((r) => r.sha256 as string).sort() }));
      const reg = await registerVersion(c, { tenantId: s.tenantId, principalId: s.principalId, kind: "character_dna", logicalId: id, versionNo, hash });
      const iv = await c.query(
        "INSERT INTO identity_versions(tenant_id, kind, character_id, version_no, parent_version_id, manifest, artifact_version_id, hash, created_by) VALUES ($1,'character_dna',$2,$3,$4,$5,$6,$7,$8) RETURNING id",
        [s.tenantId, id, versionNo, b.parent_version_id ?? null, b.manifest, reg.id, hash, s.principalId]);
      for (const r of refs) await c.query("INSERT INTO identity_version_refs(tenant_id, identity_version_id, asset_version_id) VALUES ($1,$2,$3)", [s.tenantId, iv.rows[0].id, r]);
      return { id: iv.rows[0].id as string, version_id: reg.id, version_no: versionNo };
    });
    return reply.code(201).send(out);
  });

  app.get("/v1/characters/:id", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { character: id });
      const ch = await c.query("SELECT c.id, c.project_id, c.role_name, c.motivation, c.narrative_age, a.id AS actor_id, a.name AS actor_name, a.identity_type FROM characters c JOIN actors a ON a.id = c.actor_id WHERE c.id=$1", [id]);
      if (!ch.rows[0]) throw new Problem(404, "NOT_FOUND", "Character not found");
      const v = await c.query("SELECT id, artifact_version_id, version_no, manifest, hash FROM identity_versions WHERE character_id=$1 ORDER BY version_no DESC LIMIT 1", [id]);
      let latest = null;
      if (v.rows[0]) {
        const refs = await c.query("SELECT asset_version_id FROM identity_version_refs WHERE identity_version_id=$1 ORDER BY asset_version_id", [v.rows[0].id]);
        latest = { version_id: v.rows[0].artifact_version_id, version_no: v.rows[0].version_no, manifest: v.rows[0].manifest, hash: v.rows[0].hash, references: refs.rows.map((r) => r.asset_version_id) };
      }
      const r = ch.rows[0];
      return { character: { id: r.id, project_id: r.project_id, role_name: r.role_name, motivation: r.motivation, narrative_age: r.narrative_age },
        actor: { id: r.actor_id, name: r.actor_name, identity_type: r.identity_type }, latest };
    });
  });
}

// Key order must not change a hash, so objects are sorted recursively before hashing.
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as object).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canonical(x)]));
  return v;
}
