import { expect, type Locator } from "@playwright/test";

/**
 * Waits until the mouse reaches `at`, inside a stored HTML page's frame. The
 * frame is a process of its own: for a moment after it shows, the browser
 * still sends what happens over it to the window around it, and a click there
 * is lost.
 */
export const reached = (at: Locator) =>
  expect
    .poll(async () => {
      await at.hover();
      return at.evaluate((e) => e.matches(":hover"));
    })
    .toBe(true);
