import { _electron as electron, expect, test } from "@playwright/test";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";

test("an unpaired bot's retro can be rated and dismissed in Desktop", async () => {
  const axe = new LocalAxe();
  await axe.start();
  try {
    axe.cli("bot", "add", "atlas");
    axe.cli("bot", "set", "atlas", "--retro", "off", "--retro-delivery", "desktop", "--why", "manual test");
    for (const [i, [title, question]] of [
      ["Archive the old reports", "Keep a copy for next quarter?"],
      ["Choose a release window", "Is Friday morning a good time?"],
      ["Review the new dashboard", "Which charts belong on the overview?"],
    ].entries()) {
      axe.cli("task", "add", "--title", title, "--owner", "bot:atlas");
      axe.cli("task", "escalate", String(i + 1), "--blocked", question, "--resolver", "owner: decide", "--resume", "decided", "--class", "decision");
    }
    axe.cli("ask", "retro", "--bot", "atlas");
    const app = await electron.launch({
      args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: join(axe.dir, "desktop-home"),
        DISPLAY: process.env.DISPLAY ?? "",
        XAUTHORITY: process.env.XAUTHORITY ?? "",
        AXE_SERVER: axe.url,
        AXE_TOKEN_FILE: join(axe.dir, "no-token"),
        AXE_DESKTOP_USER_DATA: join(axe.dir, "user-data"),
      },
    });
    try {
      const page = await app.firstWindow();
      const card = page.getByRole("region", { name: "Weekly retro" });
      await expect(card).toBeVisible({ timeout: 30_000 });
      const offer = page.getByTestId("notify-offer").getByRole("button", { name: /Not now|Dismiss/i });
      if (await offer.isVisible()) await offer.click();
      if (await page.getByTestId("hud").getAttribute("data-form") !== "full") await page.getByTestId("chrome-chat-layout").click();
      const ask = card.getByRole("group", { name: /dashboard/ });
      await ask.getByRole("button", { name: "Needed" }).click();
      await expect(ask.getByRole("button", { name: "Needed" })).toHaveAttribute("aria-pressed", "true");
      await expect(card).toContainText("1 of 3 rated");
      for (const theme of ["light", "dark"]) {
        const toggle = page.getByTestId("chrome-theme");
        if ((await toggle.getAttribute("aria-label")) === `Switch to ${theme} theme`) await toggle.click();
        await expect(card).toBeVisible();
        if (process.env.AXE_CAPTURE_GALLERY_DIR) {
          await page.mouse.move(5, 5);
          await page.waitForTimeout(400);
          await card.locator("xpath=ancestor::article").screenshot({ path: join(process.env.AXE_CAPTURE_GALLERY_DIR, `retro-${theme}.png`) });
        }
      }
      await card.getByRole("button", { name: "Dismiss" }).click();
      await expect(card).toContainText("Dismissed");
      await expect(card.getByRole("button")).toHaveCount(0);
    } finally {
      await app.close();
    }
  } finally {
    axe.stop();
  }
});
