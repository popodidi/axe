import { test, expect } from "@playwright/test";
import { goals, mockGoals, trajectory } from "./goals-fixture";
import { TRAJECTORY_LIMIT, type GoalEvent } from "../lib/goals";
import { choose } from "./fixtures";
import { openView } from "./nav";
const base = "/?server=http://axe.test";
for (const theme of ["dark", "light"]) for (const width of [1440, 390]) {
  test(`goals list ${theme} ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const reads = await mockGoals(page);
    await page.goto(base);
    await openView(page, "Goals");
    await expect(page).toHaveURL(/\/goals(\/|\?|$)/);
    const list = page.getByRole("region", { name: "Goals", exact: true });
    await expect(list.getByRole("alert")).toHaveCount(0);
    const ci = list.locator("#goal-faster-ci");
    await expect(ci).toContainText("faster-ci");
    await expect(ci).toContainText("atlas");
    await expect(ci).toContainText("Active");
    await expect(ci).toContainText("$7.50/$20.00");
    await expect(list.getByRole("meter", { name: "faster-ci cost this week" })).toHaveAttribute(
      "aria-valuenow",
      "38",
    );
    // Over budget: the bar is full and marked.
    const digest = list.locator("#goal-weekly-digest");
    await expect(digest).toContainText("Proposed");
    await expect(digest).toContainText("$3.00/$2.00");
    await expect(digest.locator("[data-over=true]")).toHaveCount(1);
    // Open goals (proposed and active) by default; All shows every state.
    const stateFilter = page.getByLabel("goal state", { exact: true });
    await expect(stateFilter).toContainText("Open");
    await expect(list.locator("tbody tr")).toHaveCount(2);
    await choose(stateFilter, "all");
    await expect(page).toHaveURL(/goalstate=all/);
    for (const [name, state] of [
      ["lark-replies", "Paused"],
      ["registry-certs", "Done"],
      ["old-backtests", "Dropped"],
    ])
      await expect(list.locator(`#goal-${name}`)).toContainText(state);
    await expect(list.locator("#goal-lark-replies")).toContainText("$0.00 · no limit");
    if (width > 760) {
      await expect(ci).toContainText("ops-bot, watch-bot");
      await expect(ci).toContainText("1/4");
      await expect(ci).toContainText("2026-12-31");
      await expect(list.getByRole("meter", { name: "faster-ci attention this week" })).toHaveAttribute(
        "aria-valuenow",
        "25",
      );
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`goals-list-${theme}-${width}.png`), fullPage: true });
    // Search and the label filter apply to goals.
    await page.getByLabel("Search goals").fill("digest");
    await expect(ci).toHaveCount(0);
    await expect(digest).toBeVisible();
    await page.getByLabel("Search goals").fill("");
    await choose(page.getByLabel("label", { exact: true }), "orbit");
    await expect(ci).toHaveCount(0);
    await expect(list.locator("#goal-old-backtests")).toBeVisible();
    // A single state; the filter survives a reload from the URL.
    await choose(stateFilter, "dropped");
    await expect(page).toHaveURL(/goalstate=dropped/);
    await page.reload();
    await expect(list.locator("tbody tr")).toHaveCount(1);
    await expect(list.locator("#goal-old-backtests")).toBeVisible();
    await choose(stateFilter, "");
    await expect(page).not.toHaveURL(/goalstate=/);
    await expect(list.locator("#goal-old-backtests")).toHaveCount(0);
    expect(reads.every((r) => r.startsWith("GET "))).toBe(true);
  });
}
test("goal detail: intent, trajectory, linked tasks and next wake", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const reads = await mockGoals(page);
  await page.goto("/goals?server=http://axe.test");
  await page.getByRole("button", { name: "faster-ci", exact: true }).click();
  await expect(page).toHaveURL(/\/goals\/faster-ci\?/);
  const detail = page.getByRole("region", { name: "Goal detail" });
  await expect(detail.getByRole("heading", { name: "faster-ci" })).toBeVisible();
  // The browser tab names the open goal.
  await expect(page).toHaveTitle("Axe OS · faster-ci");
  await expect(detail).toContainText("Active");
  await expect(detail).toContainText("ops-bot, watch-bot");
  await expect(detail).toContainText("$7.50/$20.00");
  await expect(detail).toContainText("1/4");
  await expect(detail).toContainText("2026-12-31");
  await expect(detail).toContainText("tasks $5.25 · bot ops-bot $2.25");
  await expect(detail.locator("dd", { hasText: "None scheduled" })).toHaveCount(0);
  await expect(detail.getByText("Next goal wake")).toBeVisible();
  // Intent renders as Markdown.
  const intent = detail.getByRole("region", { name: "Intent" });
  await expect(intent.locator("strong")).toHaveText("PR CI");
  // Linked tasks default to open ones only; the counts cover every link.
  const open = detail.getByRole("region", { name: "Linked tasks" });
  const filter = open.getByRole("group", { name: "Show tasks" });
  const rowIds = () => open.locator("tbody tr").evaluateAll((rows) => rows.map((r) => r.id));
  await expect(open).toContainText("2 open · 4 linked");
  await expect(filter.getByRole("button", { name: "Open" })).toHaveAttribute("aria-pressed", "true");
  await expect(filter.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "false");
  await expect(open.locator("tbody tr")).toHaveCount(2);
  await expect(rowIds()).resolves.toEqual(["goal-task-3", "goal-task-4"]);
  await expect(open.locator("#goal-task-8")).toHaveCount(0);
  // All: every linked task, open ones first, then done ones newest first,
  // each with its state and title. The counts stay the same.
  await filter.getByRole("button", { name: "All" }).click();
  await expect(filter.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  await expect(open).toContainText("2 open · 4 linked");
  await expect(open.locator("tbody tr")).toHaveCount(4);
  await expect(rowIds()).resolves.toEqual(["goal-task-3", "goal-task-4", "goal-task-8", "goal-task-2"]);
  await expect(open.locator("#goal-task-3")).toContainText("Make dashboard Overview a desk page");
  await expect(open.locator("#goal-task-4")).toBeVisible();
  await expect(open.locator("#goal-task-8")).toContainText("done");
  await expect(open.locator("#goal-task-8")).toContainText("Close out shipped dashboard rebuild");
  await expect(open.locator("#goal-task-2")).toContainText("Cache the dependency build");
  // The choice persists in this browser across a reload.
  await page.reload();
  await expect(open.locator("tbody tr")).toHaveCount(4);
  await expect(filter.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  await filter.getByRole("button", { name: "Open" }).click();
  await expect(open.locator("tbody tr")).toHaveCount(2);
  await expect(open).toContainText("2 open · 4 linked");
  await page.reload();
  await expect(open.locator("tbody tr")).toHaveCount(2);
  await expect(filter.getByRole("button", { name: "Open" })).toHaveAttribute("aria-pressed", "true");
  // The full trajectory, newest first, read from the events route.
  const traj = detail.getByRole("region", { name: "Trajectory" });
  await expect(traj.locator("li")).toHaveCount(4);
  await expect(traj.locator("li").evaluateAll((li) => li.map((e) => e.dataset.kind))).resolves.toEqual([
    "verdict",
    "observation",
    "test",
    "hypothesis",
  ]);
  const times = await traj.locator("li time").evaluateAll((t) => t.map((e) => e.getAttribute("datetime")!));
  expect(times).toEqual([...times].sort().reverse());
  expect(new Set(times).size).toBe(4);
  await expect(traj.locator("li").first()).toContainText("Confirmed: keep the cache.");
  await expect(traj.locator("li").last()).toContainText("Caching the dependency build");
  expect(reads).toContain("GET /api/goals/faster-ci/events?trajectory=1&limit=1000");
  await page.screenshot({ path: info.outputPath("goal-detail.png"), fullPage: true });
  // A linked task id opens that task in the right-hand pane, in place: the
  // goal stays on screen and the view stays Goals.
  await traj.getByRole("button", { name: "Open task #3" }).click();
  await expect(page).toHaveURL(/task=3/);
  await expect(page).toHaveURL(/\/goals(\/|\?|$)/);
  await expect(page).toHaveURL(/\/goals\/faster-ci\?/);
  await expect(page.locator("#task-detail")).toContainText(
    "Make dashboard Overview a desk page",
  );
  await expect(detail.getByRole("heading", { name: "faster-ci" })).toBeVisible();
  await expect(open.locator("#goal-task-3")).toHaveAttribute("aria-selected", "true");
  await page.screenshot({ path: info.outputPath("goal-task-pane.png"), fullPage: true });
  // Escape closes the pane first, keeping the goal; focus inside the pane
  // returns to the task's row.
  await page.locator("#task-detail").getByRole("button", { name: /^Back/ }).focus();
  await page.keyboard.press("Escape");
  await expect(page).not.toHaveURL(/task=/);
  await expect(page).toHaveURL(/\/goals\/faster-ci\?/);
  await expect(page.locator("#task-detail")).toHaveCount(0);
  await expect(detail.getByRole("heading", { name: "faster-ci" })).toBeVisible();
  await expect(page.locator('[data-open-task="3"]').first()).toBeFocused();
  // An open task row also opens the task in place, and Back closes it.
  await detail.locator("#goal-task-4").click();
  await expect(page).toHaveURL(/task=4/);
  await expect(page).toHaveURL(/\/goals(\/|\?|$)/);
  await expect(page.locator("#task-detail")).toBeVisible();
  await page.goBack();
  await expect(page).not.toHaveURL(/task=/);
  await expect(detail.getByRole("heading", { name: "faster-ci" })).toBeVisible();
  // A second Escape returns to the list with focus on its row.
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/goals\?/);
  await expect(page.locator("#goal-faster-ci button")).toBeFocused();
  expect(reads.every((r) => r.startsWith("GET "))).toBe(true);
});
test("goal trajectory over the fetch limit keeps the newest events", async ({ page }) => {
  // TRAJECTORY_LIMIT + 3 events, one minute apart: the page shows the latest
  // TRAJECTORY_LIMIT, newest first; the 3 oldest are left out.
  const start = Date.parse("2026-12-01T00:00:00Z");
  const many: GoalEvent[] = Array.from({ length: TRAJECTORY_LIMIT + 3 }, (_, i) => ({
    ...trajectory[2],
    id: 100 + i,
    at: new Date(start + i * 60_000).toISOString(),
    body: `Observation ${i}`,
  }));
  const reads = await mockGoals(page, goals, many);
  await page.goto("/goals/faster-ci?server=http://axe.test");
  const traj = page.getByRole("region", { name: "Goal detail" }).getByRole("region", { name: "Trajectory" });
  await expect(traj.locator("li")).toHaveCount(TRAJECTORY_LIMIT);
  const last = 100 + TRAJECTORY_LIMIT + 2;
  await expect(traj.locator("li").first()).toHaveAttribute("id", `goal-event-${last}`);
  await expect(traj.locator("li").nth(1)).toHaveAttribute("id", `goal-event-${last - 1}`);
  await expect(traj.locator("li").last()).toHaveAttribute("id", "goal-event-103");
  await expect(traj.locator("#goal-event-102")).toHaveCount(0);
  expect(reads).toContain(`GET /api/goals/faster-ci/events?trajectory=1&limit=${TRAJECTORY_LIMIT}`);
});
test("goal without trajectory or wake, and a bare goal link", async ({ page }) => {
  await mockGoals(page);
  await page.goto("/goals/lark-replies?server=http://axe.test");
  await expect(page).toHaveURL(/\/goals\/lark-replies\?/);
  const detail = page.getByRole("region", { name: "Goal detail" });
  await expect(detail).toContainText("Paused");
  await expect(detail).toContainText("None scheduled");
  await expect(detail).toContainText("No linked tasks");
  await expect(detail).toContainText("No trajectory yet");
});
test("goal tasks Open/All switch at phone width", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await mockGoals(page);
  await page.goto("/goals/faster-ci?server=http://axe.test");
  const open = page.getByRole("region", { name: "Linked tasks" });
  const filter = open.getByRole("group", { name: "Show tasks" });
  await expect(open.locator("tbody tr")).toHaveCount(2);
  // The switch sits in the card head, beside the counts, and fits the width.
  const head = await open.getByText("2 open · 4 linked").boundingBox();
  const all = await filter.getByRole("button", { name: "All" }).boundingBox();
  expect(head && all && all.x + all.width <= 390).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await open.screenshot({ path: info.outputPath("goal-tasks-open-390.png") });
  await filter.getByRole("button", { name: "All" }).click();
  await expect(open.locator("tbody tr")).toHaveCount(4);
  await expect(open).toContainText("2 open · 4 linked");
  await open.screenshot({ path: info.outputPath("goal-tasks-all-390.png") });
});
test("goals empty state", async ({ page }) => {
  await mockGoals(page, []);
  await page.goto("/goals?server=http://axe.test");
  await expect(page.getByRole("region", { name: "Goals", exact: true })).toContainText("No goals yet");
});
test("g o opens goals", async ({ page }) => {
  await mockGoals(page);
  await page.goto(base);
  // Keys pressed before hydration have no listener yet.
  await expect(page.locator("#list-pane tbody tr").first()).toBeVisible();
  await page.keyboard.press("g");
  await page.keyboard.press("o");
  await expect(page).toHaveURL(/\/goals(\/|\?|$)/);
});
test("an idle goal shows Idle in the list", async ({ page }) => {
  const idle = { ...goals[0], idle_since: new Date(Date.now() - 2 * 86400000).toISOString() };
  await mockGoals(page, [idle, ...goals.slice(1)]);
  await page.goto("/goals?server=http://axe.test");
  const list = page.getByRole("region", { name: "Goals", exact: true });
  await expect(list.locator("#goal-faster-ci")).toContainText("Idle");
  await expect(list.locator("#goal-weekly-digest")).not.toContainText("Idle");
});

// Task 3559: a budget bar spells itself out in a Tooltip, Idle says since
// when, the pane copies with a toast, and a failed read says why plainly.
for (const theme of ["dark", "light"]) for (const width of [1440, 390]) {
  test(`goal tooltips, copies and readable errors ${theme} ${width}`, async ({ page, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript((t) => localStorage.setItem("axe-theme", t), theme);
    const idle = { ...goals[0], idle_since: new Date(Date.now() - 2 * 86400000).toISOString() };
    await mockGoals(page, [idle, ...goals.slice(1)]);
    await page.goto("/goals?server=http://axe.test");
    const list = page.getByRole("region", { name: "Goals", exact: true });
    const ci = list.locator("#goal-faster-ci");
    await ci.getByRole("meter", { name: "faster-ci cost this week" }).hover();
    await expect(page.getByRole("tooltip")).toHaveText(
      "$7.50 of $20.00 over the last 7 days (38%). By source: tasks $5.25, bot ops-bot $2.25.",
    );
    await page.screenshot({ path: info.outputPath(`goals-budget-tip-${theme}-${width}.png`) });
    await page.mouse.move(0, 0);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await ci.getByText("Idle", { exact: true }).hover();
    await expect(page.getByRole("tooltip")).toContainText("No open task, goal wake or goal schedule since");
    await page.mouse.move(0, 0);
    // The pane's copy-only menu.
    await ci.getByRole("button", { name: "faster-ci" }).click();
    const pane = page.getByRole("region", { name: "Goal detail" });
    await pane.getByRole("button", { name: "Goal actions" }).click();
    await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText(["Copy link", "Copy name"]);
    await page.screenshot({ path: info.outputPath(`goal-menu-${theme}-${width}.png`) });
    await page.getByRole("menuitem", { name: "Copy link" }).click();
    await expect(page.getByRole("region", { name: "Notifications" }).getByText("Copied")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/goals\/faster-ci\?server=http%3A%2F%2Faxe\.test$/);
    // A goal the server does not have: the server's words and the code, no "HTTP 404" alone.
    await page.goto("/goals?server=http://axe.test&goal=gone");
    await expect(page.getByRole("region", { name: "Goal detail" }).getByRole("alert")).toHaveText(
      "Unable to load the goal. Goal gone not found (HTTP 404); retrying on the next change.",
    );
    await page.screenshot({ path: info.outputPath(`goal-missing-${theme}-${width}.png`), fullPage: true });
  });
}
