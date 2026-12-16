/**
 * What needs a real browser: the `@container chat-surface (min-width:
 * 820px)` layout (thread beside the primary chat when wide, in place of it
 * when narrow, switching live without losing the thread or the draft),
 * focus return after the thread and ⌘K close, and reduced motion (no
 * transition time, a static canvas), and the macOS title bar: a drag strip
 * across the top whose controls cut themselves out (`-webkit-app-region`).
 */
import { expect, test, type Page } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const box = async (page: Page, sel: string) => (await page.locator(sel).boundingBox())!;

async function openThread(page: Page) {
  await page.goto("/");
  const msg = page.locator("article").filter({ hasText: "Hello, I am" });
  await msg.hover();
  await msg.getByRole("button", { name: "Reply in thread" }).click();
  await expect(page.locator('[data-pane="thread"]')).toBeVisible();
}

test("narrow: the thread replaces the primary chat in place", async ({ page }) => {
  await openThread(page);
  const surface = await box(page, '[data-testid="chat-surface"]');
  expect(surface.width).toBeLessThan(820);
  await expect(page.locator('[data-pane="primary"]')).toBeHidden();
  await expect(page.getByRole("button", { name: /^Back to cos/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Close thread" })).toBeHidden();
  const thread = await box(page, '[data-pane="thread"]');
  expect(Math.abs(thread.width - surface.width)).toBeLessThan(2);
});

test("wide: primary left and thread right, side by side; the switch keeps thread and draft", async ({ page }) => {
  await openThread(page);
  await page.getByLabel("Reply in thread").fill("half-written reply");
  await page.keyboard.press(`${mod}+Shift+F`);
  await expect(page.locator('[data-testid="hud"]')).toHaveAttribute("data-mode", "expanded");
  await expect(page.locator('[data-pane="primary"]')).toBeVisible();
  await expect
    .poll(async () => (await box(page, '[data-testid="chat-surface"]')).width)
    .toBeGreaterThanOrEqual(820);
  // Measured once the 250 ms glide to Expanded has settled.
  await expect
    .poll(async () => Math.abs((await box(page, '[data-pane="primary"]')).y - (await box(page, '[data-pane="thread"]')).y))
    .toBeLessThan(2);
  const primary = await box(page, '[data-pane="primary"]');
  const thread = await box(page, '[data-pane="thread"]');
  expect(Math.round(thread.width)).toBe(400);
  expect(primary.x + primary.width).toBeLessThanOrEqual(thread.x + 1);
  await expect(page.getByRole("button", { name: "Close thread" })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Back to cos/ })).toBeHidden();
  await expect(page.getByLabel("Reply in thread")).toHaveValue("half-written reply");
  // No sideways scroll at either size.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press(`${mod}+Shift+F`);
  await expect(page.locator('[data-pane="primary"]')).toBeHidden();
  await expect(page.getByLabel("Reply in thread")).toHaveValue("half-written reply");
});

test("closing the thread returns focus to what opened it", async ({ page }) => {
  await openThread(page);
  await page.keyboard.press(`${mod}+Shift+F`);
  const msg = page.locator("article").filter({ hasText: "Hello, I am" });
  await page.getByRole("button", { name: "Close thread" }).click();
  await expect(page.locator('[data-pane="thread"]')).toHaveCount(0);
  await expect(msg.getByRole("button", { name: "Reply in thread" })).toBeFocused();
  // Opened from its pill, Esc closes it with the same focus return.
  const pill = msg.getByRole("button", { name: /replies/ });
  await pill.click();
  await expect(page.locator('[data-pane="thread"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-pane="thread"]')).toHaveCount(0);
  await expect(pill).toBeFocused();
});

test("⌘K opens over everything and gives focus back on Esc", async ({ page }) => {
  await page.goto("/");
  const composer = page.getByLabel("Message", { exact: true });
  await composer.focus();
  await page.keyboard.press(`${mod}+K`);
  const cmdk = page.getByTestId("cmdk");
  await expect(cmdk).toBeVisible();
  await expect(page.getByRole("combobox")).toBeFocused();
  // It sits above the HUD card at its center.
  const b = await box(page, '[data-testid="cmdk"] [role="dialog"]');
  const top = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-testid="cmdk"]') !== null, [b.x + b.width / 2, b.y + 10]);
  expect(top).toBe(true);
  await page.keyboard.press("Escape");
  await expect(cmdk).toHaveCount(0);
  await expect(composer).toBeFocused();
  // Esc again collapses to the pill, which then has focus.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("hud")).toHaveAttribute("data-mode", "collapsed");
  await expect(page.getByTestId("hud-pill")).toBeFocused();
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });
  test("HUD transitions take 0 ms and the canvas is static", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("hud-card").waitFor();
    const d = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="hud-card"]')!).transitionDuration);
    expect(d.split(",").every((x) => parseFloat(x) === 0)).toBe(true);
    await expect(page.getByTestId("dot-canvas")).toHaveAttribute("data-motion", "static");
  });
});

test("with motion, the HUD glides for 250 ms and the canvas animates", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  const d = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="hud-card"]')!).transitionDuration);
  expect(d.split(",").map((x) => parseFloat(x))).toContain(0.25);
  await expect(page.getByTestId("dot-canvas")).toHaveAttribute("data-motion", "animated");
  const radius = await page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="hud-card"]')!).borderTopLeftRadius);
  expect(radius).toBe("24px");
});

test("State (d): the Bot Picker sits in the HUD card and opens a chat with the composer focused", async ({ page }) => {
  await page.goto("/?state=d");
  const card = page.locator('[data-testid="hud-card"]');
  const picker = card.locator('[data-testid="bot-picker"]');
  await expect(picker).toBeVisible();
  await expect(picker.getByRole("button", { name: /^Open chat with / })).toHaveCount(3);
  await page.keyboard.press(`${mod}+k`);
  await expect(page.getByRole("option").filter({ hasText: "Start a chat" })).toHaveCount(3);
  await page.keyboard.press("Escape");
  await picker.getByRole("button", { name: "Open chat with axe-os" }).click();
  await expect(page.getByRole("button", { name: /^Switch chat \(current: axe-os\)/ })).toBeVisible();
  await expect(page.locator('[data-pane="primary"] textarea[data-composer="primary"]')).toBeFocused();
  await page.keyboard.press(`${mod}+k`);
  await expect(page.getByRole("option").filter({ hasText: "Start a chat" })).toHaveCount(2);
});

/** Each element's `-webkit-app-region` (Chromium computes it; Electron drags by it). */
const regions = (page: Page, sels: string[]) =>
  page.evaluate((sels) => sels.map((s) => getComputedStyle(document.querySelector(s)!).getPropertyValue("-webkit-app-region")), sels);

test("title bar: the top strip drags the window, its controls do not (main window)", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  const bar = (await page.getByTestId("title-bar").boundingBox())!;
  expect(bar).toMatchObject({ x: 0, y: 0, width: 1440, height: 40 });
  const pill = page.getByRole("button", { name: /This Mac/ });
  expect(await regions(page, ['[data-testid="title-bar"]', '[data-testid="hud-card"]'])).toEqual(["drag", "no-drag"]);
  expect(await pill.evaluate((el) => getComputedStyle(el).getPropertyValue("-webkit-app-region"))).toBe("no-drag");
  // The pill sits inside the strip: it stays clickable.
  const p = (await pill.boundingBox())!;
  expect(p.y).toBeLessThan(bar.height);
  await pill.click();
  await expect(page.getByRole("menu")).toBeVisible();
});

test("title bar: First-Run drags by the top strip too, the card does not", async ({ page }) => {
  await page.goto("/");
  await page.evaluate(() => (window as unknown as { lab: { api: { noProfiles(): void } } }).lab.api.noProfiles());
  await page.getByTestId("profile-setup").waitFor();
  expect(await regions(page, ['[data-testid="title-bar"]', '[data-testid="profile-setup"]', '[data-testid="profile-setup"] input'])).toEqual([
    "drag",
    "no-drag",
    "no-drag",
  ]);
  expect((await page.getByTestId("title-bar").boundingBox())!.y).toBe(0);
});
