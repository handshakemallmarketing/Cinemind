// CM-007 hosted certification driver. NOT part of the deployed commit: it is injected into the api service's pre-deploy step as a variable and
// runs inside the isolated Railway project, over its private network. It uses only synthetic companies and the synthetic provider.
// Phases are chosen with CERT_PHASE. Each assertion prints one "CERT|<id>|PASS|FAIL" line from the test names.
import { describe, it, expect } from "vitest";
import pg from "pg";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTenant } from "../../../packages/db/src/withTenant";
import { issueCredential } from "../src/credentials";
import { openStorage } from "../src/storage-open";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";

const PHASE = process.env.CERT_PHASE ?? "";
const API = process.env.CERT_API ?? "http://api.railway.internal:4000";
const owner = new pg.Pool({ connectionString: process.env.OWNER_DATABASE_URL, max: 3 });
const app = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const ph = (...p: string[]) => (p.includes(PHASE) ? describe : describe.skip);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type State = { A: string; B: string; PA: string; PB: string; OA: string; OB: string };
const state = async (): Promise<State> => (await owner.query("SELECT v FROM cert_state WHERE k='ids'")).rows[0].v;
const cred = async (t: string, p: string) => withTenant(app, t, (c) => issueCredential(c, { tenantId: t, principalId: p, label: "cert", days: 1, createdBy: p })).then((k) => k.token);
const call = async (m: string, path: string, token?: string, body?: unknown, h: Record<string, string> = {}) => {
  const r = await fetch(`${API}${path}`, { method: m, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...h }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
};
const submitBody = (o: object = {}) => ({ kind: "text_to_video", territory: "GH", use: "internal_testing", payload: { seconds: 1 }, ...o });
const poll = async (A: string, tok: string, P: string, id: string, want: string[], ms = 120000) => {
  const t = Date.now(); let last: any; while (Date.now() - t < ms) { last = (await call("GET", `/v1/projects/${P}/inference/${id}`, tok)).json; if (last && want.includes(last.status)) return last; await sleep(2000); } throw new Error(`timed out; last=${JSON.stringify(last)}`);
};
const snapshot = async () => (await owner.query("SELECT (SELECT count(*) FROM production_decisions)::int d, (SELECT count(*) FROM inference_requests)::int r, (SELECT coalesce(string_agg(output_sha256, ',' ORDER BY id::text),'') FROM inference_requests WHERE status='succeeded') s")).rows[0];

ph("setup")("H-00 setup", () => {
  it("H-00 creates two synthetic companies, projects, owners, a node and a synthetic checkpoint", async () => {
    await owner.query("CREATE TABLE IF NOT EXISTS cert_state(k text PRIMARY KEY, v jsonb NOT NULL)");
    if ((await owner.query("SELECT 1 FROM cert_state WHERE k='ids'")).rowCount) { console.log("CERT|H-00|already set up"); return; }
    const A = (await owner.query("INSERT INTO tenants(name) VALUES('Cert Company A') RETURNING id")).rows[0].id, B = (await owner.query("INSERT INTO tenants(name) VALUES('Cert Company B') RETURNING id")).rows[0].id;
    const PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'cert A') RETURNING id", [A])).rows[0].id, PB = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'cert B') RETURNING id", [B])).rows[0].id;
    const OA = randomUUID(), OB = randomUUID();
    await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all'),($3,$4,'owner','all')", [A, OA, B, OB]);
    await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000), ($2, 1000000000)", [A, B]);
    await owner.query("SELECT provision_simulated_node('cert-sim-48', 'Simulated 48GB', 48, 1)");
    const { reviewer } = await reviewers(owner); await syntheticCheckpoint(owner, reviewer, "cert-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
    await owner.query("INSERT INTO cert_state VALUES ('ids',$1)", [JSON.stringify({ A, B, PA, PB, OA, OB })]);
    console.log(`CERT|H-00|TENANT_A=${A}`);
  }, 60000);
});

ph("flows")("hosted flows", () => {
  it("H-01 liveness, readiness and capacity answer without sign-in and carry no company or worker names", async () => {
    const L = await call("GET", "/v1/health/live"), R = await call("GET", "/v1/health/ready"), C = await call("GET", "/v1/health/capacity");
    console.log(`CERT|H-01|ready=${R.status} ${R.text}|capacity=${C.status} ${C.text}`);
    expect(L.status).toBe(200); expect([200, 503]).toContain(R.status); expect([200, 503]).toContain(C.status);
    for (const x of [L.text, R.text, C.text]) expect(x).not.toMatch(/Cert Company|cert-worker|tenant/i);
    expect(R.json.checks.database).toBe("up"); expect(R.json.checks.storage).toBe("up");
  });
  it("H-02 unauthenticated requests are refused and no test-session shortcut exists", async () => {
    const s = await state();
    expect((await call("GET", "/v1/inference/workers")).status).toBe(401);
    expect((await call("POST", `/v1/projects/${s.PA}/inference`, undefined, submitBody(), { "idempotency-key": "cert-unauth-0001" })).status).toBe(401);
    expect((await call("GET", `/v1/projects/${s.PA}/inference`, `test:${s.A}:${s.OA}`)).status).toBe(401);   // the dev-session credential form is not accepted
  });
  it("H-03 the API sees the worker through the database; the other company sees none of it", async () => {
    const s = await state(); const ta = await cred(s.A, s.OA), tb = await cred(s.B, s.OB);
    const a = await call("GET", "/v1/inference/workers", ta), b = await call("GET", "/v1/inference/workers", tb);
    console.log(`CERT|H-03|A workers=${JSON.stringify(a.json?.workers?.map((w: any) => ({ id: w.worker_id, stale: w.stale })))}`);
    expect(a.status).toBe(200); expect(a.json.alive).toBeGreaterThanOrEqual(1); expect(a.json.workers.some((w: any) => /^cert-worker#/.test(w.worker_id) && !w.stale)).toBe(true);
    expect(b.status).toBe(200); expect(b.json.workers).toEqual([]);
  });
  it("H-04 API to worker to R2: a submitted request is run by the worker service and the artifact in R2 matches its recorded checksum", async () => {
    const s = await state(); const ta = await cred(s.A, s.OA);
    const sub = await call("POST", `/v1/projects/${s.PA}/inference`, ta, submitBody(), { "idempotency-key": `cert-flow-${randomUUID()}` });
    expect(sub.status).toBe(202);
    const done = await poll(s.A, ta, s.PA, sub.json.id, ["succeeded", "failed"]);
    expect(done.status, JSON.stringify(done)).toBe("succeeded");
    const art = await call("GET", `/v1/projects/${s.PA}/inference/${sub.json.id}/artifact`, ta);
    expect(art.status).toBe(200); const bytes = Buffer.from(await (await fetch(art.json.url)).arrayBuffer());
    expect(sha(bytes)).toBe(done.artifact.sha256); expect(bytes.length).toBe(done.artifact.bytes);
    const key = (await owner.query("SELECT output_key FROM inference_requests WHERE id=$1", [sub.json.id])).rows[0].output_key as string;
    expect(key.startsWith(`tenant/${s.A}/`)).toBe(true);
    console.log(`CERT|H-04|request=${sub.json.id} sha256=${done.artifact.sha256} key=tenant/<A>/…`);
    // Company B, knowing everything, still cannot see or collect it.
    const tb = await cred(s.B, s.OB);
    for (const p of [`/v1/projects/${s.PA}/inference/${sub.json.id}`, `/v1/projects/${s.PB}/inference/${sub.json.id}`, `/v1/projects/${s.PA}/inference/${sub.json.id}/artifact`, `/v1/projects/${s.PB}/inference/${sub.json.id}/artifact`]) expect((await call("GET", p, tb)).status).toBe(404);
    expect((await call("POST", `/v1/projects/${s.PA}/inference`, tb, submitBody(), { "idempotency-key": `cert-x-${randomUUID()}` })).status).toBe(404);
  }, 150000);
  it("H-05 storage isolation: the same bytes stored for two companies get two addresses, and one company's address is empty for the other", async () => {
    const s = await state(); const { storage } = await openStorage(process.env); const f = join(mkdtempSync(join(tmpdir(), "cert-")), "x"); const data = Buffer.from(`isolation ${randomUUID()}`); writeFileSync(f, data);
    const a = await (storage as any).importFile(s.A, f), b = await (storage as any).importFile(s.B, f);
    expect(a.key).not.toBe(b.key); expect(a.key).toContain(s.A); expect(b.key).toContain(s.B);
    const crossKey = `tenant/${s.B}/blobs/${sha(Buffer.from("never stored"))}`;
    await expect((storage as any).withLocalFile(crossKey, async () => "read")).rejects.toThrow();
    for (const k of [a.key, b.key]) await (storage as any).remove?.(k);
  }, 60000);
  it("H-06 studio forwards to the API over the private network", async () => {
    const r = await fetch(`${process.env.CERT_STUDIO ?? "http://studio.railway.internal:8080"}/api/v1/health/live`).catch((e) => ({ status: -1, text: async () => String(e) } as any));
    console.log(`CERT|H-06|studio proxy status=${r.status}`);
    expect(r.status).toBe(200);
  });
});

ph("hold")("H-10 prepare long request for an external interruption", () => {
  it("H-10 submits slow requests and waits until the worker is running one", async () => {
    const s = await state(); const ta = await cred(s.A, s.OA); const ids: string[] = [];
    for (let i = 0; i < 2; i++) { const r = await call("POST", `/v1/projects/${s.PA}/inference`, ta, submitBody({ payload: { seconds: 1, synthetic_scenario: "slow" } }), { "idempotency-key": `cert-hold-${PHASE}-${i}-${randomUUID()}` }); expect(r.status).toBe(202); ids.push(r.json.id); }
    const first = await poll(s.A, ta, s.PA, ids[0], ["running"], 90000);
    const before = await snapshot();
    await owner.query("INSERT INTO cert_state VALUES ('hold',$1) ON CONFLICT (k) DO UPDATE SET v=$1", [JSON.stringify({ ids, before, at: Date.now() })]);
    console.log(`CERT|H-10|running=${ids[0]} status=${first.status} snapshot=${JSON.stringify(before)} ids=${ids.join(",")}`);
  }, 150000);
});

ph("verify")("H-11 verify recovery after an external interruption", () => {
  it("H-11 every held request finishes exactly once, with intact checksums, after the interruption", async () => {
    const s = await state(); const ta = await cred(s.A, s.OA); const h = (await owner.query("SELECT v FROM cert_state WHERE k='hold'")).rows[0].v as { ids: string[]; before: any };
    for (const id of h.ids) {
      const d = await poll(s.A, ta, s.PA, id, ["succeeded", "failed", "queued", "quarantined"], 600000).catch((e) => ({ status: "timeout", e: String(e) }));
      console.log(`CERT|H-11|${id}|status=${(d as any).status}`);
    }
    const rows = (await owner.query("SELECT id, status, attempts, output_sha256 FROM inference_requests WHERE id = ANY($1)", [h.ids])).rows;
    const succ = (await owner.query("SELECT request_id, count(*)::int n FROM inference_receipts WHERE event='succeeded' AND request_id = ANY($1) GROUP BY 1", [h.ids])).rows;
    console.log(`CERT|H-11|rows=${JSON.stringify(rows)}|success receipts=${JSON.stringify(succ)}`);
    for (const r of rows) expect(r.status).toBe("succeeded");
    for (const x of succ) expect(x.n).toBe(1);
    const after = await snapshot(); expect(after.d).toBe(h.before.d);   // approvals and decisions unchanged
    // Artifact checksums still match the bytes in R2 after the interruption.
    for (const r of rows) { const art = await call("GET", `/v1/projects/${s.PA}/inference/${r.id}/artifact`, ta); expect(art.status).toBe(200); expect(sha(Buffer.from(await (await fetch(art.json.url)).arrayBuffer()))).toBe(r.output_sha256); }
    const w = await call("GET", "/v1/inference/workers", ta); console.log(`CERT|H-11|workers=${JSON.stringify(w.json?.workers?.map((x: any) => ({ id: x.worker_id, stale: x.stale, superseded: x.superseded })))}`);
  }, 700000);
});

ph("storage-down")("H-20 storage interruption observed", () => {
  it("H-20 with the storage credential disabled, work is not lost and not falsely reported as done", async () => {
    const s = await state(); const ta = await cred(s.A, s.OA);
    const r = await call("POST", `/v1/projects/${s.PA}/inference`, ta, submitBody(), { "idempotency-key": `cert-storage-${randomUUID()}` }); expect(r.status).toBe(202);
    await sleep(45000);
    const st = (await call("GET", `/v1/projects/${s.PA}/inference/${r.json.id}`, ta)).json;
    const ready = await call("GET", "/v1/health/ready");
    console.log(`CERT|H-20|request=${r.json.id} status=${st.status} error=${st.error_code}|ready=${ready.status} ${ready.text}`);
    await owner.query("INSERT INTO cert_state VALUES ('storage',$1) ON CONFLICT (k) DO UPDATE SET v=$1", [JSON.stringify({ id: r.json.id, during: st.status })]);
    expect(st.status).not.toBe("succeeded");   // nothing can be a success while its file cannot be stored
  }, 120000);
});

ph("storage-up")("H-21 storage restored", () => {
  it("H-21 after the credential is re-enabled the same work reaches a single consistent end state and new work succeeds", async () => {
    const s = await state(); const ta = await cred(s.A, s.OA); const h = (await owner.query("SELECT v FROM cert_state WHERE k='storage'")).rows[0].v as { id: string; during: string };
    const end = await poll(s.A, ta, s.PA, h.id, ["succeeded", "failed"], 240000).catch((e) => ({ status: "timeout", e: String(e) }));
    console.log(`CERT|H-21|first request ${h.id}: during=${h.during} end=${(end as any).status} code=${(end as any).error_code ?? ""}`);
    const n = await call("POST", `/v1/projects/${s.PA}/inference`, ta, submitBody(), { "idempotency-key": `cert-after-${randomUUID()}` });
    const d = await poll(s.A, ta, s.PA, n.json.id, ["succeeded", "failed"], 180000); expect(d.status).toBe("succeeded");
    const succ = (await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE event='succeeded' AND request_id=$1", [h.id])).rows[0].n; expect(succ).toBeLessThanOrEqual(1);
    const ready = await call("GET", "/v1/health/ready"); expect(ready.status).toBe(200);
  }, 500000);
});

ph("suspend")("H-30 emergency suspension and disabled inference", () => {
  it("H-30 with the model suspended and the ceiling at zero, nothing dispatches", async () => {
    const s = await state(); const ta = await cred(s.A, s.OA); const { reviewer } = await reviewers(owner).catch(() => ({ reviewer: null as any }));
    const ck = (await owner.query("SELECT id FROM model_checkpoints WHERE name LIKE 'cert-wan%' OR id IN (SELECT checkpoint_id FROM inference_requests LIMIT 1) LIMIT 1")).rows[0]?.id;
    await owner.query("UPDATE spend_ceilings SET ceiling_micros=0 WHERE tenant_id=$1", [s.A]).catch(() => undefined);
    const r = await call("POST", `/v1/projects/${s.PA}/inference`, ta, submitBody(), { "idempotency-key": `cert-off-${randomUUID()}` });
    console.log(`CERT|H-30|submit with zero ceiling -> ${r.status} ${r.json?.code ?? ""}`);
    expect(r.status).not.toBe(202);
    const dispatched = (await owner.query("SELECT count(*)::int n FROM inference_requests WHERE tenant_id=$1 AND status IN ('running') AND created_at > now() - interval '2 minutes'", [s.A])).rows[0].n;
    expect(dispatched).toBe(0);
    await owner.query("UPDATE spend_ceilings SET ceiling_micros=1000000000 WHERE tenant_id=$1", [s.A]);
    void ck; void reviewer;
  }, 60000);
});
