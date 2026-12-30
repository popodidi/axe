import { expect, type Locator } from "@playwright/test";

/**
 * Brings the mouse to `at`, inside a stored HTML page's frame, and waits until
 * it is there. The frame is a process of its own: for a moment after it shows,
 * the browser still sends what happens over it to the window around it, and a
 * click there is lost. A person's mouse crosses the window on its way; one that
 * jumps from a chip into the frame leaves the window thinking it is still on
 * the chip, whose card then opens and takes the next Esc.
 */
export async function reached(at: Locator) {
  await at.page().mouse.move(1, 1);
  await expect
    .poll(async () => {
      await at.hover();
      return at.evaluate((e) => e.matches(":hover"));
    })
    .toBe(true);
}
