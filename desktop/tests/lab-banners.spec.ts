/**
 * The top banners in real Chromium (task 3822): an update offer is one
 * line, a pill in the title-bar row level with the profile pill, between
 * the traffic lights and the profile pill, clear of the chat card, at the
 * narrowest window (560 px, Main's `minWidth`) and a wide one; the version
 * is cut with an ellipsis when it does not fit. A second banner stacks
 * under it. Screenshots go to the test output folder.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { UpdateState } from "../src/shared/updates";

const rect = async (l: Locator) => (await l.boundingBox())!;
/** The macOS traffic lights end about 72 px in (hiddenInset). */
const LIGHTS = 72;
const VERSION = "0.13.0-edge.170.95404e5";

type Lab = { lab: { api: { setUpdates: (p: Partial<UpdateState>) => void; setProfiles: (p: object) => void; profiles: { activation: object } } } };
const offer = (page: Page, phase: "available" | "ready" = "available") =>
  page.evaluate(
    ({ version, phase }) =>
      (window as unknown as Lab).lab.api.setUpdates({ phase, release: { version, channel: "edge", page: "https://example.com/r", schema: null } }),
    { version: VERSION, phase },
  );

for (const width of [560, 1440]) {
  test(`an update banner is one line in the title-bar row at ${width} px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await offer(page);
    const banner = page.getByTestId("update-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toHaveText(`Update available (v${VERSION})—Download DMG ↗`);
    const b = await rect(banner);
    const pill = await rect(page.getByRole("button", { name: /^Profile:/ }));
    const card = await rect(page.getByTestId("hud-card"));
    // One line: the pill's own height, level with the profile pill.
    expect(Math.round(b.height)).toBe(Math.round(pill.height));
    expect(Math.abs(b.y + b.height / 2 - (pill.y + pill.height / 2))).toBeLessThanOrEqual(1);
    for (const t of ["Update available (", "Download DMG ↗"]) {
      const lines = await banner.getByText(t, { exact: false }).first().evaluate((el) => el.getClientRects().length);
      expect(lines).toBe(1);
    }
    // Between the traffic lights and the profile pill, above the chat card.
    expect(b.x).toBeGreaterThan(LIGHTS);
    expect(b.x + b.width).toBeLessThan(pill.x);
    expect(b.y + b.height).toBeLessThan(card.y);
    // The whole action shows; the version is cut only when narrow.
    const action = await rect(banner.getByRole("button", { name: "Download DMG ↗" }));
    expect(action.x + action.width).toBeLessThanOrEqual(b.x + b.width);
    const cut = await banner.getByTestId("update-version").evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(cut).toBe(width < 700);
    // Wide: centred on the window.
    if (width >= 1000) expect(Math.abs(b.x + b.width / 2 - width / 2)).toBeLessThanOrEqual(1);
    await page.mouse.move(5, 5);
    await page.screenshot({ path: info.outputPath(`update-banner-${width}.png`), clip: { x: 0, y: 0, width, height: 260 } });
  });
}

test("a second banner stacks under the first, both inside the row's columns", async ({ page }, info) => {
  await page.setViewportSize({ width: 560, height: 900 });
  await page.goto("/");
  await offer(page, "ready");
  await page.evaluate(() => {
    const api = (window as unknown as Lab).lab.api;
    api.setProfiles({ activation: { ...api.profiles.activation, core: { runs: 2 } } });
  });
  const update = await rect(page.getByTestId("update-banner"));
  const core = await rect(page.getByTestId("core-update"));
  const pill = await rect(page.getByRole("button", { name: /^Profile:/ }));
  expect(Math.round(core.height)).toBe(Math.round(pill.height));
  expect(update.y).toBeGreaterThanOrEqual(core.y + core.height);
  for (const r of [core, update]) {
    expect(r.x).toBeGreaterThan(LIGHTS);
    expect(r.x + r.width).toBeLessThan(pill.x);
  }
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("banners-stacked-560.png"), clip: { x: 0, y: 0, width: 560, height: 260 } });
});
