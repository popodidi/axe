/**
 * The top banners in real Chromium (task 3822): an update offer is a
 * one-line pill in the chrome strip, between its start group (after the
 * traffic lights) and its end group (the profile and the strip's buttons),
 * clear of the chat card, at the narrowest window (560 px, Main's
 * `minWidth`), the owner's (about 640 px) and a wide one; the version is cut with an ellipsis when it
 * does not fit. A second pill sits beside it in the strip. Screenshots go
 * to the test output folder.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { UpdateState } from "../src/shared/updates";

const rect = async (l: Locator) => (await l.boundingBox())!;
const VERSION = "0.13.0-edge.170.95404e5";

type Lab = { lab: { api: { setUpdates: (p: Partial<UpdateState>) => void; setProfiles: (p: object) => void; profiles: { activation: object } } } };
const offer = (page: Page, phase: "available" | "ready" = "available") =>
  page.evaluate(
    ({ version, phase }) =>
      (window as unknown as Lab).lab.api.setUpdates({ phase, release: { version, channel: "edge", page: "https://example.invalid/r", schema: null } }),
    { version: VERSION, phase },
  );

/** One line, inside the strip, between its groups, above the chat card. */
const inBand = async (page: Page, pill: Locator) => {
  const b = await rect(pill);
  const strip = await rect(page.getByTestId("title-bar"));
  const search = await rect(page.getByTestId("chrome-search"));
  const profile = await rect(page.getByRole("button", { name: /^Profile:/ }));
  const card = await rect(page.getByTestId("hud-card"));
  expect(b.y).toBeGreaterThanOrEqual(strip.y);
  expect(b.y + b.height).toBeLessThanOrEqual(strip.y + strip.height);
  expect(Math.abs(b.y + b.height / 2 - (strip.y + strip.height / 2))).toBeLessThanOrEqual(1);
  expect(b.x).toBeGreaterThan(search.x + search.width);
  expect(b.x + b.width).toBeLessThan(profile.x);
  expect(b.y + b.height).toBeLessThan(card.y);
  // One line: no text box inside wraps.
  const wrapped = await pill.evaluate((el) => [...el.querySelectorAll("span, button")].filter((e) => e.getClientRects().length > 1).length);
  expect(wrapped).toBe(0);
  return b;
};

/** Horizontal gap between "Update" and the next visible glyph ("available"/"ready" or "v…"),
 * measured from rendered glyph bounds so flex-item leading-whitespace collapse cannot regress silently. */
const updateWordGap = (banner: Locator) =>
  banner.evaluate((el) => {
    const update = [...el.querySelectorAll("span")].find((s) => s.textContent === "Update");
    const next = update?.nextElementSibling as HTMLElement | null;
    if (!update || !next) return -1;
    const target = getComputedStyle(next).display === "none" ? (next.nextElementSibling as HTMLElement | null) : next;
    const text = target?.firstChild;
    if (!target || !text || text.nodeType !== Node.TEXT_NODE) return -1;
    const firstNonSpace = (text.textContent ?? "").search(/\S/);
    if (firstNonSpace < 0) return -1;
    const range = document.createRange();
    range.setStart(text, firstNonSpace);
    range.setEnd(text, firstNonSpace + 1);
    return range.getBoundingClientRect().left - update.getBoundingClientRect().right;
  });

test("a failed download and its retry are one line in the chrome strip", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  const banner = page.getByTestId("update-banner");
  for (const width of [560, 640, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [phase, end] of [["failed", "Retry"], ["downloading", "Downloading…"]] as const) {
      await page.evaluate(
        ({ version, phase }) =>
          (window as unknown as Lab).lab.api.setUpdates({
            mode: "signed",
            phase,
            release: { version, channel: "edge", page: "https://example.invalid/r", schema: null },
            failure: { count: 1, reason: "The connection was interrupted." },
          }),
        { version: VERSION, phase },
      );
      await expect(banner).toHaveAttribute("data-phase", phase);
      const b = await inBand(page, banner);
      const last = await rect(banner.getByText(end, { exact: true }));
      expect(last.x + last.width).toBeLessThanOrEqual(b.x + b.width);
    }
  }
});

for (const width of [560, 640, 1440]) {
  test(`an update banner is one line in the chrome strip at ${width} px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await page.getByTestId("hud-card").waitFor();
    await offer(page);
    const banner = page.getByTestId("update-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toHaveText(`Update available (v${VERSION})—Download DMG ↗`);
    const b = await inBand(page, banner);
    // The whole action shows; the version is cut at the narrowest window, whole when wide.
    const action = await rect(banner.getByRole("button", { name: "Download DMG ↗" }));
    expect(action.x + action.width).toBeLessThanOrEqual(b.x + b.width);
    const version = banner.getByTestId("update-version");
    const cut = await version.evaluate((el) => el.scrollWidth > el.clientWidth);
    if (width === 560 || width === 1440) expect(cut).toBe(width === 560);
    // The word "Update" and the start of the version (or all of it) show.
    const v = await rect(version);
    expect(v.width).toBeGreaterThanOrEqual(24);
    expect(v.x + v.width).toBeLessThanOrEqual(action.x);
    expect(await banner.getByText("Update", { exact: true }).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    // Visible word space between "Update" and "available" (wide) or "v…" (compact).
    expect(await updateWordGap(banner)).toBeGreaterThanOrEqual(2);
    // Wide: centred on the window.
    if (width >= 1000) expect(Math.abs(b.x + b.width / 2 - width / 2)).toBeLessThanOrEqual(1);
    await page.mouse.move(5, 300);
    await page.screenshot({ path: info.outputPath(`update-banner-${width}.png`), clip: { x: 0, y: 0, width, height: 220 } });
  });
}

test("a second pill sits beside the first, both one line in the strip", async ({ page }, info) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto("/");
  await page.getByTestId("hud-card").waitFor();
  await offer(page, "ready");
  await page.evaluate(() => {
    const api = (window as unknown as Lab).lab.api;
    api.setProfiles({ activation: { ...api.profiles.activation, core: { runs: 2 } } });
  });
  const core = await inBand(page, page.getByTestId("core-update"));
  const updateBanner = page.getByTestId("update-banner");
  const update = await inBand(page, updateBanner);
  expect(update.x).toBeGreaterThanOrEqual(core.x + core.width);
  expect(await updateWordGap(updateBanner)).toBeGreaterThanOrEqual(2);
  await page.mouse.move(5, 300);
  await page.screenshot({ path: info.outputPath("banners-two-900.png"), clip: { x: 0, y: 0, width: 900, height: 220 } });
});
