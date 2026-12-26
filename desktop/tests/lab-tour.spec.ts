/**
 * The tour on "This Mac" (tour.tsx), in real Chromium on the lab's mock
 * server: in the smallest window every card fits its pane with its buttons in
 * reach, a bot that goes quiet is said to have stopped, and the menu names
 * Axe Cloud. End to end on a real axe: electron/tour.spec.ts.
 */
import { expect, test, type Page } from "@playwright/test";
import type { MockApi } from "../src/test/mock-api";

const change = (page: Page, fn: (api: MockApi) => void) => page.evaluate(`(${fn.toString()})(window.lab.api)`);

for (const scheme of ["light", "dark"] as const)
  for (const [w, h] of [
    [1280, 800],
    [560, 480],
  ] as const)
    test(`the tour on this Mac: a folder, no answer, the menu (${scheme}, ${w}x${h})`, async ({ page }, info) => {
      await page.setViewportSize({ width: w, height: h });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
      await page.goto("/");
      const card = page.getByTestId("tour");
      const shot = async (name: string) => {
        const b = (await card.boundingBox())!;
        expect(b.x).toBeGreaterThanOrEqual(0);
        expect(b.x + b.width).toBeLessThanOrEqual(w);
        expect(b.y).toBeGreaterThanOrEqual(0);
        expect(b.y + b.height).toBeLessThanOrEqual(h);
        expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        const box = page.locator('[data-pane="thread"] [data-composer-row]');
        if (await box.count()) {
          const c = (await box.boundingBox())!;
          expect(b.y + b.height).toBeLessThanOrEqual(c.y);
          expect(c.y + c.height).toBeLessThanOrEqual(h);
        }
        await page.screenshot({ path: info.outputPath(`${name}.png`) });
      };
      await change(page, (api) => void (api.folder = "/Users/me/Projects/tide-table"));
      const composer = page.locator('[data-pane="primary"] [data-composer-input]');
      await composer.click();
      await page.keyboard.type("/onboard ");
      await page.keyboard.press("Enter");
      await expect(card).toContainText("What are you working on?");
      await shot("1-work");
      await card.getByRole("button", { name: /^A code project/ }).click();
      await expect(card).toContainText("Reading tide-table");
      await expect(card).toContainText("I stopped without an answer", { timeout: 15_000 });
      await shot("2-stopped");
      await card.getByRole("button", { name: "Go on without it" }).click();
      await card.getByRole("button", { name: "Next" }).click();
      await card.getByRole("button", { name: "Next" }).click();
      await card.getByRole("button", { name: /^Keep/ }).click();
      await expect(card.getByRole("button", { name: "Axe Cloud" })).toBeVisible();
      await card.getByRole("button", { name: /shortcuts$/ }).click();
      await shot("3-menu");
      await card.getByRole("button", { name: "Done" }).click();
      await expect(card).toHaveCount(0);
    });
