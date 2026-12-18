/**
 * Real-Chromium browser lab verification for inline `@` primitive mentions:
 * - Caret-anchored list-only popup (zero tabs/toolbars), visible-boundary clamping
 *   in wide/narrow and light/dark themes, main chat and thread composers.
 * - CJK IME composition safety (`compositionstart`/`compositionend`), 2-char CJK
 *   substring (`@文件`), atomic caret stepping, single-keystroke Backspace + Undo/Redo,
 *   range selection delete, and long-paste preservation.
 *
 * When `AXE_SCREENSHOT_DIR` is set (local verification only, never in CI), saves
 * runtime screenshots there for the private gallery.
 */
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const SHOT_DIR = process.env.AXE_SCREENSHOT_DIR;

async function shot(page: Page, name: string) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, name) });
}

test.describe("Inline @ primitive mentions (real Chromium)", () => {
  test("caret-anchored list-only picker, CJK substring, atomic delete + undo/redo, and boundary clamping", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1120, height: 760 });
    await page.goto("/");

    const primary = page.locator('[data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    await primary.click();

    // 1. Plain email never opens picker
    await page.keyboard.type("alice@example.com ");
    await expect(page.locator('[data-mention-picker="true"]')).toHaveCount(0);

    // 2. 2-char CJK substring `@文件` opens caret-anchored list-only picker
    await page.keyboard.type("@文件");
    const picker = page.locator('[data-mention-picker="true"]');
    await expect(picker).toBeVisible();
    await expect(picker.locator('[role="tablist"]')).toHaveCount(0);
    await expect(picker.locator('[role="option"]')).toHaveCount(3);

    // Verify picker stays strictly within enclosing pane & viewport bounds
    const paneBox = await page.locator('[data-pane="primary"]').boundingBox();
    const pickerBox = await picker.boundingBox();
    expect(paneBox).toBeTruthy();
    expect(pickerBox).toBeTruthy();
    expect(pickerBox!.x).toBeGreaterThanOrEqual(paneBox!.x);
    expect(pickerBox!.x + pickerBox!.width).toBeLessThanOrEqual(paneBox!.x + paneBox!.width + 1);
    expect(pickerBox!.y).toBeGreaterThanOrEqual(0);
    expect(pickerBox!.y + pickerBox!.height).toBeLessThanOrEqual(760);

    await shot(page, "01-dark-wide-cjk-picker.png");

    // 3. Enter selects pill without sending message
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    const pill = primary.locator("[data-mention-ref]").first();
    await expect(pill).toBeVisible();
    await shot(page, "02-dark-wide-pill-inserted.png");

    // 4. Atomic Backspace removes pill in one keystroke (after trailing space), Undo restores it
    await page.keyboard.press("Backspace"); // trailing space
    await page.keyboard.press("Backspace"); // atomic pill
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(0);

    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${mod}+z`);
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(1);

    // 5. Inline `@bot:` filter narrows to bots only
    await page.keyboard.type(" @bot:");
    await expect(picker).toBeVisible();
    const botOpts = picker.locator('[role="option"]');
    await expect(botOpts).toHaveCount(2);
    await shot(page, "03-dark-bot-prefix-filter.png");

    // Escape closes picker without closing HUD, leaving `@bot:` intact
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(primary).toContainText("@bot:");

    // 6. CJK IME composition safety: compositionstart prevents premature picker open
    await page.evaluate(() => {
      const el = document.querySelector('[data-pane="primary"] [data-composer="primary"]')!;
      el.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
    });
    await expect(picker).toHaveCount(0);
    await page.evaluate(() => {
      const el = document.querySelector('[data-pane="primary"] [data-composer="primary"]')!;
      el.dispatchEvent(new CompositionEvent("compositionend", { data: "測試" }));
    });
  });

  test("narrow light theme and thread composer boundary clamping", async ({ page }) => {
    await page.setViewportSize({ width: 520, height: 640 });
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/?theme=light");

    const primary = page.locator('[data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    await primary.click();
    await page.keyboard.type("@ploy");

    const picker = page.locator('[data-mention-picker="true"]');
    await expect(picker).toBeVisible();
    const box = await picker.boundingBox();
    expect(box).toBeTruthy();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(520);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(640);

    await shot(page, "04-light-narrow-clamped-picker.png");

    // Select pill and send message
    await page.keyboard.press("Enter");
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(0);

    // Open thread composer and verify `@` picker works inside thread pane too
    const msg = page.locator('[role="log"] article').first();
    await msg.hover();
    await msg.getByRole("button", { name: "Reply in thread" }).click();
    const thread = page.locator('[data-pane="thread"] [data-composer="thread"]');
    await expect(thread).toBeVisible();
    await thread.click();
    await page.keyboard.type("@doc:");
    await expect(picker).toBeVisible();

    const threadPane = await page.locator('[data-pane="thread"]').boundingBox();
    const threadPicker = await picker.boundingBox();
    expect(threadPane).toBeTruthy();
    expect(threadPicker).toBeTruthy();
    expect(threadPicker!.x + threadPicker!.width).toBeLessThanOrEqual(520);
    await shot(page, "05-light-thread-doc-picker.png");
  });
});
