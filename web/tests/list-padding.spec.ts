import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, expect, type Page } from "@playwright/test";
import { mockBots } from "./bots-fixture";
import { mockDesk, serverVersion, taskListAnswer, tasks } from "./fixtures";
import { mockGoals } from "./goals-fixture";

// List pages keep their gutters (owner #8374, task 3000): nothing in the list
// pane starts left of its padding (under the side rail) or ends right of it,
// and the pane never scrolls sideways, closed or with a select open. The old
// Select opened start-aligned past the pane's right edge and scrolled the
// active option into view, which shifted the whole list left.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const views = {
  tasks: (page: Page) => mockDesk(page),
  bots: (page: Page) => mockBots(page),
  goals: (page: Page) => mockGoals(page),
};

// Left and right gaps between the pane's padding box and its widest
// children, and how far the pane (or page) scrolls or overflows sideways.
const gutters = (page: Page) =>
  page.locator("#list-pane").evaluate((pane) => {
    const style = getComputedStyle(pane);
    const box = pane.getBoundingClientRect();
    const left = box.left + pane.clientLeft + parseFloat(style.paddingLeft);
    const right =
      box.left + pane.clientLeft + pane.clientWidth - parseFloat(style.paddingRight);
    const shown = [...pane.children].filter((el) => el.getBoundingClientRect().width);
    return {
      left: 0 + Math.round(Math.min(...shown.map((el) => el.getBoundingClientRect().left)) - left),
      right: 0 + Math.round(right - Math.max(...shown.map((el) => el.getBoundingClientRect().right))),
      scrollLeft: pane.scrollLeft,
      overflow: pane.scrollWidth - pane.clientWidth,
      page: document.documentElement.scrollWidth - innerWidth,
    };
  });

const held = { left: 0, right: 0, scrollLeft: 0, overflow: 0, page: 0 };

for (const [view, mock] of Object.entries(views))
  for (const width of [390, 844, 1190, 1280])
    for (const nav of width > 760 ? ["open", "collapsed"] : ["open"])
      test(`${view} list keeps its gutters at ${width}px, rail ${nav}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        if (nav === "collapsed")
          await page.addInitScript(() =>
            localStorage.setItem("axe-layout", JSON.stringify({ nav: "collapsed" })),
          );
        await mock(page);
        await page.goto(`/${view}?server=http://axe.test`);
        await expect(page.locator("#list-pane table").first()).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.dataset.nav ?? "open")).toBe(nav);
        expect(await gutters(page), "closed").toEqual(held);
        const selects = page.locator("#list-pane").getByRole("combobox");
        for (let i = 0; i < (await selects.count()); i++) {
          if (!(await selects.nth(i).isVisible())) continue;
          await selects.nth(i).click();
          await expect(page.getByRole("listbox")).toBeVisible();
          await page.keyboard.press("End");
          expect(await gutters(page), `select ${i} open`).toEqual(held);
          await page.keyboard.press("Escape");
        }
      });

// Why the owner still saw it (#8374): the tab had run since before the Select
// fix shipped. A server that comes back on another commit serves a newer
// portal, so the page reloads rather than keep its old bundle.
test("the page reloads when the server comes back on another commit", async ({ page }) => {
  const streams = new Set<ServerResponse>();
  let version = serverVersion;
  const api = createServer((req, res) => {
    const path = new URL(req.url || "/", "http://x").pathname;
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (path === "/api/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('retry: 200\n\nevent: change\ndata: {"seq":1}\n\n');
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(path === "/api/tasks" ? taskListAnswer(new URL(req.url || "/", "http://x"), tasks) : path === "/api/version" ? version : []));
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  const server = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  try {
    await page.goto(`/tasks?server=${encodeURIComponent(server)}`);
    await expect(page.getByText("Live · SSE")).toBeVisible({ timeout: 10_000 });
    await page.evaluate(() => ((window as { stale?: boolean }).stale = true));
    // The same build reconnecting keeps the page.
    for (const s of streams) s.destroy();
    await expect(page.getByText("Live · SSE")).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as { stale?: boolean }).stale)).toBe(true);
    // A new build reloads it, on the same URL.
    version = { version: "0.5.4 (0123456789ab)", commit: "0123456789ab".padEnd(40, "0") };
    for (const s of streams) s.destroy();
    // Waits across the reload; an evaluate that meets it would throw.
    await page.waitForFunction(() => !(window as { stale?: boolean }).stale, null, {
      timeout: 10_000,
    });
    await expect(page).toHaveURL(/\/tasks\?server=/);
    await expect(page.getByTestId("server-version")).toHaveText("Axe Core 0.5.4 (0123456789ab)");
  } finally {
    for (const s of streams) s.destroy();
    api.closeAllConnections();
    await new Promise((r) => api.close(r));
  }
});
