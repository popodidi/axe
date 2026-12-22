/**
 * Tuple placement in real Chromium (tasks 4143, 4275, 4334, `?state=canvas&placement=1`),
 * read-only: cos's status line shows the (node, runtime) tuple its next wake
 * picks now, the whole chain in a card on hover and on keyboard focus, and task 4101's pane its pinned node and `waiting for
 * mac`. Screenshots in Dark and Light go to the test output folder for the
 * gallery.
 */
import { expect, test } from "@playwright/test";

type Lab = { lab: { api: { setAppSettings(s: { theme: string }): Promise<unknown> } } };

for (const theme of ["light", "dark"] as const)
  test(`placement in the status line and the task pane (${theme})`, async ({ page }, info) => {
    await page.goto("/?state=canvas&placement=1");
    await page.evaluate((t) => {
      localStorage.clear();
      void (window as unknown as Lab).lab.api.setAppSettings({ theme: t });
    }, theme);
    if (theme === "light") await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    else await expect(page.locator("html")).not.toHaveAttribute("data-theme", "light");
    const line = page.getByTestId("bot-placement");
    await expect(line.getByRole("listitem")).toHaveText(["vm/claude-1livenow"]);
    await expect(line).not.toContainText("6f1c2a3b");
    // One line, nothing past its edge.
    const status = page.getByTestId("bot-status");
    expect(await status.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.mouse.move(5, 5);
    await status.screenshot({ path: info.outputPath(`desktop-status-placement-${theme}.png`) });
    const now = page.getByTestId("bot-placement-now");
    const chain = ["mac/claude-1offline", "vm/claude-1livenow", "vm/codex-1out: limited", "mac/codex-1draining"];
    await now.hover();
    const card = page.getByRole("tooltip");
    await expect(card.getByRole("listitem")).toHaveText(chain);
    await expect(card).not.toContainText("6f1c2a3b");
    await expect(page.locator("[data-starting-style]")).toHaveCount(0);
    const box = (await status.boundingBox())!;
    const cardBox = (await card.boundingBox())!;
    await page.screenshot({
      path: info.outputPath(`desktop-status-chain-card-${theme}.png`),
      clip: { x: Math.min(box.x, cardBox.x) - 16, y: cardBox.y - 16, width: Math.max(box.width, cardBox.width) + 32, height: box.y + box.height - cardBox.y + 32 },
    });
    await page.mouse.move(5, 5);
    await expect(card).toHaveCount(0);
    // Keyboard focus opens it too; Esc closes it.
    await now.focus();
    await expect(card.getByRole("listitem")).toHaveText(chain);
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await now.blur();
    // Too narrow for the tuple: it drops out of view whole, never cut mid-word.
    const fits = async (w: number) => {
      await status.evaluate((el, px) => ((el as HTMLElement).style.maxWidth = `${px}px`), w);
      const place = (await line.boundingBox())!;
      const tuple = (await now.boundingBox())!;
      expect(await status.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      const shown = tuple.y < place.y + place.height && tuple.y + tuple.height > place.y;
      if (shown) {
        expect(tuple.x + tuple.width).toBeLessThanOrEqual(place.x + place.width + 0.5);
        expect([tuple.y, tuple.y + tuple.height]).toEqual([place.y, place.y + place.height]);
      }
      return shown;
    };
    expect(await fits(400)).toBe(true);
    if (theme === "dark") await status.screenshot({ path: info.outputPath("desktop-status-narrow-before.png") });
    expect(await fits(150)).toBe(false);
    if (theme === "dark") await status.screenshot({ path: info.outputPath("desktop-status-narrow.png") });
    await status.evaluate((el) => ((el as HTMLElement).style.maxWidth = ""));
    await page.getByRole("link", { name: "Task 4101" }).click({ modifiers: ["Meta"] });
    const pane = page.locator('[data-component-id="axe.task"]').first();
    const node = pane.locator('[data-testid^="task-node-"]');
    await expect(node).toHaveAttribute("data-placement", "pinned");
    await expect(node).toHaveText("Nodemac pinnedwaiting for mac");
    await expect(page.locator("[data-animating]")).toHaveCount(0);
    await page.mouse.move(5, 5);
    await page.screenshot({ path: info.outputPath(`desktop-placement-${theme}.png`) });
    await pane.screenshot({ path: info.outputPath(`desktop-task-node-${theme}.png`) });
  });
