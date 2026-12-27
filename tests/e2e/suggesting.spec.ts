import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// The Shots page's suggestion panel as a person meets it. The server answers with fixed replies (the real rules are tested in
// the API tests), so this shows every state a person can reach. The only writer is the simulated one.
test.use({ baseURL: "http://127.0.0.1:3101" });
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: "reduce" }); });

const CO = "00000000-0000-0000-0000-00000000000a", PID = "00000000-0000-0000-0000-0000000000f1";
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
type Shot = { shot_id: string; scene_id: string; position: number; version_no: number; duration_frames: number; instructions: string; suggested: boolean; spec: null; takes: [] };
type St = {
  role: string; enabled: boolean; scenes: number; blocked: string | null; delayMs: number; spent: number; shots: Shot[];
  posts: { headers: Record<string, string> }[]; switches: boolean[]; reply: () => { status: number; body: unknown };
};
const fresh = (o: Partial<St> = {}): St => ({
  role: "owner", enabled: true, scenes: 2, blocked: null, delayMs: 0, spent: 0, shots: [], posts: [], switches: [],
  reply: () => ({ status: 201, body: { id: "g1", status: "succeeded", last_error: null, shots_added: 2 } }), ...o,
});
async function serve(page: Page, S: St) {
  await page.route("**/api/v1/**", (r) => json(r, { code: "NOT_FOUND", title: "Not found" }, 404));
  await page.route("**/api/v1/me", (r) => json(r, { principal_id: "p1", email: "person@example.test", email_verified: true, second_factor: true, waiting_invitations: 0, active_tenant_id: CO, companies: [{ tenant_id: CO, name: "Studio Co", role: S.role, needs_second_factor: false }] }));
  await page.route("**/api/v1/gateway/providers", (r) => json(r, { live_providers_enabled: 0 }));
  await page.route("**/api/v1/budget", (r) => json(r, { committed_micros: S.spent }));
  await page.route(`**/api/v1/projects/${PID}`, (r) => json(r, { brief: "A short film" }));
  await page.route(`**/api/v1/projects/${PID}/screenplay`, (r) => json(r, {
    revision: 1, source: "manual",
    scenes: Array.from({ length: S.scenes }, (_, i) => ({ id: `s${i}`, scene_id: `s${i}`, heading: `INT. PLACE ${i + 1} - DAY`, beats: [{ id: `b${i}`, purpose: "p", action: "Someone acts.", dialogue: [] }] })) }));
  await page.route(`**/api/v1/projects/${PID}/shots`, (r) => json(r, { shots: S.shots }));
  await page.route(`**/api/v1/projects/${PID}/shots/suggesting`, (r) => json(r, {
    enabled: S.enabled, can_suggest: true, can_switch: S.role === "owner", provider: "simulated_writer", provider_label: "Simulated writer (not a real AI)", simulated: true,
    sends: ["scenes", "instruction", "shot_shape"], scene_count: S.scenes - new Set(S.shots.map((s) => s.scene_id)).size, quote_micros: 1500, ceiling_available_micros: 98000, blocked_reason: S.blocked }));
  await page.route("**/api/v1/features/shot-suggestions", (r) => { S.switches.push((r.request().postDataJSON() as { on: boolean }).on); S.enabled = S.switches.at(-1)!; return json(r, { enabled: S.enabled }); });
  await page.route(`**/api/v1/projects/${PID}/shots/suggestions`, async (r) => {
    S.posts.push({ headers: r.request().headers() });
    if (S.delayMs) await new Promise((res) => setTimeout(res, S.delayMs));
    const a = S.reply();
    // Only a finished suggestion adds shots. A failed one answers 201 with status "failed" and must leave the film as it was.
    if (a.status < 300 && (a.body as { status?: string }).status === "succeeded") {
      S.shots = [0, 1].map((i) => ({ shot_id: `sh${i}`, scene_id: `s${i}`, position: 1, version_no: 1, duration_frames: 120, suggested: true, spec: null, takes: [],
        instructions: "Wide, eye level, static. Someone acts." }));
      S.spent = 1500;
    }
    return json(r, a.body, a.status);
  });
}
async function scan(page: Page, what: string) {
  // Wait for the page's own heading first, so the scan never runs against a page that has not drawn yet.
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  await page.waitForFunction(() => document.getAnimations().length === 0);
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.help} ${v.nodes.slice(0, 2).map((n) => n.target.join(" ")).join(" | ")}`), `${what} has accessibility problems`).toEqual([]);
}
const panel = (page: Page) => page.getByRole("region", { name: "Suggest shots" });
const open = (page: Page) => page.goto(`/projects/${PID}/shots`);

test("with suggestions off an owner sees the switch and an editor is told an owner must switch it on; no suggest button for either", async ({ page }) => {
  const S = fresh({ enabled: false });
  await serve(page, S);
  await open(page);
  await expect(panel(page)).toContainText("Shot suggestions are off for this company");
  await expect(panel(page).getByRole("button", { name: "Suggest shots for these scenes" })).toHaveCount(0);
  await scan(page, "The suggestion panel when off");
  await panel(page).getByRole("button", { name: "Switch on shot suggestions" }).click();
  await expect(panel(page).getByRole("button", { name: "Suggest shots for these scenes" })).toBeVisible();
  expect(S.switches).toEqual([true]);
  const E = fresh({ enabled: false, role: "editor" });
  await page.unroute("**/api/v1/**");
  await serve(page, E);
  await open(page);
  await expect(panel(page)).toContainText("An owner can switch it on");
  await expect(panel(page).getByRole("button", { name: "Switch on shot suggestions" })).toHaveCount(0);
});

test("pressing the button first shows what is sent and what it costs, and sends nothing until confirmed", async ({ page }) => {
  const S = fresh();
  await serve(page, S);
  await open(page);
  await panel(page).getByRole("button", { name: "Suggest shots for these scenes" }).click();
  await expect(panel(page)).toContainText("Sends the text of the scenes below that have no shots, a fixed instruction and the shot structure to: Simulated writer (not a real AI).");
  await expect(panel(page)).toContainText("Scenes: 2");
  await expect(panel(page)).toContainText("Estimated cost: 1500 micro-units. Spending ceiling left: 98000 micro-units.");
  expect(S.posts).toHaveLength(0);
  await scan(page, "The suggestion panel asking to confirm");
  await panel(page).getByRole("button", { name: "Cancel" }).click();
  expect(S.posts).toHaveLength(0);
});

test("a double press makes one request with an Idempotency-Key, then the shots appear marked suggested, and the strip updates", async ({ page }) => {
  const S = fresh({ delayMs: 400 });
  await serve(page, S);
  await open(page);
  await expect(page.getByRole("status", { name: "What is switched on" })).toContainText("Nothing spent");
  await panel(page).getByRole("button", { name: "Suggest shots for these scenes" }).click();
  const send = panel(page).getByRole("button", { name: "Send the scenes and suggest shots" });
  await send.dblclick();
  await expect(page.getByRole("status").filter({ hasText: "Added 2 suggested shots" })).toContainText("Check them before you rely on them.");
  expect(S.posts).toHaveLength(1);
  expect(S.posts[0]!.headers["idempotency-key"]).toMatch(/.{8,}/);
  await expect(page.getByText("Suggested, not reviewed")).toHaveCount(2);
  await expect(page.getByText("Wide, eye level, static. Someone acts.").first()).toBeVisible();
  await expect(page.getByRole("status", { name: "What is switched on" })).toContainText("1500 micro-units spent");
  await expect(panel(page)).toHaveCount(0); // every scene has shots now
  await scan(page, "The shots page with suggested shots");
});

test("a refusal over the ceiling and a failed answer are each said in one plain sentence", async ({ page }) => {
  const S = fresh({ reply: () => ({ status: 409, body: { code: "BUDGET_EXCEEDED", title: "This would go over the spending ceiling", detail: "The ceiling is 0 micro-units, 0 is already spent, 0 is held for other work, and this needs 1500." } }) });
  await serve(page, S);
  await open(page);
  await panel(page).getByRole("button", { name: "Suggest shots for these scenes" }).click();
  await panel(page).getByRole("button", { name: "Send the scenes and suggest shots" }).click();
  await expect(panel(page).getByRole("alert")).toContainText("This would go over the spending ceiling");
  await scan(page, "The suggestion panel after a refusal");
  S.reply = () => ({ status: 201, body: { id: "g2", status: "failed", last_error: "The writer's answer was not a usable list of shots, so nothing was saved and nothing was charged.", shots_added: 0 } });
  await panel(page).getByRole("button", { name: "Send the scenes and suggest shots" }).click();
  await expect(panel(page).getByRole("alert")).toContainText("nothing was saved and nothing was charged");
});

test("the panel is absent when every scene has shots, and a hand-made shot has no mark", async ({ page }) => {
  const S = fresh({ shots: [0, 1].map((i) => ({ shot_id: `h${i}`, scene_id: `s${i}`, position: 1, version_no: 1, duration_frames: 48, instructions: "By hand.", suggested: false, spec: null, takes: [] as [] })) });
  await serve(page, S);
  await open(page);
  await expect(page.getByRole("heading", { name: "Shots" })).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByText("Suggested, not reviewed")).toHaveCount(0);
});
