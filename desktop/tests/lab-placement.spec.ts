/**
 * Tuple placement in real Chromium (tasks 4143, 4275, `?state=canvas&placement=1`),
 * read-only: cos's status line shows the (node, runtime) tuples its next wake
 * tries with the one it picks now, and task 4101's pane its pinned node and `waiting for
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
    await expect(line.getByRole("listitem")).toHaveText(["mac/claude-1offline", "vm/claude-1livenow"]);
    await expect(line).not.toContainText("6f1c2a3b");
    await page.mouse.move(5, 5);
    await page.getByTestId("bot-status").screenshot({ path: info.outputPath(`desktop-status-placement-${theme}.png`) });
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
