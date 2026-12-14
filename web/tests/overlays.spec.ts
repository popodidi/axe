import { test, expect, type Page, type Route } from "@playwright/test";
import { mockDesk, notice } from "./fixtures";

// The shared floating layers (@axe-os/ui, packages/ui): a Dialog traps
// focus and returns it to its opener, Esc closes only the topmost layer,
// toasts stack (at most 3) above dialogs and follow reduced motion, and a
// confirm never moves a table column. Synthetic fixtures only.

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE",
  "Access-Control-Allow-Headers": "Content-Type",
};
const token = (id: number, label: string) => ({
  id,
  principal: "owner",
  kind: "api_key",
  label,
  role_override: null,
  run_id: null,
  context_id: null,
  expires_at: null,
  last_used_at: "2026-12-12T08:00:00Z",
  revoked_at: null,
  created_at: "2026-12-10T09:00:00Z",
});

async function mockAccess(page: Page) {
  const reply = (route: Route, json: unknown, status = 200) => route.fulfill({ status, json, headers: cors });
  await mockDesk(page);
  const tokens = [token(3, "co-located node"), token(4, "laptop"), token(5, "grafana writer with a long label")];
  await page.route(/^http:\/\/axe\.test\/api\/iam\//, (route) => reply(route, { bindings: [] }));
  await page.route(/^http:\/\/axe\.test\/api\/tokens(\/\d+)?(\?.*)?$/, (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (req.method() === "DELETE") {
      const id = Number(new URL(req.url()).pathname.split("/").pop());
      tokens.splice(
        tokens.findIndex((t) => t.id === id),
        1,
      );
      return reply(route, {});
    }
    return reply(route, { tokens, current: null, access: [] });
  });
  await page.goto("/access?server=http://axe.test");
  const card = page.getByRole("region", { name: "API Keys & Sessions" });
  await expect(card.locator("[data-token='3']")).toBeVisible();
  return card;
}

const inside = (page: Page, selector: string) =>
  page.evaluate((s) => !!document.activeElement?.closest(s), selector);

test("a dialog traps Tab and Shift+Tab, closes on Esc and returns focus", async ({ page }) => {
  const card = await mockAccess(page);
  const open = card.getByRole("button", { name: "Create API key…" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "New API key" });
  await expect(dialog).toBeVisible();
  // Focus starts inside (the label field) and never leaves while it is open.
  await expect(dialog.getByRole("textbox", { name: "Label for the new key" })).toBeFocused();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    // Polled: wrapping passes through a focus guard that moves focus back in.
    await expect.poll(() => inside(page, '[role="dialog"]')).toBe(true);
  }
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Shift+Tab");
    await expect.poll(() => inside(page, '[role="dialog"]')).toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
});

test("Esc closes the topmost layer only: a menu, then its pane", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await mockDesk(page);
  await page.goto("/tasks/3?server=http://axe.test");
  const pane = page.locator("#task-detail");
  await expect(pane.getByRole("heading", { level: 2 }).first()).toBeVisible();
  const menuButton = pane.getByRole("button", { name: "Task actions" });
  await menuButton.click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["Copy link", "Copy ID", "Open latest run log"]);
  // Arrow keys move through the items.
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(menuButton).toBeFocused();
  await expect(page).toHaveURL(/\/tasks\/3/);
  await expect(pane).toBeVisible();
  // The next Esc is the pane's.
  await page.keyboard.press("Escape");
  await expect(page).not.toHaveURL(/\/tasks\/3/);
});

for (const motion of ["reduce", "no-preference"] as const)
  test(`toasts stack at most 3, above a dialog (${motion} motion)`, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.emulateMedia({ reducedMotion: motion });
    await mockDesk(page);
    await page.goto("/tasks/3?server=http://axe.test");
    const pane = page.locator("#task-detail");
    const copyId = async () => {
      await pane.getByRole("button", { name: "Task actions" }).click();
      await page.getByRole("menuitem", { name: "Copy ID" }).click();
    };
    for (let i = 0; i < 4; i++) await copyId();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("3");
    const stack = page.getByRole("region", { name: "Notifications" });
    // Four copies, three shown: the oldest left the stack.
    await expect(stack.locator('[data-kind="success"]:not([data-limited])')).toHaveCount(3);
    const toast = stack.locator('[data-kind="success"]:not([data-limited])').first();
    const duration = await toast.evaluate((el) => getComputedStyle(el).transitionDuration);
    if (motion === "reduce") expect(duration.split(",").every((d) => parseFloat(d) === 0)).toBe(true);
    else expect(duration.split(",").some((d) => parseFloat(d) > 0)).toBe(true);
    // Toasts sit above a dialog: the topmost element at a toast's centre is
    // the toast, with the run log open under it.
    await pane.getByRole("button", { name: "Task actions" }).click();
    await page.getByRole("menuitem", { name: "Open latest run log" }).click();
    await expect(page.getByRole("dialog", { name: "Run log" })).toBeVisible();
    const box = (await toast.boundingBox())!;
    expect(
      await page.evaluate(
        ([x, y]) => !!document.elementFromPoint(x, y)?.closest('[data-kind="success"]'),
        [box.x + box.width / 2, box.y + box.height / 2],
      ),
    ).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`toast-over-dialog-${motion}.png`) });
  });

for (const width of [1440, 1024, 768, 390])
  for (const theme of ["dark", "light"] as const)
    test(`revoke confirms in an AlertDialog with no column jump at ${width} (${theme})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      if (theme === "light") await page.addInitScript(() => localStorage.setItem("axe-theme", "light"));
      const card = await mockAccess(page);
      // Handles, not role locators: the page behind a modal is aria-hidden.
      const heads = await card.locator("thead th").elementHandles();
      const widths = async () => Promise.all(heads.map(async (h) => (await h.boundingBox())?.width ?? 0));
      const before = await widths();
      await card.locator("[data-token='4']").getByRole("button", { name: "Revoke…" }).click();
      const ask = page.getByRole("alertdialog", { name: "Revoke laptop?" });
      await expect(ask).toBeVisible();
      await expect(ask.getByRole("button", { name: "Revoke", exact: true })).toBeVisible();
      expect(await widths()).toEqual(before);
      // No horizontal overflow with the dialog open; on a phone it docks to
      // the bottom with touch-height buttons.
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const confirm = (await ask.getByRole("button", { name: "Revoke", exact: true }).boundingBox())!;
      if (width === 390) {
        expect(confirm.height).toBeGreaterThanOrEqual(44);
        const dialogBox = (await ask.boundingBox())!;
        expect(dialogBox.y + dialogBox.height).toBeGreaterThan(900 - 24);
      }
      await page.screenshot({ path: test.info().outputPath(`access-revoke-${theme}-${width}.png`) });
      await ask.getByRole("button", { name: "Revoke", exact: true }).click();
      await expect(ask).toBeHidden();
      await expect(notice(page, "Revoked api key laptop.")).toBeVisible();
      await expect(card.locator("[data-token='4']")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
