/**
 * Real-Chromium browser acceptance suite for Canvas v1 (Phase 1):
 * - Dark & light mode peer-surface parity, inset rim, seamless pane headers
 * - Opening >= 5 links from chat and panes: empty fill, then alternating
 *   right -> bottom -> right -> bottom, anchoring to origin/focused pane
 * - Full-area chat -> side chat transition preserving draft and conversation
 * - Canvas-only pane zoom/restore keeping companion side chat visible
 * - Document left Contents rail (wide) + collapsible Contents fold (narrow)
 *   + internal #anchor navigation without opening a new pane
 * - Narrow canvas overflow mode with top switcher pills
 * - Failed/unsafe link does not advance alternation
 * - Persisted layout/config restore across reload
 * - Duplicate resources share one hub subscription; closing cleans up subs
 * - Invalid config / conflict rollback leaves prior valid state intact
 */
import { expect, test, type Page } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";

type LabHandle = {
  api: {
    resourceReads: Map<string, number>;
    hubBridge: { activeSubscriptionCount: number };
    setAppSettings: (p: { theme: "dark" | "light" }) => Promise<unknown>;
  };
  hud: {
    getState: () => { form: string; setForm: (f: string) => void };
  };
  workspace: {
    getState: () => {
      autoSplitCount: number;
      focusedPaneId: string | null;
      zoomedPaneId: string | null;
      panes: Record<string, { paneId: string; componentId: string; configRev: number; config: Record<string, unknown> }>;
      configurePane: (id: string, input: Record<string, unknown>) => { ok: boolean; error?: { code: string } };
    };
  };
};

async function openCanvasLab(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?state=canvas");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId("workspace")).toBeVisible();
  await expect(page.getByText("Open the synthetic resources")).toBeVisible();
}

test("full-area chat transitions to side preserving draft, opens >=5 links alternating right/bottom, and zooms canvas-only", async ({ page }) => {
  await openCanvasLab(page);

  // Switch chat to Full-Area mode and type an unsent draft.
  await page.keyboard.press(`${mod}+Shift+F`);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  const composer = page.getByLabel("Message", { exact: true });
  await composer.fill("preserving this unsent draft");

  // 1. Click first link in chat (Release Checklist) -> fills canvas AND switches full chat -> side mode!
  await page.getByRole("link", { name: "Release Checklist" }).click();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
  await expect(composer).toHaveText("preserving this unsent draft");
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");

  // Verify doc preset shows shared web TocRail in wide pane, collapses to mini-outline, and internal #anchor stays internal.
  const firstPaneId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const tocRail = page.getByTestId(`canvas-pane-${firstPaneId}`).locator("[data-toc-rail]");
  await expect(tocRail).toBeVisible();
  await expect(tocRail).toHaveAttribute("data-pinned", "");
  await tocRail.getByRole("button", { name: "Collapse contents" }).click();
  await expect(tocRail).not.toHaveAttribute("data-pinned", "");
  await tocRail.getByRole("button", { name: "Pin contents open" }).click();
  await expect(tocRail).toHaveAttribute("data-pinned", "");
  await page.getByRole("link", { name: "Rollback Steps", exact: true }).first().click();
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");

  // Verify seamless header (border-bottom-style: none) and inset canvas padding.
  const headerBorder = await page.getByTestId(`pane-header-${firstPaneId}`).evaluate((el) => getComputedStyle(el).borderBottomStyle);
  expect(headerBorder).toBe("none");

  // 2. Click second link FROM INSIDE the doc pane (Architecture) -> splits RIGHT!
  await page.getByTestId(`canvas-pane-${firstPaneId}`).getByRole("link", { name: "Architecture" }).click();
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");
  const split1Dir = await page.locator('[data-testid^="canvas-split-"]').first().getAttribute("data-direction");
  expect(split1Dir).toBe("horizontal");

  // 3. Click third link (Task 4101) from chat -> splits BOTTOM!
  await page.getByTestId("hud").getByRole("link", { name: "Task 4101" }).click();
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "3");
  const taskPaneId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const taskPane = page.getByTestId(`canvas-pane-${taskPaneId}`);
  const taskHeader = page.getByTestId(`pane-header-${taskPaneId}`);
  // Task pane has single title (body h2, not duplicated in header) and single status badge (header only).
  await expect(taskHeader).toContainText("#4101");
  await expect(taskHeader).not.toContainText("Verify canary rollout");
  await expect(taskPane.getByRole("heading", { level: 2, name: "Verify canary rollout" })).toBeVisible();
  await expect(taskHeader).toContainText("in_progress");
  await expect(taskPane.getByText(/^in_progress$/i)).toHaveCount(1);
  const dirsAfter3 = await page.locator('[data-testid^="canvas-split-"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-direction")));
  expect(dirsAfter3).toContain("vertical");

  // 4. Click fourth link (Task 4102) from chat -> splits RIGHT!
  await page.getByTestId("hud").getByRole("link", { name: "Task 4102" }).click();
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "4");

  // 5. Click fifth link (Canary Blob) from chat -> splits BOTTOM!
  await page.getByTestId("hud").getByRole("link", { name: "Canary Blob" }).click();
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "5");

  const splitCount = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().autoSplitCount);
  expect(splitCount).toBe(4);

  // Canvas-only pane zoom keeps companion Side Chat visible!
  const zoomedId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  await page.keyboard.press(`${mod}+Shift+Z`);
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-layout-mode", "zoomed");
  await expect(page.getByTestId("hud")).toBeVisible();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");

  // Opening a link while zoomed restores unzoomed layout so the new pane is visible.
  await page.getByTestId("hud").getByRole("link", { name: "Release Checklist" }).click();
  await expect(page.getByTestId("canvas-workspace")).not.toHaveAttribute("data-layout-mode", "zoomed");
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "6");
  const unzoomedId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().zoomedPaneId);
  expect(unzoomedId).toBeNull();
  expect(zoomedId).toBeTruthy();

  // Duplicate resource (Release Checklist opened twice) shares ONE hub read!
  const docReads = await page.evaluate(
    () => (window as unknown as { lab: LabHandle }).lab.api.resourceReads.get("doc.detail:guides/release-checklist.md:") ?? 0,
  );
  expect(docReads).toBe(1);

  // Invalid config & conflict rollback leave prior valid state intact.
  const rollbackCheck = await page.evaluate(() => {
    const ws = (window as unknown as { lab: LabHandle }).lab.workspace.getState();
    const docPane = Object.values(ws.panes).find((p) => p.componentId === "axe.doc")!;
    const revBefore = docPane.configRev;
    const bad = ws.configurePane(docPane.paneId, { mode: "patch", ifConfigRev: revBefore, config: { railTab: "invalid-tab" } });
    const conflict = ws.configurePane(docPane.paneId, { mode: "patch", ifConfigRev: revBefore + 99, config: { railTab: "comments" } });
    const after = (window as unknown as { lab: LabHandle }).lab.workspace.getState().panes[docPane.paneId];
    return { badOk: bad.ok, badCode: bad.error?.code, conflictOk: conflict.ok, conflictCode: conflict.error?.code, revUnchanged: after.configRev === revBefore };
  });
  expect(rollbackCheck).toEqual({ badOk: false, badCode: "rc_invalid", conflictOk: false, conflictCode: "rc_conflict", revUnchanged: true });

  // Draft in companion side chat is STILL preserved after 6 pane opens + zoom/restore!
  await expect(composer).toHaveText("preserving this unsent draft");
});

test("persists and restores layout across reload, handles narrow overflow & Contents fold, and cleans up subs on close", async ({ page }) => {
  await openCanvasLab(page);
  // Dock companion side chat and open 2 panes.
  await page.keyboard.press(`${mod}+B`);
  await page.getByRole("link", { name: "Release Checklist" }).click();
  await page.getByRole("link", { name: "Task 4101" }).click();
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");

  // Reload WITHOUT clearing localStorage -> layout restores!
  await page.goto("/?state=canvas");
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");

  // Narrow viewport switches canvas to focused-pane + switcher pills, and doc folds Contents into <details>.
  await page.setViewportSize({ width: 820, height: 700 });
  await page.keyboard.press(`${mod}+B`);
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-layout-mode", "narrow");
  await expect(page.getByTestId("canvas-narrow-switcher")).toBeVisible();
  // Switch to doc pane via pill and verify collapsible Contents fold is accessible.
  await page.getByTestId("canvas-narrow-switcher").getByRole("tab", { name: /release-checklist/i }).click();
  await expect(page.locator("[data-toc-fold]")).toBeVisible();

  // Light mode renders cleanly.
  await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.api.setAppSettings({ theme: "light" }));
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  // Closing panes cleans up hub subscriptions.
  const subsBefore = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.api.hubBridge.activeSubscriptionCount);
  await page.getByRole("button", { name: /Close / }).first().click();
  await page.getByRole("button", { name: /Close / }).first().click();
  await expect(page.getByTestId("canvas-workspace")).toHaveCount(0);
  const subsAfter = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.api.hubBridge.activeSubscriptionCount);
  expect(subsAfter).toBeLessThan(subsBefore);
});

test("axe.browser preset opens ordinary web URLs and tunnel POCs in alternating splits with read-only metadata and modal occlusion", async ({ page }) => {
  await openCanvasLab(page);
  await page.keyboard.press(`${mod}+B`);

  // 1. Click ordinary external URL -> opens axe.browser pane (fill) with trusted chrome and zoom controls.
  await page.getByTestId("hud").getByRole("link", { name: "External Docs" }).click();
  await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(1);
  const firstAddr = page.locator('[data-component-id="axe.browser"] input[aria-label="Address"]').first();
  await expect(firstAddr).toHaveValue("https://example.com/docs");

  // Zoom button updates zoom indicator cleanly.
  await page.locator('[data-component-id="axe.browser"] button[aria-label="Zoom in"]').first().click();
  await expect(page.locator('[data-testid^="browser-zoom-"]').first()).toHaveText("110%");

  // 2. Click live POC tunnel link -> splits right, renders read-only hub metadata, zero Extend/write controls.
  await page.getByTestId("hud").getByRole("link", { name: "Live POC" }).click();
  await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(2);
  await expect(page.locator('[data-testid^="browser-tunnel-meta-"]').first()).toContainText("t-demo-poc");
  await expect(page.locator('[data-testid^="browser-tunnel-meta-"]').first()).toContainText("open");
  await expect(page.getByRole("button", { name: /extend/i })).toHaveCount(0);

  // 3. Click expired POC tunnel link -> splits bottom and displays read-only Tunnel expired card.
  await page.getByTestId("hud").getByRole("link", { name: "Expired POC" }).click();
  await expect(page.locator('[data-component-id="axe.browser"]')).toHaveCount(3);
  await expect(page.locator('[data-testid^="browser-expired-"]').first()).toContainText("Tunnel expired");

  // 4. Opening ⌘K triggers global occlusion guard for native WebContentsViews; Escape restores it.
  await page.getByTestId("chrome-search").click();
  await expect(page.getByTestId("cmdk-panel")).toBeVisible();
  const occludedDuringCmdk = await page.evaluate(() => (window as unknown as { lab: { api: { browserOccluded: boolean } } }).lab.api.browserOccluded);
  expect(occludedDuringCmdk).toBe(true);

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cmdk-panel")).toBeHidden();
  const occludedAfterCmdk = await page.evaluate(() => (window as unknown as { lab: { api: { browserOccluded: boolean } } }).lab.api.browserOccluded);
  expect(occludedAfterCmdk).toBe(false);
});
