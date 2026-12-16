/**
 * ⌘K with many chats (task 3677) in real Chromium on the lab's
 * `?state=many` seed: one line per row, the server's last-activity order,
 * the next page on scroll, and search on the server.
 */
import { expect, test } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";

test("⌘K with 240+ chats: one line per row, newest first, the next page on scroll", async ({ page }) => {
  await page.goto("/?state=many");
  await page.getByLabel("Message", { exact: true }).focus();
  await page.keyboard.press(`${mod}+K`);
  const options = page.getByRole("option");
  await expect(options).toHaveCount(50);
  // The seeded writable chats were active last; then the many, newest
  // first; read-only bot-to-bot chats rank after every writable one.
  await expect(options.first()).toContainText("cos");
  await expect(options.first()).not.toContainText("↔");
  await expect(options.nth(2)).toContainText("hiring-243");
  const rows = () =>
    page.$$eval('[role="option"]', (els) =>
      els.map((el) => {
        const label = el.children[0] as HTMLElement;
        const hint = el.querySelector<HTMLElement>("[data-hint]")!;
        return { h: el.getBoundingClientRect().height, lines: label.getClientRects().length + hint.getClientRects().length, cut: label.scrollWidth > label.clientWidth };
      }),
    );
  const first = await rows();
  expect(new Set(first.map((r) => r.h)).size).toBe(1);
  expect(first.every((r) => r.lines === 2)).toBe(true);
  expect(first.some((r) => r.cut)).toBe(true);
  // A long label gives way: a thread's hint keeps its bot in full.
  const hint = page.getByRole("option").filter({ hasText: "#240" }).locator("[data-hint]");
  await expect(hint).toHaveText(/^Thread · /);
  expect(await hint.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  // Scrolling to the end loads the next page, still one line each.
  await page.getByRole("listbox").evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect(options).toHaveCount(100);
  const more = await rows();
  expect(new Set(more.map((r) => r.h)).size).toBe(1);
  // A search goes to the server and lists only matches.
  await page.getByRole("combobox").fill("rollback checklist #24");
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText("#240");
});
