import { test, expect } from "@playwright/test";
import { manyTasks, mockDesk } from "./fixtures";
import { mockNode } from "./node-fixture";
import { opensInPlace } from "./select-layout";
import { statsFixture } from "./stats-fixture";

// Opening a Select must not move the page (owner #7885): the menu floats
// over the pane, so the pane never scrolls sideways or grows a scrollbar.
// Classic (non-overlay) scrollbars, so a scrollbar that appears would show.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

for (const width of [1280, 1440]) {
  test(`task list selects keep the layout at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockDesk(page, manyTasks);
    await page.goto("/tasks?server=http://axe.test&state=all");
    await expect(page.locator("tbody tr").first()).toBeVisible();
    await opensInPlace(page);
  });

  test(`task list selects keep the layout beside a detail at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockDesk(page, manyTasks);
    await page.goto("/tasks/3?server=http://axe.test&state=all");
    await expect(page.getByRole("heading", { name: /Make dashboard Overview/ })).toBeVisible();
    await opensInPlace(page);
  });
}

test("stats selects keep the layout", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await statsFixture(page);
  await page.goto("/stats?server=http://axe.test");
  await expect(page.getByRole("region", { name: "Statistics scope" })).toBeVisible();
  await opensInPlace(page);
});

test("node selects keep the layout", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await mockNode(page);
  await page.goto("/stats/node?server=http://axe.test");
  await expect(page.getByRole("heading", { name: "Node", level: 1 })).toBeVisible();
  await opensInPlace(page);
});

test("selects open above or shrink in a short pane", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 420 });
  await mockDesk(page, manyTasks.slice(0, 2));
  await page.goto("/tasks?server=http://axe.test&state=all");
  await expect(page.locator("tbody tr").first()).toBeVisible();
  await opensInPlace(page);
});
