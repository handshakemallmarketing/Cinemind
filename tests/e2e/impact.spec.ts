import { test, expect } from "@playwright/test";

const API = "http://127.0.0.1:4000";
const H = { authorization: "Bearer test:00000000-0000-0000-0000-0000000000d0:00000000-0000-0000-0000-0000000000d1" };

test("the studio says how many approved items would go stale if the script changes", async ({ page, request }) => {
  const post = async (url: string, data: object) => (await request.post(API + url, { headers: H, data })).json();
  const p = await post("/v1/projects", { brief: "Impact film" });
  await post(`/v1/projects/${p.id}/scripts`, { content: "draft", base_revision: 0 });
  const proj = await (await request.get(`${API}/v1/projects/${p.id}`, { headers: H })).json();
  const scene = await post(`/v1/projects/${p.id}/scenes`, { position: 1 });
  const shot = await post(`/v1/scenes/${scene.id}/shots`, { duration_frames: 24 });
  const sv = await (await request.get(`${API}/v1/artifact-versions?logical_id=${shot.shot_id}`, { headers: H })).json();
  await post("/v1/dependencies", { from: proj.script.version_id, to: sv[0].id, edge_type: "uses", reason: "shot uses script" });
  await post("/v1/approvals", { subject_version_id: sv[0].id, hash: sv[0].hash, decision: "APPROVED" });

  await page.goto(`/projects/${p.id}`);
  await expect(page.getByText("1 item would go stale.")).toBeVisible();
});

test("says nothing depends on a script that has no dependants", async ({ page, request }) => {
  const p = await (await request.post(API + "/v1/projects", { headers: H, data: { brief: "Lonely film" } })).json();
  await request.post(`${API}/v1/projects/${p.id}/scripts`, { headers: H, data: { content: "x", base_revision: 0 } });
  await page.goto(`/projects/${p.id}`);
  await expect(page.getByText("Nothing depends on this version.")).toBeVisible();
});
