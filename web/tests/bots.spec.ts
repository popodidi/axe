import { test, expect } from "@playwright/test";
import { botRuns, mockBots } from "./bots-fixture";
import { choose } from "./fixtures";
import { openView } from "./nav";
const base = "/?server=http://axe.test";
for (const theme of ["dark", "light"]) for (const width of [1440, 390]) {
  test(`bots list ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const reads = await mockBots(page);
    await page.goto(base);
    await openView(page, "Bots");
    await expect(page).toHaveURL(/\/bots(\/|\?|$)/);
    const list = page.getByRole("region", { name: "Bots", exact: true });
    // Bot slots are counted apart from task slots, which are full.
    await expect(list).toContainText("Bot slots 1/2 · Task slots 5/5");
    await expect(list.getByRole("alert")).toHaveCount(0);
    const ops = list.locator("#bot-ops-bot");
    await expect(ops).toContainText("atlas · claude");
    await expect(ops).toContainText("Active");
    await expect(ops).toContainText("Run #31");
    await expect(ops).toContainText("gh pr checks 12");
    const watch = list.locator("#bot-watch-bot");
    await expect(watch).toContainText("Needs attention");
    await expect(watch).toContainText("Idle");
    await expect(watch.locator("td").last()).toHaveText("3");
    if (width > 760) {
      await expect(ops).toContainText("2 queued");
      await expect(ops).toContainText(/in .*\d/);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`bots-list-${theme}-${width}.png`), fullPage: true });
    // Search and the label filter apply to bots.
    await page.getByLabel("Search bots").fill("watch");
    await expect(ops).toHaveCount(0);
    await expect(watch).toBeVisible();
    await page.getByLabel("Search bots").fill("");
    await choose(page.getByLabel("label", { exact: true }), "orbit");
    await expect(ops).toHaveCount(0);
    // Read-only: GETs only, and never the inbox.
    expect(reads.every((r) => r.startsWith("GET ") && !r.includes("/inbox"))).toBe(true);
  });
}
test("bot detail tabs, stats and the bot run log overlay", async ({ page }, info) => {
  // Final-state screenshots: disclosures and tabs do not animate.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const reads = await mockBots(page);
  await page.goto("/bots?server=http://axe.test");
  await page.getByRole("button", { name: "ops-bot", exact: true }).click();
  await expect(page).toHaveURL(/\/bots\/ops-bot\?/);
  const detail = page.getByRole("region", { name: "Bot detail" });
  await expect(detail.getByRole("heading", { name: "ops-bot" })).toBeVisible();
  await expect(detail).toContainText("claude · 4 resumes");
  // Board, the first tab: every section in order, links, done.
  await expect(detail.getByRole("tab", { name: "board" })).toHaveAttribute("aria-selected", "true");
  const decide = detail.getByRole("region", { name: "Decide" });
  await expect(decide).toContainText("2 to decide");
  await expect(decide.locator("#board-item-12")).toContainText("1. Deploy waits on your CI host");
  await expect(decide.getByRole("link", { name: "task #12" })).toHaveAttribute("href", "http://axe.test/?task=12");
  await expect(detail.getByRole("region", { name: "Review" }).getByRole("link", { name: "doc" })).toBeVisible();
  // Goal budgets use the Goals page's meters, not the pin's text cells.
  const goals = detail.getByRole("region", { name: "Goals" });
  await expect(goals.locator("#board-goal-1")).toContainText("on track · next: Cache prompts #9");
  await expect(goals.getByRole("meter", { name: "bot-cost cost this week" })).toHaveAttribute("aria-valuenow", "68");
  await expect(goals.getByRole("meter", { name: "bot-cost attention this week" })).toHaveAttribute("aria-valuenow", "33");
  await expect(goals.getByRole("meter", { name: "infra-spend cost this week" })).toHaveAttribute("aria-valuenow", "100");
  await expect(goals.locator("#board-goal-2 rect")).toHaveAttribute("data-over", "true");
  await expect(goals.locator("#board-goal-2")).toContainText("Attention 4 · no limit");
  await expect(goals.locator("#board-goal-2")).toContainText("at risk · 1 needs you");
  await expect(goals).not.toContainText(/[▓░]/);
  await expect(detail.getByRole("region", { name: "Items" })).toContainText("overdue");
  await expect(detail.getByRole("region", { name: "Done today" })).toContainText("Old thing");
  await expect(detail).toContainText("Pinned in telegram 111: pin on");
  await page.screenshot({ path: info.outputPath("bot-board.png"), fullPage: true });
  // Profile: identity, conduct and notes with their edit history.
  await detail.getByRole("tab", { name: "profile" }).click();
  await expect(page).toHaveURL(/tab=profile/);
  await expect(detail.getByRole("tab", { name: "profile" })).toHaveAttribute("aria-selected", "true");
  // Schedules list with their next fire time.
  const schedules = page.getByRole("region", { name: "Schedules" });
  await expect(schedules.locator("#schedule-weekly-digest")).toContainText("Send the weekly digest");
  await expect(schedules.locator("#schedule-cleanup")).toContainText("Paused");
  await expect(detail).toContainText("Keeps the owner's queue moving.");
  const conduct = detail.getByRole("region", { name: "conduct" });
  await conduct.getByText("History (1 edit)").click();
  await expect(conduct.locator("[data-diff]")).toContainText("+- Be brief.");
  await expect(conduct.locator("[data-diff]")).toBeVisible();
  await expect(detail.getByRole("region", { name: "notes" })).toContainText("History (0 edits)");
  await page.screenshot({ path: info.outputPath("bot-profile.png"), fullPage: true });
  // Wakes: kind, due, delivery run and channel.
  await detail.getByRole("tab", { name: "wakes" }).click();
  await expect(page).toHaveURL(/tab=wakes/);
  const wakes = detail.getByRole("region", { name: "Wakes" });
  await expect(wakes.locator("#wake-4")).toContainText("Button");
  await expect(wakes.locator("#wake-4")).toContainText("Pressed button t12_a on message #15");
  await expect(wakes.locator("#wake-4")).toContainText("Run #30 · hook");
  await expect(wakes.locator("#wake-4")).toContainText("Owner Telegram chat");
  await expect(wakes.locator("#wake-5")).toContainText("check PR #12 CI");
  await expect(wakes.locator("#wake-5")).toContainText("Queued");
  await expect(wakes.locator("#wake-5")).toContainText("Background");
  await expect(wakes.locator("#wake-3")).toContainText("Photo from the owner · message #12");
  await page.screenshot({ path: info.outputPath("bot-wakes.png"), fullPage: true });
  // Events, including the security drop.
  await detail.getByRole("tab", { name: "events" }).click();
  const drop = detail.locator('[data-kind="security_drop"]');
  await expect(drop).toContainText("Security");
  await expect(drop).toContainText("telegram");
  await page.screenshot({ path: info.outputPath("bot-events.png"), fullPage: true });
  // Stats over the default seven days.
  await detail.getByRole("tab", { name: "stats" }).click();
  const kpis = detail.getByRole("region", { name: "Key figures" });
  await expect(kpis.getByText("Runs", { exact: true }).locator("..")).toContainText("5");
  await expect(kpis).toContainText("4 resumed · 1 fresh · 1 live");
  await expect(kpis).toContainText("5m 30s ± 2m 57s");
  await expect(kpis).toContainText("3m 30s ± 2m 30s");
  await expect(kpis).toContainText("2 replies · 0 unanswered");
  await expect(kpis).toContainText("75%");
  await expect(kpis).toContainText("3 bot:ops-bot · 1 human");
  await expect(kpis).toContainText("1 stops");
  const table = detail.getByRole("region", { name: "Delivery and outcomes" });
  for (const [label, n] of [
    ["Mid-run deliveries (hook)", "1"],
    ["Follow-up runs", "1"],
    ["Failed runs", "1"],
    ["Owner stops", "1"],
    ["Security drops", "1"],
  ])
    await expect(table.locator("tr", { hasText: label }).locator("td").last()).toHaveText(n);
  await expect(detail.getByRole("figure", { name: "Runs per day" })).toBeVisible();
  await expect(detail.getByRole("figure", { name: "Runtime over time" })).toBeVisible();
  await expect(detail.getByRole("figure", { name: "Reply latency over time" })).toBeVisible();
  await expect(detail.getByRole("figure", { name: "Task actions per day" })).toContainText("bot:ops-bot");
  await page.screenshot({ path: info.outputPath("bot-stats.png"), fullPage: true });
  await choose(page.getByLabel("Period"), "30");
  await expect(page).toHaveURL(/days=30/);
  await expect(kpis).toContainText("4 resumed · 1 fresh · 1 live");
  // Runs reuse RunList; a finished run opens the bot run log overlay.
  await detail.getByRole("tab", { name: "runs" }).click();
  await expect(detail.getByRole("article", { name: "Run #31" })).toContainText("Running");
  await detail.getByRole("article", { name: "Run #30" }).getByRole("button", { name: "View log" }).click();
  await expect(page).toHaveURL(/botrun=30/);
  const log = page.getByRole("dialog", { name: "Run log" });
  await expect(log.getByRole("heading", { level: 2 })).toHaveText("Run #30 · Bot ops-bot · claude");
  await expect(log).toContainText("Bot run 30 transcript");
  await page.screenshot({ path: info.outputPath("bot-run-log.png") });
  expect(reads).toContain("GET /api/bot-runs/30/log");
  await log.getByRole("button", { name: "Back to dashboard" }).click();
  await expect(page).not.toHaveURL(/botrun=/);
  await expect(log).toBeHidden();
  // Escape returns to the list, focusing the bot row.
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/bots\?/);
  await expect(page.locator("#bot-ops-bot button")).toBeFocused();
  expect(reads.every((r) => r.startsWith("GET "))).toBe(true);
});
test("a bare bot link opens the Bots view and g b navigates there", async ({ page }) => {
  await mockBots(page);
  await page.goto("/bots/watch-bot?server=http://axe.test");
  await expect(page).toHaveURL(/\/bots\/watch-bot\?/);
  const detail = page.getByRole("region", { name: "Bot detail" });
  await expect(detail).toContainText("Needs attention");
  await expect(detail).toContainText("Fresh on next run");
  await openView(page, "Tasks");
  await expect(page).toHaveURL(/\/tasks\?/);
  await page.keyboard.press("g");
  await page.keyboard.press("b");
  await expect(page).toHaveURL(/\/bots(\/|\?|$)/);
  await expect(page.getByRole("region", { name: "Bots", exact: true })).toBeVisible();
});

test("bot list columns stay put while a live run updates and fit narrow widths", async ({ page }) => {
  await mockBots(page);
  const columns = () =>
    page
      .getByRole("region", { name: "Bots", exact: true })
      .locator("thead th")
      .evaluateAll((ths) => ths.map((th) => Math.round(th.getBoundingClientRect().left)));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/bots?server=http://axe.test");
  await expect(page.locator("#bot-ops-bot")).toContainText("gh pr checks 12");
  const before = await columns();
  // A much longer activity line: same columns, one line with a tooltip.
  const long = `Bash: gcloud logging read ${"resource.labels.service_name=x AND ".repeat(8)}`;
  await page.route("http://axe.test/api/bot-runs?live=1*", (route) =>
    route.fulfill({
      json: [{ ...botRuns.find((r) => !r.ended_at)!, current_activity: long }],
      headers: { "Access-Control-Allow-Origin": "*" },
    }),
  );
  await page.reload();
  const activity = page.locator("#bot-ops-bot").getByTitle(long);
  await expect(activity).toBeVisible();
  expect(await columns()).toEqual(before);
  for (const width of [1024, 768]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(activity).toBeVisible();
    // No cell spills into its neighbour ("Needs attention" included), and
    // the page never scrolls sideways.
    const spill = await page
      .locator("#bot-ops-bot td, #bot-watch-bot td")
      .evaluateAll((tds) => tds.filter((td) => td.scrollWidth > td.clientWidth + 1).length);
    expect(spill).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});
// Task 2044: on a phone the bot pane stayed on its skeleton. The server
// reports a change a second or more while runs are live, and each change
// aborted the pane's reads and started them again, so on a slow link they
// never finished. Changes now queue one more read after the read in flight.
test("bot pane loads while changes stream faster than its reads", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await mockBots(page);
  let changes = 0;
  // Each connection delivers a burst of changes, then the browser reconnects
  // 100 ms later: several changes a second, as live runs make them.
  await page.route("http://axe.test/api/stream", (route) => {
    const body =
      "retry: 100\n\n" +
      Array.from({ length: 3 }, () => `event: change\ndata: {"seq":${++changes}}\n\n`).join("");
    return route.fulfill({
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": "*" },
      body,
    });
  });
  // Every bot pane read takes longer than the gap between changes.
  await page.route(/^http:\/\/axe\.test\/api\/bots\/ops-bot/, async (route) => {
    await new Promise((r) => setTimeout(r, 700));
    return route.fallback();
  });
  await page.goto("/bots?server=http://axe.test&bot=ops-bot&tab=board");
  const detail = page.getByRole("region", { name: "Bot detail" });
  // The browser tab names the open bot.
  await expect(page).toHaveTitle("Axe OS · ops-bot");
  await expect(detail.getByRole("region", { name: "Decide" })).toContainText("2 to decide", {
    timeout: 8000,
  });
  expect(changes).toBeGreaterThan(6);
});
// Task 2094: the portal is read-only (no board presses; the owner acts in
// Telegram) and carries no CLI hints. Every board section shares one column
// grid, so text, link and age sit at the same x in Decide, Review, Goals and
// the item sections; list headers align with their cells.
for (const width of [1440, 390])
  test(`the board is read-only and aligned at ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const reads = await mockBots(page);
    await page.goto("/bots?server=http://axe.test&bot=ops-bot&tab=board");
    const detail = page.getByRole("region", { name: "Bot detail" });
    const decide = detail.getByRole("region", { name: "Decide" });
    await expect(decide.getByRole("link", { name: "task #12" })).toBeVisible();
    await expect(decide.locator("#board-item-40")).toContainText("Telegram");
    await expect(detail.getByRole("region", { name: "Items" }).locator("#board-item-5 td").last()).toHaveText("overdue");
    await expect(detail.getByRole("region", { name: "Goals" }).getByRole("meter")).toHaveCount(3);
    await expect(detail).not.toContainText(/[▓░]/);
    // No write action and no command hint anywhere in the pane.
    for (const name of ["Decide", "Review", "Goals", "Items", "Done today"])
      await expect(detail.getByRole("region", { name }).getByRole("button")).toHaveCount(0);
    await expect(detail.getByRole("button", { name: /^(Done|Park|Reopen|Copy)\b/ })).toHaveCount(0);
    await expect(detail).not.toContainText("axe bot");
    expect(reads.every((r) => r.startsWith("GET "))).toBe(true);
    // One x per column across every section.
    const xs = await detail.locator("section[aria-label] tbody tr").evaluateAll((rows) =>
      rows.map((r) => Array.from(r.children, (td) => Math.round(td.getBoundingClientRect().left))),
    );
    expect(xs.length).toBe(7);
    for (const row of xs) expect(row).toEqual(xs[0]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`bot-board-${width}.png`), fullPage: true });
    if (width < 760) return;
    // The bot list: each header starts where its cells' content starts
    // (numbers end where theirs end).
    const cols = await page
      .getByRole("region", { name: "Bots", exact: true })
      .locator("table")
      .evaluate((t) => {
        const text = (el: Element) => {
          const r = document.createRange();
          r.selectNodeContents(el);
          return r.getBoundingClientRect();
        };
        const row = t.querySelector("tbody tr")!;
        return Array.from(t.querySelectorAll("thead th"))
          .filter((th) => th.getBoundingClientRect().width > 0)
          .map((th) => {
            const i = Array.from(th.parentElement!.children).indexOf(th);
            const cell = row.children[i];
            const content = cell.firstElementChild ?? cell;
            const numeric = getComputedStyle(th).textAlign === "right";
            const h = text(th);
            const c = cell.firstElementChild ? content.getBoundingClientRect() : text(cell);
            return { name: th.textContent, delta: Math.round(numeric ? h.right - c.right : h.left - c.left) };
          });
      });
    expect(cols.length).toBeGreaterThanOrEqual(4);
    for (const c of cols) expect(c, c.name!).toEqual({ name: c.name, delta: 0 });
  });
