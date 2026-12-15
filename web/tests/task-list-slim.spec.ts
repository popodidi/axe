import { test, expect } from "@playwright/test";
import { mockDesk, tasks } from "./fixtures";

// Task 3549: the list reads slim rows (no detail) and then only what changed;
// the search still finds words that are only in a task's detail.
test("the task list reads slim rows, then deltas, and searches details on the server", async ({
  page,
}) => {
  const list = tasks.map((t) =>
    t.id === 4 ? { ...t, detail: t.detail + "\nzebra-needle\n" } : t,
  );
  await mockDesk(page, list);
  let changes = 0;
  await page.route("http://axe.test/api/stream", (route) =>
    route.fulfill({
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": "*" },
      body:
        "retry: 100\n\n" +
        Array.from({ length: 2 }, () => `event: change\ndata: {"seq":${++changes}}\n\n`).join(""),
    }),
  );
  const reads: URL[] = [];
  page.on("request", (r) => {
    const url = new URL(r.url());
    if (url.origin === "http://axe.test" && url.pathname === "/api/tasks") reads.push(url);
  });
  await page.goto("/?server=http://axe.test&view=tasks&state=all");
  await expect(page.locator("#list-pane tbody tr")).toHaveCount(list.length);
  // First read: whole slim list; after a server change: since the cursor.
  await expect.poll(() => reads.filter((u) => u.searchParams.has("since")).length).toBeGreaterThan(0);
  const lists = reads.filter((u) => u.searchParams.get("fields") === "list");
  expect(lists.length).toBe(reads.filter((u) => !u.searchParams.has("q")).length);
  expect(lists[0].searchParams.has("since")).toBe(false);
  expect(lists.at(-1)!.searchParams.get("since")).toBe("1");
  // "zebra-needle" is only in task 4's detail, which no list row carries.
  await page.goto("/?server=http://axe.test&view=tasks&state=all&q=zebra-needle");
  await expect(page.locator("#list-pane tbody tr")).toHaveCount(1);
  await expect(page.locator("#list-pane tbody tr")).toContainText("Verify Lark reply ledger fix");
  expect(
    reads.some((u) => u.searchParams.get("fields") === "id" && u.searchParams.get("q") === "zebra-needle"),
  ).toBe(true);
});
