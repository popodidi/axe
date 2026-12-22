import { test, expect, type Route } from "@playwright/test";
import { bot as fixtureBot, bots as fixtureBots, mockBots } from "./bots-fixture";
import { scriptedFeed } from "./feed";
import { notice } from "./fixtures";

// Archive and unarchive a bot in the portal (task 3032, owner msg #8432):
// the Settings tab's Archive card asks first, the Bots list hides archived
// bots behind a quiet "Archived (N)" toggle, and so does the label filter.
// Synthetic fixtures; each write is recorded.
test("archive a bot, the Archived toggle, unarchive", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await mockBots(page);
  const archived = new Set(["old-trial"]);
  const writes: string[] = [];
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type" };
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
  const trial = { ...fixtureBots[1], name: "old-trial", labels: ["sandbox"], state: "paused", attention: false, failures: 0 };
  const list = () =>
    [...fixtureBots, trial].map((b) => ({
      ...b,
      telegram: null,
      archived: archived.has(b.name),
      archived_at: archived.has(b.name) ? "2026-12-09T02:00:00Z" : null,
    }));
  await page.route(/^http:\/\/axe\.test\/api\/(bots|owner|runtimes)(\/[^?]*)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const m = req.method();
    if (m === "OPTIONS") return route.fulfill({ status: 204, headers: { ...cors, "Access-Control-Allow-Methods": "POST" } });
    if (path === "/api/runtimes") return reply(route, { runtimes: [], harnesses: [] });
    if (path === "/api/owner/identities") return reply(route, { identities: [] });
    if (path === "/api/bots") return reply(route, list());
    const act = path.match(/^\/api\/bots\/([^/]+)\/(archive|unarchive)$/);
    if (act && m === "POST") {
      writes.push(`${act[2]} ${act[1]}`);
      if (act[2] === "archive") {
        archived.add(act[1]);
        return reply(route, { bot: act[1], state: "active", live_run: 31, wakes: 2, schedules: ["digest"], services: [], telegram: "active" });
      }
      archived.delete(act[1]);
      return reply(route, { bot: act[1], state: "active", wakes: 0, schedules: ["digest"], services: [], telegram: "active" });
    }
    if (path.endsWith("/channels")) return reply(route, { channels: [] });
    if (path === "/api/bots/ops-bot" && m === "GET") {
      // The detail read, with the current archived flag on top of the fixture's.
      return reply(route, { ...fixtureBot, archived: archived.has("ops-bot"), archived_at: archived.has("ops-bot") ? "2026-12-09T02:00:00Z" : null });
    }
    return route.fallback();
  });

  const feed = await scriptedFeed(page);
  await page.goto("/bots?server=http://axe.test");
  const panel = page.getByRole("region", { name: "Bots", exact: true });
  await expect(panel.locator("#bot-ops-bot")).toBeVisible();
  // The archived bot is hidden; the toggle counts it.
  await expect(panel.locator("#bot-old-trial")).toHaveCount(0);
  const toggle = panel.getByRole("button", { name: "Archived (1)" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await page.screenshot({ path: info.outputPath("bots-archived-hidden.png") });
  // The label filter does not offer an archived bot's label.
  await expect(page.locator("body")).not.toContainText("sandbox");
  await toggle.click();
  await expect(panel.locator("#bot-old-trial")).toContainText("old-trial");
  await expect(panel.locator("#bot-old-trial")).toContainText("Archived");
  await page.screenshot({ path: info.outputPath("bots-archived-shown.png") });
  await panel.getByRole("button", { name: "Hide archived" }).click();
  await expect(panel.locator("#bot-old-trial")).toHaveCount(0);

  // Archive ops-bot from its Settings tab: an AlertDialog asks first.
  await panel.locator("#bot-ops-bot").click();
  const pane = page.locator("#bot-detail");
  await pane.getByRole("tab", { name: /settings/i }).click();
  const card = pane.getByRole("region", { name: "Archive" });
  const archive = card.getByRole("button", { name: "Archive…" });
  await archive.click();
  const ask = page.getByRole("alertdialog", { name: "Archive ops-bot?" });
  await expect(ask).toContainText("Nothing is deleted");
  await page.screenshot({ path: info.outputPath("archive-confirm.png") });
  // Esc closes only the dialog: the bot pane under it stays, and focus
  // returns to Archive….
  await page.keyboard.press("Escape");
  await expect(ask).toBeHidden();
  await expect(pane).toBeVisible();
  await expect(archive).toBeFocused();
  // Keep backs out with no write.
  await archive.click();
  await ask.getByRole("button", { name: "Keep" }).click();
  expect(writes).toEqual([]);
  await archive.click();
  await ask.getByRole("button", { name: "Archive ops-bot" }).click();
  await expect(ask).toBeHidden();
  await expect(notice(page, "Archived: live run #31 stopped; 2 queued wakes cancelled; schedules paused: digest; Telegram disabled.")).toBeVisible();
  await expect(card.getByRole("button", { name: "Unarchive" })).toBeVisible();
  await card.screenshot({ path: info.outputPath("archive-done.png") });
  // The server says the bots changed, and the list reads again: ops-bot leaves it, the count is 2.
  feed.change("bot:1", "bots", "node");
  await expect(panel.getByRole("button", { name: "Archived (2)" })).toBeVisible({ timeout: 15000 });
  await expect(panel.locator("#bot-ops-bot")).toHaveCount(0);

  // Unarchive needs no confirm.
  await card.getByRole("button", { name: "Unarchive" }).click();
  await expect(notice(page, "Unarchived: active again; schedules resumed: digest; Telegram back on.")).toBeVisible();
  await expect(card.getByRole("button", { name: "Archive…" })).toBeVisible();
  feed.change("bot:1", "bots", "node");
  await expect(panel.locator("#bot-ops-bot")).toBeVisible({ timeout: 15000 });
  expect(writes).toEqual(["archive ops-bot", "unarchive ops-bot"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
