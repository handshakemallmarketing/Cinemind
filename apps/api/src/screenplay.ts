import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { Problem } from "./problem";

// Structured screenplay: scene -> beat -> dialogue line. Each element keeps one
// identity for life. A revision stores new versions only for what changed, and
// says whether each was added, changed (words or parent), moved (order only) or
// removed, so the exact reach of an edit is known and nothing else is touched.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type Dialogue = { id?: string; character_id?: string; speaker?: string; text: string; parenthetical?: string };
export type Beat = { id?: string; purpose: string; action?: string; dialogue?: Dialogue[] };
export type SceneDoc = { id?: string; heading: string; summary?: string; beats?: Beat[] };
export type Doc = { base_revision: number; scenes: SceneDoc[] };
export type PathProblem = { path: string; message: string };

export function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}
export const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(canonical(v))).digest("hex");

export function validateDoc(input: unknown): { ok: true; doc: Doc } | { ok: false; problems: PathProblem[] } {
  const problems: PathProblem[] = [];
  const bad = (path: string, message: string) => { problems.push({ path, message }); };
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const only = (o: Record<string, unknown>, path: string, allowed: string[]) => { for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`${path}/${k}`, "This field is not part of the screenplay format"); };
  const text = (v: unknown, path: string, max: number, required: boolean) => {
    if (v === undefined) { if (required) bad(path, "Required"); return; }
    // eslint-disable-next-line no-control-regex
    if (typeof v !== "string" || !v.trim() || v.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) bad(path, `Must be 1 to ${max} characters of text`);
  };
  const optId = (v: unknown, path: string) => { if (v !== undefined && (typeof v !== "string" || !UUID.test(v))) bad(path, "Must be an element ID"); };
  if (!isObj(input)) return { ok: false, problems: [{ path: "", message: "Must be an object" }] };
  only(input, "", ["base_revision", "scenes"]);
  if (!Number.isInteger(input.base_revision) || (input.base_revision as number) < 0) bad("/base_revision", "Must be a whole number, 0 for the first revision");
  const seen = new Set<string>();
  const dup = (id: unknown, path: string) => { if (typeof id !== "string") return; const k = id.toLowerCase(); if (seen.has(k)) bad(path, "This element appears twice"); seen.add(k); };
  if (!Array.isArray(input.scenes) || input.scenes.length > 200) bad("/scenes", "Must be a list of at most 200 scenes");
  else input.scenes.forEach((s, i) => {
    const sp = `/scenes/${i}`;
    if (!isObj(s)) return bad(sp, "Must be an object");
    only(s, sp, ["id", "heading", "summary", "beats"]); optId(s.id, `${sp}/id`); dup(s.id, `${sp}/id`);
    text(s.heading, `${sp}/heading`, 200, true); text(s.summary, `${sp}/summary`, 1000, false);
    if (s.beats !== undefined && (!Array.isArray(s.beats) || s.beats.length > 50)) return bad(`${sp}/beats`, "Must be a list of at most 50 beats");
    (s.beats as unknown[] | undefined)?.forEach((b, j) => {
      const bp = `${sp}/beats/${j}`;
      if (!isObj(b)) return bad(bp, "Must be an object");
      only(b, bp, ["id", "purpose", "action", "dialogue"]); optId(b.id, `${bp}/id`); dup(b.id, `${bp}/id`);
      text(b.purpose, `${bp}/purpose`, 500, true); text(b.action, `${bp}/action`, 2000, false);
      if (b.dialogue !== undefined && (!Array.isArray(b.dialogue) || b.dialogue.length > 100)) return bad(`${bp}/dialogue`, "Must be a list of at most 100 lines");
      (b.dialogue as unknown[] | undefined)?.forEach((d, k) => {
        const dp = `${bp}/dialogue/${k}`;
        if (!isObj(d)) return bad(dp, "Must be an object");
        only(d, dp, ["id", "character_id", "speaker", "text", "parenthetical"]); optId(d.id, `${dp}/id`); dup(d.id, `${dp}/id`);
        optId(d.character_id, `${dp}/character_id`); text(d.speaker, `${dp}/speaker`, 100, false); text(d.text, `${dp}/text`, 2000, true); text(d.parenthetical, `${dp}/parenthetical`, 200, false);
        if (d.character_id === undefined && d.speaker === undefined) bad(dp, "Needs a character_id or a speaker name");
      });
    });
  });
  return problems.length ? { ok: false, problems } : { ok: true, doc: input as unknown as Doc };
}

type Latest = { element_id: string; kind: string; scene_id: string | null; version_id: string; version_no: number; parent_element_id: string | null; position: number; content_hash: string; removed: boolean };
export async function latestElements(c: PoolClient, projectId: string): Promise<Latest[]> {
  return (await c.query(
    `SELECT DISTINCT ON (v.element_id) v.element_id, e.kind, e.scene_id, v.id AS version_id, v.version_no, v.parent_element_id, v.position, v.content_hash, v.removed
     FROM sp_element_versions v JOIN sp_elements e ON e.tenant_id=v.tenant_id AND e.id=v.element_id
     WHERE e.project_id=$1 ORDER BY v.element_id, v.version_no DESC`, [projectId])).rows;
}

export type RevisionResult = { revision_no: number; revision_id: string; doc_hash: string; added: string[]; changed: string[]; moved: string[]; removed: string[] };

// A revision typed by a person is 'manual'. A draft or an import says so, with where it came from.
export type RevisionMark = { source: "ai_draft" | "imported"; meta: Record<string, unknown> };

export async function writeRevision(c: PoolClient, tenantId: string, principal: string, projectId: string, input: Doc, mark?: RevisionMark): Promise<RevisionResult> {
  let doc = input;
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`screenplay:${projectId}`]);
  const cur = (await c.query("SELECT COALESCE(max(revision_no),0)::int n FROM screenplay_revisions WHERE project_id=$1", [projectId])).rows[0].n as number;
  if (cur !== doc.base_revision) throw new Problem(409, "REVISION_CONFLICT", "The screenplay changed since you opened it", `Latest revision is ${cur}`);
  const existing = new Map((await latestElements(c, projectId)).map((x) => [x.element_id.toLowerCase(), x]));
  const chars = new Set((await c.query("SELECT id FROM characters WHERE project_id=$1", [projectId])).rows.map((r) => String(r.id).toLowerCase()));

  // Check every named ID and character before writing anything.
  const claim = (id: string | undefined, kind: string, path: string) => {
    if (!id) return;
    const e = existing.get(id.toLowerCase());
    if (!e) throw new Problem(404, "NOT_FOUND", "An element ID was not found in this project", path);
    if (e.kind !== kind) throw new Problem(422, "INVALID", `That ID belongs to a ${e.kind}, not a ${kind}`, path);
    if (e.removed) throw new Problem(422, "INVALID", "A removed element cannot be brought back; add it as new", path);
  };
  doc.scenes.forEach((s, i) => {
    claim(s.id, "scene", `/scenes/${i}/id`);
    s.beats?.forEach((b, j) => { claim(b.id, "beat", `/scenes/${i}/beats/${j}/id`);
      b.dialogue?.forEach((d, k) => { claim(d.id, "dialogue", `/scenes/${i}/beats/${j}/dialogue/${k}/id`);
        if (d.character_id && !chars.has(d.character_id.toLowerCase())) throw new Problem(404, "NOT_FOUND", "A dialogue character is not in this project", `/scenes/${i}/beats/${j}/dialogue/${k}/character_id`); }); });
  });

  // New elements get their permanent IDs now, so the revision's hash covers them and the row is written once.
  doc = JSON.parse(JSON.stringify(doc)) as Doc;
  for (const s of doc.scenes) { s.id ??= randomUUID(); for (const b of s.beats ?? []) { b.id ??= randomUUID(); for (const d of b.dialogue ?? []) d.id ??= randomUUID(); } }
  const docHash = sha(doc);
  const rev = (await c.query("INSERT INTO screenplay_revisions(tenant_id, project_id, revision_no, doc_hash, created_by, source, source_meta) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id", [tenantId, projectId, cur + 1, docHash, principal, mark?.source ?? "manual", mark ? JSON.stringify(mark.meta) : null])).rows[0].id as string;
  const out: RevisionResult = { revision_no: cur + 1, revision_id: rev, doc_hash: docHash, added: [], changed: [], moved: [], removed: [] };
  const keep = new Set<string>();

  const put = async (kind: "scene" | "beat" | "dialogue", given: string | undefined, parent: string | null, position: number, content: Record<string, unknown>, sceneId?: string): Promise<string> => {
    const hash = sha({ content, parent });
    let id = given;
    const had = given ? existing.get(given.toLowerCase()) : undefined;
    if (!had) {
      let sc = sceneId ?? null;
      if (kind === "scene") {
        const pos = (await c.query("SELECT COALESCE(max(position),0)::int + 1 AS p FROM scenes WHERE project_id=$1", [projectId])).rows[0].p;
        sc = (await c.query("INSERT INTO scenes(tenant_id, project_id, position, created_by) VALUES ($1,$2,$3,$4) RETURNING id", [tenantId, projectId, pos, principal])).rows[0].id;
      }
      await c.query("INSERT INTO sp_elements(id, tenant_id, project_id, kind, scene_id, created_in_revision) VALUES ($1,$2,$3,$4,$5,$6)", [id, tenantId, projectId, kind, kind === "scene" ? sc : null, rev]);
      await c.query("INSERT INTO sp_element_versions(tenant_id, element_id, revision_id, version_no, parent_element_id, position, content, content_hash, change) VALUES ($1,$2,$3,1,$4,$5,$6,$7,'added')", [tenantId, id, rev, parent, position, JSON.stringify(content), hash]);
      out.added.push(id!);
    } else {
      const sameWords = had.content_hash === hash;
      if (!sameWords || had.position !== position) {
        await c.query("INSERT INTO sp_element_versions(tenant_id, element_id, revision_id, version_no, parent_element_id, position, content, content_hash, change) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
          [tenantId, id, rev, had.version_no + 1, parent, position, JSON.stringify(content), hash, sameWords ? "moved" : "changed"]);
        (sameWords ? out.moved : out.changed).push(id!);
      }
    }
    keep.add(id!.toLowerCase());
    return id!;
  };

  for (const [i, s] of doc.scenes.entries()) {
    const sid = await put("scene", s.id, null, i, { heading: s.heading, ...(s.summary ? { summary: s.summary } : {}) });
    for (const [j, b] of (s.beats ?? []).entries()) {
      const bid = await put("beat", b.id, sid, j, { purpose: b.purpose, ...(b.action ? { action: b.action } : {}) });
      for (const [k, d] of (b.dialogue ?? []).entries()) {
        await put("dialogue", d.id, bid, k, { ...(d.character_id ? { character_id: d.character_id.toLowerCase() } : {}), ...(d.speaker ? { speaker: d.speaker } : {}), text: d.text, ...(d.parenthetical ? { parenthetical: d.parenthetical } : {}) });
      }
      void bid;
    }
  }
  // Anything left out of the document was removed on purpose, with its place in history kept.
  for (const e of existing.values()) {
    if (e.removed || keep.has(e.element_id.toLowerCase())) continue;
    await c.query("INSERT INTO sp_element_versions(tenant_id, element_id, revision_id, version_no, parent_element_id, position, content, content_hash, removed, change) SELECT $1::uuid,$2::uuid,$3::uuid,$4::int,parent_element_id,position,content,content_hash,true,'removed' FROM sp_element_versions WHERE id=$5", [tenantId, e.element_id, rev, e.version_no + 1, e.version_id]);
    out.removed.push(e.element_id);
  }
  return out;
}

// Production scenes touched by a set of elements, and shots whose frozen sources they changed.
export async function impactOfRevision(c: PoolClient, projectId: string, revisionId: string) {
  const scenes = (await c.query(
    `WITH RECURSIVE up AS (
       SELECT v.element_id, v.parent_element_id FROM sp_element_versions v WHERE v.revision_id=$1 AND v.change <> 'moved'
       UNION SELECT p.element_id, p.parent_element_id FROM up JOIN LATERAL (SELECT DISTINCT ON (element_id) element_id, parent_element_id FROM sp_element_versions WHERE element_id = up.parent_element_id ORDER BY element_id, version_no DESC) p ON true)
     SELECT DISTINCT e.scene_id FROM up JOIN sp_elements e ON e.id=up.element_id WHERE e.scene_id IS NOT NULL`, [revisionId])).rows.map((r) => r.scene_id as string);
  const shots = (await c.query(
    `SELECT DISTINCT s.shot_id FROM shot_specs s
       JOIN sp_element_versions cited ON cited.id = ANY(s.source_element_version_ids)
       JOIN sp_element_versions nv ON nv.element_id = cited.element_id AND nv.revision_id=$2 AND nv.change IN ('changed','removed') AND nv.version_no > cited.version_no
     WHERE s.project_id=$1 AND s.revision = (SELECT max(x.revision) FROM shot_specs x WHERE x.shot_id=s.shot_id)`, [projectId, revisionId])).rows.map((r) => r.shot_id as string);
  const total = (await c.query("SELECT count(DISTINCT shot_id)::int n FROM shot_specs WHERE project_id=$1", [projectId])).rows[0].n as number;
  return { scenes, shots, unaffected_specced_shots: total - shots.length };
}
