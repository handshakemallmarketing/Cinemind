import { it } from "vitest";
import pg from "pg";
const owner = new pg.Pool({ connectionString: process.env.OWNER_DATABASE_URL, max: 2 });
const API = process.env.CERT_API ?? "http://api.railway.internal:4000";
const get = async (p: string) => { try { const r = await fetch(API + p); return r.status + " " + (await r.text()); } catch (e) { return "unreachable " + String(e).slice(0, 80); } };
const q = async (s: string) => { try { return (await owner.query(s)).rows; } catch (e) { return [String(e).slice(0, 150)]; } };
it("R probe", async () => {
  console.log("CERT|R|heartbeats=" + JSON.stringify(await q("SELECT worker_id, superseded_at IS NOT NULL AS superseded, now()-last_seen_at < interval '30 seconds' AS fresh FROM worker_heartbeats ORDER BY last_seen_at DESC LIMIT 6")));
  console.log("CERT|R|requests=" + JSON.stringify(await q("SELECT status, count(*)::int n FROM inference_requests GROUP BY 1")));
  console.log("CERT|R|duplicate_success=" + JSON.stringify(await q("SELECT request_id, count(*)::int n FROM inference_receipts WHERE event='succeeded' GROUP BY 1 HAVING count(*)>1")));
  console.log("CERT|R|receipts=" + JSON.stringify(await q("SELECT event, count(*)::int n FROM inference_receipts GROUP BY 1 ORDER BY 1")));
  console.log("CERT|R|live=" + await get("/v1/health/live")); console.log("CERT|R|ready=" + await get("/v1/health/ready")); console.log("CERT|R|capacity=" + await get("/v1/health/capacity"));
  await owner.end();
}, 60000);
