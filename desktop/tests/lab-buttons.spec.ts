/**
 * Bot buttons of task 3755 in real Chromium (`?state=buttons`): the shipped
 * option A reads as actions apart from the ref cards (control radius and
 * edge, the first one solid, 12px from the cards), a bubble that ends in a
 * block insets it as from the sides, a press spins then decides, and a press
 * the server recorded shows decided. Screenshots of A and the two proposals
 * (`&variant=b|c`, tests/lab/button-variants.css) in Dark and Light, wide
 * and narrow, go to the test output folder for the gallery.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const rect = async (l: Locator) => (await l.boundingBox())!;
const message = (page: Page, text: string) => page.locator('[data-pane="primary"] article').filter({ hasText: text });
const css = (l: Locator, prop: string) => l.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
type Lab = { lab: { api: { holding: Set<string>; release(): void } } };
const expand = async (page: Page) => {
  await page.getByLabel("Message", { exact: true }).focus();
  await page.keyboard.press(`${mod}+Shift+F`);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "focus");
  await page.waitForTimeout(300);
};
const shoot = async (page: Page, path: string) => {
  await page.mouse.move(5, 5);
  await page.getByTestId("chat-surface").screenshot({ path });
};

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

test("a ref card at the bubble's foot: the left and bottom insets are equal, 8px under the text", async ({ page }) => {
  await page.goto("/");
  const hello = message(page, "Hello, I am");
  await expect(hello).toBeVisible();
  // cos's greeting docks task:42 under its buttons in the default lab; a
  // card-only message shows the card inset on its own.
  await page.evaluate(() => (window as unknown as { lab: { api: { say(c: number, s: string, t: string, o: object): void } } }).lab.api.say(1, "bot:cos", "On it: the live chat stops after a reconnect.", { refs: ["task:42"] }));
  const m = message(page, "On it:");
  const card = m.locator("[class*=refs]");
  await expect(card).toBeVisible();
  // Wait for the arrival rise animation to settle before measuring separate rects.
  await m.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const b = await rect(m);
  const c = await rect(card);
  const text = await rect(m.locator("p").first());
  expect(Math.round(c.x - b.x)).toBe(12);
  expect(Math.round(b.y + b.height - (c.y + c.height))).toBe(12);
  expect(Math.round(c.y - (text.y + text.height))).toBe(8);
});

const top = (l: Locator) => l.evaluate((el) => el.scrollIntoView({ block: "start" }));
for (const scheme of ["dark", "light"] as const)
  for (const variant of ["a", "b", "c"] as const)
    test(`gallery: option ${variant.toUpperCase()} (${scheme})`, async ({ page }, info) => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`/?state=buttons${variant === "a" ? "" : `&variant=${variant}`}`);
      const ask = message(page, "OK means A");
      await expect(ask).toBeVisible();
      await expect(message(page, "Pick the release")).toBeVisible();
      // Narrow (the HUD): the owner's example, then 3 long and 5 short buttons wrapping.
      await top(ask);
      await shoot(page, info.outputPath(`${variant}-${scheme}-1-narrow-refs.png`));
      await top(message(page, "Deploy window"));
      await shoot(page, info.outputPath(`${variant}-${scheme}-2-narrow-wrap.png`));
      await expand(page);
      await message(page, "Pick the release").getByRole("button", { name: "Beta" }).hover();
      await page.getByTestId("chat-surface").screenshot({ path: info.outputPath(`${variant}-${scheme}-3-wide-hover.png`) });
      // Pressed (in flight), then decided.
      await page.evaluate(() => (window as unknown as Lab).lab.api.holding.add("pressButton"));
      await ask.getByRole("button", { name: "OK" }).click();
      await top(ask);
      await shoot(page, info.outputPath(`${variant}-${scheme}-4-wide-pressed.png`));
      await page.evaluate(() => (window as unknown as Lab).lab.api.release());
      await expect(message(page, "Pressed OK")).toBeVisible();
      await top(ask);
      await shoot(page, info.outputPath(`${variant}-${scheme}-5-wide-decided.png`));
    });
