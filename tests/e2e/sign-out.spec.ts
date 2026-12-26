import { test, expect, type BrowserContext } from "@playwright/test";
import pg from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";

// Signing out against the real server. A person is signed in the way a finished sign-in would leave them: a session saved in the
// database and its cookie in the browser. Pressing Sign out must really end that session on the server, not only change the screen,
// so each test also tries the old cookie afterwards. No identity provider is involved. The cookie was never used by a real provider's sign-in.
test.use({ baseURL: "http://127.0.0.1:3101" });
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: "reduce" }); });

const OWNER_URL = process.env.DEV_OWNER_URL ?? "postgres://postgres@%2Ftmp:54329/cinemind_dev";
const TENANT = "00000000-0000-0000-0000-0000000000d0";
const unique = (p: string) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}@example.test`;
async function withDb<T>(fn: (db: pg.Client) => Promise<T>) { const db = new pg.Client({ connectionString: OWNER_URL }); await db.connect(); try { return await fn(db); } finally { await db.end(); } }

async function person(email: string) {
  return withDb(async (db) => {
    const id = (await db.query("INSERT INTO person_identities(issuer, subject, email, email_verified) VALUES ('https://signout.invalid', $1, $2, true) RETURNING principal_id", [email, email])).rows[0].principal_id as string;
    await db.query("INSERT INTO members(tenant_id, principal_id, role, project_scope) VALUES ($1,$2,'owner','all')", [TENANT, id]);
    return id;
  });
}
// One saved session and the cookie that goes with it, made the way the server makes them.
async function session(principal: string) {
  const id = randomUUID(), secret = randomBytes(32).toString("base64url");
  await withDb((db) => db.query(
    "INSERT INTO person_sessions(id, principal_id, secret_hash, mfa, amr, active_tenant_id, expires_at) VALUES ($1,$2,$3,true,'{mfa}',$4, clock_timestamp() + interval '7 days')",
    [id, principal, createHash("sha256").update(secret).digest("hex"), TENANT]));
  return { id, value: `${id}.${secret}` };
}
const give = (ctx: BrowserContext, value: string) => ctx.addCookies([{ name: "cm_session", value, url: "http://127.0.0.1:3101", httpOnly: true, secure: true, sameSite: "Lax" }]);
const revoked = (id: string) => withDb(async (db) => (await db.query("SELECT revoked_at IS NOT NULL AS r FROM person_sessions WHERE id=$1", [id])).rows[0]?.r as boolean);
// Asks the real server who this cookie is, with nothing from the browser, so a cookie the browser has dropped cannot hide a live session.
const whoAmI = (value: string) => fetch("http://127.0.0.1:3101/api/v1/me", { headers: { cookie: `cm_session=${value}`, "x-cinemind-request": "1" } }).then((r) => r.status);

test("pressing Sign out ends the session on the server, clears the cookie, and the old cookie no longer works", async ({ page, context }) => {
  const s = await session(await person(unique("out")));
  expect(await whoAmI(s.value)).toBe(200);
  await give(context, s.value);
  await page.goto("/projects");
  await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Account" })).toContainText("Demo studio (owner)");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Cinemind" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Projects" })).toHaveCount(0);
  expect(await revoked(s.id)).toBe(true);
  expect((await context.cookies()).find((c) => c.name === "cm_session")).toBeUndefined();
  expect(await whoAmI(s.value)).toBe(401);
  // Going back to a page inside the studio does not bring the person back.
  await page.goto("/projects");
  await expect(page.getByRole("heading", { name: "Sign in to Cinemind" })).toBeVisible();
});

test("signing out here leaves the same person's other browser signed in", async ({ page, context }) => {
  const who = await person(unique("two")); const here = await session(who), other = await session(who);
  await give(context, here.value);
  await page.goto("/projects");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Cinemind" })).toBeVisible();
  expect(await whoAmI(here.value)).toBe(401);
  expect(await whoAmI(other.value)).toBe(200); expect(await revoked(other.id)).toBe(false);
});

test("another tab that was left open finds out it is signed out as soon as it asks the server", async ({ page, context }) => {
  const s = await session(await person(unique("tabs"))); await give(context, s.value);
  await page.goto("/projects"); await expect(page.getByRole("heading", { name: "Projects" })).toBeVisible();
  const second = await context.newPage(); await second.goto("/projects"); await expect(second.getByRole("heading", { name: "Projects" })).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Cinemind" })).toBeVisible();
  await second.reload();
  await expect(second.getByRole("heading", { name: "Sign in to Cinemind" })).toBeVisible();
  await expect(second.getByRole("heading", { name: "Projects" })).toHaveCount(0);
});
