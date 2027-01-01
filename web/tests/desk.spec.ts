import { test, expect } from "@playwright/test";
import { choose, depTasks, timedTasks, manyTasks, mockDesk } from "./fixtures";
const base = "/?server=http://axe.test";
test("the default page opens Active Tasks and a task over it", async ({ page }) => {
  await mockDesk(page);
  await page.goto(base + "&task=8&tab=events");
  await expect(
    page.getByRole("button", { name: "Tasks", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("button", { name: "Overview", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByLabel("state", { exact: true })).toHaveAttribute("data-value", 
    "active",
  );
  await expect(page.locator("tbody tr")).toHaveCount(6);
  await expect(page.getByLabel("Task detail")).toBeVisible();
  await expect(
    page.getByRole("tab", { name: "events", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  expect(new URL(page.url()).pathname).toBe("/tasks/8");
});
test("explicit filters survive the default page's redirect; keyboard, pagination and search work", async ({
  page,
}) => {
  await mockDesk(page, manyTasks);
  await page.goto(base + "&state=all");
  await expect(
    page.getByText("38 results · Page 1 / 2", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(
    page.getByText("38 results · Page 2 / 2", { exact: true }),
  ).toBeVisible();
  await choose(page.getByLabel("label", { exact: true }), "orbit");
  await choose(page.getByLabel("state", { exact: true }), "escalated");
  await choose(page.getByLabel("Sort", { exact: true }), "oldest");
  await page.getByLabel("Search tasks").fill("orbit");
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("#task-2")).toBeVisible();
  await page.getByLabel("Search tasks").blur();
  await page.keyboard.press("g");
  await page.keyboard.press("s");
  await expect(
    page.getByRole("button", { name: "Stats", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  // Stats does not take the task filters (lib/route.ts); Back restores them.
  expect(new URL(page.url()).search).not.toMatch(/q=|state=|sort=/);
  await page.goBack();
  await expect(page.locator("tbody tr")).toHaveCount(1);
  await expect(page.locator("#task-2")).toBeVisible();
});
test("theme toggle switches and persists across reload both ways", async ({
  page,
}) => {
  await mockDesk(page);
  await page.goto(base + "&task=3");
  const html = page.locator("html");
  const toggle = page.getByRole("button", { name: "Light theme" });
  await expect(html).not.toHaveAttribute("data-theme", "light");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  const dark = await page.evaluate(
    () => getComputedStyle(document.body).backgroundColor,
  );
  await page.screenshot({
    path: test.info().outputPath("detail-dark-desktop.png"),
  });
  await toggle.click();
  await expect(html).toHaveAttribute("data-theme", "light");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  expect(
    await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
  ).not.toBe(dark);
  await page.reload();
  await expect(html).toHaveAttribute("data-theme", "light");
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.locator('[aria-label="Task detail"] h2').first(),
  ).toBeVisible();
  await page.screenshot({
    path: test.info().outputPath("detail-light-desktop.png"),
  });
  await page.goto(base);
  await expect(page.getByLabel("state", { exact: true })).toHaveAttribute("data-value", "active");
  await page.screenshot({
    path: test.info().outputPath("active-light-desktop.png"),
  });
  await toggle.click();
  await expect(html).not.toHaveAttribute("data-theme", "light");
  await page.reload();
  await expect(html).not.toHaveAttribute("data-theme", "light");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect(
    await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
  ).toBe(dark);
});
test("stored light theme applies before first paint", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("axe-theme", "light"));
  await mockDesk(page);
  await page.goto(base, { waitUntil: "commit" });
  // The inline head script runs before body parsing and hydration.
  await page.waitForSelector("body", { state: "attached" });
  expect(
    await page.evaluate(() => document.documentElement.dataset.theme),
  ).toBe("light");
});
test("dependency waits and holds retain status and bidirectional links", async ({
  page,
}) => {
  await mockDesk(page, depTasks());
  await page.goto(base);
  // Detail: prerequisites and dependents with status, and why it cannot resume.
  await page.locator("#task-22").getByRole("button").click();
  const detail = page.locator('[aria-label="Task detail"]');
  const deps = detail.getByRole("region", { name: "Dependencies" });
  await expect(
    deps.getByText(
      "Escalated: ops/human intervention required; explicitly resume; waiting on prerequisites #21; both must clear",
    ),
  ).toBeVisible();
  const blockedBy = deps.getByRole("list", { name: "Blocked by" });
  await expect(blockedBy.getByRole("listitem")).toHaveCount(2);
  await expect(
    blockedBy.getByRole("listitem").nth(0).locator("[data-state]"),
  ).toHaveAttribute("data-state", "done");
  await expect(
    blockedBy.getByRole("listitem").nth(1).locator("[data-state]"),
  ).toHaveAttribute("data-state", "in_progress");
  await page.screenshot({
    path: test.info().outputPath("dependencies-detail-dark-desktop.png"),
  });
  // One type scale: the reason and row titles are body text, section labels
  // a step below; row titles align down the list whatever the state's width.
  const px = (l: ReturnType<typeof page.locator>) =>
    l.evaluate((e) => getComputedStyle(e).fontSize);
  const rows = blockedBy.getByRole("button");
  const titles = rows.locator("span[title]:not([data-state])");
  expect(await px(deps.locator("p"))).toBe("13px");
  expect(await px(titles.first())).toBe("13px");
  expect(await px(deps.getByText("Blocked by", { exact: true }))).toBe("12px");
  // The pane slides in on the real clock: measure both rows at rest, in one frame.
  await expect(detail).not.toHaveAttribute("data-phase", /.+/);
  const [a, b] = await titles.evaluateAll((els) => els.slice(0, 2).map((e) => e.getBoundingClientRect().x));
  expect(a).toBe(b);
  await blockedBy.getByRole("button", { name: "#21" }).click();
  await expect(detail.locator("h2").first()).toHaveText(
    "Build dependency dashboard",
  );
  const blocks = detail.getByRole("list", { name: "Blocks" });
  await expect(blocks.getByRole("listitem")).toHaveCount(2);
  await expect(blocks.getByText("Document dependencies")).toBeVisible();
  await blocks.getByRole("button", { name: "#23" }).click();
  await expect(
    detail.getByText(
      "Waiting on prerequisites #21; becomes ready automatically",
    ),
  ).toBeVisible();
  await expect(detail.locator("[data-state]").first()).toHaveAttribute(
    "data-state",
    "blocked",
  );
});

test("timed waits have local labels, UTC titles and a distinct filter", async ({ page }) => {
  await mockDesk(page, timedTasks);
  await page.goto(base);
  await expect(page.locator("tbody tr")).toHaveCount(2);
  await page.goto(base + "&state=waiting");
  const pill = page.locator('[data-state="waiting"]').first();
  await expect(pill).toHaveText(/^waiting until /);
  await expect(pill).toHaveAttribute("title", "2099-11-09T09:00:00.000Z");
  await page.getByRole("button", { name: timedTasks[0].title, exact: true }).click();
  await expect(page.getByText(/Waiting until .*becomes ready automatically/)).toBeVisible();
  await page.goto(base + "&state=blocked");
  await expect(page.getByText("blocked (deps #4)", { exact: true })).toBeVisible();
  await expect(page.locator('[data-state="waiting"]')).toHaveCount(0);
});

test("a timed wait says why, whole in the detail and as plain text", async ({ page }) => {
  const clipped = "<b>Build 12</b> is still running " + "and ".repeat(22) + "…";
  const whole = "<b>Build 12</b> is still running\n" + "and ".repeat(60) + "then it is merged";
  const rows = [
    { ...timedTasks[0], wait_reason: clipped },
    // An answer older than its prerequisite: the time is not what it waits for.
    { ...timedTasks[1], wait_reason: "not shown" },
  ];
  await mockDesk(page, rows);
  await page.route(`http://axe.test/api/tasks/${rows[0].id}`, (route) =>
    route.fulfill({
      json: { ...rows[0], wait_reason: whole },
      headers: { "Access-Control-Allow-Origin": "*" },
    }),
  );
  await page.goto(base);
  const row = page.locator("tbody tr").filter({ has: page.locator('[data-state="waiting"]') });
  await expect(row.getByText(clipped)).toBeVisible();
  await expect(row.locator("b")).toHaveCount(0);
  const line = await row.getByText(clipped).evaluate((e) => [e.clientWidth, e.scrollWidth]);
  expect(line[1]).toBeGreaterThan(line[0]); // one cut line, not a wide column
  await expect(page.getByText("not shown")).toHaveCount(0);
  await page.getByRole("button", { name: rows[0].title, exact: true }).click();
  const why = page.getByLabel("Dependencies").getByText("Reason: ");
  await expect(why).toHaveText("Reason: " + whole, { useInnerText: true });
  await expect(why.locator("b")).toHaveCount(0);
});
