import { test, expect, type Page } from "@playwright/test";
import { API, SESSION, seedPlaceholderFilm } from "./seed-film";

// Editing through the studio. Each test changes the film, so they run in order on a film of their own.
test.describe.configure({ mode: "serial" });
let film: Awaited<ReturnType<typeof seedPlaceholderFilm>>;
test.beforeAll(async () => { test.setTimeout(180_000); film = await seedPlaceholderFilm("Editing placeholder film"); });
const open = (page: Page, tab: string) => page.goto(`/projects/${film.projectId}${tab}`);
const get = async (path: string) => (await fetch(`${API}${path}`, { headers: { authorization: SESSION } })).json() as Promise<any>;

test("a line of dialogue can be reworded, and the change is a new revision", async ({ page }) => {
  const before = (await get(`/v1/projects/${film.projectId}/screenplay`)).revision;
  await open(page, "/screenplay");
  await page.getByRole("button", { name: "Edit screenplay" }).click();
  const scene = page.getByRole("region", { name: "Scene 1", exact: true });
  await scene.getByLabel("Words").first().fill("A reworded placeholder line.");
  await page.getByRole("button", { name: "Save screenplay" }).click();
  await expect(page.locator(".good")).toContainText("1 shot already specified from lines you changed");
  await expect(page.getByRole("article", { name: "Screenplay text" }).getByText("A reworded placeholder line.")).toBeVisible();
  expect((await get(`/v1/projects/${film.projectId}/screenplay`)).revision).toBe(before + 1);
});

test("a scene with no heading is refused beside the box, and nothing is saved", async ({ page }) => {
  const before = (await get(`/v1/projects/${film.projectId}/screenplay`)).revision;
  await open(page, "/screenplay");
  await page.getByRole("button", { name: "Edit screenplay" }).click();
  await page.getByRole("region", { name: "Scene 2", exact: true }).getByLabel("Scene heading").fill("");
  await page.getByRole("button", { name: "Save screenplay" }).click();
  const summary = page.locator(".error");
  await expect(summary).toContainText("One thing needs fixing");
  await expect(summary).toContainText("Scene 2, heading");
  await expect(page.getByRole("region", { name: "Scene 2", exact: true }).getByLabel("Scene heading")).toHaveAttribute("aria-invalid", "true");
  expect((await get(`/v1/projects/${film.projectId}/screenplay`)).revision).toBe(before);
});

test("removing a scene asks first, and says what goes", async ({ page }) => {
  const before = (await get(`/v1/projects/${film.projectId}/screenplay`)).revision;
  await open(page, "/screenplay");
  await page.getByRole("button", { name: "Edit screenplay" }).click();
  await page.getByRole("button", { name: "Remove scene 3" }).click();
  await page.getByRole("button", { name: "Save screenplay" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Confirm removals" });
  await expect(confirm).toContainText("1 scene");
  expect((await get(`/v1/projects/${film.projectId}/screenplay`)).revision).toBe(before);
  await confirm.getByRole("button", { name: "Keep editing" }).click();
  await expect(confirm).toBeHidden();
});

test("a save that lost a race keeps the writer's work on screen and says so", async ({ page }) => {
  await open(page, "/screenplay");
  await page.getByRole("button", { name: "Edit screenplay" }).click();
  await page.getByRole("region", { name: "Scene 1", exact: true }).getByLabel("Summary (optional)").fill("My unsaved summary.");
  // Someone else saves first.
  const cur = await get(`/v1/projects/${film.projectId}/screenplay`);
  const doc = { base_revision: cur.revision, scenes: cur.scenes.map((s: any) => ({ id: s.id, heading: s.heading, beats: s.beats.map((b: any) => ({ id: b.id, purpose: b.purpose, dialogue: b.dialogue.map((d: any) => ({ id: d.id, ...(d.speaker ? { speaker: d.speaker } : { character_id: d.character_id }), text: d.text })) })) })) };
  doc.scenes[0].heading = "Changed by someone else";
  expect((await fetch(`${API}/v1/projects/${film.projectId}/screenplay/revisions`, { method: "POST", headers: { authorization: SESSION, "content-type": "application/json" }, body: JSON.stringify(doc) })).status).toBe(201);
  await page.getByRole("button", { name: "Save screenplay" }).click();
  await expect(page.locator(".error")).toContainText("Someone saved a newer revision");
  await expect(page.getByRole("region", { name: "Scene 1", exact: true }).getByLabel("Summary (optional)")).toHaveValue("My unsaved summary.");
});

test("a shot can be added to a scene and its length changed as a new version", async ({ page }) => {
  await open(page, "/shots");
  const scene = page.getByRole("region", { name: "Changed by someone else" });
  await scene.getByRole("button", { name: /Add a shot to/ }).click();
  await scene.getByLabel("Length in seconds").fill("3");
  await expect(scene.getByText("That is 72 frames, 00:00:03:00.")).toBeVisible();
  await scene.getByRole("button", { name: "Add shot" }).click();
  await expect(page.getByText("Added a 3 second shot")).toBeVisible();
  await expect(scene.getByText("72 frames")).toBeVisible();
  await scene.getByRole("button", { name: /^Edit .*shot 1/ }).click();
  await scene.getByLabel("Length in seconds").fill("0");
  await scene.getByRole("button", { name: "Save shot" }).click();
  await expect(scene.getByText("Enter a length above zero.")).toBeVisible();
  await scene.getByLabel("Length in seconds").fill("2.5");
  await scene.getByRole("button", { name: "Save shot" }).click();
  await expect(page.getByText(/Saved .* as a new version/)).toBeVisible();
  await expect(scene.getByText("60 frames")).toBeVisible();
});

test("a caption can be reworded and a new one added, saved as the next timeline revision", async ({ page }) => {
  const list = await get(`/v1/projects/${film.projectId}/timeline/revisions`);
  const before = list[list.length - 1].revision_no;
  await open(page, "/timeline");
  await page.getByRole("button", { name: "Edit this timeline" }).click();
  const captions = page.getByRole("region", { name: "English", exact: true });
  await captions.getByLabel("Words").first().fill("A reworded caption.");
  await captions.getByRole("button", { name: "Add a caption" }).click();
  // A new caption starts where the last one ends, so it does not overlap.
  await expect(captions.getByLabel("Starts at (seconds)").last()).toHaveValue("13.5");
  // A caption with no words is refused, beside its own box, before anything is saved.
  await page.getByRole("button", { name: "Save as a new revision" }).click();
  await expect(page.locator(".error")).toContainText("English, item 4, text");
  expect((await get(`/v1/projects/${film.projectId}/timeline/revisions`)).length).toBe(list.length);
  await captions.getByLabel("Words").last().fill("A caption added in the studio.");
  await page.getByRole("button", { name: "Save as a new revision" }).click();
  await expect(page.locator(".good")).toContainText(`Saved as revision ${before + 1}`);
  const after = await get(`/v1/projects/${film.projectId}/timeline/revisions`);
  expect(after.length).toBe(list.length + 1);
});

test("a timeline with a mistake in it is refused beside the box and nothing is saved", async ({ page }) => {
  const list = await get(`/v1/projects/${film.projectId}/timeline/revisions`);
  await open(page, "/timeline");
  await page.getByRole("button", { name: "Edit this timeline" }).click();
  const first = page.getByRole("group", { name: /item 1$/ }).first();
  await first.getByLabel("Length (seconds)").fill("0");
  await page.getByRole("button", { name: "Save as a new revision" }).click();
  await expect(page.locator(".error")).toContainText("Enter a length of at least one frame.");
  expect((await get(`/v1/projects/${film.projectId}/timeline/revisions`)).length).toBe(list.length);
});

test("only the latest timeline revision can be edited", async ({ page }) => {
  await open(page, "/timeline");
  await page.getByRole("combobox", { name: "Revision" }).selectOption({ index: 0 });
  await expect(page.getByRole("button", { name: "Edit this timeline" })).toHaveCount(0);
  await expect(page.getByText("Only the latest revision can be edited")).toBeVisible();
});
