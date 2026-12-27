import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// The Screenplay page's drafting panel as a person meets it. The server answers with fixed replies (the real rules are
// tested in the API tests), so this shows every state a person can reach. The only writer is the simulated one.
test.use({ baseURL: "http://127.0.0.1:3101" });
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: "reduce" }); });

const CO = "00000000-0000-0000-0000-00000000000a", PID = "00000000-0000-0000-0000-0000000000f1";
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
type St = {
  role: string; enabled: boolean; scenes: number; source: "manual" | "ai_draft" | "imported"; blocked: string | null; delayMs: number;
  prov?: unknown; reviews: number;
  posts: { headers: Record<string, string>; url: string }[]; imports: string[]; draftReply: () => { status: number; body: unknown }; switches: boolean[]; spent: number;
};
const fresh = (o: Partial<St> = {}): St => ({
  role: "owner", enabled: true, scenes: 0, source: "manual", blocked: null, delayMs: 0, posts: [], imports: [], switches: [], spent: 0, reviews: 0,
  draftReply: () => ({ status: 201, body: { id: "d1", status: "succeeded", last_error: null, result_revision_no: 1 } }), ...o,
});
async function serve(page: Page, S: St) {
  await page.route("**/api/v1/**", (r) => json(r, { code: "NOT_FOUND", title: "Not found" }, 404));
  await page.route("**/api/v1/me", (r) => json(r, { principal_id: "p1", email: "person@example.test", email_verified: true, second_factor: true, waiting_invitations: 0, active_tenant_id: CO, companies: [{ tenant_id: CO, name: "Studio Co", role: S.role, needs_second_factor: false }] }));
  await page.route("**/api/v1/gateway/providers", (r) => json(r, { live_providers_enabled: 0 }));
  await page.route("**/api/v1/budget", (r) => json(r, { committed_micros: S.spent }));
  await page.route(`**/api/v1/projects/${PID}`, (r) => json(r, { brief: "A short film" }));
  await page.route(`**/api/v1/projects/${PID}/screenplay`, (r) => json(r, {
    revision: S.scenes ? 1 : 0, source: S.source, ...(S.prov !== undefined ? { provenance: S.prov } : {}),
    scenes: Array.from({ length: S.scenes }, (_, i) => ({ id: `s${i}`, heading: `INT. PLACE ${i + 1} - DAY`, beats: [{ id: `b${i}`, purpose: "p", action: "Someone acts.", dialogue: [] }] })) }));
  await page.route(`**/api/v1/projects/${PID}/screenplay/drafting`, (r) => json(r, {
    enabled: S.enabled, can_draft: S.role !== "director", can_switch: S.role === "owner", provider: "simulated_writer", provider_label: "Simulated writer (not a real AI)", simulated: true,
    sends: ["script_text", "instruction", "screenplay_shape"], script_revision: 2, quote_micros: 1500, ceiling_available_micros: 98000, has_scenes: S.scenes > 0, blocked_reason: S.blocked }));
  await page.route(`**/api/v1/projects/${PID}/screenplay/drafts`, async (r) => {
    S.posts.push({ headers: r.request().headers(), url: r.request().url() });
    if (S.delayMs) await new Promise((res) => setTimeout(res, S.delayMs));
    const a = S.draftReply();
    // A failed draft answers 201 with status "failed" and must leave the film as it was.
    if (a.status < 300 && (a.body as { status?: string }).status !== "failed") { S.scenes = 2; S.source = "ai_draft"; S.spent = 1500; }
    return json(r, a.body, a.status);
  });
  await page.route(`**/api/v1/projects/${PID}/screenplay/request-text`, (r) => json(r, { text: "Turn the script into a screenplay.\n\nScript:\nINT. KITCHEN" }));
  await page.route(`**/api/v1/projects/${PID}/screenplay/import`, (r) => {
    const t = (r.request().postDataJSON() as { text: string }).text; S.imports.push(t);
    if (!t.trim().startsWith("{")) return json(r, { code: "INVALID_SCREENPLAY", title: "The pasted text is not valid JSON", detail: "Paste the screenplay structure exactly as the tool gave it.", problems: [{ path: "", message: "This is not valid JSON" }] }, 422);
    S.scenes = 1; S.source = "imported"; return json(r, { revision_no: 1, revision_id: "r1" }, 201);
  });
  await page.route("**/api/v1/features/screenplay-drafting", (r) => { const on = (r.request().postDataJSON() as { on: boolean }).on; S.switches.push(on); S.enabled = on; return json(r, { enabled: on }); });
  await page.goto(`/projects/${PID}/screenplay`);
}
const panel = (page: Page) => page.getByRole("region", { name: "Draft a screenplay" });
async function scan(page: Page, what: string) {
  // Wait for the page's own heading first, so the scan never runs against a page that has not drawn yet.
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  await page.waitForFunction(() => document.getAnimations().length === 0);
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.help} ${v.nodes.slice(0, 2).map((n) => n.target.join(" ")).join(" | ")}`), `${what} has accessibility problems`).toEqual([]);
}

test("with drafting off an owner sees the switch and an editor is told an owner must switch it on; no draft button for either", async ({ page }) => {
  const S = fresh({ enabled: false });
  await serve(page, S);
  await expect(panel(page)).toContainText("Screenplay drafting is off for this company");
  await expect(page.getByRole("button", { name: "Draft a screenplay from this script" })).toHaveCount(0);
  await panel(page).getByRole("button", { name: "Switch on drafting" }).click();
  await expect(page.getByRole("button", { name: "Draft a screenplay from this script" })).toBeVisible();
  expect(S.switches).toEqual([true]);
  const E = fresh({ enabled: false, role: "editor" });
  const p2 = await page.context().newPage(); await p2.emulateMedia({ reducedMotion: "reduce" }); await serve(p2, E);
  await expect(panel(p2)).toContainText("An owner can switch it on");
  await expect(panel(p2).getByRole("button", { name: "Switch on drafting" })).toHaveCount(0);
});

test("the panel states what is sent, that the writer is simulated, the cost and the ceiling", async ({ page }) => {
  await serve(page, fresh());
  await page.getByRole("button", { name: "Draft a screenplay from this script" }).click();
  const p = panel(page);
  await expect(p).toContainText("Uses script version 2");
  await expect(p).toContainText("Sends the text of your script, a fixed instruction and the screenplay structure to: Simulated writer (not a real AI)");
  await expect(p).toContainText("Estimated cost: 1500 micro-units");
  await expect(p).toContainText("Spending ceiling left: 98000 micro-units");
  await p.getByRole("button", { name: "Cancel" }).click();
  await expect(p.getByRole("button", { name: "Send the script and draft" })).toHaveCount(0);
});

test("pressing the button twice quickly sends one request, with an Idempotency-Key", async ({ page }) => {
  const S = fresh({ delayMs: 400 });
  await serve(page, S);
  await page.getByRole("button", { name: "Draft a screenplay from this script" }).click();
  const send = panel(page).getByRole("button", { name: "Send the script and draft" });
  await send.dblclick();
  await expect(page.getByRole("status").filter({ hasText: "Draft saved as revision 1" })).toBeVisible();
  expect(S.posts).toHaveLength(1);
  expect((S.posts[0]!.headers["idempotency-key"] ?? "").length).toBeGreaterThanOrEqual(8);
});

test("a film that already has scenes gets no draft button and a plain reason", async ({ page }) => {
  await serve(page, fresh({ scenes: 2, blocked: "This film already has a screenplay. Drafting only starts a film with no scenes." }));
  await expect(page.getByRole("button", { name: "Draft a screenplay from this script" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Draft a screenplay" })).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Screenplay text" })).toBeVisible();
});

test("a failed draft says so in a plain sentence, and that nothing was charged", async ({ page }) => {
  await serve(page, fresh({ draftReply: () => ({ status: 201, body: { id: "d2", status: "failed", last_error: "The writer's answer was not a usable screenplay, so nothing was saved and nothing was charged.", result_revision_no: null } }) }));
  await page.getByRole("button", { name: "Draft a screenplay from this script" }).click();
  await panel(page).getByRole("button", { name: "Send the script and draft" }).click();
  const alert = page.locator("main [role=alert]");
  await expect(alert).toContainText("not a usable screenplay");
  await expect(alert).toContainText("nothing was charged");
  await expect(alert).not.toContainText("trace_id");
});

test("a refusal from the server (no room under the ceiling) is shown plainly and leaves the panel usable", async ({ page }) => {
  let n = 0;
  await serve(page, fresh({ draftReply: () => (++n === 1 ? { status: 409, body: { code: "BUDGET_EXCEEDED", title: "This would go over the spending ceiling", detail: "Ceiling 0" } } : { status: 201, body: { id: "d3", status: "succeeded", last_error: null, result_revision_no: 1 } }) }));
  await page.getByRole("button", { name: "Draft a screenplay from this script" }).click();
  await panel(page).getByRole("button", { name: "Send the script and draft" }).click();
  await expect(page.locator("main [role=alert]")).toContainText("This would go over the spending ceiling");
  await panel(page).getByRole("button", { name: "Send the script and draft" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Draft saved as revision 1" })).toBeVisible();
});

test("a drafted revision is marked AI draft, not reviewed, with the check-every-scene banner; an imported one says imported", async ({ page }) => {
  await serve(page, fresh({ scenes: 2, source: "ai_draft", blocked: "This film already has a screenplay." }));
  const m = page.getByRole("note", { name: "Where this revision came from" });
  await expect(m).toContainText("AI draft, not reviewed");
  await expect(m).toContainText("Simulated writer: not a real AI draft");
  await expect(m).toContainText("Check every scene before you approve");
  const p2 = await page.context().newPage(); await serve(p2, fresh({ scenes: 1, source: "imported", blocked: "x" }));
  await expect(p2.getByRole("note", { name: "Where this revision came from" })).toContainText("Imported, not reviewed");
  const p3 = await page.context().newPage(); await serve(p3, fresh({ scenes: 1, source: "manual", blocked: "x" }));
  await expect(p3.getByRole("note", { name: "Where this revision came from" })).toHaveCount(0);
});

test("copy a request shows the text to use elsewhere; pasting a screenplay saves it, and bad text is refused beside the box", async ({ page }) => {
  const S = fresh();
  await serve(page, S);
  await panel(page).getByRole("button", { name: "Copy a request to use elsewhere" }).click();
  await expect(panel(page).getByLabel("Request to copy")).toHaveValue(/Turn the script into a screenplay/);
  await panel(page).getByLabel("Screenplay pasted from elsewhere").fill("INT. KITCHEN - DAY. Ama cooks.");
  await panel(page).getByRole("button", { name: "Save pasted screenplay" }).click();
  await expect(page.locator("main [role=alert]")).toContainText("This is not valid JSON");
  await panel(page).getByLabel("Screenplay pasted from elsewhere").fill('{"scenes":[{"heading":"INT. KITCHEN - DAY"}]}');
  await panel(page).getByRole("button", { name: "Save pasted screenplay" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Pasted screenplay saved as revision 1" })).toBeVisible();
  expect(S.imports).toHaveLength(2);
});

test("a director sees no drafting panel at all", async ({ page }) => {
  await serve(page, fresh({ role: "director" }));
  await expect(page.getByRole("heading", { name: "Screenplay" })).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
});

test("the panel passes the accessibility scan and works by keyboard", async ({ page }) => {
  await serve(page, fresh());
  await scan(page, "the drafting panel, closed");
  const open = page.getByRole("button", { name: "Draft a screenplay from this script" });
  await open.focus(); await page.keyboard.press("Enter");
  await expect(panel(page).getByRole("button", { name: "Send the script and draft" })).toBeVisible();
  await scan(page, "the drafting panel, open");
  await expect(panel(page).getByRole("button", { name: "Send the script and draft" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "Draft saved as revision 1" })).toBeVisible();
});

test("the strip at the top reads the spend again once a draft is saved, without a reload", async ({ page }) => {
  const S = fresh();
  await serve(page, S);
  const strip = page.getByRole("status", { name: "What is switched on" });
  await expect(strip).toContainText("Nothing spent");
  await page.getByRole("button", { name: "Draft a screenplay from this script" }).click();
  await panel(page).getByRole("button", { name: "Send the script and draft" }).click();
  await expect(strip).toContainText("1500 micro-units spent");
});

test("a film whose scenes have no shots is offered starter shots, once, and the list then shows them", async ({ page }) => {
  const S = fresh({ scenes: 2 });
  await serve(page, S);
  let shots: unknown[] = [], posts = 0;
  await page.route(`**/api/v1/projects/${PID}/shots`, (r) => json(r, { shots }));
  await page.route(`**/api/v1/projects/${PID}/shots/starter`, (r) => {
    posts++;
    shots = ["s0", "s1"].map((sc, i) => ({ shot_id: `sh${i}`, scene_id: sc, position: 1, version_no: 1, duration_frames: 120, spec: null, takes: [] }));
    return json(r, { added: 2, scenes_skipped: 0 }, 201);
  });
  await page.goto(`/projects/${PID}/shots`);
  const box = page.getByRole("region", { name: "Start the shot list" });
  await expect(box).toContainText("2 scenes have no shots yet");
  await scan(page, "The shots page offering starter shots");
  await box.getByRole("button", { name: "Add a starter shot for each beat" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Added 2 starter shots" })).toContainText("five seconds");
  await expect(box).toHaveCount(0);
  expect(posts).toBe(1);
});


const unreviewed = (o: object = {}) => ({ source: "ai_draft", revision_no: 1, reviewed: false, reviewed_at: null, reviewed_by_you: false, can_review: true, ...o });
test("the not-reviewed mark stays after the person's own edits, until they press I have checked every scene, once", async ({ page }) => {
  // The latest revision was typed by a person (source manual), but the screenplay still began as an unreviewed AI draft.
  const S = fresh({ scenes: 2, source: "manual", blocked: "x", prov: unreviewed() });
  await serve(page, S);
  await page.route(`**/api/v1/projects/${PID}/screenplay/review`, async (r) => {
    S.reviews++;
    await new Promise((res) => setTimeout(res, 300));
    S.prov = unreviewed({ reviewed: true, reviewed_at: "2026-12-26T10:00:00Z", reviewed_by_you: true });
    return json(r, S.prov);
  });
  await page.goto(`/projects/${PID}/screenplay`);
  const m = page.getByRole("note", { name: "Where this revision came from" });
  await expect(m).toContainText("AI draft, not reviewed");
  await expect(m).toContainText("Saving your own changes does not clear this.");
  await scan(page, "The screenplay page with an unreviewed draft");
  await m.getByRole("button", { name: "I have checked every scene" }).dblclick();
  await expect(m).toContainText("AI draft, reviewed");
  await expect(m).toContainText("You said every scene was checked on 2026-12-26. Approvals are separate.");
  await expect(m.getByRole("button")).toHaveCount(0);
  expect(S.reviews).toBe(1);
  await scan(page, "The screenplay page with a reviewed draft");
});

test("a person who may not review sees the mark but no button, and a screenplay a person wrote has no mark", async ({ page }) => {
  await serve(page, fresh({ scenes: 2, source: "manual", blocked: "x", prov: unreviewed({ source: "imported", can_review: false }) }));
  await page.goto(`/projects/${PID}/screenplay`);
  const m = page.getByRole("note", { name: "Where this revision came from" });
  await expect(m).toContainText("Imported, not reviewed");
  await expect(m.getByRole("button")).toHaveCount(0);
  const p2 = await page.context().newPage(); await serve(p2, fresh({ scenes: 2, source: "manual", blocked: "x", prov: null }));
  await p2.goto(`/projects/${PID}/screenplay`);
  await expect(p2.getByRole("heading", { name: "Screenplay" })).toBeVisible();
  await expect(p2.getByRole("note", { name: "Where this revision came from" })).toHaveCount(0);
});

test("a draft made behind the reply says it is working, then gives the same saved note when it finishes", async ({ page }) => {
  const S = fresh({ draftReply: () => ({ status: 202, body: { id: "d1", status: "queued", last_error: null, result_revision_no: null } }) });
  await serve(page, S);
  await page.route("**/api/v1/screenplay/drafts/d1", (r) => json(r, { id: "d1", status: "succeeded", last_error: null, result_revision_no: 1 }));
  await page.getByRole("button", { name: "Draft a screenplay from this script" }).click();
  await panel(page).getByRole("button", { name: "Send the script and draft" }).dblclick();
  await expect(panel(page).getByRole("status")).toContainText("Working on it. You can leave this page.");
  await scan(page, "The drafting panel while a draft is working");
  await expect(page.getByRole("status").filter({ hasText: "Draft saved as revision 1" })).toContainText("Check every scene before you approve.", { timeout: 15_000 });
  expect(S.posts).toHaveLength(1);
});

test("a draft whose answer was lost says the estimate was counted, and shows the amount", async ({ page }) => {
  const S = fresh({ draftReply: () => ({ status: 202, body: { id: "d1", status: "queued", last_error: null, result_revision_no: null } }) });
  await serve(page, S);
  await page.route("**/api/v1/screenplay/drafts/d1", (r) => json(r, { id: "d1", status: "failed", last_error: "We sent the script, but the writer's answer was lost, so we cannot tell whether it did the work. To be safe the estimate was counted as spent. Nothing was saved.", outcome_unknown: true, quote_micros: 1500, result_revision_no: null }));
  await page.getByRole("button", { name: "Draft a screenplay from this script" }).click();
  await panel(page).getByRole("button", { name: "Send the script and draft" }).click();
  const alert = page.locator("main [role=alert]");
  await expect(alert).toContainText("cannot tell whether it did the work", { timeout: 15_000 });
  await expect(alert).toContainText("Counted as spent: 1500 micro-units.");
  await scan(page, "The drafting panel after an unknown outcome");
});
