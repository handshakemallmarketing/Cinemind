import { test, expect, request, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { API, SESSION } from "./seed-film";

// The owner's screen for inviting people, against the real dev server (whose seeded person is an owner).
// Nothing is sent to anyone: sending email is not connected, and these invitations only ever exist in the test database.
const unique = (w: string) => `${w}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.test`;
let film1 = "", film2 = "";
test.beforeAll(async () => {
  const api = await request.newContext({ baseURL: API, extraHTTPHeaders: { authorization: SESSION } });
  film1 = (await (await api.post("/v1/projects", { data: { brief: "PLACEHOLDER invite film one" } })).json()).id;
  film2 = (await (await api.post("/v1/projects", { data: { brief: "PLACEHOLDER invite film two" } })).json()).id;
});
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: "reduce" }); });
const list = async () => (await (await (await request.newContext({ baseURL: API, extraHTTPHeaders: { authorization: SESSION } })).get("/v1/invitations")).json()).invitations as { id: string; email: string; role: string; project_scope: string; status: string }[];
async function scan(page: Page, what: string) {
  await page.waitForFunction(() => document.getAnimations().length === 0);
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.help} ${v.nodes.slice(0, 2).map((n) => n.target.join(" ")).join(" | ")}`), `${what} has accessibility problems`).toEqual([]);
}
const row = (page: Page, email: string) => page.getByRole("row").filter({ hasText: email });

test("an invitation is made, its code is shown once, and the list never shows the code again", async ({ page }) => {
  const email = unique("one");
  await page.goto("/team");
  await expect(page.getByRole("heading", { name: "People and invitations" })).toBeVisible();
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("radio", { name: "Only these films" }).check();
  await page.getByRole("checkbox", { name: "PLACEHOLDER invite film one" }).check();
  await page.getByRole("button", { name: "Create invitation" }).click();
  const code = await page.getByLabel("Invitation code").innerText();
  expect(code).toMatch(/^cmi_[0-9a-f-]{36}\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
  await expect(page.getByText("It is shown only now")).toBeVisible();
  await expect(page.getByLabel("Email address")).toHaveValue("");
  await expect(row(page, email)).toContainText("Waiting for them");
  await expect(row(page, email)).toContainText("Chosen films");
  const made = (await list()).find((i) => i.email === email)!;
  expect([made.role, made.project_scope, made.status]).toEqual(["editor", "assigned", "open"]);
  await scan(page, "The invitations screen with a new code");
  await page.reload();
  await expect(row(page, email)).toBeVisible();
  await expect(page.getByLabel("Invitation code")).toHaveCount(0);
  expect(await page.content()).not.toContain(code.split(".")[2]);
});

test("a mistake is shown beside the box and nothing is created", async ({ page }) => {
  const before = (await list()).length;
  await page.goto("/team");
  await page.getByLabel("Email address").fill("not-an-email");
  await page.getByRole("radio", { name: "All films" }).check();
  await page.getByRole("button", { name: "Create invitation" }).click();
  await expect(page.locator("main .error")).toContainText("Email address");
  await expect(page.locator(".field-error").first()).toContainText("Needs a full email address");
  await expect(page.getByLabel("Email address")).toHaveValue("not-an-email");
  expect((await list()).length).toBe(before);
  await scan(page, "The invitations screen with a mistake shown");
});

test("limited access with no film picked, and a length out of range, are refused, and nothing is created", async ({ page }) => {
  const before = (await list()).length;
  await page.goto("/team");
  await page.getByLabel("Email address").fill(unique("none"));
  await page.getByRole("radio", { name: "Only these films" }).check();
  await page.getByLabel("Days it lasts").fill("45");
  await page.getByRole("button", { name: "Create invitation" }).click();
  await expect(page.locator(".field-error").filter({ hasText: "Pick at least one film" })).toBeVisible();
  await expect(page.locator(".field-error").filter({ hasText: "Whole days, 1 to 30." })).toBeVisible();
  expect((await list()).length).toBe(before);
});

test("an owner invitation needs no film choice, and is made for all films", async ({ page }) => {
  const email = unique("boss");
  await page.goto("/team");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Role").selectOption("owner");
  await expect(page.getByText("Owners can always open every film.")).toBeVisible();
  await expect(page.getByRole("radio", { name: "All films" })).toHaveCount(0);
  await page.getByRole("button", { name: "Create invitation" }).click();
  await expect(row(page, email)).toContainText("All films");
  const made = (await list()).find((i) => i.email === email)!;
  expect([made.role, made.project_scope]).toEqual(["owner", "all"]);
});

test("an open invitation can be withdrawn, and then cannot be withdrawn again", async ({ page }) => {
  const email = unique("gone");
  await page.goto("/team");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("radio", { name: "All films" }).check();
  await page.getByRole("button", { name: "Create invitation" }).click();
  await expect(row(page, email)).toContainText("Waiting for them");
  await page.getByRole("button", { name: `Withdraw the invitation for ${email}` }).click();
  await expect(row(page, email)).toContainText("Withdrawn");
  await expect(page.getByText(`The invitation for ${email} was withdrawn. Its code no longer works.`)).toBeVisible();
  await expect(page.getByRole("button", { name: `Withdraw the invitation for ${email}` })).toHaveCount(0);
  expect((await list()).find((i) => i.email === email)!.status).toBe("withdrawn");
});

test("the form cannot be typed into while an invitation is being made", async ({ page }) => {
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  await page.route("**/api/v1/invitations", async (route) => { if (route.request().method() === "POST") await gate; await route.continue(); });
  await page.goto("/team");
  await page.getByLabel("Email address").fill(unique("slow"));
  await page.getByRole("radio", { name: "All films" }).check();
  await page.getByRole("button", { name: "Create invitation" }).click();
  await expect(page.getByLabel("Email address")).toBeDisabled();
  release();
  await expect(page.getByLabel("Email address")).toBeEnabled();
});

test("the top bar links to this screen", async ({ page }) => {
  await page.goto("/projects");
  await page.getByRole("navigation", { name: "Account" }).getByRole("link", { name: "People" }).click();
  await expect(page.getByRole("heading", { name: "People and invitations" })).toBeVisible();
});

test("a failed attempt does not leave the previous code on screen, and the box is emptied after a success", async ({ page }) => {
  await page.goto("/team");
  await page.getByLabel("Email address").fill(unique("first"));
  await page.getByRole("radio", { name: "All films" }).check();
  await page.getByRole("button", { name: "Create invitation" }).click();
  await expect(page.getByLabel("Invitation code")).toBeVisible();
  await expect(page.getByLabel("Email address")).toHaveValue("");
  await page.getByLabel("Email address").fill("not-an-email");
  await page.getByRole("button", { name: "Create invitation" }).click();
  await expect(page.locator("main .error")).toBeVisible();
  await expect(page.getByLabel("Invitation code")).toHaveCount(0);
});

// ---- the people in the company ----
import pg from "pg";
const OWNER_URL = process.env.DEV_OWNER_URL ?? "postgres://postgres@%2Ftmp:54329/cinemind_dev";
const DEMO_TENANT = "00000000-0000-0000-0000-0000000000d0";
// Adds a person to the dev company directly, the way a finished sign-in and invitation would have, so the screen has someone to show.
async function addPerson(email: string, role = "editor") {
  const db = new pg.Client({ connectionString: OWNER_URL }); await db.connect();
  try {
    const id = (await db.query("INSERT INTO person_identities(issuer, subject, email, email_verified) VALUES ('https://dev.invalid', $1, $2, true) RETURNING principal_id", [email, email])).rows[0].principal_id as string;
    await db.query("INSERT INTO members(tenant_id, principal_id, role, project_scope) VALUES ($1,$2,$3,$4)", [DEMO_TENANT, id, role, role === "editor" ? "assigned" : "all"]);
    return id;
  } finally { await db.end(); }
}
const statusInDb = async (id: string) => { const db = new pg.Client({ connectionString: OWNER_URL }); await db.connect(); try { return (await db.query("SELECT status FROM members WHERE principal_id=$1", [id])).rows[0]?.status as string; } finally { await db.end(); } };

test("the people in the company are listed, the owner's own row has no Remove, and removing asks first", async ({ page }) => {
  const email = unique("member"); const id = await addPerson(email);
  await page.goto("/team");
  const table = page.getByRole("table", { name: "People in this company" });
  await expect(table.getByRole("row").filter({ hasText: "(you)" })).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: "(you)" }).getByRole("button")).toHaveCount(0);
  const mine = table.getByRole("row").filter({ hasText: email });
  await expect(mine).toContainText("editor"); await expect(mine).toContainText("Chosen films");
  await mine.getByRole("button", { name: `Remove ${email} from the company` }).click();
  const ask = page.getByRole("alertdialog", { name: "Confirm removing a person" });
  await expect(ask).toContainText(`Remove ${email} from the company?`);
  await scan(page, "The remove question");
  await ask.getByRole("button", { name: "Keep them" }).click();
  await expect(ask).toHaveCount(0);
  expect(await statusInDb(id)).toBe("active");
  await mine.getByRole("button", { name: `Remove ${email} from the company` }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove them" }).click();
  await expect(page.getByText(`${email} was removed.`)).toBeVisible();
  await expect(table.getByRole("row").filter({ hasText: email })).toHaveCount(0);
  expect(await statusInDb(id)).toBe("removed");
});

test("the server's refusal to remove is shown in words", async ({ page }) => {
  await page.goto("/team");
  await page.route("**/api/v1/members/*/remove", (r) => r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ code: "STATE_CONFLICT", title: "A company must keep at least one owner", detail: "Make someone else an owner first." }) }));
  const email = unique("refused"); await addPerson(email);
  await page.reload();
  await page.getByRole("button", { name: `Remove ${email} from the company` }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove them" }).click();
  await expect(page.getByText("Could not remove them. A company must keep at least one owner Make someone else an owner first.")).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByRole("row").filter({ hasText: email })).toBeVisible();
});

// ---- changing what a person can do ----
const accessInDb = (id: string) => withDb(async (db) => ({
  member: (await db.query("SELECT role, project_scope FROM members WHERE principal_id=$1", [id])).rows[0] as { role: string; project_scope: string },
  films: (await db.query("SELECT project_id FROM project_assignments WHERE principal_id=$1 AND revoked_at IS NULL", [id])).rows.map((r) => r.project_id as string),
}));
async function withDb<T>(fn: (db: pg.Client) => Promise<T>) { const db = new pg.Client({ connectionString: OWNER_URL }); await db.connect(); try { return await fn(db); } finally { await db.end(); } }
const panelFor = (page: Page, email: string) => page.getByRole("form", { name: `Change what ${email} can do` });
const openChange = async (page: Page, email: string) => { await page.getByRole("button", { name: `Change what ${email} can do` }).click(); return panelFor(page, email); };

test("a role is changed after the screen says what it means, and the owner's own row has no Change button", async ({ page }) => {
  const email = unique("promote"); const id = await addPerson(email);
  await page.goto("/team");
  await expect(page.getByRole("row").filter({ hasText: "(you)" }).getByRole("button")).toHaveCount(0);
  const panel = await openChange(page, email);
  await expect(panel.getByLabel("Role")).toHaveValue("editor");
  await expect(panel.getByText("They will be asked for a second sign-in step.")).toHaveCount(0);
  await panel.getByLabel("Role").selectOption("director");
  await expect(panel.getByText("They will be asked for a second sign-in step.")).toBeVisible();
  await scan(page, "The change panel");
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(`${email} is now a director with no films yet. They will be asked for a second sign-in step on their next request.`)).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expect(row(page, email).getByRole("cell", { name: "director" })).toBeVisible();
  expect((await accessInDb(id)).member.role).toBe("director");
});

test("Cancel changes nothing, and saving with nothing different says so", async ({ page }) => {
  const email = unique("cancel"); const id = await addPerson(email);
  await page.goto("/team");
  let panel = await openChange(page, email);
  await panel.getByLabel("Role").selectOption("owner");
  await panel.getByRole("button", { name: "Cancel" }).click();
  await expect(panel).toHaveCount(0);
  expect((await accessInDb(id)).member.role).toBe("editor");
  panel = await openChange(page, email);
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(`Nothing was changed for ${email}.`)).toBeVisible();
  expect((await accessInDb(id)).member).toEqual({ role: "editor", project_scope: "assigned" });
});

test("films are chosen, shown again as chosen when the panel is reopened, and replaced by all films", async ({ page }) => {
  const email = unique("films"); const id = await addPerson(email);
  await page.goto("/team");
  let panel = await openChange(page, email);
  await panel.getByRole("checkbox", { name: "PLACEHOLDER invite film one" }).check();
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(`${email} is now an editor with 1 chosen film.`)).toBeVisible();
  expect((await accessInDb(id)).films).toEqual([film1]);
  panel = await openChange(page, email);
  await expect(panel.getByRole("checkbox", { name: "PLACEHOLDER invite film one" })).toBeChecked();
  await expect(panel.getByRole("checkbox", { name: "PLACEHOLDER invite film two" })).not.toBeChecked();
  // Adding a second film keeps the first one.
  await panel.getByRole("checkbox", { name: "PLACEHOLDER invite film two" }).check();
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(`${email} is now an editor with 2 chosen films.`)).toBeVisible();
  expect((await accessInDb(id)).films.sort()).toEqual([film1, film2].sort());
  panel = await openChange(page, email);
  await panel.getByRole("checkbox", { name: "PLACEHOLDER invite film one" }).uncheck();
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(`${email} is now an editor with 1 chosen film.`)).toBeVisible();
  expect((await accessInDb(id)).films).toEqual([film2]);
  panel = await openChange(page, email);
  await panel.getByRole("radio", { name: "All films" }).check();
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(`${email} is now an editor with all films.`)).toBeVisible();
  expect(await accessInDb(id)).toEqual({ member: { role: "editor", project_scope: "all" }, films: [] });
  await expect(row(page, email).getByRole("cell", { name: "All films" })).toBeVisible();
});

test("choosing only some films needs at least one", async ({ page }) => {
  const email = unique("none"); const id = await addPerson(email);
  await withDb((db) => db.query("UPDATE members SET project_scope='all' WHERE principal_id=$1", [id]));
  await page.goto("/team");
  const panel = await openChange(page, email);
  await panel.getByRole("radio", { name: "Only these films" }).check();
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(page.locator("main [role=alert]").filter({ hasText: "Pick at least one film, or choose all films." })).toBeVisible();
  expect((await accessInDb(id)).member.project_scope).toBe("all");
  // Ticking a film clears the message and lets it save.
  await panel.getByRole("checkbox", { name: "PLACEHOLDER invite film one" }).check();
  await expect(page.locator("main [role=alert]").filter({ hasText: "Pick at least one film" })).toHaveCount(0);
});

test("making someone an owner says owners open every film, and ends their list", async ({ page }) => {
  const email = unique("owner"); const id = await addPerson(email);
  await withDb((db) => db.query("INSERT INTO project_assignments(tenant_id,project_id,principal_id,created_by) VALUES ($1,$2,$3,'00000000-0000-0000-0000-0000000000d1')", [DEMO_TENANT, film1, id]));
  await page.goto("/team");
  const panel = await openChange(page, email);
  await panel.getByLabel("Role").selectOption("owner");
  await expect(panel.getByText("Owners can always open every film.")).toBeVisible();
  await expect(panel.getByRole("radio")).toHaveCount(0);
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(`${email} is now an owner with all films. They will be asked for a second sign-in step on their next request.`)).toBeVisible();
  expect(await accessInDb(id)).toEqual({ member: { role: "owner", project_scope: "all" }, films: [] });
});

test("the server's refusal to change a role is shown in words and the panel stays open", async ({ page }) => {
  const email = unique("refuse"); const id = await addPerson(email);
  await page.route("**/api/v1/members/*/role", (r) => r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ code: "STATE_CONFLICT", title: "A company must keep at least one owner", detail: "Make someone else an owner first." }) }));
  await page.goto("/team");
  const panel = await openChange(page, email);
  await panel.getByLabel("Role").selectOption("director");
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(page.locator("main [role=alert]").filter({ hasText: "Could not change the role. A company must keep at least one owner Make someone else an owner first." })).toBeVisible();
  await expect(panel).toBeVisible();
  expect((await accessInDb(id)).member.role).toBe("editor");
});

test("when the role changes but the films cannot, the screen says exactly that", async ({ page }) => {
  const email = unique("partial"); const id = await addPerson(email);
  await page.route("**/api/v1/members/*/project-access", (r) => r.request().method() === "PUT" ? r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ code: "INTERNAL", title: "Something went wrong" }) }) : r.continue());
  await page.goto("/team");
  const panel = await openChange(page, email);
  await panel.getByLabel("Role").selectOption("director");
  await panel.getByRole("checkbox", { name: "PLACEHOLDER invite film one" }).check();
  await panel.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(`${email}'s role was changed, but their films were not: Something went wrong`)).toBeVisible();
  expect(await accessInDb(id)).toEqual({ member: { role: "director", project_scope: "assigned" }, films: [] });
});

test("changing the role at the very moment the person's films arrive does not leave the panel stuck loading", async ({ page }) => {
  const email = unique("race"); await addPerson(email);
  // The films for the panel are held back until the test lets them through. Then the role is changed after a delay that sweeps from
  // nothing to a few dozen milliseconds, so some clicks land just as the answer is being handled, which is where the panel used to stick.
  let release: () => void = () => {}; let gate = new Promise<void>((r) => { release = r; });
  await page.route("**/api/v1/members/*/project-access", async (r) => { if (r.request().method() !== "GET") return r.continue(); await gate; await r.continue(); });
  await page.goto("/team");
  for (let i = 0; i < 90; i++) {
    gate = new Promise<void>((r) => { release = r; });
    await page.getByRole("button", { name: `Change what ${email} can do` }).click();
    const panel = panelFor(page, email);
    await expect(panel.getByText("Loading their films")).toBeVisible();
    const want = i % 2 ? "editor" : "director";
    release();
    await page.waitForTimeout(i % 12);
    await panel.getByLabel("Role").selectOption(want);
    await expect(panel.getByText("Loading their films")).toHaveCount(0, { timeout: 3000 });
    await expect(panel.getByRole("button", { name: "Save changes" })).toBeEnabled();
    await expect(panel.getByLabel("Role")).toHaveValue(want);
    await panel.getByRole("button", { name: "Cancel" }).click();
  }
});

test("an owner can make the second sign-in step optional after confirming, and cannot switch it back on without a second step", async ({ page }) => {
  await page.goto("/team");
  const sec = page.getByRole("region", { name: "Second sign-in step" });
  await expect(sec).toContainText("must sign in with a second step");
  await sec.getByRole("button", { name: "Make the second step optional" }).click();
  await expect(sec.getByRole("group", { name: "Confirm making the second step optional" })).toContainText("only a password");
  await sec.getByRole("button", { name: "Keep it required" }).click();
  await expect(sec).toContainText("must sign in with a second step");
  await sec.getByRole("button", { name: "Make the second step optional" }).click();
  await sec.getByRole("button", { name: "Yes, make it optional" }).click();
  await expect(sec.getByRole("status")).toContainText("now optional");
  await expect(sec).toContainText("The second step is optional for this company");
  await expect(sec.getByRole("button", { name: "Require the second step" })).toBeDisabled();
  await expect(sec).toContainText("signed in without a second step");
  await scan(page, "The people screen with the second step optional");
});

test("from the people screen there is a way back to the projects screen, where a new film is started", async ({ page }) => {
  await page.goto("/team");
  await page.getByRole("navigation", { name: "Account" }).getByRole("link", { name: "Projects" }).click();
  await expect(page).toHaveURL(/\/projects$/);
  await expect(page.getByRole("button", { name: "Create project" })).toBeVisible();
});

