/**
 * Native fullscreen chrome geometry in real Chromium:
 * - Windowed macOS reserves 84 px at the start of the chrome strip for traffic lights.
 * - Native macOS fullscreen aligns the start controls left with the normal small inset
 *   (12 px wide, 8 px narrow) and restores 84 px on exit.
 * - Hit targets, drag regions, light/dark themes, sidebar open/closed, and
 *   Full / Side / HUD companion modes stay intact.
 */
import { expect, test, type Page } from "@playwright/test";

const W = 1440;
const H = 900;

type Lab = {
  lab: {
    api: {
      setWindowState(patch: { fullscreen?: boolean; trafficLightsInset?: boolean }): void;
      setProfiles(patch: object): void;
      profiles: { app: Record<string, unknown> };
    };
    hud: {
      getState(): { setForm(f: "hidden" | "side" | "full"): void };
    };
  };
};

const rect = (page: Page, sel: string) =>
  page.locator(sel).first().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });

const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));

const setNativeFullscreen = (page: Page, fullscreen: boolean) =>
  page.evaluate((value) => (window as unknown as Lab).lab.api.setWindowState({ fullscreen: value }), fullscreen);

const setForm = (page: Page, form: "hidden" | "side" | "full") =>
  page.evaluate((f) => (window as unknown as Lab).lab.hud.getState().setForm(f), form);

async function open(page: Page) {
  await page.goto("/");
  await page.getByLabel("Message", { exact: true }).waitFor();
  await settled(page);
}

test("native fullscreen aligns start controls left and restores traffic-light inset on exit", async ({ page }) => {
  await open(page);
  await setForm(page, "full");
  await settled(page);

  const bar = page.getByTestId("title-bar");
  await expect(bar).toHaveAttribute("data-traffic-lights-inset", "true");
  await expect(bar).not.toHaveAttribute("data-fullscreen", "true");

  // Windowed macOS: start group begins at x = 84 px (after traffic lights).
  const windowedToggle = await rect(page, '[data-testid="chat-list-toggle"]');
  const windowedSearch = await rect(page, '[data-testid="chrome-search"]');
  expect(Math.round(windowedToggle.x)).toBe(84);
  expect(windowedSearch.x).toBeGreaterThan(windowedToggle.x + windowedToggle.w);

  // Enter native macOS fullscreen: start controls align left with normal 12 px inset.
  await setNativeFullscreen(page, true);
  await expect(bar).toHaveAttribute("data-fullscreen", "true");
  await expect(bar).toHaveAttribute("data-traffic-lights-inset", "false");
  await settled(page);

  const fsToggle = await rect(page, '[data-testid="chat-list-toggle"]');
  const fsSearch = await rect(page, '[data-testid="chrome-search"]');
  expect(Math.round(fsToggle.x)).toBe(12);
  expect(fsSearch.x).toBeGreaterThan(fsToggle.x + fsToggle.w);
  expect(fsToggle.w).toBeGreaterThanOrEqual(24);
  expect(fsToggle.h).toBeGreaterThanOrEqual(24);

  // Full-area chat stays padded and rounded below the 40 px title bar.
  expect(await rect(page, '[data-testid="companion"]')).toEqual({ x: 8, y: 40, w: W - 16, h: H - 48 });
  expect(await page.getByTestId("companion").evaluate((el) => getComputedStyle(el).borderTopLeftRadius)).toBe("16px");

  // Hit targets and drag region remain intact in native fullscreen.
  const regions = await page.evaluate(() => ({
    bar: getComputedStyle(document.querySelector('[data-testid="title-bar"]')!).getPropertyValue("-webkit-app-region"),
    toggle: getComputedStyle(document.querySelector('[data-testid="chat-list-toggle"]')!).getPropertyValue("-webkit-app-region"),
    search: getComputedStyle(document.querySelector('[data-testid="chrome-search"]')!).getPropertyValue("-webkit-app-region"),
  }));
  expect(regions).toEqual({ bar: "drag", toggle: "no-drag", search: "no-drag" });

  // Clicking the sidebar toggle and search button works at their left-aligned fullscreen positions.
  await page.getByTestId("chat-list-toggle").click();
  await expect(page.getByTestId("chat-rail-slot")).not.toHaveAttribute("data-open");
  await page.getByTestId("chat-list-toggle").click();
  await expect(page.getByTestId("chat-rail-slot")).toHaveAttribute("data-open", "true");
  await page.getByTestId("chrome-search").click();
  await expect(page.getByTestId("cmdk")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cmdk")).toHaveCount(0);

  // Narrow viewport in native fullscreen uses the compact 8 px start inset.
  await page.setViewportSize({ width: 640, height: 760 });
  await settled(page);
  expect(Math.round((await rect(page, '[data-testid="chat-list-toggle"]')).x)).toBe(8);

  // Exit native fullscreen: traffic-light inset (84 px) is cleanly restored.
  await page.setViewportSize({ width: W, height: H });
  await setNativeFullscreen(page, false);
  await expect(bar).not.toHaveAttribute("data-fullscreen", "true");
  await expect(bar).toHaveAttribute("data-traffic-lights-inset", "true");
  await settled(page);
  expect(Math.round((await rect(page, '[data-testid="chat-list-toggle"]')).x)).toBe(84);
});

test("native fullscreen aligns search control cleanly across Side and HUD modes in light and dark themes", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page);
  await setNativeFullscreen(page, true);
  await settled(page);

  for (const mode of ["side", "hidden"] as const) {
    await setForm(page, mode);
    await settled(page);
    expect(Math.round((await rect(page, '[data-testid="chrome-search"]')).x)).toBe(12);
    expect(await rect(page, '[data-testid="title-bar"]')).toEqual({ x: 0, y: 0, w: W, h: 40 });
  }

  // Toggle theme in native fullscreen: dark -> light -> dark keeps alignment and hit targets stable.
  await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./);
  await page.getByTestId("chrome-theme").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  expect(Math.round((await rect(page, '[data-testid="chrome-search"]')).x)).toBe(12);
  await page.getByTestId("chrome-theme").click();
  await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./);
  expect(Math.round((await rect(page, '[data-testid="chrome-search"]')).x)).toBe(12);
});
