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
