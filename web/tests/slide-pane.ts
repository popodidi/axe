import { expect, type Locator, type Page } from "@playwright/test";

// The one side-panel motion (components/dashboard/slide-pane.tsx), checked
// the same way for every panel: it is a SlidePane, opens through enter ->
// opening -> rest with the task pane's 275ms layout transition and 160ms
// content entrance, and closes inert through closing, then unmounts. Call
// `page.clock.install()` before the page loads; the clock is paused here so
// each phase can be read.
export async function expectSlide(
  page: Page,
  pane: Locator,
  open: () => Promise<unknown>,
  close: () => Promise<unknown>,
  variant: "inline" | "overlay" = "inline",
) {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await open();
  await expect(pane).toHaveAttribute("data-slide-pane", variant);
  await expect(pane).toHaveAttribute("data-phase", "enter");
  await page.clock.runFor(20);
  await expect(pane).toHaveAttribute("data-phase", "opening");
  const motion = await pane.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      property: cs.transitionProperty,
      duration: cs.transitionDuration.split(", ")[0],
      easing: cs.transitionTimingFunction.split(/,\s*(?![^(]*\))/)[0],
      content: getComputedStyle(el.firstElementChild!).animationName,
      contentDuration: getComputedStyle(el.firstElementChild!).animationDuration,
    };
  });
  expect(motion.property).toBe(variant === "inline" ? "width, min-width, padding" : "transform");
  expect(motion.duration).toBe("0.275s");
  expect(motion.easing).toBe("cubic-bezier(0.2, 0.8, 0.2, 1)");
  expect(motion.content).toMatch(/content-in/);
  expect(motion.contentDuration).toBe("0.16s");
  await page.clock.runFor(300);
  await expect(pane).not.toHaveAttribute("data-phase", /.+/);
  await expect(pane).not.toHaveAttribute("inert", "");
  await close();
  await expect(pane).toHaveAttribute("data-phase", "closing");
  await expect(pane).toHaveAttribute("inert", "");
  await page.clock.runFor(300);
  await expect(pane).toHaveCount(0);
}
