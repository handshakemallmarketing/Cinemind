import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// A suggestion made behind the reply, as a person meets it: the server answers at once with a waiting job, and the page follows it.
// The server's replies are fixed here (the real rules are in the API tests). The only writer is the simulated one.
test.use({ baseURL: "http://127.0.0.1:3101" });
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: "reduce" }); });

const CO = "00000000-0000-0000-0000-00000000000a", PID = "00000000-0000-0000-0000-0000000000f1";
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
type Job = { id: string; status: string; last_error: string | null; shots_added: number };
type St = { statuses: Job[]; asked: number; overlapping: number; inAsk: number; posts: number; started: boolean; done: boolean; asksDelayMs: number };
const job = (status: string, extra: Partial<Job> = {}): Job => ({ id: "g1", status, last_error: null, shots_added: 0, ...extra });
const fresh = (o: Partial<St> = {}): St => ({ statuses: [job("running"), job("succeeded", { shots_added: 2 })], asked: 0, overlapping: 0, inAsk: 0, posts: 0, started: false, done: false, asksDelayMs: 0, ...o });
async function serve(page: Page, S: St) {
  await page.route("**/api/v1/**", (r) => json(r, { code: "NOT_FOUND", title: "Not found" }, 404));
  await page.route("**/api/v1/me", (r) => json(r, { principal_id: "p1", email: "person@example.test", email_verified: true, second_factor: true, waiting_invitations: 0, active_tenant_id: CO, companies: [{ tenant_id: CO, name: "Studio Co", role: "owner", needs_second_factor: false }] }));
  await page.route("**/api/v1/gateway/providers", (r) => json(r, { live_providers_enabled: 0 }));
  await page.route("**/api/v1/budget", (r) => json(r, { committed_micros: 0 }));
  await page.route(`**/api/v1/projects/${PID}`, (r) => json(r, { brief: "A short film" }));
  await page.route(`**/api/v1/projects/${PID}/screenplay`, (r) => json(r, { revision: 1, source: "manual", scenes: [0, 1].map((i) => ({ id: `s${i}`, scene_id: `s${i}`, heading: `INT. PLACE ${i + 1} - DAY`, beats: [{ id: `b${i}`, purpose: "p", action: "Someone acts.", dialogue: [] }] })) }));
  await page.route(`**/api/v1/projects/${PID}/shots`, (r) => json(r, { shots: S.done ? [0, 1].map((i) => ({ shot_id: `sh${i}`, scene_id: `s${i}`, position: 1, version_no: 1, duration_frames: 120, suggested: true, spec: null, takes: [], instructions: "Wide, eye level, static. Someone acts." })) : [] }));
  await page.route(`**/api/v1/projects/${PID}/shots/suggesting`, (r) => json(r, {
    enabled: true, can_suggest: true, can_switch: true, provider: "simulated_writer", provider_label: "Simulated writer (not a real AI)", simulated: true,
    sends: ["scenes", "instruction", "shot_shape"], scene_count: S.done ? 0 : 2, quote_micros: 1500, ceiling_available_micros: 98000, blocked_reason: null,
    active: S.started && !S.done ? { id: "g1", status: "running" } : null }));
  await page.route(`**/api/v1/projects/${PID}/shots/suggestions`, (r) => { S.posts++; S.started = true; return json(r, job("queued"), 202); });
  await page.route("**/api/v1/shots/suggestions/g1", async (r) => {
    S.asked++; S.inAsk++; if (S.inAsk > 1) S.overlapping++;
    if (S.asksDelayMs) await new Promise((res) => setTimeout(res, S.asksDelayMs));
    const j = S.statuses[Math.min(S.asked - 1, S.statuses.length - 1)]!;
    if (j.status === "succeeded") S.done = true;
    S.inAsk--;
    return json(r, j);
  });
}
async function scan(page: Page, what: string) {
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  await page.waitForFunction(() => document.getAnimations().length === 0);
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.help} ${v.nodes.slice(0, 2).map((n) => n.target.join(" ")).join(" | ")}`), `${what} has accessibility problems`).toEqual([]);
}
const panel = (page: Page) => page.getByRole("region", { name: "Suggest shots" });
const start = async (page: Page) => { await page.goto(`/projects/${PID}/shots`); await panel(page).getByRole("button", { name: "Suggest shots for these scenes" }).click(); };

test("a waiting job says so at once, then the same success note appears when it finishes, after one request", async ({ page }) => {
  const S = fresh(); await serve(page, S);
  await start(page);
  await panel(page).getByRole("button", { name: "Send the scenes and suggest shots" }).dblclick();
  await expect(panel(page).getByRole("status")).toContainText("Working on it. You can leave this page.");
  await expect(panel(page).getByRole("button", { name: "Send the scenes and suggest shots" })).toBeDisabled();
  await scan(page, "The suggestion panel while a job is working");
  await expect(page.getByRole("status").filter({ hasText: "Added 2 suggested shots" })).toContainText("Check them before you rely on them.", { timeout: 15_000 });
  expect(S.posts).toBe(1);
  await expect(page.getByText("Suggested, not reviewed")).toHaveCount(2);
});

test("leaving and coming back mid-job shows it still working, then finishing", async ({ page }) => {
  const S = fresh({ statuses: [job("running"), job("succeeded", { shots_added: 2 })] }); await serve(page, S);
  await start(page);
  await panel(page).getByRole("button", { name: "Send the scenes and suggest shots" }).click();
  await expect(panel(page).getByRole("status")).toContainText("Working on it");
  await page.reload();
  await expect(panel(page).getByRole("status")).toContainText("Working on it. You can leave this page.");
  await expect(panel(page).getByRole("button", { name: "Suggest shots for these scenes" })).toHaveCount(0);
  await expect(page.getByText("Suggested, not reviewed")).toHaveCount(2, { timeout: 15_000 });
  expect(S.posts).toBe(1);
});

test("the page asks again only after the last answer, even when the server is slow", async ({ page }) => {
  const S = fresh({ asksDelayMs: 2600, statuses: [job("running"), job("succeeded", { shots_added: 2 })] }); await serve(page, S);
  await start(page);
  await panel(page).getByRole("button", { name: "Send the scenes and suggest shots" }).click();
  await expect(page.getByText("Suggested, not reviewed")).toHaveCount(2, { timeout: 20_000 });
  expect(S.overlapping).toBe(0);
  expect(S.asked).toBeGreaterThanOrEqual(2);
});

test("a job that fails says so in one plain sentence, and the person can try again", async ({ page }) => {
  const S = fresh({ statuses: [job("failed", { last_error: "The writer could not be reached. Nothing was charged." })] }); await serve(page, S);
  await start(page);
  await panel(page).getByRole("button", { name: "Send the scenes and suggest shots" }).click();
  await expect(panel(page).getByRole("alert")).toContainText("The writer could not be reached. Nothing was charged.", { timeout: 10_000 });
  await expect(panel(page).getByRole("status")).toHaveCount(0);
  await expect(panel(page).getByRole("button", { name: "Send the scenes and suggest shots" })).toBeEnabled();
});
