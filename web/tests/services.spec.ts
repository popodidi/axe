import { test, expect, type Page, type Route } from "@playwright/test";
import { scriptedFeed } from "./feed";
import { choose, mockDesk } from "./fixtures";
import { openView } from "./nav";

// Synthetic services on two nodes and one not reported yet.
const now = Date.now();
const at = (secs: number) => new Date(now + secs * 1000).toISOString();
const reported = { reported_at: at(-2) };
const services = [
  {
    bot: "trader", home: "trader", name: "feed", enabled: true, command: "python feed.py --live", restart: "always",
    env: { MODE: "live" }, created_at: at(-90000), updated_at: at(-90000),
    status: { state: "running", pid: 4242, started_at: at(-7500), restarts: 2, last_exit: "signal 15", log: "/logs/feed.log", dispatcher: "hlab-vm", ...reported },
  },
  {
    bot: "trader", home: "trader", name: "hedger", enabled: true, command: "./hedge", restart: "on-failure",
    created_at: at(-9000), updated_at: at(-9000),
    status: { state: "backoff", restarts: 6, last_exit: "exit 1", next_start_at: at(40), crash_loop_since: at(-300), dispatcher: "hlab-vm", ...reported },
  },
  {
    bot: "trader", home: "trader", name: "report", enabled: true, command: "./report.sh", restart: "never",
    schedule: { cron: "*/5 * * * *", timezone: "Asia/Taipei", timeout_seconds: 600, catch_up: true },
    created_at: at(-9000), updated_at: at(-9000),
    status: { state: "scheduled", restarts: 0, failures: 1, started_at: at(-185), finished_at: at(-180), last_exit: "exit 3", next_run_at: at(115), dispatcher: "hlab-vm", ...reported },
  },
  {
    bot: "cos", home: "cos", name: "digest", enabled: false, command: "sleep 1", restart: "never",
    created_at: at(-9000), updated_at: at(-9000),
    status: { state: "stopped", restarts: 0, last_exit: "exit 0", dispatcher: "laptop", reported_at: at(-900) },
  },
  {
    bot: "cos", home: "cos", name: "watch", enabled: true, command: "watch.sh", restart: "on-failure",
    created_at: at(-60), updated_at: at(-60), status: { state: "", restarts: 0 },
  },
  {
    bot: "", home: "", owner: "human", name: "backup", enabled: true, command: "./backup.sh", restart: "always",
    cwd: "data", created_at: at(-900), updated_at: at(-900),
    status: { state: "running", pid: 77, started_at: at(-600), restarts: 0, dispatcher: "laptop", ...reported },
  },
];

async function mockServices(page: Page, read: boolean) {
  await mockDesk(page);
  const session = { read };
  await page.route("http://axe.test/api/session", (route: Route) => {
    if (route.request().method() === "POST") session.read = true;
    return route.fulfill({ json: { read: session.read, expires_at: session.read ? "2099-01-01T00:00:00Z" : null } });
  });
  await page.route("http://axe.test/api/services", (route) => route.fulfill({ json: services }));
  await page.route("http://axe.test/api/routines", (route) => route.fulfill({ json: [] }));
  await page.route("http://axe.test/api/services/*/logs**", (route) =>
    session.read
      ? route.fulfill({ json: { text: "feed: connected\nfeed: tick 1\nfeed: tick 2", service: services[0] } })
      : route.fulfill({ status: 401, json: { error: "unauthorized" } }),
  );
}

for (const theme of ["dark", "light"]) for (const width of [1440, 390]) {
  test(`services per node with logs ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    await mockServices(page, true);
    await page.goto("/?server=http://axe.test");
    await openView(page, "Services");
    await expect(page).toHaveURL(/\/services(\/|\?|$)/);
    const vm = page.getByRole("region", { name: "Node hlab-vm" });
    await expect(vm.getByRole("button", { name: "feed", exact: true })).toBeVisible();
    await expect(vm.getByText("running", { exact: true })).toBeVisible();
    await expect(vm.getByText("crash-looping", { exact: true })).toBeVisible();
    await expect(vm.getByText(/^up 2h 5m$/)).toBeVisible();
    await expect(vm.getByText(/^restart in \d+s$/)).toBeVisible();
    // A scheduled service: its next run, and its last run's exit.
    await expect(vm.getByText("scheduled", { exact: true })).toBeVisible();
    await expect(vm.getByText(/^next run in 1m$/)).toBeVisible();
    const laptop = page.getByRole("region", { name: "Node laptop" });
    await expect(laptop.getByText(/no report for 15m/)).toBeVisible();
    await expect(laptop.getByText("stopped", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Not reported by a node" }).getByText("pending", { exact: true })).toBeVisible();
    if (width > 760) {
      await expect(vm.getByText("long-running", { exact: true }).first()).toBeVisible();
      await expect(vm.getByText("signal 15", { exact: true })).toBeVisible();
      await expect(vm.getByText("*/5 * * * * Asia/Taipei", { exact: true })).toBeVisible();
      await expect(vm.getByText("exit 3, 3m ago", { exact: true })).toBeVisible();
    }
    // A row opens the service with its recent log.
    await vm.getByRole("button", { name: "feed", exact: true }).click();
    await expect(page).toHaveURL(/\/services\/feed\?/);
    const detail = page.getByRole("region", { name: "Service detail" });
    await expect(detail.getByText("python feed.py --live", { exact: true })).toBeVisible();
    await expect(detail.getByText("MODE", { exact: true })).toBeVisible();
    await expect(detail.getByText(/feed: tick 2/)).toBeVisible();
    await expect(detail.getByText("bot:trader", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`services-${theme}-${width}.png`), fullPage: true });
    await page.keyboard.press("Escape");
    await expect(detail).toBeHidden();
    // A scheduled service's detail: its schedule, timeout and runs.
    await vm.getByRole("button", { name: "report", exact: true }).click();
    await expect(detail.getByText("*/5 * * * * Asia/Taipei", { exact: true })).toBeVisible();
    await expect(detail.getByText("10m", { exact: true })).toBeVisible();
    await expect(detail.getByText("next run in 1m", { exact: true })).toBeVisible();
    await expect(detail.getByText("exit 3, 3m ago", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(detail).toBeHidden();
    // A service no bot owns: its owner and its own folder.
    await expect(laptop.getByText("owner human", { exact: true })).toBeVisible();
    await laptop.getByRole("button", { name: "backup", exact: true }).click();
    await expect(detail.getByText("human", { exact: true })).toBeVisible();
    await expect(detail.getByText("data in <run_root>/service-backup/", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(detail).toBeHidden();
    // The state filter.
    await choose(page.getByLabel("service state", { exact: true }), "crash-looping");
    await expect(page.getByRole("button", { name: "hedger", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "feed", exact: true })).toBeHidden();
  });
}

test("service logs need the read session; Routines and Services link", async ({ page }) => {
  await mockServices(page, false);
  await page.goto("/services?server=http://axe.test&service=trader%2Ffeed");
  const detail = page.getByRole("region", { name: "Service detail" });
  await expect(detail.getByText(/private read/)).toBeVisible();
  await detail.getByLabel("axe token").fill("secret-token");
  await detail.getByRole("button", { name: "Unlock" }).click();
  await expect(detail.getByText(/feed: tick 2/)).toBeVisible();
  await page.getByRole("button", { name: "Routines", exact: true }).last().click();
  await expect(page).toHaveURL(/\/routines(\/|\?|$)/);
  await page.getByRole("button", { name: "Services", exact: true }).last().click();
  await expect(page).toHaveURL(/\/services(\/|\?|$)/);
});

// Task 3559: what is wrong comes first in the pane, the pane copies with a
// toast, the list's command has its full text in a Tooltip, and a failed
// load says why in plain words (no "TypeError: Failed to fetch").
for (const theme of ["dark", "light"]) for (const width of [1440, 390]) {
  test(`service trouble, copies and readable errors ${theme} ${width}`, async ({ page, context }, info) => {
    test.setTimeout(60_000);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((theme) => localStorage.setItem("axe-theme", theme), theme);
    await mockServices(page, true);
    await page.goto("/services?server=http://axe.test&service=trader%2Fhedger");
    const detail = page.getByRole("region", { name: "Service detail" });
    const alert = detail.getByRole("alert").first();
    await expect(alert).toContainText(/^In a crash loop since .*: the node keeps restarting it with backoff/);
    await expect(detail.getByText("Crash loop since", { exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`service-crash-loop-${theme}-${width}.png`), fullPage: true });
    // The copy-only menu: link, name, command; each copy toasts.
    await detail.getByRole("button", { name: "Service actions" }).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem")).toHaveText(["Copy link", "Copy name", "Copy command"]);
    await page.screenshot({ path: info.outputPath(`service-menu-${theme}-${width}.png`) });
    await menu.getByRole("menuitem", { name: "Copy command" }).click();
    await expect(page.getByRole("region", { name: "Notifications" }).getByText("Copied")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("./hedge");
    await detail.getByRole("button", { name: "Service actions" }).click();
    await page.getByRole("menuitem", { name: "Copy link" }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/services\/hedger\?server=http%3A%2F%2Faxe\.test$/,
    );
    if (width > 760) {
      // The command, one line under the name, in full in a Tooltip.
      const vm = page.getByRole("region", { name: "Node hlab-vm" });
      await vm.getByText("python feed.py --live", { exact: true }).hover();
      await expect(page.getByRole("tooltip")).toHaveText("python feed.py --live");
      await page.mouse.move(0, 0);
    }
    // The server goes away: the list stays, and the alert reads plainly.
    const feed = await scriptedFeed(page);
    await page.goto("/services?server=http://axe.test");
    await expect(page.getByRole("button", { name: "feed", exact: true })).toBeVisible();
    await page.route("http://axe.test/api/services", (route) => route.abort("connectionrefused"));
    await expect.poll(() => feed.stream.connected).toBe(1);
    feed.change("services");
    await expect(page.getByRole("alert").filter({ hasText: "Unable to load services" })).toHaveText(
      "Unable to load services. Could not reach the server; showing the last list and retrying automatically.",
      { timeout: 12000 },
    );
    await expect(page.getByRole("button", { name: "feed", exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath(`services-unreachable-${theme}-${width}.png`), fullPage: true });
  });
}
