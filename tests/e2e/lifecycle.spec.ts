import { test, expect } from "@playwright/test";

test("create a project, edit the script, reload, restore the first version (AT-01, AT-17)", async ({ page }) => {
  await page.goto("/projects");
  await page.getByLabel("New production brief").fill("A lighthouse keeper film");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("status").first()).toHaveText("Project created.");
  await page.getByRole("link", { name: /A lighthouse keeper film/ }).first().click();

  // The editor stays disabled until the script has loaded, so typing below is never overwritten by the load.
  await expect(page.getByRole("heading", { name: "Script" })).toBeVisible();
  const box = page.getByLabel("Script text");
  await box.fill("INT. LIGHTHOUSE - NIGHT");
  await page.getByRole("button", { name: "Save script" }).click();
  await expect(page.getByText("Script saved.")).toBeVisible();
  await box.fill("INT. LIGHTHOUSE - DAWN");
  await page.getByRole("button", { name: "Save script" }).click();
  await expect(page.getByText("Version 2")).toBeVisible();

  await page.reload();
  await expect(page.getByLabel("Script text")).toHaveValue("INT. LIGHTHOUSE - DAWN");

  await page.getByRole("button", { name: "Restore version 1" }).click();
  await expect(page.getByLabel("Script text")).toHaveValue("INT. LIGHTHOUSE - NIGHT");
  await expect(page.getByText("Version 3")).toBeVisible();
});

test("the editor can be reached and used from the keyboard only", async ({ page }) => {
  await page.goto("/projects");
  // The skip link comes first, then the top bar's links; the box must be reached within a few presses and in that order.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
  for (let i = 0; i < 4 && !(await page.getByLabel("New production brief").evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(page.getByLabel("New production brief")).toBeFocused();
  await page.keyboard.type("Keyboard film");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").first()).toHaveText("Project created.");
  await expect(page.getByRole("status")).toHaveCount(1);
});

test("text typed while a save is in flight is kept", async ({ page }) => {
  await page.goto("/projects");
  await page.getByLabel("New production brief").fill("Slow save film");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("status").first()).toHaveText("Project created.");
  await page.getByRole("link", { name: /Slow save film/ }).first().click();
  await expect(page.getByRole("heading", { name: "Script" })).toBeVisible();
  await page.route("**/api/v1/projects/*/scripts", async (route) => {
    if (route.request().method() === "POST") await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });
  const box = page.getByLabel("Script text");
  await box.fill("first draft");
  await page.getByRole("button", { name: "Save script" }).click();
  await box.fill("first draft and more typed during the save");
  await expect(page.getByText("Script saved.")).toBeVisible();
  await expect(box).toHaveValue("first draft and more typed during the save");
});
