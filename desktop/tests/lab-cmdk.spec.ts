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
  // The palette rises in: measure once it has settled.
  await page.getByTestId("cmdk").evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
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

test("⌘K: a click outside the panel closes it, focus back where it was; a click inside keeps it", async ({ page }) => {
  await page.goto("/");
  const composer = page.getByLabel("Message", { exact: true });
  await composer.focus();
  await page.keyboard.press(`${mod}+K`);
  const panel = page.getByTestId("cmdk-panel");
  await expect(page.getByRole("option").first()).toBeVisible();
  await page.getByTestId("cmdk").evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  // Inside: the panel's padding and the search row keep it open.
  const box = (await panel.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height - 3);
  await page.getByRole("combobox").click();
  await expect(panel).toBeVisible();
  // Outside: a click on the scrim, beside the panel, closes it.
  await page.mouse.click(box.x / 2, box.y + box.height / 2);
  await expect(page.getByTestId("cmdk")).toHaveCount(0);
  await expect(composer).toBeFocused();
  // Esc still closes it.
  await page.keyboard.press(`${mod}+K`);
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cmdk")).toHaveCount(0);
});

test("⌘K: a compact 48px search row, its text centred and midway between the panel's top and the first row", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Message", { exact: true }).focus();
  await page.keyboard.press(`${mod}+K`);
  await expect(page.getByRole("option").first()).toBeVisible();
  // After the panel's entrance and height easing settle.
  await page.getByTestId("cmdk").evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  const g = await page.getByRole("combobox").evaluate((input) => {
    const panel = input.closest('[data-testid="cmdk-panel"]')!.getBoundingClientRect();
    const row = document.querySelector('[role="option"]')!.getBoundingClientRect();
    const r = input.getBoundingClientRect();
    const cs = getComputedStyle(input);
    const top = r.top + parseFloat(cs.paddingTop);
    // Chromium centres an input's line in its content box.
    const text = (top + r.bottom - parseFloat(cs.paddingBottom)) / 2;
    return { text, mid: (panel.top + row.top) / 2, centre: (r.top + r.bottom) / 2, height: r.height, width: panel.width };
  });
  // Task 3827: compact, like a standard command palette input.
  expect(g.height).toBe(48);
  // Centred in its row (the 6px top padding that balances the list's own
  // top padding moves it at most 3px down) and midway to the first row.
  expect(Math.abs(g.text - g.centre)).toBeLessThanOrEqual(3);
  expect(Math.abs(g.text - g.mid)).toBeLessThanOrEqual(1);
  expect(g.width).toBe(600);
});
