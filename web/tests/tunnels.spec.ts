import { test, expect, type Page } from "@playwright/test";
import { mockBots } from "./bots-fixture";
import { choose, mockDesk } from "./fixtures";
import { mockNode, tunnelStats } from "./node-fixture";
import { openView } from "./nav";
import { expectSlide } from "./slide-pane";

// The read-only Tunnels view (every open tunnel; one opens in the item pane
// with its access log) and the bot page's section (Profile tab): open
// tunnels with link, target, when they close and the last day's use; hidden
// when the server has tunnels off (fixtures.ts answers 404).
const base = "/?server=http://axe.test";
const iso = (offset: number) => new Date(Date.now() + offset * 1000).toISOString().replace(/\.\d+Z$/, "Z");

function tunnels(): Record<string, unknown>[] {
  const t = (p: Record<string, unknown>) => ({
    name: null,
    node: "vm-1",
    host_header: "target",
    visibility: "private",
    created_by: "bot:ops-bot",
    created_at: iso(-3600),
    closed_at: null,
    state: "open",
    bytes_in: 4096,
    bytes_out: 5 * 1024 * 1024,
    expires_at: iso(5 * 3600),
    ...p,
  });
  return [
    t({
      id: "k3x9q2m7pa",
      name: "ops-bot-web",
      owner: "bot:ops-bot",
      target: "http://127.0.0.1:5173",
      url: "http://t-k3x9q2m7pa.axe.lan/",
      service: "web",
      access: { requests: 42, last_at: iso(-120), last_status: 200 },
    }),
    t({
      id: "a8b7c6d5e4",
      name: "storybook",
      owner: "bot:ops-bot",
      target: "http://127.0.0.1:6006",
      url: "http://t-a8b7c6d5e4.axe.lan/",
      access: { requests: 0 },
    }),
    t({
      id: "zz11yy22xx",
      name: "preview",
      owner: "task:12",
      created_by: "agent",
      visibility: "public",
      target: "http://devbox.lan:8080",
      node: "9bdededb-e942-4ba2-9821-1e0082f2832b",
      url: "http://t-zz11yy22xx.axe.lan/",
      access: { requests: 3, last_at: iso(-3000) },
    }),
    t({
      id: "cl05edcl05",
      name: "old",
      owner: "bot:ops-bot",
      target: "http://127.0.0.1:3000",
      url: "http://t-cl05edcl05.axe.lan/",
      state: "closed",
    }),
  ];
}

async function mockTunnels(page: Page, rows: unknown[]) {
  await page.route("http://axe.test/api/tunnels", (route) =>
    route.fulfill({ json: rows, headers: { "Access-Control-Allow-Origin": "*" } }),
  );
}

// The desk with tunnels on: the list, and each tunnel's record with its
// access log (oldest first, as the server sends it). Returns the requests
// made to the server.
async function mockTunnelsView(page: Page) {
  const reads: string[] = [];
  await mockDesk(page);
  page.on("request", (r) => {
    if (r.url().startsWith("http://axe.test/api/")) reads.push(`${r.method()} ${r.url()}`);
  });
  const rows = tunnels();
  await mockTunnels(page, rows);
  await page.route("http://axe.test/api/node/tunnels**", (route) => {
    const range = new URL(route.request().url()).searchParams.get("range") || "24h";
    return route.fulfill({ json: tunnelStats(range, Math.floor(Date.now() / 1000)) });
  });
  await page.route("http://axe.test/api/tunnels/*", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop();
    const t = rows.find((r) => r.id === id);
    if (!t) return route.fulfill({ status: 404, json: { error: `no tunnel ${id}` } });
    const { access: _access, ...rest } = t;
    const req = (p: Record<string, unknown>) => ({
      method: "GET",
      status: 200,
      bytes_in: 0,
      bytes_out: 2048,
      duration_ms: 12,
      who: "owner",
      client_ip: "10.0.0.7",
      websocket: false,
      ...p,
    });
    return route.fulfill({
      json: {
        ...rest,
        events: [],
        requests: [
          req({ at: iso(-3400), path: "/assets/20261209-tvc-poc-phase1-walkthrough-turnkey-readback.html" }),
          req({ at: iso(-3300), path: "/index.html" }),
          req({ at: iso(-3200), path: "/missing", status: 404, bytes_out: 120 }),
          req({ at: iso(-3000), path: "/", status: 101, websocket: true, duration_ms: 180_000 }),
        ],
      },
    });
  });
  return reads;
}

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

for (const theme of ["dark", "light"]) for (const width of [1440, 390]) {
  test(`bot Tunnels ${theme} ${width}`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const reads = await mockBots(page);
    await mockTunnels(page, tunnels());
    await page.goto("/bots?server=http://axe.test&bot=ops-bot&tab=profile");
    const detail = page.getByRole("region", { name: "Bot detail" });
    const section = detail.getByRole("region", { name: "Tunnels" });
    await expect(section).toContainText("2 open");
    // The bot's open tunnels only: not the task's, not the closed one.
    await expect(section.locator("tbody tr")).toHaveCount(2);
    await expect(section).not.toContainText("preview");
    await expect(section).not.toContainText("old");
    const web = section.locator("#tunnel-k3x9q2m7pa");
    await expect(web.getByRole("link", { name: "ops-bot-web" })).toHaveAttribute(
      "href",
      "http://t-k3x9q2m7pa.axe.lan/",
    );
    await expect(web).toContainText("service web");
    await expect(web).toContainText("with service");
    await expect(web).toContainText("42 requests · last 2m ago");
    if (width > 640) {
      await expect(web).toContainText("t-k3x9q2m7pa.axe.lan");
      await expect(web).toContainText("5.0 MiB out · 4.0 KiB in");
    }
    const sb = section.locator("#tunnel-a8b7c6d5e4");
    await expect(sb).toContainText(/in [45]h/);
    await expect(sb).toContainText("No requests today");
    // Read-only: links only, no buttons, no CLI hints.
    await expect(section.getByRole("button")).toHaveCount(0);
    await expect(section).not.toContainText("axe tunnel");
    await noOverflow(page);
    await section.scrollIntoViewIfNeeded();
    await section.screenshot({ path: info.outputPath(`bot-tunnels-${theme}-${width}.png`) });
    expect(reads.every((r) => r.startsWith("GET "))).toBe(true);
  });

  test(`Tunnels view ${theme} ${width}`, async ({ page, context }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const reads = await mockTunnelsView(page);
    await page.goto(base);
    await openView(page, "Tunnels");
    await expect(page).toHaveURL(/\/tunnels\?/);
    // Every open tunnel, with its owner; the closed one is not listed.
    // Requests over a range above the list, stacked by the busiest tunnels
    // (moved from Stats > Node, owner #8970); 24h by default.
    const use = page.getByRole("region", { name: "Tunnel use" });
    const reqs = use.getByRole("figure", { name: "Requests", exact: true });
    await expect(reqs).toContainText("All tunnels, averaged per 5 min; stacked by tunnel");
    await expect(reqs).toContainText("each tunnel keeps its latest 1000 requests");
    await expect(reqs).toContainText("Req/s");
    for (const k of ["vite", "p8w2n4c6za", "Other"])
      await expect(reqs.getByRole("list", { name: "Legend" })).toContainText(k);
    expect(await reqs.locator("svg[role=group] rect").count()).toBeGreaterThan(100);
    await expect.poll(() => reads.filter((r) => r.includes("/api/node/tunnels?range=24h")).length).toBeGreaterThan(0);
    await choose(use.getByRole("combobox", { name: "Time range" }), "7d");
    await expect(page).toHaveURL(/range=7d/);
    await expect(reqs).toContainText("averaged per 30 min");
    await use.screenshot({ path: info.outputPath(`tunnels-requests-${theme}-${width}.png`) });
    const list = page.getByRole("region", { name: "Tunnels" });
    await expect(list).toContainText("3 open · 1 public, the rest owner sign-in");
    await expect(list.locator("tbody tr")).toHaveCount(3);
    await expect(list).not.toContainText("old");
    const preview = list.locator("#tunnel-zz11yy22xx");
    await expect(preview).toContainText("task #12");
    // A public tunnel is marked in its row; the private ones are not.
    await expect(preview.getByText("public", { exact: true })).toBeVisible();
    await expect(list.locator("#tunnel-k3x9q2m7pa")).not.toContainText("public");
    await expect(preview).toContainText("3 requests · last 50m ago");
    await expect(list.locator("#tunnel-k3x9q2m7pa")).toContainText("bot ops-bot");
    await expect(list.locator("#tunnel-k3x9q2m7pa")).toContainText("with service");
    if (width > 640) {
      await expect(preview).toContainText("devbox.lan:8080");
      await expect(list.locator("#tunnel-k3x9q2m7pa")).toContainText("5.0 MiB out · 4.0 KiB in");
    }
    // The shared owner filter (task 3127): one owner's tunnels, then all again.
    await choose(page.getByLabel("owner", { exact: true }), "task:12");
    await expect(page).toHaveURL(/owner=task%3A12/);
    await expect(list.locator("tbody tr")).toHaveCount(1);
    await choose(page.getByLabel("owner", { exact: true }), "");
    await expect(list.locator("tbody tr")).toHaveCount(3);
    await noOverflow(page);
    await page.screenshot({ path: info.outputPath(`tunnels-view-${theme}-${width}.png`) });
    // Selecting one opens it in the item pane with its recent access log.
    await preview.getByRole("button", { name: "preview" }).click();
    await expect(page).toHaveURL(/\/tunnels\/zz11yy22xx\?/);
    const pane = page.getByRole("region", { name: "Tunnel detail" });
    await expect(pane.getByRole("heading", { name: "preview" })).toBeVisible();
    await expect(pane).toContainText("task #12");
    await expect(pane).toContainText("devbox.lan:8080");
    await expect(pane).toContainText("public: anyone with the address, no sign-in");
    await expect(pane.getByRole("link", { name: "t-zz11yy22xx.axe.lan" })).toHaveAttribute(
      "href",
      "http://t-zz11yy22xx.axe.lan/",
    );
    const log = pane.getByRole("region", { name: "Recent access" });
    await expect(log.locator("tbody tr")).toHaveCount(4);
    // Newest first.
    await expect(log.locator("tbody tr").first()).toContainText("WS /");
    await expect(log.locator("tbody tr").nth(1)).toContainText("GET /missing");
    await expect(log.locator("tbody tr").nth(1)).toContainText("404");
    await expect(log.locator("tbody tr").nth(2)).toContainText("GET /index.html");
    // Long paths wrap: the Status column stays inside the pane (no
    // sideways scroll), at phone width too.
    const paneBox = (await pane.boundingBox())!;
    for (const cell of await log.locator('td[data-label="Status"]').all()) {
      const box = (await cell.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(paneBox.x + paneBox.width + 1);
    }
    // Read-only: the pane's buttons are its copy-only menu and Close; no CLI hints.
    await expect(pane.getByRole("button")).toHaveText([/^$/, /^Close/]);
    await expect(pane.getByRole("button", { name: "Tunnel actions" })).toBeVisible();
    await expect(pane).not.toContainText("axe tunnel");
    await noOverflow(page);
    await page.screenshot({ path: info.outputPath(`tunnels-pane-${theme}-${width}.png`) });
    // Task 3559: copies with a toast (address, link, ID); the public badge
    // and an access time explain themselves in a Tooltip, keyboard too.
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await pane.getByRole("button", { name: "Tunnel actions" }).click();
    await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText(["Copy address", "Copy link", "Copy ID"]);
    await page.screenshot({ path: info.outputPath(`tunnels-menu-${theme}-${width}.png`) });
    await page.getByRole("menuitem", { name: "Copy address" }).click();
    await expect(page.getByRole("region", { name: "Notifications" }).getByText("Copied")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("http://t-zz11yy22xx.axe.lan/");
    // Keyboard: Shift+Tab from the menu button lands on the badge.
    await pane.getByRole("button", { name: "Tunnel actions" }).focus();
    await page.keyboard.press("Shift+Tab");
    await expect(pane.getByText("public", { exact: true }).locator("xpath=..")).toBeFocused();
    await expect(page.getByRole("tooltip")).toHaveText("Public: anyone with the address reaches the app, no sign-in");
    await page.screenshot({ path: info.outputPath(`tunnels-public-tip-${theme}-${width}.png`) });
    await pane.getByRole("heading", { name: "preview" }).focus();
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    if (width > 640) {
      await log.locator("tbody tr").first().locator("time").hover();
      await expect(page.getByRole("tooltip")).toContainText(/\d{4}/);
      await page.mouse.move(0, 0);
    }
    expect(reads.every((r) => r.startsWith("GET "))).toBe(true);
    // Closing returns to the list.
    await page.keyboard.press("Escape");
    await expect(page).toHaveURL(/\/tunnels\?/);
    await expect(pane).toHaveCount(0);
  });
}

test("Tunnels are hidden with tunnels off and say so when none are open", async ({ page }) => {
  await mockBots(page);
  // Off (the fixture's 404): no section, no error.
  await page.goto("/bots?server=http://axe.test&bot=ops-bot&tab=profile");
  const detail = page.getByRole("region", { name: "Bot detail" });
  await expect(detail.getByRole("region", { name: "Schedules" })).toBeVisible();
  await expect(detail.getByRole("region", { name: "Tunnels" })).toHaveCount(0);
  await expect(detail).not.toContainText("Unable to load tunnels");
  // On with none open for this bot: an empty state.
  await mockTunnels(
    page,
    tunnels().filter((t) => t.owner !== "bot:ops-bot"),
  );
  await page.reload();
  const empty = page.getByRole("region", { name: "Bot detail" }).getByRole("region", { name: "Tunnels" });
  await expect(empty).toContainText("No open tunnels");
  await expect(empty).toContainText("0 open");
});

test("the node page has no Tunnels section: the Tunnels view lists them", async ({ page }) => {
  await mockNode(page);
  await mockTunnels(page, tunnels());
  await page.goto(base);
  await openView(page, "Node");
  await expect(page.getByRole("region", { name: "Runtimes" })).toBeVisible();
  // Open tunnels are a row of Running now (node.spec.ts), never the list.
  await expect(page.getByRole("figure", { name: "Tunnel traffic" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Tunnels" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "ops-bot-web" })).toHaveCount(0);
});

for (const width of [1440, 390])
  test(`the Tunnels view sits next to Services and is hidden with tunnels off ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const nav = page.getByRole("navigation", { name: "Views" });
    const menu = page.getByRole("button", { name: /^Views: / });
    // The nav's view names, through the phone menu on phones.
    const names = async () => {
      if (await menu.isVisible()) {
        await expect(async () => {
          if ((await menu.getAttribute("aria-expanded")) !== "true") await menu.click();
          await expect(menu).toHaveAttribute("aria-expanded", "true", { timeout: 1000 });
        }).toPass();
      }
      const all = await nav.getByRole("button").allInnerTexts();
      if (await menu.isVisible()) await menu.click();
      return all.map((t) => t.split("\n")[0].trim());
    };
    // Off (the fixture's 404): not in the nav, and a Tunnels link (or an
    // item in it) falls back to the default view.
    await mockDesk(page);
    await page.goto(base);
    await expect(page.locator("#task-list, [aria-label='Task workspace']").first()).toBeVisible();
    await expect.poll(names).toContain("Services");
    expect(await names()).not.toContain("Tunnels");
    await page.goto("/tunnels/zz11yy22xx?server=http://axe.test");
    await expect(page).toHaveURL(/\/tasks(\?|$)/);
    await expect(page.locator('#app-views [aria-current="page"]')).toHaveText(/^Tasks/);
    await expect(page.getByRole("region", { name: "Tunnel detail" })).toHaveCount(0);
    // On: right after Services, and its URL opens it.
    await mockTunnelsView(page);
    await page.goto(base);
    await expect.poll(names).toContain("Tunnels");
    const order = await names();
    expect(order.indexOf("Tunnels")).toBe(order.indexOf("Services") + 1);
    await page.goto("/tunnels/k3x9q2m7pa?server=http://axe.test");
    await expect(page.getByRole("region", { name: "Tunnel detail" })).toContainText("ops-bot-web");
    await expect(page.locator('#app-views [aria-current="page"]')).toHaveText(/^Tunnels/);
  });

// Task 3640: the tunnel pane opens and closes with the task pane's motion.
test("a tunnel pane slides like the task pane", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.clock.install();
  await mockTunnelsView(page);
  await page.goto("/tunnels?server=http://axe.test");
  await expectSlide(
    page,
    page.locator("#tunnel-detail"),
    () => page.locator("#tunnel-zz11yy22xx").getByRole("button", { name: "preview" }).click(),
    () => page.getByRole("button", { name: /^Close Esc/ }).click(),
  );
});
