/**
 * Canvas tab reorder in real Chromium (1440 × 900), light and dark: a press
 * without movement selects; a drag past the threshold lifts the row, shows a
 * thin insertion line and drops the tab in its new slot (no pane opens, the
 * rail stays below the window drag band); Alt+Arrow moves the focused tab;
 * the order survives a reload. Each step saves a screenshot in the test's
 * output folder.
 */
import { expect, test, type Page } from "@playwright/test";

type LabWorkspace = {
  getState: () => {
    tabs: { id: string; root: unknown }[];
    activeTabId: string;
    panes: Record<string, unknown>;
    openPaneInNewTab: (input: { componentId: string; bindings: Record<string, unknown> }) => { ok: boolean };
    setTabRailPlacement: (p: "top" | "left" | "right" | "bottom") => void;
  };
};


const tabIds = (page: Page) =>
  page.evaluate(() => (window as unknown as { lab: { workspace: LabWorkspace } }).lab.workspace.getState().tabs.map((t) => t.id));
const settled = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));

// `?state=canvas` has synthetic docs and tasks, and saves the workspace in
// localStorage as Main saves workspaces.json.
async function openWithTabs(page: Page, theme: "light" | "dark", placement: "left" | "top") {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?state=canvas");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByLabel("Message", { exact: true }).waitFor();
  await page.evaluate(
    ({ theme, placement }) => {
      document.documentElement.dataset.theme = theme;
      const w = (window as unknown as { lab: { workspace: LabWorkspace } }).lab.workspace.getState();
      w.openPaneInNewTab({ componentId: "axe.doc", bindings: { path: "guides/release-checklist.md" } });
      w.openPaneInNewTab({ componentId: "axe.task", bindings: { taskId: 4101 } });
      w.openPaneInNewTab({ componentId: "axe.doc", bindings: { path: "guides/architecture.md" } });
      w.openPaneInNewTab({ componentId: "axe.task", bindings: { taskId: 4102 } });
      w.setTabRailPlacement(placement);
    },
    { theme, placement },
  );
  await expect(page.getByTestId("canvas-tab-rail")).toBeVisible();
  await settled(page);
}

const center = async (page: Page, id: string) => {
  const r = (await page.getByTestId(`canvas-tab-${id}`).boundingBox())!;
  return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
};

for (const theme of ["light", "dark"] as const) {
  test(`drag and keyboard reorder in the left rail (${theme})`, async ({ page }) => {
    await openWithTabs(page, theme, "left");
    const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${theme}-${name}.png`) });
    const [t1, t2, t3, t4] = await tabIds(page);
    const paneCount = await page.evaluate(
      () => Object.keys((window as unknown as { lab: { workspace: LabWorkspace } }).lab.workspace.getState().panes).length,
    );
    // The rail sits below the 40px window drag band.
    const rail = (await page.getByTestId("canvas-tab-rail").boundingBox())!;
    expect(rail.y).toBeGreaterThanOrEqual(40);
    await shot("1-before");

    // A press with a 2px wobble is a click: it selects, nothing moves.
    const a = await center(page, t1);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(a.x + 2, a.y + 1);
    await page.mouse.up();
    await expect(page.getByTestId(`canvas-tab-${t1}`)).toHaveAttribute("aria-selected", "true");
    expect(await tabIds(page)).toEqual([t1, t2, t3, t4]);

    // Drag the first row between the third and the fourth.
    const c3 = await center(page, t3);
    const c4 = await center(page, t4);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(a.x, a.y + 6, { steps: 2 });
    await page.mouse.move(a.x, (c3.y + c4.y) / 2 + 2, { steps: 8 });
    const dragged = page.getByTestId(`canvas-tab-${t1}`);
    await expect(dragged).toHaveAttribute("data-dragging", "");
    const line = page.getByTestId("canvas-tab-drop-line");
    await expect(line).toBeVisible();
    const lineBox = (await line.boundingBox())!;
    expect(lineBox.height).toBeLessThanOrEqual(2.5);
    // The line sits in the gap between the third and fourth rows.
    expect(Math.abs(lineBox.y + lineBox.height / 2 - (c3.y + c3.h / 2 + c4.y - c4.h / 2) / 2)).toBeLessThan(2);
    expect(Number(await dragged.evaluate((el) => getComputedStyle(el).opacity))).toBeLessThan(1);
    // Others hold still while dragging (no layout jump).
    expect((await center(page, t3)).y).toBe(c3.y);
    await shot("2-mid-drag");
    await page.mouse.up();
    await settled(page);
    expect(await tabIds(page)).toEqual([t2, t3, t1, t4]);
    await expect(line).toHaveCount(0);
    await expect(dragged).toHaveAttribute("aria-selected", "true");
    // Dropping never opens a pane.
    expect(
      await page.evaluate(() => Object.keys((window as unknown as { lab: { workspace: LabWorkspace } }).lab.workspace.getState().panes).length),
    ).toBe(paneCount);
    await shot("3-after-drop");

    // Option/Alt+Up moves the focused tab and keeps focus on it.
    await dragged.focus();
    await page.keyboard.press("Alt+ArrowUp");
    await settled(page);
    expect(await tabIds(page)).toEqual([t2, t1, t3, t4]);
    await expect(dragged).toBeFocused();

    // Escape mid-drag cancels.
    const b = await center(page, t4);
    await page.mouse.move(b.x, b.y);
    await page.mouse.down();
    await page.mouse.move(b.x, b.y - 60, { steps: 6 });
    await expect(line).toBeVisible();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await settled(page);
    expect(await tabIds(page)).toEqual([t2, t1, t3, t4]);
  });
}

test("a top tab strip reorders horizontally and the order survives a reload", async ({ page }) => {
  await openWithTabs(page, "dark", "top");
  const [t1, t2, t3, t4] = await tabIds(page);
  const a = await center(page, t4);
  const c1 = await center(page, t1);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(c1.x - 10, a.y, { steps: 10 });
  const lineBox = (await page.getByTestId("canvas-tab-drop-line").boundingBox())!;
  expect(lineBox.width).toBeLessThanOrEqual(2.5);
  await page.screenshot({ path: test.info().outputPath("dark-top-mid-drag.png") });
  await page.mouse.up();
  await settled(page);
  expect(await tabIds(page)).toEqual([t4, t1, t2, t3]);

  await page.reload();
  await expect(page.getByTestId("canvas-tab-rail")).toBeVisible();
  expect(await tabIds(page)).toEqual([t4, t1, t2, t3]);
});
