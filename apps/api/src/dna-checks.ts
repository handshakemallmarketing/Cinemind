import type { PoolClient } from "pg";
import { approvalProblems, IMAGE_ROLES, validateManifest, type DnaManifest, type Problem } from "./dna-schema";

// A picture role needs an image and a voice sample needs audio; anything else
// would let a sound file stand in for a face, or the reverse.
export async function referenceTypeProblems(c: PoolClient, m: DnaManifest): Promise<Problem[]> {
  if (!m.references.length) return [];
  const r = await c.query("SELECT id, mime FROM asset_versions WHERE id = ANY($1::uuid[])", [m.references.map((x) => x.asset_version_id)]);
  const mime = new Map(r.rows.map((x) => [String(x.id).toLowerCase(), String(x.mime)]));
  const out: Problem[] = [];
  m.references.forEach((ref, i) => {
    const t = mime.get(ref.asset_version_id.toLowerCase());
    if (!t) return; // missing files are reported separately as not found
    const wantsImage = (IMAGE_ROLES as readonly string[]).includes(ref.role);
    if (wantsImage && !t.startsWith("image/")) out.push({ path: `/references/${i}/role`, message: `A ${ref.role} reference must be a picture, not ${t}` });
    if (!wantsImage && !t.startsWith("audio/")) out.push({ path: `/references/${i}/role`, message: `A voice sample must be audio, not ${t}` });
  });
  return out;
}

// Why a stored character version cannot be approved yet. Versions saved before
// the schema existed, or that no longer satisfy it, are told what to fix.
export async function dnaApprovalBlockers(c: PoolClient, artifactVersionId: string): Promise<Problem[]> {
  const row = (await c.query("SELECT manifest FROM identity_versions WHERE artifact_version_id=$1", [artifactVersionId])).rows[0];
  if (!row) return [];
  const checked = validateManifest(row.manifest);
  if (!checked.ok) return [{ path: "", message: "These character details predate the current format; save a new version in the current format first" }, ...checked.problems.slice(0, 20)];
  return [...approvalProblems(checked.value), ...(await referenceTypeProblems(c, checked.value))];
}

// A picture that already shapes a character in another project must not leak into this one: a company's cast of one film is not
// another film's. Reusing it inside the same project (a second version of the same character, or another character) is fine.
export async function crossProjectProblems(c: PoolClient, characterId: string, m: DnaManifest): Promise<Problem[]> {
  const ids = [...m.references.map((r) => r.asset_version_id), ...(m.model_conditioning ?? []).map((x) => x.asset_version_id), ...(m.expressions ?? []).flatMap((x) => (x.reference_asset_version_id ? [x.reference_asset_version_id] : []))];
  if (!ids.length) return [];
  const r = await c.query(
    `SELECT DISTINCT r.asset_version_id::text AS id FROM identity_version_refs r
       JOIN identity_versions v ON v.id = r.identity_version_id JOIN characters ch ON ch.id = v.character_id
      WHERE r.asset_version_id = ANY($1::uuid[]) AND ch.project_id <> (SELECT project_id FROM characters WHERE id = $2)`, [ids, characterId]);
  const bad = new Set(r.rows.map((x) => String(x.id).toLowerCase()));
  const out: Problem[] = [];
  m.references.forEach((x, i) => { if (bad.has(x.asset_version_id.toLowerCase())) out.push({ path: `/references/${i}/asset_version_id`, message: "This file is in use for a character in another project and cannot be used here" }); });
  (m.model_conditioning ?? []).forEach((x, i) => { if (bad.has(x.asset_version_id.toLowerCase())) out.push({ path: `/model_conditioning/${i}/asset_version_id`, message: "This file is in use for a character in another project and cannot be used here" }); });
  // Expressions can point at a picture too (review round 2): it is held to the same rule as every other reference.
  (m.expressions ?? []).forEach((x, i) => { if (x.reference_asset_version_id && bad.has(x.reference_asset_version_id.toLowerCase())) out.push({ path: `/expressions/${i}/reference_asset_version_id`, message: "This file is in use for a character in another project and cannot be used here" }); });
  return out;
}
