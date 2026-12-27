import type { ElectronApplication } from "@playwright/test";

/** Not now to the notifications offer, before it shows or after: a bot's
 * first answer or a first task brings it up, and it would lie over the canvas
 * and the chat (in the window's page or, above a native pane, in the cards'
 * own view). */
export async function dismissOffer(app: ElectronApplication) {
  type Api = { setAppSettings?(p: object): Promise<unknown> };
  for (const page of app.windows())
    await page.evaluate(() => (window as unknown as { axe?: Api }).axe?.setAppSettings?.({ notifications: { offerDismissed: true } })).catch(() => {});
  // An offer that Main had made already still arrives.
  for (const end = Date.now() + 500; Date.now() < end; await new Promise((r) => setTimeout(r, 50)))
    for (const page of app.windows()) {
      const button = page.getByTestId("notify-offer").getByRole("button", { name: "Not now" });
      // The setting above may take it away first.
      if (await button.isVisible().catch(() => false)) await button.click({ timeout: 1000 }).catch(() => {});
    }
}
