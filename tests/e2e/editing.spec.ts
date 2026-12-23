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

test("nothing can be changed while a screenplay save is in flight, so no edit is lost when the editor closes", async ({ page }) => {
  await page.route("**/api/v1/projects/*/screenplay/revisions", async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
  await open(page, "/screenplay");
  await page.getByRole("button", { name: "Edit screenplay" }).click();
  const words = page.getByRole("region", { name: "Scene 2", exact: true }).getByLabel("Words").first();
  await words.fill("Saved while a second edit is attempted.");
  await page.getByRole("button", { name: "Save screenplay" }).click();
  await expect(words).toBeDisabled();
  await expect(page.getByRole("button", { name: "Add a scene" })).toBeDisabled();
  await expect(page.locator(".good")).toContainText("Saved");
  await expect(page.getByRole("article", { name: "Screenplay text" }).getByText("Saved while a second edit is attempted.")).toBeVisible();
});

test("nothing can be changed while a timeline save is in flight", async ({ page }) => {
  await page.route("**/api/v1/projects/*/timeline/revisions", async (route) => { if (route.request().method() === "POST") await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
  await open(page, "/timeline");
  await page.getByRole("button", { name: "Edit this timeline" }).click();
  const words = page.getByRole("region", { name: "English", exact: true }).getByLabel("Words").first();
  await words.fill("Saved on a slow connection.");
  await page.getByRole("button", { name: "Save as a new revision" }).click();
  await expect(words).toBeDisabled();
  await expect(page.locator(".good")).toContainText("Saved as revision");
});

test("a shot edited from a version that has since moved on is refused, not written over", async ({ page }) => {
  const board = (await get(`/v1/projects/${film.projectId}/shots`)).shots as { shot_id: string; version_no: number; spec: { narrative_purpose?: string } | null }[];
  const target = board.find((s) => s.spec?.narrative_purpose === "Placeholder purpose 2")!;
  await open(page, "/shots");
  const scene = page.getByRole("region", { name: "PLACEHOLDER SCENE 2" });
  await scene.getByRole("button", { name: /^Edit / }).first().click();
  await expect(scene.getByLabel("Instructions")).toBeEnabled();
  // Someone else saves a new version while the form is open, and then the board refreshes (here, because a shot is added elsewhere).
  const other = await fetch(`${API}/v1/shots/${target.shot_id}/versions`, { method: "POST", headers: { authorization: SESSION, "content-type": "application/json" }, body: JSON.stringify({ duration_frames: 48, instructions: "Someone else's note", base_version: target.version_no }) });
  expect(other.status).toBe(201);
  const third = page.getByRole("region", { name: "PLACEHOLDER SCENE 3" });
  await third.getByRole("button", { name: /Add a shot to/ }).click();
  await third.getByRole("button", { name: "Add shot" }).click();
  await expect(page.locator(".good")).toContainText("Added a");
  await scene.getByLabel("Instructions").fill("My note, written without seeing theirs.");
  await scene.getByRole("button", { name: "Save shot" }).click();
  await expect(scene.getByText("Someone changed this shot while you were editing")).toBeVisible();
  const versions = await get(`/v1/shots/${target.shot_id}/versions`);
  expect(versions[versions.length - 1].instructions).toBe("Someone else's note");
});

test("taking a clip out still asks first when a caption is added in the same edit", async ({ page }) => {
  const list = await get(`/v1/projects/${film.projectId}/timeline/revisions`);
  await open(page, "/timeline");
  await page.getByRole("button", { name: "Edit this timeline" }).click();
  await page.getByRole("button", { name: "Remove PLACEHOLDER picture item 1" }).click();
  const captions = page.getByRole("region", { name: "English", exact: true });
  await captions.getByRole("button", { name: "Add a caption" }).click();
  await captions.getByLabel("Words").last().fill("A caption that must not hide the removal.");
  await page.getByRole("button", { name: "Save as a new revision" }).click();
  await expect(page.getByRole("alertdialog", { name: "Confirm removals" })).toContainText("1 item");
  expect((await get(`/v1/projects/${film.projectId}/timeline/revisions`)).length).toBe(list.length);
});

test("a shot changed by someone else before the form opens keeps their length when only the words are edited", async ({ page }) => {
  const board = (await get(`/v1/projects/${film.projectId}/shots`)).shots as { shot_id: string; version_no: number; spec: { narrative_purpose?: string } | null }[];
  const target = board.find((s) => s.spec?.narrative_purpose === "Placeholder purpose 3")!;
  await open(page, "/shots");
  const scene = page.getByRole("region", { name: "PLACEHOLDER SCENE 3" });
  // The board on screen still shows the old length. Someone else makes the shot 7 seconds long just as this form asks for its versions,
  // so the form opens on a newer version than the board knows about.
  let changed = false;
  await page.route(`**/api/v1/shots/${target.shot_id}/versions`, async (route) => {
    if (route.request().method() === "GET" && !changed) {
      changed = true;
      const other = await fetch(`${API}/v1/shots/${target.shot_id}/versions`, { method: "POST", headers: { authorization: SESSION, "content-type": "application/json" }, body: JSON.stringify({ duration_frames: 168, instructions: "Seven seconds", base_version: target.version_no }) });
      expect(other.status).toBe(201);
    }
    await route.continue();
  });
  await scene.getByRole("button", { name: /^Edit / }).first().click();
  await expect(scene.getByLabel("Instructions")).toHaveValue("Seven seconds");
  await scene.getByLabel("Instructions").fill("Seven seconds, with a new note.");
  await scene.getByRole("button", { name: "Save shot" }).click();
  await expect(page.locator(".good")).toContainText("Saved");
  const versions = await get(`/v1/shots/${target.shot_id}/versions`);
  expect(versions[versions.length - 1].duration_frames).toBe(168);
});

test("the shot form cannot be typed into until its version has loaded, so nothing typed is overwritten", async ({ page }) => {
  const board = (await get(`/v1/projects/${film.projectId}/shots`)).shots as { shot_id: string; spec: { narrative_purpose?: string } | null }[];
  const target = board.find((s) => s.spec?.narrative_purpose === "Placeholder purpose 3")!;
  await page.route(`**/api/v1/shots/${target.shot_id}/versions`, async (route) => { if (route.request().method() === "GET") await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
  await open(page, "/shots");
  const scene = page.getByRole("region", { name: "PLACEHOLDER SCENE 3" });
  await scene.getByRole("button", { name: /^Edit / }).first().click();
  await expect(scene.getByLabel("Length in seconds")).toBeDisabled();
  await expect(scene.getByLabel("Length in seconds")).toBeEnabled();
  await scene.getByLabel("Length in seconds").fill("9");
  await page.waitForTimeout(300);
  await expect(scene.getByLabel("Length in seconds")).toHaveValue("9");
});

// Moving a shot. The seeded shots all have specifications, so these use shots added here that nothing has been built on.
test("a new shot can be moved to another scene, and the board shows it at the end of that scene", async ({ page }) => {
  const board = async () => (await get(`/v1/projects/${film.projectId}/shots`)).shots as { shot_id: string; scene_id: string; position: number }[];
  const [first, second] = [...new Set((await board()).map((s) => s.scene_id))];
  const added = (await (await fetch(`${API}/v1/scenes/${first}/shots`, { method: "POST", headers: { authorization: SESSION, "content-type": "application/json" }, body: JSON.stringify({ duration_frames: 36 }) })).json()).shot_id as string;
  await open(page, "/shots");
  const mover = page.getByRole("button", { name: /^Move .* to another scene$/ });
  await expect(mover.first()).toBeVisible();
  const row = page.locator("tr", { hasText: added.slice(0, 8) });
  await row.getByRole("button", { name: /to another scene$/ }).click();
  await row.getByLabel("Move to scene").selectOption(second!);
  await row.getByRole("button", { name: "Move shot" }).click();
  await expect(page.locator(".good")).toContainText("Moved");
  const after = (await board()).find((s) => s.shot_id === added)!;
  expect(after.scene_id).toBe(second);
  expect(after.position).toBe(Math.max(...(await board()).filter((s) => s.scene_id === second).map((s) => s.position)));
});

test("a shot with a specification says it cannot move, in words, and stays where it is", async ({ page }) => {
  const shots = (await get(`/v1/projects/${film.projectId}/shots`)).shots as { shot_id: string; scene_id: string; spec: unknown }[];
  const specified = shots.find((s) => s.spec)!;
  await open(page, "/shots");
  const row = page.locator("tr", { hasText: specified.shot_id.slice(0, 8) });
  await row.getByRole("button", { name: /to another scene$/ }).click();
  await row.getByLabel("Move to scene").selectOption({ index: 1 });
  await row.getByRole("button", { name: "Move shot" }).click();
  await expect(row.getByRole("alert")).toContainText("cannot move, because work has been built on it");
  expect((await get(`/v1/projects/${film.projectId}/shots`)).shots.find((s: any) => s.shot_id === specified.shot_id).scene_id).toBe(specified.scene_id);
});

test("choosing no scene is refused beside the box", async ({ page }) => {
  const any = ((await get(`/v1/projects/${film.projectId}/shots`)).shots as { shot_id: string }[])[0]!;
  await open(page, "/shots");
  const row = page.locator("tr", { hasText: any.shot_id.slice(0, 8) });   // pinned by the shot, because the button this row was found by goes away once it is clicked
  await row.getByRole("button", { name: /to another scene$/ }).click();
  await row.getByRole("button", { name: "Move shot" }).click();
  await expect(row.getByRole("alert")).toContainText("Choose the scene to move it to.");
  await expect(row.getByLabel("Move to scene")).toHaveAttribute("aria-invalid", "true");
});

// Adding picture and sound from the company's checked media.
test("sound can be added to a track from the checked media, and is saved as the next revision", async ({ page }) => {
  const rev = async () => { const l = await get(`/v1/projects/${film.projectId}/timeline/revisions`); return l[l.length - 1].revision_no as number; };
  const before = await rev();
  const tl = await get(`/v1/projects/${film.projectId}/timeline`);
  const track = tl.edl.tracks.find((t: any) => t.name === "PLACEHOLDER narration");
  const lastEnd = Math.max(...track.items.map((i: any) => i.start_frame + (i.src_out_frame - i.src_in_frame)));
  await open(page, "/timeline");
  await page.getByRole("button", { name: "Edit this timeline" }).click();
  const region = page.getByRole("region", { name: "PLACEHOLDER narration", exact: true });
  await region.getByRole("button", { name: "Add sound to PLACEHOLDER narration" }).click();
  await expect(region.getByLabel("Media to add")).toBeEnabled();
  await region.getByLabel("Media to add").selectOption({ index: 1 });
  await region.getByRole("button", { name: "Add sound", exact: true }).click();
  // It lands at the end of the track, so it overlaps nothing.
  const added = region.getByRole("group", { name: `PLACEHOLDER narration, item ${track.items.length + 1}` });
  await expect(added).toBeVisible();
  await expect(added.getByLabel("Starts at (seconds)")).toHaveValue(String(lastEnd / 24));
  await page.getByRole("button", { name: "Save as a new revision" }).click();
  await expect(page.locator(".good")).toContainText(`Saved as revision ${before + 1}`);
  const saved = (await get(`/v1/projects/${film.projectId}/timeline`)).edl.tracks.find((t: any) => t.name === "PLACEHOLDER narration");
  expect(saved.items.length).toBe(track.items.length + 1);
  expect(Math.max(...saved.items.map((i: any) => i.start_frame))).toBe(lastEnd);
});

test("picture added past what the file holds is refused beside the box, and choosing nothing is refused", async ({ page }) => {
  const before = (await get(`/v1/projects/${film.projectId}/timeline/revisions`)).length;
  await open(page, "/timeline");
  await page.getByRole("button", { name: "Edit this timeline" }).click();
  const region = page.getByRole("region", { name: "PLACEHOLDER picture", exact: true });
  await region.getByRole("button", { name: "Add picture to PLACEHOLDER picture" }).click();
  await expect(region.getByLabel("Media to add")).toBeEnabled();
  await region.getByRole("button", { name: "Add picture", exact: true }).click();
  await expect(region.getByRole("alert")).toContainText("Choose a file to add.");
  await region.getByLabel("Media to add").selectOption({ index: 1 });
  await region.getByRole("button", { name: "Add picture", exact: true }).click();
  const existing = (await get(`/v1/projects/${film.projectId}/timeline`)).edl.tracks.find((t: any) => t.name === "PLACEHOLDER picture").items.length;
  const added = region.getByRole("group", { name: `PLACEHOLDER picture, item ${existing + 1}` });
  await added.getByLabel("Length (seconds)").fill("500");
  await page.getByRole("button", { name: "Save as a new revision" }).click();
  await expect(page.locator(".error")).toContainText("This file has only");
  expect((await get(`/v1/projects/${film.projectId}/timeline/revisions`)).length).toBe(before);
});

// Choosing who speaks a line.
const line1 = (page: Page) => page.getByRole("group", { name: "Scene 1, beat 1, line 1", exact: true });
const firstLine = async () => (await get(`/v1/projects/${film.projectId}/screenplay`)).scenes[0].beats[0].dialogue[0] as { character_id?: string; speaker?: string; text: string };
let keeper = "";

test("a line can be given to one of the film's saved characters, and the typed speaker goes", async ({ page }) => {
  const post = async (path: string, body: object) => (await (await fetch(`${API}${path}`, { method: "POST", headers: { authorization: SESSION, "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
  const actor = await post("/v1/actors", { identity_type: "synthetic", name: "Placeholder Actor" });
  keeper = (await post(`/v1/projects/${film.projectId}/characters`, { actor_id: actor.id, role_name: "Placeholder Keeper" })).id;
  expect((await firstLine()).speaker).toBe("Narrator");
  await open(page, "/screenplay");
  await page.getByRole("button", { name: "Edit screenplay" }).click();
  const who = line1(page).getByLabel("Spoken by");
  await expect(who).toBeEnabled();
  await expect(line1(page).getByLabel("Speaker", { exact: true })).toHaveValue("Narrator");
  await who.selectOption(keeper);
  await expect(who.locator("option:checked")).toHaveText("Placeholder Keeper (played by Placeholder Actor, synthetic)");
  await expect(line1(page).getByLabel("Speaker", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Save screenplay" }).click();
  await expect(page.locator(".good")).toBeVisible();
  const saved = await firstLine();
  expect(saved.character_id).toBe(keeper);
  expect(saved.speaker).toBeUndefined();
});

test("a line spoken by a saved character can go back to a name, and a line with neither is refused beside the line", async ({ page }) => {
  const before = (await get(`/v1/projects/${film.projectId}/screenplay`)).revision;
  await open(page, "/screenplay");
  await page.getByRole("button", { name: "Edit screenplay" }).click();
  const who = line1(page).getByLabel("Spoken by");
  await expect(who).toBeEnabled();
  await expect(who).toHaveValue(keeper);
  await who.selectOption("");
  await expect(line1(page).getByLabel("Speaker", { exact: true })).toHaveValue("");
  await page.getByRole("button", { name: "Save screenplay" }).click();
  await expect(page.locator(".error")).toContainText("Scene 1, beat 1, line 1");
  expect((await get(`/v1/projects/${film.projectId}/screenplay`)).revision).toBe(before);
  await line1(page).getByLabel("Speaker", { exact: true }).fill("Narrator");
  await page.getByRole("button", { name: "Save screenplay" }).click();
  await expect(page.locator(".good")).toBeVisible();
  const saved = await firstLine();
  expect([saved.character_id, saved.speaker]).toEqual([undefined, "Narrator"]);
});

test("the speaker cannot be changed until the film's characters have loaded", async ({ page }) => {
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  await page.route("**/api/v1/projects/*/characters", async (route) => { await gate; await route.continue(); });
  await open(page, "/screenplay");
  await page.getByRole("button", { name: "Edit screenplay" }).click();
  await expect(line1(page).getByLabel("Spoken by")).toBeDisabled();
  release();
  await expect(line1(page).getByLabel("Spoken by")).toBeEnabled();
});
