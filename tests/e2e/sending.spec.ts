import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// What a person sees when a job ended with an unknown outcome (the estimate was counted) and when it did not.
// The server's replies are fixed here (the real rules are in the API tests). The only writer is the simulated one.
test.use({ baseURL: "http://127.0.0.1:3101" });
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: "reduce" }); });

const CO = "00000000-0000-0000-0000-00000000000a", PID = "00000000-0000-0000-0000-0000000000f1";
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
type Job = { id: string; status: string; last_error: string | null; shots_added: number; outcome_unknown?: boolean; quote_micros?: number };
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


const LOST = "We sent the scenes, but the writer's answer was lost, so we cannot tell whether it did the work. To be safe the estimate was counted as spent. No shots were saved.";
const NOT_SENT = "The writer could not be reached, so nothing was sent and nothing was charged.";

test("a lost answer shows its sentence, the counted amount, and lets the person try again", async ({ page }) => {
  const S = fresh({ statuses: [job("failed", { last_error: LOST, outcome_unknown: true, quote_micros: 1500 })] }); await serve(page, S);
  await start(page);
  await panel(page).getByRole("button", { name: "Send the scenes and suggest shots" }).click();
  const alert = panel(page).getByRole("alert");
  await expect(alert).toContainText("cannot tell whether it did the work", { timeout: 15_000 });
  await expect(alert).toContainText("Counted as spent: 1500 micro-units.");
  await expect(panel(page).getByRole("button", { name: "Send the scenes and suggest shots" })).toBeEnabled();
  await scan(page, "The suggestion panel after an unknown outcome");
});

test("a writer that was never reached shows only its sentence, with no counted amount", async ({ page }) => {
  const S = fresh({ statuses: [job("failed", { last_error: NOT_SENT, outcome_unknown: false, quote_micros: 1500 })] }); await serve(page, S);
  await start(page);
  await panel(page).getByRole("button", { name: "Send the scenes and suggest shots" }).click();
  const alert = panel(page).getByRole("alert");
  await expect(alert).toContainText("nothing was sent and nothing was charged", { timeout: 15_000 });
  await expect(alert).not.toContainText("Counted as spent");
});
