import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Holds the writes (any method but GET and OPTIONS) matching `url` until
 * `release()`, so a test can see the control's pending state; then they go
 * on to the routes registered before (the spec's mocks).
 */
export async function holdWrites(page: Page, url: RegExp) {
  let open: () => void = () => {};
  let gate = new Promise<void>((r) => (open = r));
  await page.route(url, async (route) => {
    if (!["GET", "OPTIONS"].includes(route.request().method())) await gate;
    await route.fallback();
  });
  return {
    release() {
      open();
      gate = new Promise<void>((r) => (open = r));
    },
  };
}

/** The pressed Button waits on the server: busy (spinner, aria-busy, inert). */
export async function expectBusy(button: Locator) {
  await expect(button).toHaveAttribute("aria-busy", "true");
  await expect(button).toHaveAttribute("data-busy", "true");
}

/** Back to normal once the write answered. */
export async function expectSettled(button: Locator) {
  await expect(button).not.toHaveAttribute("aria-busy", "true");
  await expect(button).not.toHaveAttribute("data-busy", "true");
}
