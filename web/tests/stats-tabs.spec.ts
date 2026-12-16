import { test, expect, type Page } from "@playwright/test";
import { mockDesk } from "./fixtures";
import { mockNode } from "./node-fixture";
import { openView, statsTab } from "./nav";
// Task 3033: Stats, Cost, Attention and Node are one Stats view with inner
// tabs (Delivery, Cost, Attention, Node); the tab is in the URL
// (`/stats/<tab>`), and the former views' links and shortcuts open their tab.
// Phones list the views in one menu instead of a row of tabs.
const server = "server=http://axe.test";
async function mock(page: Page) {
  await mockDesk(page);
  await mockNode(page);
  // The Cost and Attention tabs show their own load error; only their
  // heading and tab matter here. Routes match newest first, so after
  // mockNode's catch-all.
  await page.route(/^http:\/\/axe\.test\/api\/stats\/(cost|attention)/, (route) => route.abort());
}
const heading = (page: Page, name: string) =>
  page.locator("#list-pane").getByRole("heading", { name, level: 1 });
const path = (page: Page) => new URL(page.url()).pathname;

test("Stats has Delivery, Cost, Attention and Node tabs, each with its own URL", async ({ page }, info) => {
  await mock(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/tasks?${server}`);
  const nav = page.getByRole("navigation", { name: "Views" });
  // Cost, Attention and Node are no longer views of their own.
  await expect(nav.getByRole("button")).toHaveText(
    ["Bots", "Tasks", "Nodes", "Routines", "Services", "Goals", "Store", "Stats", "Access", "Settings"].map((v) => new RegExp(`^${v}`)),
  );
  await openView(page, "Stats");
  await expect(page).toHaveURL(/\/stats\?/);
  await expect(page.getByRole("tablist", { name: "Stats" }).getByRole("tab")).toHaveText([
    "Delivery",
    "Cost",
    "Attention",
    "Node",
  ]);
  await expect(statsTab(page, "Delivery")).toHaveAttribute("aria-selected", "true");
  await expect(heading(page, "Delivery report")).toBeVisible();
  await expect(page).toHaveTitle("Axe OS · Stats");
  await page.screenshot({ path: info.outputPath("stats-delivery-1440.png") });
  for (const [tab, url] of [
    ["Cost", "/stats/cost"],
    ["Attention", "/stats/attention"],
    ["Node", "/stats/node"],
  ]) {
    await statsTab(page, tab).click();
    await expect.poll(() => path(page)).toBe(url);
    await expect(statsTab(page, tab)).toHaveAttribute("aria-selected", "true");
    await expect(heading(page, tab)).toBeVisible();
    await expect(page).toHaveTitle(`Axe OS · ${tab}`);
    await expect(nav.getByRole("button", { name: "Stats", exact: true })).toHaveAttribute("aria-current", "page");
  }
  await page.screenshot({ path: info.outputPath("stats-node-1440.png") });
  // A tab's URL reloads on it, and Back returns to the previous tab.
  await page.reload();
  await expect(statsTab(page, "Node")).toHaveAttribute("aria-selected", "true");
  await page.goBack();
  await expect.poll(() => path(page)).toBe("/stats/attention");
  await expect(heading(page, "Attention")).toBeVisible();
  // Another tab starts clean: Node's range does not follow to Cost.
  await page.goto(`/stats/node?${server}&range=7d`);
  await expect(heading(page, "Node")).toBeVisible();
  await statsTab(page, "Cost").click();
  await expect.poll(() => path(page)).toBe("/stats/cost");
  expect(new URL(page.url()).searchParams.has("range")).toBe(false);
  await statsTab(page, "Delivery").click();
  await expect.poll(() => path(page)).toBe("/stats");
  await expect(heading(page, "Delivery report")).toBeVisible();
});

test("old Cost, Attention and Node links and shortcuts open their Stats tab", async ({ page }) => {
  await mock(page);
  for (const [from, to] of [
    [`/cost?${server}&days=30`, /\/stats\/cost\?server=[^&]+&days=30$/],
    [`/attention?${server}`, /\/stats\/attention\?server=[^&]+$/],
    [`/node?${server}&range=7d`, /\/stats\/node\?server=[^&]+&range=7d$/],
    [`/?${server}&view=node`, /\/stats\/node\?server=[^&]+$/],
    [`/?${server}&view=cost&days=7`, /\/stats\/cost\?server=[^&]+&days=7$/],
  ] as const) {
    await page.goto(from);
    await expect(page).toHaveURL(to);
    const tab = path(page).split("/")[2];
    const label = tab[0].toUpperCase() + tab.slice(1);
    await expect(statsTab(page, label)).toHaveAttribute("aria-selected", "true");
    await expect(heading(page, label)).toBeVisible();
  }
  // g c, g a and g d keep opening Cost, Attention and Node; g s opens Stats.
  await page.goto(`/tasks?${server}`);
  await expect(page.locator("#task-2")).toBeVisible();
  for (const [key, url] of [
    ["c", "/stats/cost"],
    ["a", "/stats/attention"],
    ["d", "/stats/node"],
  ]) {
    await page.locator("body").press("g");
    await page.locator("body").press(key);
    await expect.poll(() => path(page)).toBe(url);
  }
  await page.locator("body").press("g");
  await page.locator("body").press("t");
  await expect.poll(() => path(page)).toBe("/tasks");
  await page.locator("body").press("g");
  await page.locator("body").press("s");
  await expect.poll(() => path(page)).toBe("/stats");
  await expect(statsTab(page, "Delivery")).toHaveAttribute("aria-selected", "true");
});

// The Nodes view (task 3644) is where a node is connected and inspected.
test("a blocked runtime's Open Nodes opens the Nodes view", async ({ page }) => {
  await mock(page);
  await page.route(/^http:\/\/axe\.test\/api\/(setup|routines)(\?.*)?$/, (route) =>
    route.fulfill({
      json: new URL(route.request().url()).pathname === "/api/routines"
        ? []
        : {
            steps: [
              { id: "node", state: "done" },
              { id: "runtime", state: "blocked", needs: ["node"] },
            ],
            dismissed: ["start_panel"],
          },
    }),
  );
  await page.goto(`/routines?${server}`);
  await page.getByRole("button", { name: "Open Nodes" }).click();
  await expect.poll(() => path(page)).toBe("/nodes");
  await expect(heading(page, "Nodes")).toBeVisible();
});

for (const width of [390, 320])
  test(`phones list the views in one menu and fit the Stats tabs (${width})`, async ({ page }, info) => {
    await mock(page);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/stats?${server}`);
    const menu = page.getByRole("button", { name: "Views: Stats" });
    const nav = page.getByRole("navigation", { name: "Views" });
    // Closed: one button naming the view, no row of view tabs.
    await expect(menu).toBeVisible();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(nav).toBeHidden();
    const tabs = page.getByRole("tablist", { name: "Stats" });
    await expect(tabs.getByRole("tab")).toHaveCount(4);
    // Every inner tab fits on the phone, nothing scrolls sideways.
    for (const t of ["Delivery", "Cost", "Attention", "Node"]) await expect(statsTab(page, t)).toBeInViewport({ ratio: 1 });
    expect(await tabs.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // The bar stays one row: brand, menu and status.
    const bar = await page.locator("#app-nav").boundingBox();
    expect(bar!.height).toBeLessThan(64);
    await page.screenshot({ path: info.outputPath(`phone-closed-${width}.png`) });
    // Open: every view as a row, the current one marked.
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await expect(nav).toBeVisible();
    await expect(nav.getByRole("button")).toHaveCount(10);
    await expect(nav.getByRole("button", { name: "Stats", exact: true })).toHaveAttribute("aria-current", "page");
    for (const b of await nav.getByRole("button").all()) await expect(b).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath(`phone-open-${width}.png`) });
    // Escape closes it and returns focus to the button.
    await page.keyboard.press("Escape");
    await expect(nav).toBeHidden();
    await expect(menu).toBeFocused();
    // A press outside closes it.
    await menu.click();
    await expect(nav).toBeVisible();
    await page.locator("#list-pane").click({ position: { x: 10, y: 200 } });
    await expect(nav).toBeHidden();
    // A pick navigates and closes it.
    await menu.click();
    await nav.getByRole("button", { name: "Bots", exact: true }).click();
    await expect.poll(() => path(page)).toBe("/bots");
    await expect(nav).toBeHidden();
    await expect(page.getByRole("button", { name: "Views: Bots" })).toHaveAttribute("aria-expanded", "false");
    // A Stats tab on the phone.
    await openView(page, "Cost");
    await expect.poll(() => path(page)).toBe("/stats/cost");
    await expect(heading(page, "Cost")).toBeVisible();
    await page.screenshot({ path: info.outputPath(`phone-cost-${width}.png`) });
  });

test("wide screens keep the views in the rail with no menu button", async ({ page }) => {
  await mock(page);
  for (const width of [1440, 1024, 761]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/stats/cost?${server}`);
    await expect(page.getByRole("button", { name: /^Views: / })).toBeHidden();
    await expect(page.getByRole("navigation", { name: "Views" }).getByRole("button", { name: "Stats", exact: true })).toBeVisible();
  }
});
