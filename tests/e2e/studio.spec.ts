import { mkdirSync } from "node:fs";
import { test, expect } from "@playwright/test";
import { seedPlaceholderFilm } from "./seed-film";

// The studio showing persisted work: a small placeholder film is saved through the API, then read back on each screen.
let film: Awaited<ReturnType<typeof seedPlaceholderFilm>>;
test.beforeAll(async () => { test.setTimeout(180_000); film = await seedPlaceholderFilm("Studio placeholder film"); });
const open = (page: import("@playwright/test").Page, tab = "") => page.goto(`/projects/${film.projectId}${tab}`);

test("every project screen says what is switched on and what has been spent", async ({ page }) => {
  await open(page, "/shots");
  const strip = page.getByRole("status", { name: "What is switched on" });
  await expect(strip).toContainText("Simulated only");
  await expect(strip).toContainText("No live providers are on");
  await expect(strip).toContainText("Nothing spent");
  await expect(page.getByRole("navigation", { name: "Project" }).getByRole("link", { name: "Timeline" })).toBeVisible();
});

test("the screenplay is shown as saved, scene by scene", async ({ page }) => {
  await open(page, "/screenplay");
  await expect(page.getByRole("heading", { name: "Screenplay" })).toBeVisible();
  const text = page.getByRole("article", { name: "Screenplay text" });
  for (let i = 1; i <= film.scenes; i++) {
    await expect(text.getByRole("heading", { name: `PLACEHOLDER SCENE ${i}` })).toBeVisible();
    await expect(text.getByText(`Placeholder line ${i}.`)).toBeVisible();
  }
});

test("each shot shows its purpose and a labelled simulated take that has finished", async ({ page }) => {
  await open(page, "/shots");
  await expect(page.getByRole("heading", { name: "PLACEHOLDER SCENE 2" })).toBeVisible();
  await expect(page.getByText("Placeholder purpose 2")).toBeVisible();
  await expect(page.getByText("close up, eye level, static")).toHaveCount(film.scenes);
  await expect(page.getByText("Simulated: Finished")).toHaveCount(film.scenes);
});

test("a shot board opened while a job is running updates by itself when the job finishes", async ({ page }) => {
  let calls = 0;
  await page.route("**/api/v1/projects/*/shots", async (route) => {
    const real = await (await route.fetch()).json();
    const status = ++calls < 3 ? "queued" : "succeeded";   // the first loads see a waiting job; a later one sees it finished
    for (const s of real.shots) for (const t of s.takes) t.job = { ...t.job, status };
    await route.fulfill({ json: real });
  });
  await open(page, "/shots");
  await expect(page.getByText("Simulated: Waiting to run").first()).toBeVisible();
  await expect(page.getByText("Some jobs are still running")).toBeVisible();
  await expect(page.getByText("Simulated: Finished")).toHaveCount(film.scenes, { timeout: 15_000 });
  await expect(page.getByText("Some jobs are still running")).toHaveCount(0);
});

test("a slow connection still sees the board update: each look finishes before the next is scheduled", async ({ page }) => {
  let calls = 0;
  await page.route("**/api/v1/projects/*/shots", async (route) => {
    const real = await (await route.fetch()).json();
    const status = ++calls < 3 ? "queued" : "succeeded";
    for (const s of real.shots) for (const t of s.takes) t.job = { ...t.job, status };
    await new Promise((r) => setTimeout(r, 2600));   // slower than the two-second wait between looks
    await route.fulfill({ json: real });
  });
  await open(page, "/shots");
  await expect(page.getByText("Simulated: Finished")).toHaveCount(film.scenes, { timeout: 30_000 });
});

test("the caption transcript shows the characters that were typed, not their WebVTT escapes", async ({ page }) => {
  const base = { id: "11111111-1111-4111-8111-111111111111", revision_no: 1, status: "succeeded", failure: null, qc: [], qc_status: "pass", output_sha256: "ab".repeat(32), output_bytes: 10, original_render_id: null, matches_original: null, created_at: "2026-12-23T10:00:00Z", renderer: null };
  const vtt = "WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\nTom &amp; Jerry &lt;3 &gt; 2 &amp;lt; stays\n";
  await page.route("**/api/v1/projects/*/renders", (r) => r.fulfill({ json: [base] }));
  await page.route("**/api/v1/projects/*/renders/*/film", (r) => r.fulfill({ status: 409, json: { title: "No film in this test" } }));
  await page.route(/\/renders\/1111[^/]*$/, (r) => r.fulfill({ json: { ...base, captions: { en: vtt } } }));
  await open(page, "/renders");
  await page.getByText(/Captions \(en\), 1 cue/).click();
  await expect(page.getByText("Tom & Jerry <3 > 2 &lt; stays")).toBeVisible();
});

test("the timeline is drawn from the saved revision, marks simulated clips and can be explored by keyboard", async ({ page }) => {
  await open(page, "/timeline");
  await expect(page.getByText(`00:00:15:00 at 24 frames per second, 320x180`)).toBeVisible();
  const picture = page.getByRole("group", { name: /Picture track PLACEHOLDER picture, 3 clips/ });
  await expect(picture.getByRole("button")).toHaveCount(3);
  for (const clip of await picture.getByRole("button").all()) await expect(clip).toHaveAccessibleName(/stands in for a simulated take/);
  await expect(page.getByRole("group", { name: /Sound track PLACEHOLDER music, 1 clip/ })).toBeVisible();
  await expect(page.getByRole("group", { name: /Captions track English, 3 clips/ })).toBeVisible();
  await expect(page.getByText("The picture has no gaps and nothing runs past it.")).toBeVisible();
  const notes = page.getByRole("list", { name: "Notes" });   // silence between lines and between captions is a note, not a problem
  await expect(notes.getByRole("listitem")).toHaveCount(4);
  await expect(notes.first()).toContainText("On Sound: PLACEHOLDER narration, from 00:00:02:12 for 72 frames.");
  await expect(page.getByRole("list", { name: "Problems" })).toHaveCount(0);

  await picture.getByRole("button").first().focus();
  await page.keyboard.press("Tab"); await page.keyboard.press("Enter");
  const picked = page.getByRole("region", { name: "Selected clip" });
  await expect(picked.getByRole("heading", { name: "PLACEHOLDER clip 2" })).toBeVisible();
  await expect(picked).toContainText("00:00:05:00 (frame 120)");
  await expect(picked).toContainText("(simulated)");
});

test("rendering from the timeline gives a private film that passes its checks and rebuilds identically", async ({ page }) => {
  test.setTimeout(120_000);
  await open(page, "/timeline");
  await page.getByRole("button", { name: "Render this revision" }).click();
  await expect(page.getByText(/^Rendered\. Technical checks: passed/)).toBeVisible({ timeout: 90_000 });

  await page.getByRole("navigation", { name: "Project" }).getByRole("link", { name: "Renders" }).click();
  await expect(page.getByRole("heading", { name: "Renders", exact: true })).toBeVisible();
  const checks = page.getByRole("list", { name: "Technical checks" });
  await expect(checks.getByText("Passed")).toHaveCount(8);
  await expect(checks).toContainText("Plays without errors");
  await expect(checks).toContainText("Picture size: 320x180");
  await expect(checks).toContainText("Number of frames: 360 frames");
  await expect(page.getByLabel("Film for revision 1")).toHaveAttribute("src", /^blob:/);
  await page.getByText(/Captions \(en\), 3 cues/).click();
  await expect(page.getByText("PLACEHOLDER SCENE 3").last()).toBeVisible();

  await page.getByRole("button", { name: "Render again to confirm it is identical" }).click();
  await expect(page.getByText("The second render is identical to the first, byte for byte.")).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("list", { name: "Renders" }).getByRole("listitem")).toHaveCount(2);
});

test("a screen says plainly what is missing, and a project that is not there is not shown", async ({ page, request }) => {
  const empty = await (await request.post("http://127.0.0.1:4000/v1/projects", { headers: { authorization: "Bearer test:00000000-0000-0000-0000-0000000000d0:00000000-0000-0000-0000-0000000000d1" }, data: { brief: "Nothing yet" } })).json();
  await page.goto(`/projects/${empty.id}/timeline`);
  await expect(page.getByText("This project has no timeline yet.")).toBeVisible();
  await page.goto(`/projects/${empty.id}/renders`);
  await expect(page.getByText("Nothing has been rendered yet.")).toBeVisible();
  await page.goto(`/projects/${empty.id}/screenplay`);
  await expect(page.getByText("This project has no screenplay yet.")).toBeVisible();
  await page.goto(`/projects/${empty.id}/shots`);
  await expect(page.getByText("No shots yet.")).toBeVisible();
  await page.goto("/projects/00000000-0000-4000-8000-000000000000/timeline");
  await expect(page.locator(".error")).toContainText("This project could not be opened");
});

test("every screen fits a phone-width page without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const tab of ["", "/screenplay", "/shots", "/timeline", "/renders"]) {
    await open(page, tab);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForLoadState("networkidle");
    const wider = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(wider, `the ${tab || "script"} screen is wider than the page by ${wider}px`).toBeLessThanOrEqual(0);
  }
});

// Pictures of every screen for reviewing the design. Off unless a folder is named, and never part of CI.
test("screenshots for design review", async ({ page }) => {
  test.skip(!process.env.STUDIO_SHOTS, "set STUDIO_SHOTS to a folder to take these");
  test.setTimeout(120_000);
  mkdirSync(process.env.STUDIO_SHOTS!, { recursive: true });
  for (const [w, h, tag] of [[1280, 900, "desktop"], [390, 844, "phone"]] as const) {
    await page.setViewportSize({ width: w, height: h });
    for (const tab of ["", "/screenplay", "/shots", "/timeline", "/renders"]) {
      await open(page, tab); await page.waitForLoadState("networkidle"); await page.waitForTimeout(600);
      await page.screenshot({ path: `${process.env.STUDIO_SHOTS}/${tag}${tab.replace("/", "-") || "-script"}.png`, fullPage: true });
    }
  }
});
