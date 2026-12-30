/**
 * Bot buttons of task 3755 in real Chromium (`?state=buttons`): the shipped
 * option A reads as actions apart from the ref cards (control radius and
 * edge, the first one solid, 12px from the cards), a bubble that ends in a
 * block insets it as from the sides, a press spins then decides, and a press
 * the server recorded shows decided.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

const rect = async (l: Locator) => (await l.boundingBox())!;
const message = (page: Page, text: string) => page.locator('[data-pane="primary"] article').filter({ hasText: text });
const css = (l: Locator, prop: string) => l.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
type Lab = { lab: { api: { holding: Set<string>; release(): void } } };

test("option A: actions apart from the ref cards, even insets, a press spins then decides", async ({ page }) => {
  await page.goto("/?state=buttons");
  const ask = message(page, "OK means A");
  const group = ask.getByRole("group", { name: "Bot actions" });
  const ok = group.getByRole("button", { name: "OK" });
  const changes = group.getByRole("button", { name: "Changes" });
  const card = ask.getByRole("button", { name: /task:3730/ }).first();
  await expect(card).toBeVisible();

  // Buttons, not chips: the control radius and edge; the first one solid.
  expect(await css(ok, "border-radius")).toBe("10px");
  expect(await css(changes, "border-top-color")).toBe("rgb(133, 133, 133)");
  expect(await css(ok, "background-color")).not.toBe(await css(changes, "background-color"));

  // The cards first, then the actions 12px below them; the bubble insets the
  // button row 12px from its bottom as from its left.
  const bubble = await rect(ask);
  const dock = await rect(ask.locator("[class*=refs]"));
  const row = await rect(group);
  expect(Math.round(row.y - (dock.y + dock.height))).toBe(12);
  expect(Math.round(row.x - bubble.x)).toBe(12);
  expect(Math.round(bubble.y + bubble.height - (row.y + row.height))).toBe(12);

  // Pressed: the chosen one spins (busy), all are disabled; then it shows a
  // check and stays the only pressed one (decided).
  await page.evaluate(() => (window as unknown as Lab).lab.api.holding.add("pressButton"));
  await ok.click();
  await expect(ok).toHaveAttribute("aria-busy", "true");
  await expect(ok).toHaveAttribute("aria-pressed", "true");
  await expect(changes).toBeDisabled();
  await page.evaluate(() => (window as unknown as Lab).lab.api.release());
  await expect(ok).not.toHaveAttribute("aria-busy", "true");
  await expect(ok).toBeDisabled();
  await expect(ok.locator("svg")).toBeVisible();
  await expect(group).toHaveAttribute("data-decided", "true");
  await expect(changes).toHaveAttribute("aria-pressed", "false");
  await expect(message(page, "Pressed OK")).toBeVisible();
});

test("a press the server recorded shows decided after a load", async ({ page }) => {
  await page.goto("/?state=buttons");
  const group = message(page, "Merge PR 512").getByRole("group", { name: "Bot actions" });
  await expect(group).toHaveAttribute("data-decided", "true");
  await expect(group.getByRole("button", { name: "Hold" })).toHaveAttribute("aria-pressed", "true");
  await expect(group.getByRole("button", { name: "Merge" })).toBeDisabled();
  await expect(message(page, "Pressed Hold")).toBeVisible();
});
