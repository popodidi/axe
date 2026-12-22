import { test, expect, type Page } from "@playwright/test";
import { choose, mockDesk } from "./fixtures";
import { opensInPlace } from "./select-layout";
import { openView } from "./nav";

const row = (key: string, cost: number, runs = 2, unknown_runs = 0) => ({
  key,
  cost,
  runs,
  known_runs: runs - unknown_runs,
  unknown_runs,
  input: 10,
  output: 20,
  thinking: 5,
  cache_read: 300,
  cache_write: 40,
});
const all = [row("alpha", 7.5, 3), row("a-very-long-label-name-for-phones", 2.5, 2, 1)];
const noTasks = { tasks: 0, cost: 0, unknown_runs: 0, unknown_tasks: 0, splits: {} };
const stats = {
  since: 0,
  until: 1,
  total: { ...row("", 10, 5, 1) },
  token_types: [
    { key: "input", tokens: 1000 },
    { key: "cache read", tokens: 3000 },
  ],
  breakdowns: Object.fromEntries(
    [
      "owner", "label", "source", "bot", "routine", "workload", "wake", "agent",
      "model", "mode", "cache", "context", "outcome", "day", "week",
    ].map((k) => [k, all]),
  ),
  coverage: {
    runs: 5,
    known: 4,
    unknown: 1,
    unknown_reasons: { no_result: 1 },
    by_agent: all,
  },
  finished: { tasks: 2, cost: 8, cost_per_task: 4 },
  additive: { owner: true, label: false, source: true, model: true },
  filter_options: {
    owner: ["axe", "no bot"],
    label: ["alpha", "beta", "a-very-long-label-name-for-phones"],
    source: ["bot", "one-off task", "routine"],
    bot: ["axe"],
    routine: ["nightly"],
    agent: ["claude"],
    model: ["opus", "unknown"],
    workload: ["bot", "feature"],
  },
  series: {
    step_days: 1,
    first_known: 1793491200,
    buckets: Array.from({ length: 7 }, (_, i) => {
      const start = 1793404800 + i * 86400;
      const end = start + 86400;
      if (i === 0)
        return { start, end, ...row("", 0, 0), input: 0, output: 0, cache_read: 0, cache_write: 0, thinking: 0, splits: {}, per_run: {}, per_task: noTasks };
      if (i === 2)
        return { start, end, ...row("", 0, 1, 1), input: 0, output: 0, cache_read: 0, cache_write: 0, thinking: 0, splits: {}, per_run: {}, per_task: noTasks };
      return {
        start,
        end,
        ...row("", 2, 2, i === 3 ? 1 : 0),
        splits: {
          owner: { axe: 1.5, "no bot": 0.5 },
          label: { alpha: 1.5, "a-very-long-label-name-for-phones": 1 },
          source: { bot: 0.5, "one-off task": 1.5 },
          model: { "claude-opus-5-5": 2 },
          wake: { heartbeat: 2 },
        },
        per_run: {
          model: { "claude-opus-5-5": { cost: 1.5, n: 1 }, "gpt-6-astra": { cost: 0.5, n: 1 } },
          agent: { "claude-1": { cost: 1.5, n: 1 }, "codex-1": { cost: 0.5, n: 1 } },
        },
        per_task:
          i === 5
            ? { ...noTasks, unknown_runs: 1, unknown_tasks: 1 }
            : {
                tasks: 2,
                cost: 6,
                unknown_runs: i === 4 ? 1 : 0,
                unknown_tasks: 0,
                splits: {
                  model: { "claude-opus-5-5": { cost: 6, n: 2 } },
                  agent: { "claude-1": { cost: 6, n: 2 } },
                },
              },
      };
    }),
  },
};

async function mockCost(page: Page) {
  const requests: string[] = [];
  await mockDesk(page);
  await page.route("http://axe.test/api/stats/cost*", async (route) => {
    requests.push(route.request().url());
    await route.fulfill({ json: stats });
  });
  return requests;
}

test("shows every breakdown from one request and labels the estimate", async ({
  page,
}) => {
  const requests = await mockCost(page);
  await page.goto("/stats/cost?server=http://axe.test");
  await expect(page.getByRole("heading", { name: "Cost", exact: true })).toBeVisible();
  await expect(page.getByText("API-price estimate, not a bill")).toBeVisible();
  const figures = page.getByRole("region", { name: "Key figures" });
  await expect(figures).toContainText("$10.00");
  await expect(figures).toContainText("4 / 5");
  await expect(figures).toContainText("$4.00");
  for (const name of [
    "Bot, with the tasks it owns",
    "Label",
    "Bot wake reason",
    "Model",
    "Token type",
    "Context size at run end",
    "Task outcome",
    "Week starting Monday (local time)",
  ])
    await expect(page.getByRole("region", { name, exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Unknown runs" })).toContainText(
    "no result event",
  );
  // Bullets sit inside the card's padding, not in its gutter (task 3127).
  const unknown = page.getByRole("region", { name: "Unknown runs" });
  const [card, item] = await Promise.all([
    unknown.boundingBox(),
    unknown.locator("ul").evaluate((ul) => ({
      text: (ul.firstElementChild as HTMLElement).getBoundingClientRect().left,
      pad: parseFloat(getComputedStyle(ul.parentElement!).paddingLeft),
    })),
  ]);
  // The marker hangs left of the text, so the text starts a gutter's width
  // past the card's own padding.
  expect(item.text - card!.x).toBeGreaterThanOrEqual(item.pad + 16);
  expect(requests).toHaveLength(1);
  await openView(page, "Tasks");
  await openView(page, "Cost");
  await expect(figures).toContainText("$10.00");
  expect(requests).toHaveLength(2);
});

test("draws time series from the same single request", async ({ page }) => {
  const requests = await mockCost(page);
  await page.goto("/stats/cost?server=http://axe.test");
  const over = page.getByRole("region", { name: "Over time" });
  for (const name of [
    "Estimated cost",
    "Total tokens",
    "Cost by bot, with the tasks it owns",
    "Cost by bot, routine or one-off task",
    "Cost by model",
    "Tokens by type",
  ])
    await expect(over.getByRole("figure", { name, exact: true })).toBeVisible();
  await expect(over.getByText("Estimated at API prices").first()).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain("step_days=1");
});

test("plots cost per run and per task by model and runtime, with the definition", async ({
  page,
}) => {
  const requests = await mockCost(page);
  await page.goto("/stats/cost?server=http://axe.test");
  const per = page.getByRole("region", { name: "Per run and per task" });
  for (const name of [
    "Cost per run by model",
    "Cost per run by runtime",
    "Cost per task by model",
    "Cost per task by runtime",
  ])
    await expect(per.getByRole("figure", { name, exact: true })).toBeVisible();
  const run = per.getByRole("figure", { name: "Cost per run by runtime", exact: true });
  for (const group of ["All", "claude-1", "codex-1"])
    await expect(run.getByRole("button", { name: group, exact: true })).toBeVisible();
  const task = per.getByRole("figure", { name: "Cost per task by model", exact: true });
  await expect(task).toContainText(
    "Cost per task = estimated cost of all runs of the tasks finished that period",
  );
  await expect(task).toContainText("Runs with unknown cost are left out of the ratio");
  await expect(task).toContainText("1 unknown run left out, figure is incomplete");
  await expect(task).toContainText("1 finished task has no known run");
  // The n row counts the "All" line only, not its parts again: 2 tasks a day.
  const nRow = await task.locator("svg text").allTextContents();
  expect(nRow).toContain("2");
  expect(nRow).not.toContain("4");
  // Four periods with finished tasks, for "All" and the one model: no zero
  // is plotted for the three periods without any.
  await expect(task.locator("circle")).toHaveCount(8);
  // Focus reads the last "All" point: $6 over 2 tasks.
  await task.getByRole("group").focus();
  await expect(task.locator('[aria-live="polite"]')).toContainText(/^All · .* · n 2 · \$3\.00$/);
  expect(requests).toHaveLength(1);
});

test("shades incomplete periods and plots no zero for them", async ({ page }) => {
  await mockCost(page);
  await page.goto("/stats/cost?server=http://axe.test");
  const cost = page.getByRole("figure", { name: "Estimated cost", exact: true });
  await expect(cost).toContainText("before usage data begins");
  await expect(cost).toContainText("all 1 runs unknown");
  await expect(cost).toContainText("1 of 2 runs unknown");
  // Seven buckets, two with no known usage: five points and three shaded columns.
  await expect(cost.locator("circle")).toHaveCount(5);
  await expect(cost.locator('rect[class*="gap"]')).toHaveCount(3);
  const owner = page.getByRole("figure", { name: "Cost by bot, with the tasks it owns", exact: true });
  await expect(owner.locator("rect[data-gap]")).toHaveCount(3);
});

test("uses weekly buckets past 31 days", async ({ page }) => {
  const requests = await mockCost(page);
  await page.goto("/stats/cost?server=http://axe.test&days=90");
  await expect(page.getByText("4 / 5")).toBeVisible();
  expect(requests.at(-1)).toContain("step_days=7");
});

test("still shows the tables when the server has no series", async ({ page }) => {
  await mockDesk(page);
  await page.route("http://axe.test/api/stats/cost*", (route) =>
    route.fulfill({ json: { ...stats, series: undefined } }),
  );
  await page.goto("/stats/cost?server=http://axe.test");
  await expect(page.getByText("4 / 5")).toBeVisible();
  await expect(page.getByRole("region", { name: "Over time" })).toHaveCount(0);
});

test("changing the period makes one more request", async ({ page }) => {
  const requests = await mockCost(page);
  await page.goto("/stats/cost?server=http://axe.test");
  await expect(page.getByText("4 / 5")).toBeVisible();
  await choose(page.getByLabel("Date range"), "30");
  await expect.poll(() => requests.length).toBe(2);
  expect(new URL(page.url()).searchParams.get("days")).toBe("30");
});

test("offers 14 days and custom dates kept in the URL", async ({ page }) => {
  const requests = await mockCost(page);
  await page.goto("/stats/cost?server=http://axe.test");
  await expect(page.getByText("4 / 5")).toBeVisible();
  await choose(page.getByLabel("Date range"), "14");
  await expect.poll(() => requests.length).toBe(2);
  expect(new URL(page.url()).searchParams.get("days")).toBe("14");
  const span = (u: string) => {
    const q = new URL(u).searchParams;
    return (Date.parse(q.get("until")!) - Date.parse(q.get("since")!)) / 86400000;
  };
  expect(span(requests[1])).toBe(14);
  // Custom dates start from the shown range, then follow the date fields.
  await choose(page.getByLabel("Date range"), "custom");
  const from = page.getByLabel("From date");
  await expect(from).toBeVisible();
  await expect(page.getByLabel("To date (inclusive)")).toBeVisible();
  await from.fill("2026-01-01");
  await page.getByLabel("To date (inclusive)").fill("2026-01-10");
  await expect
    .poll(() => requests.at(-1))
    .toContain("since=2026-01-01T00%3A00%3A00Z&until=2026-01-11T00%3A00%3A00Z");
  const url = new URL(page.url()).searchParams;
  expect([url.get("days"), url.get("start"), url.get("end")]).toEqual([
    "custom",
    "2026-01-01",
    "2026-01-10",
  ]);
  // A shared link restores the range; an inverted one explains, no request.
  const sent = requests.length;
  await page.goto("/stats/cost?server=http://axe.test&days=custom&start=2026-01-10&end=2026-01-01");
  await expect(page.getByText(/start on or before end/)).toBeVisible();
  await page.waitForTimeout(300);
  expect(requests.length).toBe(sent);
});

test("each filter and breakdown is one request kept in the URL", async ({ page }) => {
  const requests = await mockCost(page);
  await page.goto("/stats/cost?server=http://axe.test");
  await expect(page.getByText("4 / 5")).toBeVisible();
  expect(requests).toHaveLength(1);
  // One Bot filter (owner #8801): the API's owner, a bot plus its tasks.
  await expect(page.getByLabel("Filter by owner")).toHaveCount(0);
  for (const [label, value, param, api] of [
    ["label", "alpha", "label", "label"],
    ["bot", "axe", "cost_bot", "owner"],
    ["source", "bot", "source", "source"],
    ["routine", "nightly", "cost_routine", "routine"],
    ["runtime", "claude", "agent", "agent"],
    ["model", "opus", "model", "model"],
    ["workload", "feature", "workload", "workload"],
  ] as const) {
    const before = requests.length;
    await choose(page.getByLabel(`Filter by ${label}`), value);
    await expect.poll(() => requests.length).toBe(before + 1);
    expect(new URL(page.url()).searchParams.get(param)).toBe(value);
    expect(new URL(requests.at(-1)!).searchParams.get(api)).toBe(value);
    await expect(page.getByText("4 / 5")).toBeVisible();
  }
  const filtered = requests.length;
  await choose(page.getByLabel("Stack cost chart by"), "wake");
  await expect.poll(() => requests.length).toBe(filtered + 1);
  expect(new URL(page.url()).searchParams.get("breakdown")).toBe("wake");
  const last = new URL(requests.at(-1)!).searchParams;
  expect(last.get("breakdown")).toBe("wake");
  expect(last.get("label")).toBe("alpha");
  expect(last.get("owner")).toBe("axe");
  await expect(
    page.getByRole("figure", { name: "Cost by bot wake reason", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("figure", { name: "Cost by bot, with the tasks it owns", exact: true })).toHaveCount(0);
  // Multi-select: a second label joins the first, comma-joined in the request.
  await choose(page.getByLabel("Filter by label"), "beta");
  await expect.poll(() => new URL(requests.at(-1)!).searchParams.get("label")).toBe("alpha,beta");
  await page.reload();
  await expect(page.getByLabel("Filter by bot")).toHaveAttribute("data-value", "axe");
  await expect(page.getByLabel("Filter by label")).toHaveAttribute("data-value", "alpha,beta");
  await expect(page.getByLabel("Stack cost chart by")).toHaveAttribute("data-value", "wake");
  await openView(page, "Routines");
  await expect(page.getByRole("button", { name: "Routines", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(new URL(page.url()).searchParams.get("routine")).toBeNull();
});

test("says a label breakdown does not add up, and never stacks the chart by it", async ({ page }) => {
  await mockCost(page);
  // Stack by offers only groupings that add up to the total (owner #8789):
  // an old label link falls back to Owner.
  await page.goto("/stats/cost?server=http://axe.test&breakdown=label");
  const note = /Not additive: a task counts under each of its labels/;
  await expect(page.getByRole("region", { name: "Label", exact: true })).toContainText(note);
  await expect(page.getByRole("figure", { name: "Cost by label", exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("figure", { name: "Cost by bot, with the tasks it owns", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Stack cost chart by").click();
  await expect(page.locator('[role="option"][data-value="label"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  // Owner partitions the spend: no note on it.
  await expect(
    page.getByRole("region", { name: "Bot, with the tasks it owns", exact: true }),
  ).not.toContainText(note);
});

test("says when filters match nothing", async ({ page }) => {
  await mockDesk(page);
  await page.route("http://axe.test/api/stats/cost*", (route) =>
    route.fulfill({
      json: { ...stats, coverage: { ...stats.coverage, runs: 0 } },
    }),
  );
  await page.goto("/stats/cost?server=http://axe.test&label=gone");
  await expect(page.getByText("No finished runs match these filters.")).toBeVisible();
  await expect(page.getByLabel("Filter by label")).toHaveAttribute("data-value", "gone");
});

test("reports a failed load", async ({ page }) => {
  await mockDesk(page);
  await page.route("http://axe.test/api/stats/cost*", (route) =>
    route.fulfill({ status: 500, body: "no" }),
  );
  await page.goto("/stats/cost?server=http://axe.test");
  await expect(page.getByText("Could not load cost data")).toBeVisible();
});

test("fits a phone without horizontal page overflow", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await mockCost(page);
  await page.goto(
    "/stats/cost?server=http://axe.test&label=a-very-long-label-name-for-phones&model=claude-opus-5-5&breakdown=context",
  );
  await expect(page.getByText("4 / 5")).toBeVisible();
  await expect(page.getByLabel("Stack cost chart by")).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});

test.describe("in the viewer's time zone", () => {
  test.use({ timezoneId: "Asia/Taipei" });
  test("asks for Taipei days and labels the charts with them", async ({ page }) => {
    const requests: string[] = [];
    await mockDesk(page);
    // The server's Taipei buckets start at local midnight, 16:00Z the day before.
    const shift = 8 * 3600;
    const local = {
      ...stats,
      series: {
        ...stats.series,
        buckets: stats.series.buckets.map((b) => ({ ...b, start: b.start - shift, end: b.end - shift })),
      },
    };
    await page.route("http://axe.test/api/stats/cost*", async (route) => {
      requests.push(route.request().url());
      await route.fulfill({ json: local });
    });
    await page.goto("/stats/cost?server=http://axe.test");
    await expect(page.getByText("4 / 5")).toBeVisible();
    const q = new URL(requests[0]).searchParams;
    expect(q.get("tz")).toBe("Asia/Taipei");
    expect(q.get("since")).toMatch(/T16:00:00Z$/);
    expect(q.get("until")).toMatch(/T16:00:00Z$/);
    const cost = page.getByRole("figure", { name: "Estimated cost", exact: true });
    await expect(cost).toContainText("Run end date (Asia/Taipei)");
    // 1793404800 is 2026-10-31T00:00Z; its Taipei bucket starts 2026-10-31 00:00 local.
    await expect(cost).toContainText("10-31");
    await expect(cost).not.toContainText("10-30");
    await expect(page.getByText("per local run-end day").first()).toBeVisible();
  });
});

// The stack-by select sits at the right edge of the chart header; its menu
// opened past the pane and scrolled it sideways (owner #7885).
test("cost selects open without moving the page", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 837 });
  await mockCost(page);
  await page.goto("/stats/cost?server=http://axe.test");
  await expect(page.getByLabel("Stack cost chart by")).toBeVisible();
  await opensInPlace(page);
});
