import { test, expect, type Locator, type Page } from "@playwright/test";
import { choose, mockDesk, tasks } from "./fixtures";
// List rows stay one line (owner #8779, task 3136): Owner shows only the
// owner, ellipsized, and labels are their own column of one-line chips, the
// first two then "+N". Owner and Label filters are multi-selects (owner #8781).
const rows = 'section[aria-label="Task workspace"] tbody tr';
const longOwner = "bot:a-very-long-owner-name-that-would-wrap-the-cell";
const list = tasks.map((t, i) => ({
  ...t,
  owner: i === 0 ? longOwner : i % 2 ? "bot:axe-os" : null,
  labels: i === 0 ? ["axe-os", "runtime:claude-1", "tracker-capture", "truenorth"] : t.labels,
}));
const routine = {
  id: 9,
  name: "Acceptance routine",
  owner: "bot:axe-os",
  labels: ["axe-os", "agy-trial", "truenorth"],
  cron: "0 9 * * 1-5",
  timezone: "Europe/London",
  title: "Record acceptance",
  detail: "",
  enabled: true,
  archived: false,
  next_at: 1793696400,
  latest_task: 3,
};
// Every cell of every row renders on one line box.
async function oneLine(page: Page, selector: string) {
  const heights = await page.locator(selector).evaluateAll((trs) =>
    trs.map((tr) => (tr as HTMLElement).getBoundingClientRect().height),
  );
  expect(heights.length).toBeGreaterThan(0);
  // Compact one-line rows are about 28-36px (app-tokens.css density).
  for (const h of heights) expect(h).toBeLessThanOrEqual(40);
}
const cell = (row: Locator, label: string) => row.locator(`td[data-label="${label}"]`);
for (const width of [1440, 390])
  test(`task rows stay one line at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockDesk(page, list);
    await page.goto("/?server=http://axe.test&view=tasks&state=all");
    await expect(page.locator(rows)).toHaveCount(8);
    await oneLine(page, rows);
    const first = page.locator(rows).filter({ hasText: tasks[0].title });
    if (width === 390) {
      // Phone: Owner and Labels give way to the title and state.
      await expect(cell(first, "Owner")).toBeHidden();
      await expect(cell(first, "Labels")).toBeHidden();
      return;
    }
    await expect(page.getByRole("columnheader", { name: "Labels" })).toBeVisible();
    const owner = cell(first, "Owner").locator("span");
    await expect(owner).toHaveText(longOwner);
    // Ellipsized, not wrapped; the full text is a Tooltip on hover.
    expect(await owner.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
    await owner.hover();
    await expect(page.getByRole("tooltip").filter({ hasText: longOwner })).toBeVisible();
    const chips = cell(first, "Labels").locator("[aria-label^='Labels:']");
    await expect(chips).toHaveText("axe-osruntime:claude-1+2");
    await chips.hover();
    await expect(
      page.getByRole("tooltip").filter({ hasText: "axe-os, runtime:claude-1, tracker-capture, truenorth" }),
    ).toBeVisible();

    // The Owner cell no longer carries labels.
    await expect(cell(first, "Owner")).not.toContainText("axe-os");
    await page.screenshot({ path: test.info().outputPath(`tasks-${width}.png`) });
  });
test("routine rows put owner and labels in their own columns", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockDesk(page);
  await page.route("http://axe.test/api/routines**", (route) =>
    route.fulfill({ json: [routine] }),
  );
  await page.goto("/routines?server=http://axe.test");
  const row = page.locator("#routine-9");
  await expect(cell(row, "Owner")).toHaveText("bot:axe-os");
  await expect(cell(row, "Labels")).toContainText("axe-osagy-trial+1");
  await expect(cell(row, "Schedule")).toHaveText("0 9 * * 1-5 Europe/London");
  await oneLine(page, "#routine-9");
});
test("owner and label filters take several values", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockDesk(page, list);
  await page.goto("/?server=http://axe.test&view=tasks&state=all");
  await expect(page.locator(rows)).toHaveCount(8);
  await choose(page.getByLabel("label", { exact: true }), "orbit");
  await expect(page.locator(rows)).toHaveCount(1);
  await choose(page.getByLabel("label", { exact: true }), "alder");
  await expect(page).toHaveURL(/label=orbit(%2C|,)alder/);
  await expect(page.locator(rows)).toHaveCount(2);
  const label = page.getByLabel("label", { exact: true });
  await expect(label).toHaveText("orbit +1");
  await label.click();
  await expect(page.getByRole("option", { name: "orbit" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("option", { name: "alder" })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  // Any chosen owner: bot:axe-os owns the odd rows; none the even ones.
  await choose(label, "");
  await expect(page).not.toHaveURL(/label=/);
  await choose(page.getByLabel("owner", { exact: true }), "bot:axe-os");
  await expect(page.locator(rows)).toHaveCount(4);
  await choose(page.getByLabel("owner", { exact: true }), "none");
  await expect(page.locator(rows)).toHaveCount(7);
  await page.reload();
  await expect(page.locator(rows)).toHaveCount(7);
  await expect(page.getByLabel("owner", { exact: true })).toHaveAttribute(
    "data-value",
    "bot:axe-os,none",
  );
});
