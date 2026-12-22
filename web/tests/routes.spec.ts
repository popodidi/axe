import { test, expect } from "@playwright/test";
import { mockBots } from "./bots-fixture";
import { mockDesk } from "./fixtures";
import { nodeSeries } from "./node-fixture";
import { openView, statsTab } from "./nav";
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
  await page.goto(`/stats/cost?${server}`);
  await expect(page.getByRole("button", { name: "Stats", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(statsTab(page, "Cost")).toHaveAttribute("aria-selected", "true");
  expect(new URL(page.url()).pathname).toBe("/stats/cost");
  await page.reload();
  await expect(statsTab(page, "Cost")).toHaveAttribute("aria-selected", "true");
});
test("the root and an item in the query move to their paths", async ({ page }) => {
  await mockBots(page);
  await page.goto(`/bots?${server}&bot=ops-bot`);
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
  await openView(page, "Bots");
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
// Each view keeps only its own query parameters (lib/route.ts viewParams):
// switching views drops the rest, and an unknown parameter never breaks a view.
test("query parameters stay with their view", async ({ page }) => {
  await mockBots(page);
  await page.route("http://axe.test/api/stats/cost*", (route) => route.abort());
  await page.route("http://axe.test/api/node/metrics**", (route) =>
    route.fulfill({ json: nodeSeries("6h", Math.floor(Date.now() / 1000)) }),
  );
  const query = () => [...new URL(page.url()).searchParams.keys()].sort().join(",");
  await page.goto(`/stats/cost?${server}&range=30d&days=30`);
  // `range` is the Node tab's: Cost drops it and keeps its own `days`.
  await expect(page).toHaveURL(/\/stats\/cost\?/);
  await expect.poll(query).toBe("days,server");
  await openView(page, "Tasks");
  await expect(page).toHaveURL(/\/tasks\?/);
  expect(query()).toBe("server");
  await openView(page, "Bots");
  await page.locator("#bot-ops-bot button").click();
  await expect(page).toHaveURL(/\/bots\/ops-bot\?/);
  expect(query()).toBe("server");
  await openView(page, "Node");
  await expect(page).toHaveURL(/\/stats\/node\?/);
  expect(query()).toBe("server");
  await expect(page.getByRole("heading", { name: "Node", level: 1 })).toBeVisible();
  // An unknown parameter and another view's bad value: the list still loads.
  await page.goto(`/tasks?${server}&foo=1&range=bad`);
  await expect(page.locator("#task-2")).toBeVisible();
  await expect.poll(query).toBe("server");
});
