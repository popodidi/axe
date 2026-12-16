import { test, expect, type Page } from "@playwright/test";
import { mockBots } from "./bots-fixture";
import { mockDesk } from "./fixtures";
import { mockGoals } from "./goals-fixture";
import { expectSlide } from "./slide-pane";

// Task 3640: every side panel opens and closes with the task pane's motion
// (components/dashboard/slide-pane.tsx). The task pane and the list views'
// item panes here; the Store item, Stats cluster, Tunnels and doc comments
// drawer in their own specs, beside their fixtures.
const server = "?server=http://axe.test";
const closeButton = (page: Page) => page.getByRole("button", { name: /^Close Esc/ });

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.clock.install();
});

test("the task pane slides in and out", async ({ page }) => {
  await mockDesk(page);
  await page.goto("/tasks" + server + "&state=all");
  await expectSlide(
    page,
    page.locator("#task-detail"),
    () => page.locator("#task-3 button").click(),
    () => closeButton(page).click(),
  );
});

test("a routine pane slides like the task pane", async ({ page }) => {
  await mockDesk(page);
  const routine = { id: 9, name: "Acceptance routine", labels: [], cron: "0 9 * * 1-5", timezone: "UTC", title: "Record acceptance", detail: "", enabled: true, archived: false, next_at: 1793696400, latest_task: null };
  await page.route("http://axe.test/api/routines**", (route) =>
    route.fulfill({ json: route.request().url().includes("history") ? [] : [routine] }),
  );
  await page.goto("/routines" + server);
  await expectSlide(
    page,
    page.locator("#routine-detail"),
    () => page.getByRole("button", { name: "Acceptance routine", exact: true }).click(),
    () => closeButton(page).click(),
  );
});

test("a service pane slides like the task pane", async ({ page }) => {
  await mockDesk(page);
  const at = new Date().toISOString();
  const service = {
    bot: "trader", home: "trader", name: "feed", enabled: true, command: "./feed.sh", restart: "always",
    created_at: at, updated_at: at,
    status: { state: "running", pid: 7, started_at: at, restarts: 0, dispatcher: "hlab-vm", reported_at: at },
  };
  await page.route("http://axe.test/api/services", (route) => route.fulfill({ json: [service] }));
  await page.route("http://axe.test/api/services/*/logs**", (route) =>
    route.fulfill({ json: { text: "", service } }),
  );
  await page.goto("/services" + server);
  await expectSlide(
    page,
    page.locator("#service-detail"),
    () => page.getByRole("button", { name: "feed", exact: true }).click(),
    () => closeButton(page).click(),
  );
});

test("a bot pane slides like the task pane", async ({ page }) => {
  await mockBots(page);
  await page.goto("/bots" + server);
  await expectSlide(
    page,
    page.locator("#bot-detail"),
    () => page.locator("#bot-ops-bot button").click(),
    () => closeButton(page).click(),
  );
});

test("a goal pane slides like the task pane", async ({ page }) => {
  await mockGoals(page);
  await page.goto("/goals" + server);
  await expectSlide(
    page,
    page.locator("#goal-detail"),
    () => page.locator("#goal-faster-ci button").click(),
    () => closeButton(page).click(),
  );
});

test("reselecting an item swaps its content without closing the pane", async ({ page }) => {
  await mockBots(page);
  await page.goto("/bots" + server);
  await page.locator("#bot-ops-bot button").click();
  const pane = page.locator("#bot-detail");
  await page.clock.runFor(400);
  await expect(pane).not.toHaveAttribute("data-phase", /.+/);
  await page.locator("#bot-watch-bot button").click();
  await expect(pane.getByRole("heading", { level: 2 })).toContainText("watch-bot");
  await expect(pane).not.toHaveAttribute("data-phase", /.+/);
});

test("reduced motion: an item pane opens and closes at once", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mockBots(page);
  await page.goto("/bots" + server);
  await page.locator("#bot-ops-bot button").click();
  const pane = page.locator("#bot-detail");
  await expect(pane).toHaveAttribute("data-slide-pane", "inline");
  // The durations zero themselves and the phase timer is 0ms.
  await page.clock.runFor(20);
  await expect(pane).not.toHaveAttribute("data-phase", /.+/);
  expect(await pane.evaluate((el) => getComputedStyle(el).width)).not.toBe("0px");
  await closeButton(page).click();
  await page.clock.runFor(20);
  await expect(pane).toHaveCount(0);
});

test("on a phone an item pane replaces the list at once, like the task pane", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await mockBots(page);
  await page.goto("/bots" + server);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.locator("#bot-ops-bot button").click();
  const pane = page.locator("#bot-detail");
  await expect(pane).toHaveAttribute("data-slide-pane", "inline");
  await expect(pane).not.toHaveAttribute("data-phase", /.+/);
  await closeButton(page).click();
  // No closing pane lingers beside the list it gave back.
  await expect(pane).toHaveCount(0);
  await expect(page.locator("#bot-ops-bot button")).toBeVisible();
});
