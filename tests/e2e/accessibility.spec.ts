import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, SESSION, seedPlaceholderFilm } from "./seed-film";

// An automated scan of every screen, and of the editing states, against WCAG 2.1 A and AA. It finds what a machine can find
// (names, contrast, structure, labels); it cannot judge reading order, plain wording or whether a screen reader user can finish a task.
let film: Awaited<ReturnType<typeof seedPlaceholderFilm>>;
test.beforeAll(async () => { test.setTimeout(180_000); film = await seedPlaceholderFilm("Accessibility placeholder film"); });
const open = (page: Page, tab = "") => page.goto(`/projects/${film.projectId}${tab}`);
// Buttons fade when they switch between ready and busy. A scan that lands halfway through a fade sees a colour nobody sees, so the scans
// run with reduced motion (which switches the fade off); the colours themselves are the same.
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: "reduce" }); });
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"];

async function scan(page: Page, what: string) {
  // Colour is judged on what is on screen, so let any fade finish first; a button halfway through fading is not what a person sees.
  await page.waitForFunction(() => document.getAnimations().length === 0);
  const r = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const lines = r.violations.map((v) => `${v.id} (${v.impact}): ${v.help}\n${v.nodes.slice(0, 4).map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").slice(1, 2).join("")}`).join("\n")}`);
  expect(lines, `${what} has accessibility problems:\n${lines.join("\n")}`).toEqual([]);
}

test("the project list", async ({ page }) => { await page.goto("/projects"); await expect(page.getByRole("heading").first()).toBeVisible(); await scan(page, "The project list"); });
test("the project overview", async ({ page }) => { await open(page); await expect(page.getByRole("heading").first()).toBeVisible(); await scan(page, "The project overview"); });
test("the screenplay", async ({ page }) => { await open(page, "/screenplay"); await expect(page.getByRole("heading", { name: "Screenplay" })).toBeVisible(); await scan(page, "The screenplay"); });
test("the shot board", async ({ page }) => { await open(page, "/shots"); await expect(page.getByRole("heading", { name: /Shots/ }).first()).toBeVisible(); await scan(page, "The shot board"); });
test("the timeline", async ({ page }) => { await open(page, "/timeline"); await expect(page.getByRole("heading", { name: /Timeline/ }).first()).toBeVisible(); await scan(page, "The timeline"); });
test("the renders", async ({ page }) => { await open(page, "/renders"); await expect(page.getByRole("heading", { name: /Render/ }).first()).toBeVisible(); await scan(page, "The renders screen"); });

// The states people reach by doing something: editors open, a mistake shown, a question asked before something is removed.
test("the screenplay editor, with a mistake shown and with a removal being confirmed", async ({ page }) => {
  // A saved character, so the "Spoken by" choice is on the page and gets scanned too.
  const post = async (path: string, body: object) => (await (await fetch(`${API}${path}`, { method: "POST", headers: { authorization: SESSION, "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
  const actor = await post("/v1/actors", { identity_type: "synthetic", name: "Placeholder Actor" });
  await post(`/v1/projects/${film.projectId}/characters`, { actor_id: actor.id, role_name: "Placeholder Keeper" });
  await open(page, "/screenplay");
  await page.getByRole("button", { name: "Edit screenplay" }).click();
  await expect(page.getByLabel("Spoken by").first()).toBeEnabled();
  await scan(page, "The open screenplay editor");
  await page.getByRole("region", { name: "Scene 2", exact: true }).getByLabel("Scene heading").fill("");
  await page.getByRole("button", { name: "Save screenplay" }).click();
  await expect(page.locator(".error")).toContainText("One thing needs fixing");
  await scan(page, "The screenplay editor with a mistake shown");
  await page.getByRole("region", { name: "Scene 2", exact: true }).getByLabel("Scene heading").fill("INT. PLACEHOLDER ROOM - DAY");
  await page.getByRole("button", { name: "Remove scene 3" }).click();
  await page.getByRole("button", { name: "Save screenplay" }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await scan(page, "The screenplay removal question");
});

test("the shot forms, open and with a mistake shown", async ({ page }) => {
  await open(page, "/shots");
  const scene = page.getByRole("region", { name: "PLACEHOLDER SCENE 1" });
  await scene.getByRole("button", { name: /^Edit / }).first().click();
  await expect(scene.getByLabel("Instructions")).toBeEnabled();
  await scan(page, "The open shot form");
  await scene.getByLabel("Length in seconds").fill("0");
  await scene.getByRole("button", { name: "Save shot" }).click();
  await expect(scene.getByText("Enter a length above zero.")).toBeVisible();
  await scan(page, "The shot form with a mistake shown");
  await scene.getByRole("button", { name: "Cancel" }).click();
  await scene.getByRole("button", { name: /to another scene$/ }).first().click();
  await scan(page, "The move-a-shot form");
  await scene.getByRole("button", { name: "Move shot" }).click();
  await expect(scene.getByRole("alert").filter({ hasText: "Choose the scene" })).toBeVisible();
  await scan(page, "The move-a-shot form with a mistake shown");
  await scene.getByRole("button", { name: "Cancel" }).click();
  await scene.getByRole("button", { name: /Add a shot to/ }).click();
  await scan(page, "The add-a-shot form");
});

test("the timeline editor, open and with a removal being confirmed", async ({ page }) => {
  await open(page, "/timeline");
  await page.getByRole("button", { name: "Edit this timeline" }).click();
  await scan(page, "The open timeline editor");
  const sound = page.getByRole("region", { name: "PLACEHOLDER narration", exact: true });
  await sound.getByRole("button", { name: "Add sound to PLACEHOLDER narration" }).click();
  await expect(sound.getByLabel("Media to add")).toBeEnabled();
  await scan(page, "The add-sound form");
  await sound.getByRole("button", { name: "Add sound", exact: true }).click();
  await expect(sound.getByRole("alert").filter({ hasText: "Choose a file" })).toBeVisible();
  await scan(page, "The add-sound form with a mistake shown");
  await sound.getByLabel("Media to add").selectOption({ index: 1 });
  await sound.getByRole("button", { name: "Add sound", exact: true }).click();
  await scan(page, "The timeline editor with a new item added");
  await page.getByRole("button", { name: "Remove PLACEHOLDER picture item 1" }).click();
  await page.getByRole("button", { name: "Save as a new revision" }).click();
  await expect(page.getByRole("alertdialog", { name: "Confirm removals" })).toBeVisible();
  await scan(page, "The timeline removal question");
});

// What a machine scan cannot see, checked by hand-written steps: the keyboard gets to the content, the page says where you are, and focus is visible.
test("the keyboard can skip to the content, and the current page is announced", async ({ page }) => {
  await open(page, "/shots");
  await page.keyboard.press("Tab");
  const skip = page.getByRole("link", { name: "Skip to main content" });
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#main$/);
  await expect(page.getByRole("navigation", { name: "Project" }).getByRole("link", { name: "Shots" })).toHaveAttribute("aria-current", "page");
});

test("every button and link shows where focus is", async ({ page }) => {
  await open(page, "/shots");
  const seen = new Set<string>();
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press("Tab");
    const r = await page.evaluate(() => { const e = document.activeElement as HTMLElement | null; if (!e || e === document.body || e.tagName.startsWith("NEXTJS")) return null; /* the framework's own development overlay is not ours */ const s = getComputedStyle(e); return { tag: e.tagName + ":" + (e.getAttribute("aria-label") || e.textContent?.trim().slice(0, 30) || ""), outline: s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 2 }; });
    if (!r || seen.has(r.tag)) continue;
    seen.add(r.tag);
    expect(r.outline, `${r.tag} shows no focus ring`).toBe(true);
  }
  expect(seen.size).toBeGreaterThan(5);
});
