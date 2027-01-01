import { expect, test } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const SHOTS = process.env.SYNC_SHOTS_DIR || "";

test("quiet sync states beside the server name: live, updating, offline, menu, blocked; dark, light and large text", async ({ page }) => {
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  await page.setViewportSize({ width: 1200, height: 760 });
  await page.goto("/?theme=dark");
  const pill = page.locator('[data-control="profile-menu"]');
  await expect(pill).toBeVisible();

  const shoot = async (name: string) => {
    if (!SHOTS) return;
    await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  };

  for (const mode of ["dark", "light", "large"] as const) {
    await page.goto("/");
    await expect(pill).toBeVisible();
    if (mode === "dark" || mode === "large") {
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
        document.documentElement.style.colorScheme = "dark";
      });
    } else {
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "light";
        document.documentElement.style.colorScheme = "light";
      });
    }
    if (mode === "large") {
      await page.addStyleTag({ content: "html { font-size: 20px !important; }" });
    }

    // 1. Live: green dot, no status text beside server name, no Reconnecting in chat header.
    await page.evaluate(() => {
      const { api } = (window as unknown as { lab: { api: { setConn: (p: unknown) => void; setSync: (p: unknown) => void } } }).lab;
      api.setConn({ status: "connected", host: "axe.local" });
      api.setSync({ phase: "live", updatedAt: Date.now(), waiting: 0, nextTryAt: null, reason: undefined });
    });
    await expect(pill).not.toContainText("Updating…");
    await expect(pill).not.toContainText("Offline");
    await shoot(`desktop-live-${mode}`);

    // 2. Catching up (> 2 s): "Updating…" beside server name, none in chat header.
    await page.evaluate(() => {
      const { api } = (window as unknown as { lab: { api: { setConn: (p: unknown) => void; setSync: (p: unknown) => void } } }).lab;
      api.setConn({ status: "reconnecting", host: "axe.local" });
      api.setSync({ phase: "updating", updatedAt: Date.now() - 60_000, waiting: 0, nextTryAt: null, reason: undefined });
    });
    await expect(pill).toContainText("Updating…");
    await expect(page.locator('[data-testid="hud"]')).not.toContainText("Reconnecting…");
    await shoot(`desktop-updating-${mode}`);

    // 3. Offline (> 5 s): "Offline · updated 14m ago", loaded chat stays visible, live marks stop.
    await page.evaluate(() => {
      const { api } = (window as unknown as { lab: { api: { setConn: (p: unknown) => void; setSync: (p: unknown) => void } } }).lab;
      api.setConn({ status: "offline", host: "axe.local" });
      api.setSync({ phase: "offline", updatedAt: Date.now() - 14 * 60_000, waiting: 1, nextTryAt: Date.now() + 8_000, reason: undefined });
    });
    await expect(pill).toContainText("Offline · updated 14m ago");
    await expect(page.locator('[data-testid="chat-surface"]')).toBeVisible();
    await shoot(`desktop-offline-${mode}`);

    // 4. Open menu while offline: shows "Can't reach", last updated, next try, "Try now".
    await pill.click();
    await expect(page.getByText(/Can't reach/)).toBeVisible();
    await expect(page.getByText("Try now")).toBeVisible();
    await page.waitForTimeout(250);
    await shoot(`desktop-menu-${mode}`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    // 5. Blocked (signed out): amber text beside server name.
    await page.evaluate(() => {
      const { api } = (window as unknown as { lab: { api: { setConn: (p: unknown) => void; setSync: (p: unknown) => void } } }).lab;
      api.setConn({ status: "unauthorized", host: "axe.local", detail: "The server rejected this API key." });
      api.setSync({ phase: "blocked", updatedAt: Date.now() - 14 * 60_000, waiting: 0, nextTryAt: null, reason: "signed_out" });
    });
    await expect(pill).toContainText("Sign in again");
    await shoot(`desktop-blocked-${mode}`);
  }
});
