import { test, expect } from "@playwright/test";
import { mockBots } from "./bots-fixture";
import { mockDesk } from "./fixtures";
// Each view has its own path (lib/route.ts); server.mjs serves the page for
// it like `axe server` does, so a deep link loads and reloads.
const server = "server=http://axe.test";
test("view paths load directly and on reload", async ({ page }) => {
  await mockDesk(page);
  await page.goto(`/tasks/8?${server}`);
  const detail = page.getByLabel("Task detail");
  await expect(detail).toBeVisible();
  await page.reload();
  await expect(detail).toBeVisible();
  await expect(page.getByRole("button", { name: "Tasks", exact: true })).toHaveAttribute("aria-current", "page");
  await page.goto(`/cost?${server}`);
  await expect(page.getByRole("button", { name: "Cost", exact: true })).toHaveAttribute("aria-current", "page");
  expect(new URL(page.url()).pathname).toBe("/cost");
});
test("legacy query links move to their paths", async ({ page }) => {
  await mockBots(page);
  await page.goto(`/?${server}&view=bots&bot=ops-bot`);
  await expect(page).toHaveURL(/\/bots\/ops-bot\?server=/);
  await expect(page.getByRole("region", { name: "Bot detail" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("region", { name: "Bot detail" })).toBeVisible();
  await page.goto(`/?${server}&task=8`);
  await expect(page).toHaveURL(/\/tasks\/8\?server=/);
  await page.goto(`/?${server}`);
  await expect(page).toHaveURL(/\/tasks\?server=.*state=active/);
});
test("the sidebar pushes paths and Back returns", async ({ page }) => {
  await mockBots(page);
  await page.goto(`/tasks?${server}`);
  await page.getByRole("button", { name: "Bots", exact: true }).click();
  await expect(page).toHaveURL(/\/bots\?/);
  await page.locator("#bot-ops-bot button").click();
  await expect(page).toHaveURL(/\/bots\/ops-bot\?/);
  await page.goBack();
  await expect(page).toHaveURL(/\/bots\?/);
  await expect(page.getByRole("region", { name: "Bot detail" })).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/tasks\?/);
  await expect(page.getByRole("button", { name: "Tasks", exact: true })).toHaveAttribute("aria-current", "page");
});
