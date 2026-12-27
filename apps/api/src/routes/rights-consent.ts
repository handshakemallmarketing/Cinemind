import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { authorize, requireSession, type Ctx } from "./projects";

const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const KINDS = ["signed_release", "licence_agreement", "contract", "public_domain_notice", "other"] as const;

// Where a rights record stands on proof of consent, in words an owner can act on.
//   no_evidence            nothing attached yet
//   awaiting_verification  evidence attached (or more added since the last check) and no second person has checked it
//   verified / rejected    the latest check, made after the latest evidence
export async function consentState(c: PoolClient, rightsId: string) {
  const evidence = (await c.query("SELECT id, kind, document_sha256, signatory, signed_on::text AS signed_on, note, created_at, created_by FROM rights_evidence WHERE rights_id=$1 ORDER BY created_at, id", [rightsId])).rows;
  const checks = (await c.query("SELECT id, decision, note, created_at, created_by FROM rights_verifications WHERE rights_id=$1 ORDER BY seq", [rightsId])).rows;
  const last = checks[checks.length - 1];
  const newest = evidence[evidence.length - 1];
  const state = !evidence.length ? "no_evidence" : last && new Date(last.created_at) > new Date(newest.created_at) ? (last.decision === "VERIFIED" ? "verified" : "rejected") : "awaiting_verification";
  return { state, evidence, verifications: checks };
}

// Proof that a rights record is real, and a second person's check of it. Uses that leave the building (generation, export,
// release) count a record only once it is verified. Nothing here is edited or deleted; a new check or new evidence supersedes.
export function registerRightsConsent(app: FastifyInstance, ctx: Ctx) {
  async function load(c: PoolClient, id: string) {
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Rights record not found");
    const r = (await c.query("SELECT r.id, r.created_by, EXISTS (SELECT 1 FROM rights_events e WHERE e.rights_id=r.id) AS revoked FROM rights_records r WHERE r.id=$1", [id])).rows[0];
    if (!r) throw new Problem(404, "NOT_FOUND", "Rights record not found");
    return r as { id: string; created_by: string | null; revoked: boolean };
  }

  app.get("/v1/rights/:id/consent", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      await load(c, id);
      return consentState(c, id);
    });
  });

  app.post("/v1/rights/:id/evidence", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { kind?: unknown; document_sha256?: unknown; signatory?: unknown; signed_on?: unknown; note?: unknown };
    const problems: { path: string; message: string }[] = [];
    if (!KINDS.includes(b.kind as never)) problems.push({ path: "/kind", message: `One of: ${KINDS.join(", ")}.` });
    const sha = typeof b.document_sha256 === "string" ? b.document_sha256.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{64}$/.test(sha)) problems.push({ path: "/document_sha256", message: "The SHA-256 of the document, 64 hexadecimal characters." });
    const signatory = typeof b.signatory === "string" ? b.signatory.trim() : "";
    if (!signatory || signatory.length > 200) problems.push({ path: "/signatory", message: "Who signed or granted it, 1 to 200 characters." });
    const signedOn = typeof b.signed_on === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.signed_on) && !Number.isNaN(Date.parse(b.signed_on)) ? b.signed_on : "";
    if (!signedOn) problems.push({ path: "/signed_on", message: "The date it was signed, as YYYY-MM-DD." });
    else if (signedOn > new Date().toISOString().slice(0, 10)) problems.push({ path: "/signed_on", message: "A document cannot be signed in the future." });
    if (b.note !== undefined && (typeof b.note !== "string" || b.note.length > 1000)) problems.push({ path: "/note", message: "At most 1000 characters." });
    if (problems.length) throw new Problem(422, "INVALID", "The proof is incomplete", "", { problems });
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director"]);
      const r = await load(c, id);
      if (r.revoked) throw new Problem(409, "STATE_CONFLICT", "These rights were revoked", "Proof cannot be added to rights that have ended.");
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`consent:${id}`]);
      const e = await c.query("INSERT INTO rights_evidence(tenant_id, rights_id, kind, document_sha256, signatory, signed_on, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id", [s.tenantId, id, b.kind, sha, signatory, signedOn, (b.note as string | undefined) ?? null, s.principalId]);
      return { id: e.rows[0].id as string, consent: (await consentState(c, id)).state };
    });
    return reply.code(201).send(out);
  });

  app.post("/v1/rights/:id/verifications", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { decision?: unknown; note?: unknown };
    if (b.decision !== "VERIFIED" && b.decision !== "REJECTED") throw new Problem(422, "INVALID", "Say VERIFIED or REJECTED", "", { problems: [{ path: "/decision", message: "VERIFIED or REJECTED." }] });
    const note = typeof b.note === "string" ? b.note.trim() : "";
    if (b.note !== undefined && (typeof b.note !== "string" || note.length > 1000)) throw new Problem(422, "INVALID", "The note is too long", "", { problems: [{ path: "/note", message: "At most 1000 characters." }] });
    if (b.decision === "REJECTED" && !note) throw new Problem(422, "INVALID", "Say why it is rejected", "", { problems: [{ path: "/note", message: "A rejection needs a reason." }] });
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director"]);
      const r = await load(c, id);
      if (r.revoked) throw new Problem(409, "STATE_CONFLICT", "These rights were revoked", "Rights that have ended cannot be verified.");
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`consent:${id}`]);
      const st = await consentState(c, id);
      if (!st.evidence.length) throw new Problem(409, "NO_EVIDENCE", "There is no proof to check yet", "Attach the signed release or licence first.");
      // A second pair of eyes: not the person who recorded the rights, and not anyone who attached the proof.
      const involved = new Set<string>([...(r.created_by ? [r.created_by] : []), ...st.evidence.map((e) => e.created_by as string)]);
      if (involved.has(s.principalId)) throw new Problem(403, "FORBIDDEN", "A different person has to check this", "The person who recorded these rights or attached the proof cannot be the one to verify it.");
      const v = await c.query("INSERT INTO rights_verifications(tenant_id, rights_id, decision, note, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id", [s.tenantId, id, b.decision, note || null, s.principalId]);
      return { id: v.rows[0].id as string, consent: (await consentState(c, id)).state };
    });
    return reply.code(201).send(out);
  });
}
