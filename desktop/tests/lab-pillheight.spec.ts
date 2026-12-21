/**
 * Real Chromium regression test: an inline composer pill (the `/thread` slash pill, an `@` mention
 * pill) fits inside the editor's line box, so the composer row keeps the exact height it has with
 * the empty placeholder, in light and dark theme.
 *
 * When `AXE_SCREENSHOT_DIR` is set, captures the composer in each state for visual inspection.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import path from "node:path";

const shotDir = process.env.AXE_SCREENSHOT_DIR;

for (const scheme of ["light", "dark"] as const) {
  test(`composer row height is the same with and without pills (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/");
    const primary = page.locator('[data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    const row = page.locator('[data-pane="primary"] [data-composer-row]');

    const heights: Record<string, number[]> = {};
    const measure = async (name: string) => {
      // Two frames so ProseMirror's DOM update and the row's layout have settled.
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      heights[name] = await Promise.all(
        [row, primary].map((el: Locator) => el.evaluate((n) => n.getBoundingClientRect().height)),
      );
      if (shotDir) await row.screenshot({ path: path.join(shotDir, `pill-height-${scheme}-${name}.png`) });
    };
    const clear = async (page: Page) => {
      await primary.click();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.press("Backspace");
    };
    const addMention = async () => {
      await page.keyboard.type("@task:ploy");
      const opt = page.locator('[data-mention-picker="true"] [data-mention-option="task:412"]');
      await expect(opt).toBeVisible();
      await opt.click();
      await expect(primary.locator('[data-mention-ref="task:412"]')).toBeVisible();
    };

    await measure("empty");

    await primary.click();
    await page.keyboard.type("Investigate deploy pipeline");
    await measure("text");

    await clear(page);
    await page.keyboard.type("/");
    await expect(page.locator('[data-slash-picker="true"]')).toBeVisible();
    await page.keyboard.press("Enter");
    const slash = primary.locator('[data-slash-command="thread"]');
    await expect(slash).toBeVisible();
    await measure("thread-pill");

    await page.keyboard.type("Deploy");
    await measure("thread-pill-text");

    await page.keyboard.type(" ");
    await addMention();
    await measure("thread-pill-mention");

    await slash.click();
    await measure("thread-pill-selected");

    await clear(page);
    await addMention();
    await measure("mention");

    // [row, input] for every state equals the empty composer's, to the subpixel.
    const expected = Object.fromEntries(Object.keys(heights).map((k) => [k, heights.empty]));
    expect(heights).toEqual(expected);
  });
}
