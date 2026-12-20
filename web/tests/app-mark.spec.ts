import { test, expect, type Page } from "@playwright/test";
import { mockDesk } from "./fixtures";
// The Axe logo (AppMark, packages/ui) follows the portal's own theme
// setting: Dark Graphite in dark, Light Graphite in light, from the first
// paint (the stored choice) and at once on a toggle, with both tiles
// loaded up front so a switch never shows an empty tile.
const base = "/?server=http://axe.test";
const shown = (page: Page) =>
  page.locator("#app-nav [data-app-mark]").evaluate((el) => {
    const layer = (pseudo: string) => {
      const cs = getComputedStyle(el, pseudo);
      return { opacity: cs.opacity, image: cs.backgroundImage };
    };
    return { dark: layer("::before"), light: layer("::after") };
  });

test("the logo follows the theme toggle, both tiles loaded", async ({ page }) => {
  const tiles: string[] = [];
  page.on("response", (r) => {
    if (/axe-mark-(dark|light)\.[0-9a-f]+\.png$/.test(r.url()) && r.ok()) tiles.push(r.url().match(/axe-mark-(dark|light)/)![1]);
  });
  await mockDesk(page);
  await page.goto(base);
  await expect(page.locator("#app-nav [data-app-mark]")).toBeVisible();
  let s = await shown(page);
  expect(s.dark.opacity).toBe("1");
  expect(s.light.opacity).toBe("0");
  expect(s.dark.image).toContain("axe-mark-dark");
  expect(s.light.image).toContain("axe-mark-light");
  await expect.poll(() => [...new Set(tiles)].sort()).toEqual(["dark", "light"]);
  const box = await page.locator("#app-nav [data-app-mark]").boundingBox();
  expect(box?.width).toBe(32);
  expect(box?.height).toBe(32);

  await page.getByRole("button", { name: "Light theme" }).click();
  s = await shown(page);
  expect(s.dark.opacity).toBe("0");
  expect(s.light.opacity).toBe("1");

  await page.getByRole("button", { name: "Light theme" }).click();
  expect((await shown(page)).dark.opacity).toBe("1");
});

test("a stored light theme shows the light logo from the first paint", async ({ page }) => {
  await mockDesk(page);
  await page.addInitScript(() => localStorage.setItem("axe-theme", "light"));
  await page.goto(base);
  const s = await shown(page);
  expect(s.light.opacity).toBe("1");
  expect(s.dark.opacity).toBe("0");
});
