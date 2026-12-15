import { test, expect, type Page } from "@playwright/test";
import { ago, mockBots, wakes } from "./bots-fixture";
import { choose } from "./fixtures";
import type { Wake } from "../lib/bots";
// The bot page's Runs and Wakes tabs filter by context (All + each one, in
// the URL), every row shows its context, and every wake row has a summary
// that wraps, clamped to three lines with Show more (task 3510).
const base = "/?server=http://axe.test";
const long = Array.from({ length: 12 }, (_, i) => `Line ${i + 1} of a long subscribed task-events wake.`).join("\n");
// The redacted shapes the live server sends for each kind of wake.
const more: Wake[] = [
  ...wakes,
  { ...wakes[0], id: 6, body: long, actor: "axe", created_at: ago(0, 1), due_at: ago(0, 1) },
  { ...wakes[0], id: 7, body: "", actor: "owner", client: "axe_control_plane", created_at: ago(0, 2), due_at: ago(0, 2) },
  { ...wakes[0], id: 8, body: "", actor: "owner", created_at: ago(0, 3), due_at: ago(0, 3) },
  {
    ...wakes[1],
    id: 9,
    actor: "bot:watch-bot",
    context: "axe_chat:1",
    message: { id: 3, kind: "text", text: "", at: ago(0, 4), chat: 1, sender: "bot:watch-bot", reply_to: 2 },
    created_at: ago(0, 4),
    due_at: ago(0, 4),
  },
  {
    ...wakes[1],
    id: 10,
    message: { id: 20, kind: "voice", text: "", at: ago(0, 5) },
    created_at: ago(0, 5),
    due_at: ago(0, 5),
  },
];
async function mock(page: Page) {
  const reads = await mockBots(page);
  // Newest route wins: the richer wake list, filtered like the server.
  await page.route(/^http:\/\/axe\.test\/api\/bots\/ops-bot\/wakes/, (route) => {
    const ctx = new URL(route.request().url()).searchParams.get("context");
    reads.push("GET /api/bots/ops-bot/wakes" + (ctx ? `?context=${ctx}` : ""));
    return route.fulfill({
      json: more.filter((w) => !ctx || w.context === ctx),
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  });
  return reads;
}
const rows = (page: Page) => page.getByRole("region", { name: "Wakes" }).locator("li[id^=wake-]");

for (const width of [1440, 390]) {
  test(`wakes filter by context with a summary per row (${width})`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    const reads = await mock(page);
    await page.goto(base + "&view=bots&bot=ops-bot&tab=wakes");
    const detail = page.getByRole("region", { name: "Bot detail" });
    await expect(rows(page)).toHaveCount(more.length);
    // No empty rows: every one has a kind, a context chip and a summary.
    for (const w of more) {
      const row = page.locator(`#wake-${w.id}`);
      await expect(row.locator("p")).not.toHaveText("");
    }
    await expect(page.locator("#wake-7")).toContainText("Wake from the portal");
    await expect(page.locator("#wake-8")).toContainText("Note from the owner (its text stays in Telegram)");
    await expect(page.locator("#wake-9")).toContainText("Chat");
    await expect(page.locator("#wake-9")).toContainText("Bot chat with watch-bot");
    await expect(page.locator("#wake-9")).toContainText("Text message from watch-bot · chat 1 · reply to #2");
    await expect(page.locator("#wake-10")).toContainText("Voice message from the owner · message #20");
    // A long note is clamped to three lines with Show more, and wraps.
    const text = page.locator("#wake-6 p");
    const line = await text.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
    expect((await text.boundingBox())!.height).toBeLessThanOrEqual(line * 3 + 1);
    await page.locator("#wake-6").getByRole("button", { name: "Show more" }).click();
    expect((await text.boundingBox())!.height).toBeGreaterThan(line * 6);
    await expect(page.locator("#wake-6").getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
    // Short summaries have no Show more.
    await expect(page.locator("#wake-5").getByRole("button")).toHaveCount(0);
    // Nothing scrolls sideways, on a phone too.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const w of more) {
      const box = (await page.locator(`#wake-${w.id}`).boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
    }
    await page.screenshot({ path: info.outputPath(`wakes-all-${width}.png`), fullPage: true });
    // The filter partitions: each wake is in exactly one context.
    const filter = detail.getByLabel("Context");
    const counts: Record<string, number> = {};
    for (const [key, label] of [
      ["telegram:111", "Owner Telegram chat"],
      ["background", "Background"],
      ["axe_chat:1", "Bot chat with watch-bot"],
    ]) {
      await choose(filter, key);
      await expect(page).toHaveURL(new RegExp(`context=${encodeURIComponent(key)}`));
      await expect(filter).toContainText(label);
      const n = more.filter((w) => w.context === key).length;
      await expect(rows(page)).toHaveCount(n);
      counts[key] = n;
      for (const w of more.filter((x) => x.context === key))
        await expect(page.locator(`#wake-${w.id}`)).toContainText(label);
      if (key === "telegram:111")
        await page.screenshot({ path: info.outputPath(`wakes-telegram-${width}.png`), fullPage: true });
    }
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(more.length);
    // The server filters (`?context=`), so the read limit cuts no context short.
    expect(reads).toContain("GET /api/bots/ops-bot/wakes?context=background");
    // The URL keeps it: a reload shows the same filter.
    await page.reload();
    await expect(rows(page)).toHaveCount(counts["axe_chat:1"]);
    await choose(detail.getByLabel("Context"), "");
    await expect(page).not.toHaveURL(/context=/);
    await expect(rows(page)).toHaveCount(more.length);
    // Read-only: GETs only.
    expect(reads.every((r) => r.startsWith("GET "))).toBe(true);
  });

  test(`runs filter by context with a chip per run (${width})`, async ({ page }, info) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    const reads = await mock(page);
    await page.goto(base + "&view=bots&bot=ops-bot&tab=runs");
    const detail = page.getByRole("region", { name: "Bot detail" });
    const runs = detail.getByRole("article", { name: /^Run #/ });
    await expect(runs).toHaveCount(5);
    await expect(detail.getByRole("article", { name: "Run #31" })).toContainText("Owner Telegram chat");
    await expect(detail.getByRole("article", { name: "Run #28" })).toContainText("Background");
    await choose(detail.getByLabel("Context"), "background");
    await expect(page).toHaveURL(/tab=runs.*context=background|context=background.*tab=runs/);
    await expect(runs).toHaveCount(2);
    await expect(detail.getByRole("article", { name: "Run #31" })).toHaveCount(0);
    expect(reads).toContain("GET /api/bot-runs?bot=ops-bot&limit=1000&context=background");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`runs-background-${width}.png`), fullPage: true });
    // A context with no runs says so.
    await choose(detail.getByLabel("Context"), "axe_chat:1");
    await expect(detail).toContainText("No runs in Bot chat with watch-bot");
    // Stats keep every context.
    await detail.getByRole("tab", { name: "stats" }).click();
    await expect(detail.getByRole("region", { name: "Key figures" })).toContainText("4 resumed · 1 fresh · 1 live");
    expect(reads.every((r) => r.startsWith("GET "))).toBe(true);
  });
}
