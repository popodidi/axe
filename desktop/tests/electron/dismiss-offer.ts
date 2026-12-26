import { expect, type ElectronApplication } from "@playwright/test";

/** Answers the notifications offer with Not now: it lies over the canvas and
 * the chat, in the window's page or, above a native pane, in the cards' own view. */
export async function dismissOffer(app: ElectronApplication) {
  await expect(async () => {
    for (const page of app.windows()) {
      const button = page.getByTestId("notify-offer").getByRole("button", { name: "Not now" });
      if (await button.isVisible().catch(() => false)) return button.click({ timeout: 1000 });
    }
    throw new Error("no notifications offer yet");
  }).toPass({ timeout: 30_000 });
}
