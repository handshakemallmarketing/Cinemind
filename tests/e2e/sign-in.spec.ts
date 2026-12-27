import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

// The studio as a real person sees it: no development session, so it starts signed out. The first test talks to the real dev API
// (which has no identity provider, so it truthfully says sign-in is not set up). The rest answer the studio's account questions
// with fixed replies, to show every screen a person can reach. The server side of sign-in is tested against a stand-in provider in
// the API tests; nothing here talks to a real provider.
test.use({ baseURL: "http://127.0.0.1:3101" });
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: "reduce" }); });

const A = "00000000-0000-0000-0000-00000000000a", B = "00000000-0000-0000-0000-00000000000b";
type Co = { tenant_id: string; name: string; role: string; needs_second_factor: boolean };
const company = (id: string, name: string, role = "owner", needs = false): Co => ({ tenant_id: id, name, role, needs_second_factor: needs });
const me = (o: { active?: string | null; companies?: Co[]; mfa?: boolean; verified?: boolean; waiting?: number } = {}) => ({
  principal_id: "p1", email: "person@example.test", email_verified: o.verified ?? true, second_factor: o.mfa ?? true, waiting_invitations: o.waiting ?? 0, active_tenant_id: o.active ?? null, companies: o.companies ?? [] });
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const problem = (route: Route, status: number, code: string, title: string, detail = "") => json(route, { code, title, detail }, status);
async function answerMe(page: Page, state: () => ReturnType<typeof me> | null) {
  await page.route("**/api/v1/me", (r) => { const s = state(); return s ? json(r, s) : problem(r, 401, "UNAUTHENTICATED", "Sign in first"); });
  // Whatever the signed-in studio would load behind the gate is not what these tests are about.
  await page.route("**/api/v1/projects**", (r) => json(r, []));
}
async function scan(page: Page, what: string) {
  await page.waitForFunction(() => document.getAnimations().length === 0);
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.help} ${v.nodes.slice(0, 2).map((n) => n.target.join(" ")).join(" | ")}`), `${what} has accessibility problems`).toEqual([]);
}

test("signed out against the real server: asks for sign-in and, with no provider, says so plainly", async ({ page }) => {
  await page.goto("/projects");
  await expect(page.getByRole("heading", { name: "Sign in to Cinemind" })).toBeVisible();
  await expect(page.getByText("Sign-in is not set up on this server yet")).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Projects" })).toHaveCount(0);
  await scan(page, "The signed-out screen");
});

test("signed out with a provider set up: a Sign in link that returns here afterwards", async ({ page }) => {
  await answerMe(page, () => null);
  await page.route("**/api/v1/auth/status", (r) => json(r, { configured: true }));
  await page.goto("/projects");
  const link = page.getByRole("link", { name: "Sign in" });
  await expect(link).toHaveAttribute("href", "/api/v1/auth/sign-in?return_to=%2Fprojects");
  await scan(page, "The signed-out screen with a Sign in link");
});

test("a person in two companies chooses one, and the studio then shows that company", async ({ page }) => {
  let active: string | null = null; let sentHeader = "";
  const companies = [company(A, "Alpha Films", "owner"), company(B, "Beta Studio", "editor")];
  await answerMe(page, () => me({ active, companies }));
  await page.route("**/api/v1/auth/active-company", async (r) => {
    sentHeader = r.request().headers()["x-cinemind-request"] ?? "";
    active = JSON.parse(r.request().postData() ?? "{}").tenant_id; return json(r, { active_tenant_id: active });
  });
  await page.goto("/projects");
  await expect(page.getByRole("heading", { name: "Choose a company" })).toBeVisible();
  await expect(page.getByText("Signed in as person@example.test.")).toBeVisible();
  await scan(page, "The company chooser");
  await page.getByRole("button", { name: "Beta Studio" }).click();
  await expect(page.getByRole("heading", { name: "Choose a company" })).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Account" })).toContainText("Beta Studio (editor)");
  expect(active).toBe(B);
  expect(sentHeader, "every change carries the studio's own header").toBe("1");
});

test("switching company is offered from the top bar, and the current company is marked", async ({ page }) => {
  const companies = [company(A, "Alpha Films"), company(B, "Beta Studio", "editor")];
  await answerMe(page, () => me({ active: A, companies }));
  await page.goto("/projects");
  const bar = page.getByRole("navigation", { name: "Account" });
  await expect(bar).toContainText("Alpha Films (owner)");
  await bar.getByRole("button", { name: "Switch company" }).click();
  await expect(page.getByRole("heading", { name: "Choose a company" })).toBeVisible();
  await expect(page.getByText("owner, where you are now")).toBeVisible();
  await bar.getByRole("button", { name: "Stay here" }).click();
  await expect(page.getByRole("heading", { name: "Choose a company" })).toHaveCount(0);
});

test("a company that needs a second step cannot be chosen, and says why", async ({ page }) => {
  const companies = [company(A, "Alpha Films", "owner", true), company(B, "Beta Studio", "editor")];
  await answerMe(page, () => me({ active: null, companies, mfa: false }));
  await page.goto("/projects");
  await expect(page.getByRole("button", { name: "Alpha Films" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Beta Studio" })).toBeEnabled();
  await expect(page.getByText("This needs a second sign-in step")).toBeVisible();
  await expect(page.getByText("Signed in as person@example.test, without a second step.")).toBeVisible();
});

test("signed in to a company that needs a second step the person did not use: told so, with a way to sign in again", async ({ page }) => {
  const companies = [company(A, "Alpha Films", "owner", true)];
  await answerMe(page, () => me({ active: A, companies, mfa: false }));
  await page.route("**/api/v1/auth/status", (r) => json(r, { configured: true }));
  await page.goto("/projects");
  await expect(page.getByRole("heading", { name: "Alpha Films needs a second sign-in step" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in again" })).toHaveAttribute("href", /\/api\/v1\/auth\/sign-in\?return_to=/);
  await page.getByRole("button", { name: "Choose another company" }).click();
  await expect(page.getByRole("heading", { name: "Choose a company" })).toBeVisible();
  await scan(page, "The second-step screen and chooser");
});

test("starting a company: the server's refusal is shown in words, and a success moves into the new company", async ({ page }) => {
  let active: string | null = null; let created = "";
  await answerMe(page, () => me({ active, companies: active ? [company(A, "Fresh Films")] : [] }));
  let refuse = true;
  await page.route("**/api/v1/companies", async (r) => {
    created = JSON.parse(r.request().postData() ?? "{}").name;
    if (refuse) return problem(r, 409, "STATE_CONFLICT", "You can start up to 3 companies", "Ask an owner to invite you to another, or use one you already have.");
    active = A; return json(r, { tenant_id: A, name: created, role: "owner" }, 201);
  });
  await page.goto("/projects");
  await expect(page.getByText("You are not in a company yet.")).toBeVisible();
  await scan(page, "The chooser with no companies");
  await page.getByLabel("Company name").fill("Fresh Films");
  await page.getByRole("button", { name: "Start company" }).click();
  await expect(page.locator("main [role=alert]")).toContainText("You can start up to 3 companies Ask an owner to invite you");
  await expect(page.getByLabel("Company name")).toHaveValue("Fresh Films");
  refuse = false;
  await page.getByRole("button", { name: "Start company" }).click();
  await expect(page.getByRole("navigation", { name: "Account" })).toContainText("Fresh Films (owner)");
  expect(created).toBe("Fresh Films");
});

test("joining with an invitation code: a wrong code is refused in words, a right one moves into the company", async ({ page }) => {
  let active: string | null = null; let sent = "";
  await answerMe(page, () => me({ active, companies: active ? [company(B, "Beta Studio", "editor")] : [] }));
  await page.route("**/api/v1/invitations/accept", async (r) => {
    sent = JSON.parse(r.request().postData() ?? "{}").token;
    if (sent !== "cmi_good") return problem(r, 404, "NOT_FOUND", "This invitation is not valid", "It may have expired, been withdrawn, or been sent to a different email address.");
    active = B; return json(r, { tenant_id: B, role: "editor", name: "Beta Studio" }, 201);
  });
  await page.goto("/projects");
  await page.getByLabel("Invitation code", { exact: true }).fill("  cmi_wrong ");
  await page.getByRole("button", { name: "Join" }).click();
  await expect(page.locator("main [role=alert]")).toContainText("This invitation is not valid It may have expired");
  expect(sent).toBe("cmi_wrong");
  await page.getByLabel("Invitation code", { exact: true }).fill("cmi_good");
  await page.getByRole("button", { name: "Join" }).click();
  await expect(page.getByRole("navigation", { name: "Account" })).toContainText("Beta Studio (editor)");
});

test("signing out returns to the sign-in screen", async ({ page }) => {
  let signedIn = true; let sentHeader = "";
  await answerMe(page, () => (signedIn ? me({ active: A, companies: [company(A, "Alpha Films")] }) : null));
  await page.route("**/api/v1/auth/status", (r) => json(r, { configured: true }));
  await page.route("**/api/v1/auth/sign-out", (r) => { sentHeader = r.request().headers()["x-cinemind-request"] ?? ""; signedIn = false; return json(r, { provider_sign_out_url: null }); });
  await page.goto("/projects");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in to Cinemind" })).toBeVisible();
  expect(sentHeader).toBe("1");
});

test("signing out also goes to the sign-in provider's logout address when the server gives one", async ({ page }) => {
  let signedIn = true;
  await answerMe(page, () => (signedIn ? me({ active: A, companies: [company(A, "Alpha Films")] }) : null));
  await page.route("**/api/v1/auth/status", (r) => json(r, { configured: true }));
  await page.route("**/api/v1/auth/sign-out", (r) => { signedIn = false; return json(r, { provider_sign_out_url: "https://idp.example.invalid/logout?client_id=x" }); });
  let reached = "";
  await page.route("https://idp.example.invalid/**", (r) => { reached = r.request().url(); return r.fulfill({ status: 200, contentType: "text/html", body: "<title>Provider</title><p>Signed out at the provider</p>" }); });
  await page.goto("/projects");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Signed out at the provider")).toBeVisible();
  expect(reached).toBe("https://idp.example.invalid/logout?client_id=x");
});

test("someone with an invitation waiting is offered Join first, and can still choose to start a company", async ({ page }) => {
  await answerMe(page, () => me({ waiting: 1 }));
  await page.goto("/projects");
  await expect(page.getByRole("heading", { name: "Choose a company" })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("You have an invitation waiting for person@example.test");
  await expect(page.getByRole("heading", { name: "Join with an invitation code" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Start a company" })).toHaveCount(0);
  await expect(page.getByLabel("Company name")).toHaveCount(0);
  await page.getByRole("button", { name: "I am setting up a new company instead" }).click();
  await expect(page.getByRole("heading", { name: "Start a company" })).toBeVisible();
  await expect(page.getByLabel("Company name")).toBeVisible();
});

test("someone with no invitation waiting sees both choices, as before", async ({ page }) => {
  await answerMe(page, () => me({ waiting: 0 }));
  await page.goto("/projects");
  await expect(page.getByRole("heading", { name: "Start a company" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Join with an invitation code" })).toBeVisible();
  await expect(page.getByRole("status")).toHaveCount(0);
});

test("a sign-in that did not finish shows a plain note and a way to start again, not machine text", async ({ page }) => {
  await answerMe(page, () => null);
  await page.route("**/api/v1/auth/status", (r) => json(r, { configured: true }));
  await page.goto("/?sign_in=failed");
  await expect(page.getByRole("heading", { name: "Sign in to Cinemind" })).toBeVisible();
  await expect(page.locator("main [role=alert]")).toContainText("Sign-in did not finish");
  await expect(page.locator("main [role=alert]")).not.toContainText("trace_id");
  await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
});

test("the plain sign-in page shows no failure note", async ({ page }) => {
  await answerMe(page, () => null);
  await page.route("**/api/v1/auth/status", (r) => json(r, { configured: true }));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in to Cinemind" })).toBeVisible();
  await expect(page.locator("main [role=alert]")).toHaveCount(0);
});

test("a server that cannot be reached is reported, with a way to try again", async ({ page }) => {
  let fail = true;
  await page.route("**/api/v1/me", (r) => (fail ? problem(r, 500, "INTERNAL", "Something went wrong") : json(r, me({ active: A, companies: [company(A, "Alpha Films")] }))));
  await page.route("**/api/v1/projects**", (r) => json(r, []));
  await page.goto("/projects");
  await expect(page.locator("main [role=alert]")).toContainText("Something went wrong");
  fail = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("navigation", { name: "Account" })).toContainText("Alpha Films (owner)");
});

test("the People link is for owners, and an editor who opens the page is told it is for owners", async ({ page }) => {
  await answerMe(page, () => me({ active: B, companies: [company(B, "Beta Studio", "editor")] }));
  await page.route("**/api/v1/invitations", (r) => problem(r, 403, "FORBIDDEN", "Your role cannot do this", "Needs one of: owner"));
  await page.goto("/projects");
  await expect(page.getByRole("navigation", { name: "Account" })).toContainText("Beta Studio (editor)");
  await expect(page.getByRole("link", { name: "People" })).toHaveCount(0);
  await page.goto("/team");
  await expect(page.locator("main [role=alert]")).toContainText("Only owners can invite people.");
  await expect(page.getByRole("button", { name: "Create invitation" })).toHaveCount(0);
});

test("an owner sees the People link", async ({ page }) => {
  await answerMe(page, () => me({ active: A, companies: [company(A, "Alpha Films", "owner")] }));
  await page.goto("/projects");
  await expect(page.getByRole("link", { name: "People" })).toHaveAttribute("href", "/team");
});
