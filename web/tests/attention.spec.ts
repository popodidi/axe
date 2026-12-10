import { test, expect, type Page } from "@playwright/test";
import { choose, mockDesk } from "./fixtures";
import { openView } from "./nav";

const tally = (
  interactions: number,
  kinds: Record<string, number>,
  asks: number,
  ratings: Record<string, number>,
) => ({ interactions, kinds, asks, ratings });
const stats = {
  since: 1793404800,
  until: 1794009600,
  total: tally(
    40,
    { message: 30, voice: 4, press: 5, approval: 1 },
    10,
    { needed: 3, avoidable: 1, unrated: 6 },
  ),
  bots: {
    "axe-os": tally(25, { message: 20, press: 5 }, 6, { needed: 2, unrated: 4 }),
    "tn-cos": tally(15, { message: 10, voice: 4, approval: 1 }, 3, { needed: 1, avoidable: 1, unrated: 1 }),
    "no bot": tally(0, {}, 1, { unrated: 1 }),
  },
  needed_share: 0.75,
  series: {
    step_days: 1,
    buckets: Array.from({ length: 7 }, (_, i) => {
      const start = 1793404800 + i * 86400;
      return {
        start,
        end: start + 86400,
        ...(i === 3
          ? tally(0, {}, 0, {})
          : tally(i < 4 ? 6 : 8, { message: 5, press: 1 }, 1, { unrated: 1 })),
        bots: i === 3 ? {} : { "axe-os": 4, "tn-cos": 2 },
      };
    }),
  },
  goals: [{ name: "rake-funbet", labels: ["rake"], spent: 6, week: 10 }],
  bot_options: ["axe-os", "no bot", "tn-cos"],
  heatmap: {
    days: Array.from({ length: 14 }, (_, i) =>
      new Date(Date.UTC(2026, 10, 25 + i)).toISOString().slice(0, 10),
    ),
    // Owner: 22 at 2026-12-08 14:00, 1 at 2026-12-07 03:00.
    owner: grid({ 13: { 14: 22 }, 12: { 3: 1 } }),
    // Runs: 23 at 2026-12-08 00:00, 2 at 2026-11-25 23:00.
    runs: grid({ 13: { 0: 23 }, 0: { 23: 2 } }),
  },
};

/** 14 days of 24 hours, zero but for `set[day][hour]`. */
function grid(set: Record<number, Record<number, number>>) {
  return Array.from({ length: 14 }, (_, d) =>
    Array.from({ length: 24 }, (_, h) => set[d]?.[h] ?? 0),
  );
}

async function mockAttention(page: Page, body: object = stats) {
  const requests: string[] = [];
  await mockDesk(page);
  await page.route("http://axe.test/api/stats/attention*", async (route) => {
    requests.push(route.request().url());
    await route.fulfill({ json: body });
  });
  return requests;
}

test("shows owner attention from one request, with no actions or commands", async ({ page }) => {
  const requests = await mockAttention(page);
  await page.goto("/?server=http://axe.test&view=attention");
  await expect(page).toHaveURL(/\/stats\/attention\?/);
  await expect(page.getByRole("heading", { name: "Attention", exact: true })).toBeVisible();
  const figures = page.getByRole("region", { name: "Key figures" });
  await expect(figures).toContainText("40");
  await expect(figures).toContainText("Asks raised");
  await expect(figures).toContainText("75%");
  await expect(figures).toContainText("4 of 10 asks rated");
  await expect(figures).toContainText("4.0");
  const over = page.getByRole("region", { name: "Over time" });
  for (const name of ["Your interactions by bot", "Your interactions by kind", "Asks by rating"])
    await expect(over.getByRole("figure", { name, exact: true })).toBeVisible();
  // Kinds that never happened stay out of the legend.
  const kinds = over.getByRole("figure", { name: "Your interactions by kind", exact: true });
  await expect(kinds.getByLabel("Legend")).toContainText("Approvals");
  await expect(kinds.getByLabel("Legend")).not.toContainText("Reactions");
  const byBot = page.getByRole("region", { name: "By bot" });
  await expect(byBot.locator("tbody tr").first()).toContainText("axe-os");
  await expect(byBot).toContainText("63%");
  await expect(page.getByRole("region", { name: "Goal attention budgets" })).toContainText(
    "rake-funbet",
  );
  expect(requests).toHaveLength(1);
  const q = new URL(requests[0]).searchParams;
  expect(q.get("step_days")).toBe("1");
  expect(q.get("tz")).toBeTruthy();
  expect(q.get("heatmap_days")).toBe("14");
  // Read-only: no action buttons and no CLI hints in the view.
  const view = page.locator("#list-pane");
  await expect(view.getByText(/\baxe (task|ask|bot|goal)\b/)).toHaveCount(0);
  const buttons = await view.getByRole("button").allTextContents();
  for (const b of buttons) expect(b).not.toMatch(/approve|rate|merge|deploy|resume/i);
});

test("the nav and g a open Attention; bot filter and period are one request each", async ({
  page,
}) => {
  const requests = await mockAttention(page);
  await page.goto("/?server=http://axe.test&view=tasks");
  await openView(page, "Attention");
  await expect(page.getByRole("heading", { name: "Attention", exact: true })).toBeVisible();
  await expect.poll(() => requests.length).toBe(1);
  await expect(page.getByText("Asks raised")).toBeVisible();
  await choose(page.getByLabel("Filter by bot"), "tn-cos");
  await expect.poll(() => requests.length).toBe(2);
  expect(new URL(page.url()).searchParams.get("abot")).toBe("tn-cos");
  expect(new URL(requests[1]).searchParams.get("bot")).toBe("tn-cos");
  await choose(page.getByLabel("Date range"), "90");
  await expect.poll(() => requests.length).toBe(3);
  expect(new URL(requests[2]).searchParams.get("step_days")).toBe("7");
  await openView(page, "Tasks");
  await page.locator("body").press("g");
  await page.locator("body").press("a");
  await expect(page.getByRole("heading", { name: "Attention", exact: true })).toBeVisible();
});

test("says so when the period has no attention", async ({ page }) => {
  const empty = {
    ...stats,
    total: tally(0, {}, 0, {}),
    bots: {},
    needed_share: null,
    goals: [],
    bot_options: [],
  };
  await mockAttention(page, empty);
  await page.goto("/?server=http://axe.test&view=attention");
  await expect(page.getByText("No interactions or asks in this period.")).toBeVisible();
  // The heatmaps cover the last 14 days, whatever the period.
  await expect(
    page.getByRole("figure", { name: "Runs by start hour", exact: true }),
  ).toBeVisible();
});

test("heatmaps show day by hour with a min-max scale and a tooltip per cell", async ({ page }) => {
  await mockAttention(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?server=http://axe.test&view=attention");
  const section = page.getByRole("region", { name: "By hour of day" });
  const owner = section.getByRole("figure", { name: "Owner activity by hour of day", exact: true });
  const runs = section.getByRole("figure", { name: "Runs by start hour", exact: true });
  await expect(owner).toBeVisible();
  // Hours in the viewer's zone (the browser tests run in UTC), last 14 days.
  await expect(owner).toContainText("Last 14 days, hours in UTC");
  // Day on x (every other day labelled, ending today), hour 0-23 on y.
  await expect(owner).toContainText("12-08");
  await expect(owner).toContainText("11-26");
  expect(await owner.locator("rect[data-cell]").count()).toBe(14 * 24);
  // The scale names the lowest and highest non-zero count.
  await expect(owner.getByLabel("Color scale")).toHaveText(/^1.*22.*interactions per hour$/);
  await expect(runs.getByLabel("Color scale")).toHaveText(/^2.*23.*runs per hour$/);
  // Cell colour: empty cells are blank, the busiest is full strength.
  await expect(owner.locator('rect[data-cell="2026-12-08 14"]')).toHaveAttribute("fill-opacity", "1");
  await expect(owner.locator('rect[data-cell="2026-12-07 3"]')).toHaveAttribute("fill-opacity", "0.2");
  await expect(owner.locator('rect[data-cell="2026-12-07 4"]')).not.toHaveAttribute("fill-opacity");
  // Hovering a cell names its day, hour and count; hour 23 is the top row.
  const cells = owner.getByRole("img");
  const box = (await cells.boundingBox())!;
  await page.mouse.move(box.x + (13.5 / 14) * box.width, box.y + ((23 - 14 + 0.5) / 24) * box.height);
  await expect(owner).toContainText("Tue, Dec 8, 14:00–15:00");
  await expect(owner).toContainText("22 interactions");
  // Arrow keys move the inspected cell.
  await cells.focus();
  await page.keyboard.press("ArrowDown");
  await expect(owner).toContainText("Tue, Dec 8, 13:00–14:00");
  await expect(owner).toContainText("0 interactions");
  // Exact counts are in text for assistive technology.
  await expect(runs.locator("ul li")).toHaveText([
    "Wed, Nov 25, 23:00–00:00: 2 runs",
    "Tue, Dec 8, 00:00–01:00: 23 runs",
  ]);
  // Side by side on a desktop.
  const a = (await owner.boundingBox())!;
  const b = (await runs.boundingBox())!;
  expect(Math.abs(a.y - b.y)).toBeLessThan(2);
  expect(b.x).toBeGreaterThan(a.x + a.width - 1);
  // Read-only: no buttons in the section.
  await expect(section.getByRole("button")).toHaveCount(0);
  // Second section: after the charts over time, above Who.
  const sections = page.locator("section[aria-label]");
  const labels = await sections.evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")));
  expect(labels.filter((l) => ["Over time", "By hour of day", "Who"].includes(l!))).toEqual([
    "Over time",
    "By hour of day",
    "Who",
  ]);
});

test("heatmaps stack on a phone", async ({ page }) => {
  await mockAttention(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?server=http://axe.test&view=attention");
  const section = page.getByRole("region", { name: "By hour of day" });
  const owner = section.getByRole("figure", { name: "Owner activity by hour of day", exact: true });
  const runs = section.getByRole("figure", { name: "Runs by start hour", exact: true });
  await runs.scrollIntoViewIfNeeded();
  const a = (await owner.boundingBox())!;
  const b = (await runs.boundingBox())!;
  expect(b.y).toBeGreaterThanOrEqual(a.y + a.height);
  expect(Math.abs(a.x - b.x)).toBeLessThan(2);
  // Nothing overflows the phone width.
  expect(a.x + a.width).toBeLessThanOrEqual(390);
  // A tap shows the cell's tooltip.
  const cells = owner.getByRole("img");
  const box = (await cells.boundingBox())!;
  await page.mouse.click(box.x + (13.5 / 14) * box.width, box.y + ((23 - 14 + 0.5) / 24) * box.height);
  await expect(owner).toContainText("22 interactions");
});
