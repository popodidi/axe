import { test, expect, type Page } from "@playwright/test";
import { mockBots } from "./bots-fixture";
import { mockNode } from "./node-fixture";

// The read-only Tunnels section on the bot page (Profile tab) and the node
// page: open tunnels with link, target, when they close and the last day's
// use; hidden when the server has tunnels off (fixtures.ts answers 404).
const base = "/?server=http://axe.test";
const iso = (offset: number) => new Date(Date.now() + offset * 1000).toISOString().replace(/\.\d+Z$/, "Z");

function tunnels(): Record<string, unknown>[] {
  const t = (p: Record<string, unknown>) => ({
    name: null,
    node: "vm-1",
    host_header: "target",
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
      service: "ops-bot/web",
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
      target: "http://devbox.lan:8080",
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
    await page.goto(base + "&view=bots&bot=ops-bot&tab=profile");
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

  test(`node Tunnels ${theme} ${width}`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    await mockNode(page);
    await mockTunnels(page, tunnels());
    await page.goto(base);
    await page.getByRole("button", { name: "Node", exact: true }).click();
    // Every open tunnel, with its owner.
    const all = page.getByRole("region", { name: "Tunnels" });
    await expect(all).toContainText("3 open");
    await expect(all.locator("tbody tr")).toHaveCount(3);
    await expect(all.locator("#tunnel-zz11yy22xx")).toContainText("task #12");
    await expect(all.locator("#tunnel-zz11yy22xx")).toContainText("3 requests · last 50m ago");
    await expect(all.locator("#tunnel-k3x9q2m7pa")).toContainText("bot ops-bot");
    await expect(all.getByRole("button")).toHaveCount(0);
    await noOverflow(page);
    await all.scrollIntoViewIfNeeded();
    await all.screenshot({ path: info.outputPath(`node-tunnels-${theme}-${width}.png`) });
  });
}

test("Tunnels are hidden with tunnels off and say so when none are open", async ({ page }) => {
  await mockBots(page);
  // Off (the fixture's 404): no section, no error.
  await page.goto(base + "&view=bots&bot=ops-bot&tab=profile");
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

test("the node page has no Tunnels section with tunnels off", async ({ page }) => {
  await mockNode(page);
  await page.goto(base);
  await page.getByRole("button", { name: "Node", exact: true }).click();
  await expect(page.getByRole("region", { name: "Runtimes" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Tunnels" })).toHaveCount(0);
});
