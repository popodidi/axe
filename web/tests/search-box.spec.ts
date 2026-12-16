import { test, expect, type Route } from "@playwright/test";
import { mockDesk, taskListAnswer, tasks } from "./fixtures";

// Task 3628: a search box follows the keys at once and searches once typing
// pauses; an older search's reply never replaces a newer one's.
const list = tasks.map((t) =>
  t.id === 4
    ? { ...t, detail: t.detail + "\nzebra-needle\n" }
    : t.id === 5
      ? { ...t, detail: t.detail + "\nzebra-other\n" }
      : t,
);
const rows = (page: import("@playwright/test").Page) => page.locator("#list-pane tbody tr");

test("fast typing searches once, after the pause, without history entries", async ({ page }) => {
  await mockDesk(page, list);
  const searches: string[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.pathname === "/api/tasks" && url.searchParams.get("fields") === "id")
      searches.push(url.searchParams.get("q") || "");
  });
  await page.goto("/?server=http://axe.test&view=tasks&state=all");
  await expect(rows(page)).toHaveCount(list.length);
  const box = page.getByLabel("Search tasks");
  const entries = await page.evaluate(() => history.length);
  await box.click();
  await page.keyboard.type("zebra-needle", { delay: 20 });
  // Every key shows at once; the URL and the server hear of it only later.
  await expect(box).toHaveValue("zebra-needle");
  await expect(page).toHaveURL(/q=zebra-needle/);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("Verify Lark reply ledger fix");
  await page.waitForTimeout(600);
  expect(searches).toEqual(["zebra-needle"]);
  // The search text replaces the current entry rather than adding one per key.
  expect(await page.evaluate(() => history.length)).toBe(entries);
  // Enter searches at once; Clear filters empties the box too.
  await box.fill("zebra-other");
  await box.press("Enter");
  await expect(page).toHaveURL(/q=zebra-other/);
  await expect(rows(page)).toContainText("Ship tundra-desk weekly digest");
  await box.fill("no-such-words");
  await box.press("Enter");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(box).toHaveValue("");
  await expect(rows(page)).toHaveCount(list.length);
});

test("an older search's late reply does not replace the newer one's", async ({ page }) => {
  await mockDesk(page, list);
  // The first search ("zebra") answers slowly, after the second.
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const failed: string[] = [];
  page.on("requestfailed", (r) => {
    const q = new URL(r.url()).searchParams.get("q");
    if (q) failed.push(q);
  });
  await page.route(/\/api\/tasks\?.*fields=id/, async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("q") === "zebra") await slow;
    await route
      .fulfill({ json: taskListAnswer(url, list), headers: { "Access-Control-Allow-Origin": "*" } })
      .catch(() => {});
  });
  await page.goto("/?server=http://axe.test&view=tasks&state=all");
  await expect(rows(page)).toHaveCount(list.length);
  const box = page.getByLabel("Search tasks");
  await box.click();
  // The first search must be in flight before the second replaces it: the
  // URL changes before the read starts, and a read aborted before it starts
  // never fails on the network.
  const first = page.waitForRequest((r) => new URL(r.url()).searchParams.get("q") === "zebra");
  await page.keyboard.type("zebra");
  await box.press("Enter");
  await expect(page).toHaveURL(/q=zebra/);
  await first;
  await page.keyboard.type("-other");
  await box.press("Enter");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("Ship tundra-desk weekly digest");
  release();
  await expect.poll(() => failed).toContain("zebra");
  await page.waitForTimeout(300);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("Ship tundra-desk weekly digest");
});
