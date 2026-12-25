/**
 * Real-Chromium browser acceptance suite for Canvas v1 (Phase 1):
 * - Dark & light mode peer-surface parity, inset rim, seamless pane headers
 * - Opening >= 5 links from chat and panes: empty fill, then consistent
 *   right-hand splits anchored to origin/focused pane, transitioning cleanly
 *   to narrow overflow mode when horizontal min-width exceeds canvas width
 * - Full-area chat -> side chat transition preserving draft and conversation
 * - Canvas-only pane zoom/restore keeping companion side chat visible
 * - Document left Contents rail (wide) + collapsible Contents fold (narrow)
 *   + internal #anchor navigation without opening a new pane
 * - Narrow canvas overflow mode with top switcher pills
 * - Failed/unsafe link does not mutate workspace layout
 * - Persisted layout/config restore across reload
 * - Duplicate resources share one hub subscription; closing cleans up subs
 * - Invalid config / conflict rollback leaves prior valid state intact
 */
import { expect, test, type Page } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";

type LabHandle = {
  api: {
    tasks: Map<number, { detail: string }>;
    resourceReads: Map<string, number>;
    hubBridge: { activeSubscriptionCount: number };
    setAppSettings: (p: { theme: "dark" | "light" }) => Promise<unknown>;
  };
  hud: {
    getState: () => { form: string; setForm: (f: string) => void };
  };
  workspace: {
    getState: () => {
      root: unknown;
      focusedPaneId: string | null;
      zoomedPaneId: string | null;
      panes: Record<string, { paneId: string; widgetId: string; configRev: number; config: Record<string, unknown> }>;
      configurePane: (id: string, input: Record<string, unknown>) => { ok: boolean; error?: { code: string } };
      openAutoSplitPane: (input: { widgetId: string; bindings: Record<string, unknown> }) => { ok: boolean };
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

test("full-area chat transitions to side preserving draft, opens >=5 links with BSP alternating splits, and zooms canvas-only", async ({ page }) => {
  await openCanvasLab(page);

  // Switch to Full-Area mode and type an unsent draft to verify full -> side on link click.
  await page.getByTestId("chrome-chat-layout").click();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  const composer = page.getByLabel("Message", { exact: true });
  await composer.fill("preserving this unsent draft");

  // 1. Cmd+click first link in chat (Release Checklist) -> fills canvas AND switches full chat -> side mode!
  await page.getByRole("link", { name: "Release Checklist" }).click({ modifiers: ["Meta"] });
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

  // 2. Click second link FROM INSIDE the doc pane (Architecture) -> previews over the canvas; Esc gives the
  //    keyboard and the scroll position back to the pane. Cmd+click -> splits RIGHT!
  const inner = page.getByTestId(`canvas-pane-${firstPaneId}`).getByRole("link", { name: "Architecture" });
  await inner.scrollIntoViewIfNeeded();
  const linkTop = async () => Math.round((await inner.boundingBox())!.y);
  const before = await linkTop();
  await inner.click();
  await expect(page.getByTestId("preview-modal")).toHaveAttribute("data-kind", "doc");
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("preview-modal")).toHaveCount(0);
  await expect(inner).toBeFocused();
  expect(await linkTop()).toBe(before);
  await inner.click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");
  const split1Dir = await page.locator('[data-testid^="canvas-split-"]').first().getAttribute("data-direction");
  expect(split1Dir).toBe("horizontal");

  // 3. Cmd+click third link (Task 4101) from chat -> alternates to BOTTOM (vertical)!
  await page.getByTestId("hud").getByRole("link", { name: "Task 4101" }).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "3");
  const taskPaneId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const taskPane = page.getByTestId(`canvas-pane-${taskPaneId}`);
  const taskHeader = page.getByTestId(`pane-header-${taskPaneId}`);
  // Task pane has single title (body h2, not duplicated in header) and single status badge (header only).
  await expect(taskHeader).toContainText("#4101");
  await expect(taskHeader).not.toContainText("Verify canary rollout");
  await expect(taskPane.getByRole("heading", { level: 2, name: "Verify canary rollout" })).toBeVisible();
  await expect(taskHeader).toContainText("In progress");
  await expect(taskPane.getByText(/^In progress$/)).toHaveCount(1);
  await expect(taskPane.getByText("in_progress")).toHaveCount(0);
  const dirsAfter3 = await page.locator('[data-testid^="canvas-split-"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-direction")));
  expect(dirsAfter3).toEqual(["horizontal", "vertical"]);

  // 4. Cmd+click fourth link (Task 4102) from chat -> alternates back to RIGHT (horizontal)!
  await page.getByTestId("hud").getByRole("link", { name: "Task 4102" }).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "4");

  // 5. Cmd+click fifth link (Canary Blob) from chat -> alternates to BOTTOM (vertical) in the BSP spiral!
  await page.getByTestId("hud").getByRole("link", { name: "Canary Blob" }).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "5");

  const splitDirections = await page.evaluate(() => {
    const dirs: string[] = [];
    const walk = (n: unknown) => {
      if (!n || typeof n !== "object") return;
      const node = n as { type?: string; direction?: string; first?: unknown; second?: unknown };
      if (node.type === "split") {
        dirs.push(node.direction ?? "");
        walk(node.first);
        walk(node.second);
      }
    };
    walk((window as unknown as { lab: LabHandle }).lab.workspace.getState().root);
    return dirs;
  });
  expect(splitDirections).toEqual(["horizontal", "vertical", "horizontal", "vertical"]);

  // Canvas-only pane zoom keeps companion Side Chat visible!
  const zoomedId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  await page.keyboard.press(`${mod}+Shift+Z`);
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-layout-mode", "zoomed");
  await expect(page.getByTestId("hud")).toBeVisible();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");

  // Opening a link while zoomed restores unzoomed layout so the new pane is visible.
  await page.getByTestId("hud").getByRole("link", { name: "Release Checklist" }).click({ modifiers: ["Meta"] });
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
    const docPane = Object.values(ws.panes).find((p) => p.widgetId === "axe.doc")!;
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
  // Open 2 panes alongside companion side chat.
  await page.getByRole("link", { name: "Release Checklist" }).click({ modifiers: ["Meta"] });
  await page.getByRole("link", { name: "Task 4101" }).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");

  // Reload WITHOUT clearing localStorage -> layout restores!
  await page.goto("/?state=canvas");
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");

  // Narrow viewport switches canvas to focused-pane + switcher pills, and doc folds Contents into <details>.
  await page.setViewportSize({ width: 820, height: 700 });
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

test("axe.browser preset unifies header chrome, quiet URL, keyboard zoom, external open, tunnel metadata and occlusion", async ({ page }) => {
  await openCanvasLab(page);

  // 1. Cmd+click ordinary external URL -> opens axe.browser pane (fill) with unified single-row header.
  await page.getByTestId("hud").getByRole("link", { name: "External Docs" }).click({ modifiers: ["Meta"] });
  await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(1);

  const browserPane = page.locator('[data-widget-id="axe.browser"]').first();
  const browserHeader = browserPane.locator("header");
  // Browser controls live inside the shared pane header (no separate second toolbar, no BROWSER label, no zoom +/- UI).
  await expect(browserHeader.locator('[role="toolbar"][aria-label="Browser navigation"]')).toHaveCount(1);
  await expect(browserPane.locator("button[aria-label='Zoom in']")).toHaveCount(0);
  await expect(browserPane.locator("button[aria-label='Zoom out']")).toHaveCount(0);
  await expect(browserHeader.getByRole("button", { name: "Open in Browser" })).toBeVisible();
  await expect(browserHeader.getByRole("button", { name: /^Close / })).toBeVisible();

  // Unfocused URL shows quiet scheme icon + clear host + dimmer path; focus reveals full editable URL, Escape restores.
  await expect(browserHeader.locator('[data-testid^="browser-address-display-"]')).toBeVisible();
  await expect(browserHeader.locator('[data-testid^="browser-url-host-"]')).toHaveText("example.com");
  await expect(browserHeader.locator('[data-testid^="browser-url-path-"]')).toHaveText("/docs");
  await expect(browserHeader.locator('[data-scheme="https"]')).toHaveCount(1);

  const firstAddr = browserHeader.locator('input[aria-label="Address"]');
  await expect(firstAddr).toHaveValue("https://example.com/docs");
  await firstAddr.click();
  await expect(browserHeader.locator('[data-testid^="browser-address-display-"]')).toHaveCount(0);
  await firstAddr.fill("https://example.com/edited");
  await firstAddr.press("Escape");
  await expect(firstAddr).toHaveValue("https://example.com/docs");
  await expect(browserHeader.locator('[data-testid^="browser-address-display-"]')).toBeVisible();

  // Keyboard zoom shortcuts work when browser pane is focused and reset with Cmd/Ctrl+0.
  await browserHeader.getByRole("button", { name: "Reload" }).focus();
  await page.keyboard.press(`${mod}+Equal`);
  await expect(browserPane.locator('[data-testid^="browser-pane-"]')).toHaveAttribute("data-zoom-factor", "1.1");
  await page.keyboard.press(`${mod}+Minus`);
  await expect(browserPane.locator('[data-testid^="browser-pane-"]')).toHaveAttribute("data-zoom-factor", "1");
  await page.keyboard.press(`${mod}+Equal`);
  await page.keyboard.press(`${mod}+Digit0`);
  await expect(browserPane.locator('[data-testid^="browser-pane-"]')).toHaveAttribute("data-zoom-factor", "1");

  // 2. Cmd+click live POC tunnel link -> splits right, renders read-only hub metadata, zero Extend/write controls.
  await page.getByTestId("hud").getByRole("link", { name: "Live POC" }).click({ modifiers: ["Meta"] });
  await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(2);
  await expect(page.locator('[data-testid^="browser-tunnel-meta-"]').first()).toContainText("t-demo-poc");
  await expect(page.locator('[data-testid^="browser-tunnel-meta-"]').first()).toContainText("open");
  await expect(page.getByRole("button", { name: /extend/i })).toHaveCount(0);

  // 3. Click expired POC tunnel link -> splits right and displays read-only Tunnel expired card.
  await page.getByTestId("hud").getByRole("link", { name: "Expired POC" }).click({ modifiers: ["Meta"] });
  await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(3);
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

test("pane control SVG family and recessed seams render cleanly in dark and light themes", async ({ page }) => {
  await openCanvasLab(page);
  await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.hud.getState().setForm("side"));
  await page.getByTestId("hud").getByRole("link", { name: "Release Checklist" }).click({ modifiers: ["Meta"] });
  await page.getByTestId("hud").getByRole("link", { name: "Architecture" }).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");
  await page.waitForTimeout(350);

  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((t) => (window as unknown as { lab: LabHandle }).lab.api.setAppSettings({ theme: t }), theme);
    if (theme === "light") {
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    } else {
      await expect(page.locator("html")).not.toHaveAttribute("data-theme", "light");
    }

    const visualCheck = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="canvas-workspace"]') as HTMLElement;
      const panes = Array.from(document.querySelectorAll('[data-testid^="canvas-pane-"]')) as HTMLElement[];
      const unfocused = panes.find((p) => !p.hasAttribute("data-focused"))!;
      const focused = panes.find((p) => p.hasAttribute("data-focused"))!;
      const buttons = Array.from(focused.querySelectorAll("header button")) as HTMLButtonElement[];
      return {
        canvasBg: getComputedStyle(canvas).backgroundColor,
        unfocusedBg: getComputedStyle(unfocused).backgroundColor,
        focusedBg: getComputedStyle(focused).backgroundColor,
        focusedBorderWidth: getComputedStyle(focused).borderTopWidth,
        unfocusedBorderWidth: getComputedStyle(unfocused).borderTopWidth,
        buttonCount: buttons.length,
        allHaveSvg: buttons.every((b) => b.querySelector('svg[viewBox="0 0 16 16"]') !== null),
        textContentEmpty: buttons.every((b) => (b.textContent ?? "").trim() === ""),
        allHaveAriaLabel: buttons.every((b) => (b.getAttribute("aria-label") ?? "").length > 0),
        allHaveTitle: buttons.every((b) => (b.getAttribute("title") ?? "").length > 0),
      };
    });

    expect(visualCheck.canvasBg).not.toBe(visualCheck.unfocusedBg);
    expect(visualCheck.focusedBg).not.toBe(visualCheck.unfocusedBg);
    expect(visualCheck.focusedBorderWidth).toBe("0px");
    expect(visualCheck.unfocusedBorderWidth).toBe("0px");
    expect(visualCheck.buttonCount).toBe(5);
    expect(visualCheck.allHaveSvg).toBe(true);
    expect(visualCheck.textContentEmpty).toBe(true);
    expect(visualCheck.allHaveAriaLabel).toBe(true);
    expect(visualCheck.allHaveTitle).toBe(true);
  }
});

test("single-boundary split/close motion preserves pane identity, keeps unrelated branches still, handles nested mixed ratios and closing first/second/last", async ({ page }) => {
  await openCanvasLab(page);
  await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.hud.getState().setForm("side"));
  await page.getByTestId("hud").getByRole("link", { name: "Release Checklist" }).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");
  await page.waitForTimeout(350);

  // Mark pane_1 DOM node and toggle its Contents rail state to verify live identity & state continuity.
  const firstId = await page.evaluate(() => {
    const id = (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!;
    const pane = document.querySelector(`[data-testid="canvas-pane-${id}"]`) as HTMLElement & { __sentinel?: string };
    pane.__sentinel = "alive";
    return id;
  });
  const firstToc = page.getByTestId(`canvas-pane-${firstId}`).locator("[data-toc-rail]");
  await firstToc.getByRole("button", { name: "Collapse contents" }).click();
  await expect(firstToc).not.toHaveAttribute("data-pinned", "");

  // Helper: sample RAF rects during a transition.
  const sampleMotion = async (trigger: () => Promise<void>, sampleMs = 500) => {
    const p = page.evaluate((ms) => {
      return new Promise<Array<{ t: number; panes: Record<string, { x: number; y: number; w: number; h: number }> }>>((resolve) => {
        const frames: Array<{ t: number; panes: Record<string, { x: number; y: number; w: number; h: number }> }> = [];
        const t0 = performance.now();
        const tick = () => {
          const t = performance.now() - t0;
          const panes: Record<string, { x: number; y: number; w: number; h: number }> = {};
          for (const el of document.querySelectorAll('[data-testid^="canvas-pane-"]')) {
            const id = el.getAttribute("data-pane-id")!;
            const r = el.getBoundingClientRect();
            panes[id] = { x: r.left, y: r.top, w: r.width, h: r.height };
          }
          frames.push({ t, panes });
          if (t < ms) requestAnimationFrame(tick);
          else resolve(frames);
        };
        requestAnimationFrame(tick);
      });
    }, sampleMs);
    await trigger();
    return p;
  };

  // 1. Manual split right via header button -> ⌘K pick: assert intermediate & final bounds + exact 7px shared gutter.
  await page.getByRole("button", { name: /Split .* right/i }).first().click();
  await expect(page.getByTestId("cmdk")).toBeVisible();
  const firstOpt = page.getByRole("option").first();
  await expect(firstOpt).toBeVisible();
  await page.getByTestId("cmdk").evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  const rightFrames = await sampleMotion(() => firstOpt.click());
  const secondId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const fullW = rightFrames[0]!.panes[firstId]!.w;
  const finalRight = rightFrames[rightFrames.length - 1]!;
  expect(finalRight.panes[firstId]!.w).toBeCloseTo((fullW - 7) / 2, 0);
  expect(finalRight.panes[secondId]!.w).toBeCloseTo((fullW - 7) / 2, 0);
  const midRight = rightFrames.find(
    (f) => f.panes[secondId] && f.panes[secondId]!.w > 20 && f.panes[secondId]!.w < finalRight.panes[secondId]!.w - 20,
  );
  expect(midRight).toBeTruthy();
  expect(midRight!.panes[firstId]!.x).toBeCloseTo(finalRight.panes[firstId]!.x, 0);
  expect(midRight!.panes[secondId]!.x - (midRight!.panes[firstId]!.x + midRight!.panes[firstId]!.w)).toBeCloseTo(7, 0);

  // 2. Resize outer split to 30/70 (nested mixed ratio), then manual split down on second pane.
  await page.evaluate(() => {
    const ws = (window as unknown as { lab: { workspace: { getState: () => { root: { id?: string }; resizeSplit: (id: string, r: number) => void } } } }).lab.workspace.getState();
    if (ws.root && "id" in ws.root && ws.root.id) ws.resizeSplit(ws.root.id, 0.3);
  });
  await page.waitForTimeout(350);

  await page.getByRole("button", { name: /Split .* down/i }).last().click();
  await expect(page.getByTestId("cmdk")).toBeVisible();
  const downOpt = page.getByRole("option").first();
  await expect(downOpt).toBeVisible();
  await page.getByTestId("cmdk").evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  const downFrames = await sampleMotion(() => downOpt.click());
  const thirdId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const finalDown = downFrames[downFrames.length - 1]!;
  // Unrelated left branch (firstId) must stay completely still across every frame.
  const leftStartW = downFrames[0]!.panes[firstId]!.w;
  for (const f of downFrames) {
    expect(f.panes[firstId]!.w).toBeCloseTo(leftStartW, 0);
  }
  const midDown = downFrames.find(
    (f) => f.panes[thirdId] && f.panes[thirdId]!.h > 20 && f.panes[thirdId]!.h < finalDown.panes[thirdId]!.h - 20,
  );
  expect(midDown).toBeTruthy();
  expect(midDown!.panes[thirdId]!.y - (midDown!.panes[secondId]!.y + midDown!.panes[secondId]!.h)).toBeCloseTo(7, 0);

  // 3. Verify pane_1 DOM sentinel & widget state survived both splits without remount!
  const preserved = await page.evaluate((id) => {
    const pane = document.querySelector(`[data-testid="canvas-pane-${id}"]`) as HTMLElement & { __sentinel?: string };
    return { sentinel: pane.__sentinel };
  }, firstId);
  expect(preserved.sentinel).toBe("alive");

  // 4. Close second (bottom-right) -> secondId reclaims full height continuously while firstId stays still.
  const closeSecondFrames = await sampleMotion(() =>
    page.getByTestId(`canvas-pane-${thirdId}`).getByRole("button", { name: /^Close /i }).click(),
  );
  const midCloseSecond = closeSecondFrames.find(
    (f) => f.panes[secondId] && f.panes[secondId]!.h > finalDown.panes[secondId]!.h + 20 && f.panes[secondId]!.h < finalRight.panes[secondId]!.h - 20,
  );
  expect(midCloseSecond).toBeTruthy();
  expect(closeSecondFrames[closeSecondFrames.length - 1]!.panes[secondId]!.h).toBeCloseTo(finalRight.panes[secondId]!.h, 0);

  // 5. Close first (left) -> secondId reclaims full width continuously (closing first side).
  const closeFirstFrames = await sampleMotion(() =>
    page.getByTestId(`canvas-pane-${firstId}`).getByRole("button", { name: /^Close /i }).click(),
  );
  expect(closeFirstFrames[closeFirstFrames.length - 1]!.panes[secondId]!.w).toBeCloseTo(fullW, 0);
  const midCloseFirst = closeFirstFrames.find(
    (f) => f.panes[secondId] && f.panes[secondId]!.w > finalDown.panes[secondId]!.w + 20 && f.panes[secondId]!.w < fullW - 20,
  );
  expect(midCloseFirst).toBeTruthy();

  // 6. Close last pane -> returns to empty DotCanvas.
  await page.getByTestId(`canvas-pane-${secondId}`).getByRole("button", { name: /^Close /i }).click();
  await expect(page.getByTestId("canvas-workspace")).toHaveCount(0);
  await expect(page.getByTestId("dot-canvas")).toBeVisible();
});

test("rapid reversal retargets from current presentation, reduced motion snaps at 0ms, and pointer resize is immediate", async ({ page }) => {
  await openCanvasLab(page);
  await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.hud.getState().setForm("side"));
  await page.getByTestId("hud").getByRole("link", { name: "External Docs" }).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");
  await page.waitForTimeout(350);

  const firstId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const fullBox = await page.getByTestId(`canvas-pane-${firstId}`).boundingBox();
  expect(fullBox).toBeTruthy();

  // Rapid reversal: split right via ⌘K pick, then reverse (close new pane) after ~70ms mid-flight.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--canvas-motion-duration", "450ms");
  });
  await page.getByRole("button", { name: /Split .* right/i }).first().click();
  await expect(page.getByTestId("cmdk")).toBeVisible();
  await page.getByRole("option").first().click();
  await page.waitForTimeout(70);
  const midWidthBeforeReverse = (await page.getByTestId(`canvas-pane-${firstId}`).boundingBox())!.width;
  expect(midWidthBeforeReverse).toBeLessThan(fullBox!.width - 10);
  expect(midWidthBeforeReverse).toBeGreaterThan(fullBox!.width * 0.5 + 10);

  const secondId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const reverseCheck = await page.evaluate(({ fId, sId }) => {
    const el = document.querySelector(`[data-testid="canvas-pane-${fId}"]`) as HTMLElement;
    const before = el.getBoundingClientRect().width;
    (window as unknown as { lab: { workspace: { getState: () => { closePane: (p: string) => void } } } }).lab.workspace.getState().closePane(sId);
    return new Promise<{ before: number; after: number }>((resolve) => {
      requestAnimationFrame(() => resolve({ before, after: el.getBoundingClientRect().width }));
    });
  }, { fId: firstId, sId: secondId });
  // Immediately after reversal, width retargets from current mid-flight width (no jump to 50% or 100%).
  expect(reverseCheck.after).toBeGreaterThanOrEqual(reverseCheck.before - 5);
  expect(reverseCheck.after).toBeLessThan(fullBox!.width - 10);
  await page.waitForTimeout(520);
  const settledBox = await page.getByTestId(`canvas-pane-${firstId}`).boundingBox();
  expect(settledBox!.width).toBeCloseTo(fullBox!.width, 0);
  // Zero lingering animating markers.
  await expect(page.locator("[data-animating]")).toHaveCount(0);

  // Restore default motion duration and test immediate 0ms pointer resize.
  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--canvas-motion-duration");
  });
  await page.getByRole("button", { name: /Split .* right/i }).first().click();
  await expect(page.getByTestId("cmdk")).toBeVisible();
  await page.getByRole("option").first().click();
  await page.waitForTimeout(350);

  const gutter = page.locator('[role="separator"][aria-label="Resize split"]').first();
  const gBox = (await gutter.boundingBox())!;
  await page.mouse.move(gBox.x + gBox.width / 2, gBox.y + gBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(gBox.x + gBox.width / 2 - 140, gBox.y + gBox.height / 2, { steps: 3 });
  // Immediate bounds update while dragging (zero animation lag) + ratio pill visible.
  const resizedBox = (await page.getByTestId(`canvas-pane-${firstId}`).boundingBox())!;
  expect(resizedBox.width).toBeLessThan(fullBox!.width * 0.5 - 100);
  await expect(gutter.locator("span")).toBeVisible();
  await page.mouse.up();

  // Reduced motion: split snaps immediately with zero data-animating.
  await page.emulateMedia({ reducedMotion: "reduce" });
  const beforeCount = await page.locator('[data-testid^="canvas-pane-"]').count();
  await page.getByRole("button", { name: /Split .* down/i }).last().click();
  await expect(page.getByTestId("cmdk")).toBeVisible();
  await page.getByRole("option").first().click();
  await expect(page.locator('[data-testid^="canvas-pane-"]')).toHaveCount(beforeCount + 1);
  await expect(page.locator("[data-animating]")).toHaveCount(0);
  const newestId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const newestBox = (await page.getByTestId(`canvas-pane-${newestId}`).boundingBox())!;
  expect(newestBox.height).toBeGreaterThan(200);
});

test("task specification Markdown lists keep markers inside content bounds with aligned wrapping across wide and narrow splits", async ({ page }) => {
  const syntheticSpec = [
    "## Outcome",
    "Verify that ordered list markers, multi-digit numbers, bullets, and nested lists stay inside the specification surface with aligned wrapped lines.",
    "",
    "## Plan",
    "1. First ordered step with enough prose to wrap cleanly across multiple lines inside a narrow split pane so hanging indentation can be verified.",
    "2. Second ordered step with nested lists:",
    "   - Nested bullet item that wraps onto a second line in narrow panes to verify nested hanging alignment.",
    "   - Nested bullet containing a deeper ordered list:",
    "     1. Deep ordered item one with `inline_code`.",
    "     2. Deep ordered item two.",
    "3. Step three.",
    "4. Step four.",
    "5. Step five.",
    "6. Step six.",
    "7. Step seven.",
    "8. Step eight.",
    "9. Step nine.",
    "10. Multi-digit step ten verifying two-digit marker clearance inside the specification left edge.",
    "11. Multi-digit step eleven verifying continuation-line alignment under wrapped prose in narrow canvas splits.",
    "12. Multi-digit step twelve.",
    "",
    "## Context",
    "- Unordered item one with enough descriptive text to wrap cleanly across multiple lines inside a narrow pane.",
    "  - Nested unordered item under Context.",
    "- Unordered item two.",
    "",
    "## Verify",
    "```sh",
    "npm run lint -w desktop && npm run typecheck -w desktop && npm test -w desktop && npm -w desktop run build",
    "```",
    "",
    "| Column A | Column B | Column C |",
    "| --- | --- | --- |",
    "| Narrow | Light | Pass |",
    "| Wide | Dark | Pass |",
  ].join("\n");

  const assertTaskSpecGeometry = async (theme: "dark" | "light", narrow: boolean) => {
    await page.setViewportSize(narrow ? { width: 1120, height: 900 } : { width: 1440, height: 900 });
    await page.goto("/?state=canvas");
    await page.evaluate(
      ({ spec, nextTheme }) => {
        localStorage.clear();
        const lab = (window as unknown as { lab: LabHandle }).lab;
        const task = lab.api.tasks.get(4101);
        if (task) task.detail = spec;
        void lab.api.setAppSettings({ theme: nextTheme });
      },
      { spec: syntheticSpec, nextTheme: theme },
    );
    if (theme === "light") {
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    } else {
      await expect(page.locator("html")).not.toHaveAttribute("data-theme", "light");
    }

    if (narrow) {
      await page.getByRole("link", { name: "Release Checklist" }).click({ modifiers: ["Meta"] });
      await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");
      await page.getByTestId("hud").getByRole("link", { name: "Task 4101" }).click({ modifiers: ["Meta"] });
      await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");
    } else {
      await page.getByRole("link", { name: "Task 4101" }).click({ modifiers: ["Meta"] });
      await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");
    }

    const taskPane = page.locator('[data-widget-id="axe.task"]').first();
    await expect(taskPane.getByRole("heading", { name: "Plan" })).toBeVisible();
    await expect(page.locator("[data-animating]")).toHaveCount(0);

    const geometry = await taskPane.evaluate((paneEl) => {
      const paneRect = paneEl.getBoundingClientRect();
      const bodyEl = paneEl.querySelector<HTMLElement>("[data-pane-body]")!;
      const specEl = paneEl.querySelector<HTMLElement>('[data-testid^="task-preset-"] section > div')!;
      const specRect = specEl.getBoundingClientRect();

      const topOl = specEl.querySelector<HTMLOListElement>(":scope > ol")!;
      const topUl = specEl.querySelector<HTMLUListElement>(":scope > ul")!;
      const topOlItems = Array.from(topOl.querySelectorAll<HTMLLIElement>(":scope > li"));
      const firstOlLi = topOlItems[0]!;
      const twelfthOlLi = topOlItems[11]!;
      const nestedUl = topOl.querySelector<HTMLUListElement>("ul")!;
      const nestedUlLi = nestedUl.querySelector<HTMLLIElement>(":scope > li")!;
      const nestedOl = nestedUl.querySelector<HTMLOListElement>("ol")!;
      const nestedOlLi = nestedOl.querySelector<HTMLLIElement>(":scope > li")!;
      const firstUlLi = topUl.querySelector<HTMLLIElement>(":scope > li")!;

      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d")!;
      const liStyle = getComputedStyle(twelfthOlLi);
      ctx.font = `${liStyle.fontWeight} ${liStyle.fontSize} ${liStyle.fontFamily}`;
      const multiDigitMarkerWidth = ctx.measureText("12.").width;

      // Check wrapped continuation-line alignment on the first ordered item.
      const textNode = firstOlLi.firstChild;
      let lineLeftSpread = 0;
      let lineCount = 0;
      if (textNode && textNode.nodeType === Node.TEXT_NODE) {
        const range = document.createRange();
        range.selectNodeContents(textNode);
        const rects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1);
        lineCount = rects.length;
        if (rects.length > 0) {
          const lefts = rects.map((r) => r.left);
          lineLeftSpread = Math.max(...lefts) - Math.min(...lefts);
        }
      }

      return {
        paneLeft: paneRect.left,
        paneRight: paneRect.right,
        specLeft: specRect.left,
        specRight: specRect.right,
        bodyOverflowX: bodyEl.scrollWidth - bodyEl.clientWidth,
        olPaddingLeft: parseFloat(getComputedStyle(topOl).paddingLeft),
        ulPaddingLeft: parseFloat(getComputedStyle(topUl).paddingLeft),
        olListPosition: getComputedStyle(topOl).listStylePosition,
        ulListPosition: getComputedStyle(topUl).listStylePosition,
        multiDigitMarkerWidth,
        firstOlInset: firstOlLi.getBoundingClientRect().left - specRect.left,
        twelfthOlInset: twelfthOlLi.getBoundingClientRect().left - specRect.left,
        firstUlInset: firstUlLi.getBoundingClientRect().left - specRect.left,
        nestedUlShift: nestedUlLi.getBoundingClientRect().left - firstOlLi.getBoundingClientRect().left,
        nestedOlShift: nestedOlLi.getBoundingClientRect().left - nestedUlLi.getBoundingClientRect().left,
        firstOlRightOverflow: firstOlLi.getBoundingClientRect().right - specRect.right,
        lineCount,
        lineLeftSpread,
      };
    });

    // Spec content sits comfortably inside pane padding with zero horizontal overflow.
    expect(geometry.specLeft - geometry.paneLeft).toBeGreaterThanOrEqual(12);
    expect(geometry.bodyOverflowX).toBeLessThanOrEqual(1);
    expect(geometry.firstOlRightOverflow).toBeLessThanOrEqual(1);

    // Ordered and unordered list markers remain inside the specification content bounds,
    // including multi-digit markers ("12.") plus a visible marker gap.
    expect(geometry.olListPosition).toBe("outside");
    expect(geometry.ulListPosition).toBe("outside");
    expect(geometry.firstOlInset).toBeGreaterThanOrEqual(geometry.multiDigitMarkerWidth + 4);
    expect(geometry.twelfthOlInset).toBeGreaterThanOrEqual(geometry.multiDigitMarkerWidth + 4);
    expect(geometry.firstUlInset).toBeGreaterThanOrEqual(16);

    // Nested lists indent progressively beyond their parent list item text edge.
    expect(geometry.nestedUlShift).toBeGreaterThanOrEqual(16);
    expect(geometry.nestedOlShift).toBeGreaterThanOrEqual(16);

    // Wrapped continuation lines stay aligned with the item's hanging-indent text edge.
    if (narrow) {
      expect(geometry.lineCount).toBeGreaterThanOrEqual(2);
    }
    expect(geometry.lineLeftSpread).toBeLessThanOrEqual(1);
  };

  await assertTaskSpecGeometry("light", true);
  await assertTaskSpecGeometry("dark", true);
  await assertTaskSpecGeometry("light", false);
  await assertTaskSpecGeometry("dark", false);
});

test("task pane places compact summary and awaiting-owner notice above tabs across all tabs without narrow overflow", async ({ page }) => {
  await openCanvasLab(page);

  await page.getByTestId("hud").getByRole("link", { name: "Task 4102" }).click({ modifiers: ["Meta"] });
  const paneId = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const pane = page.getByTestId(`canvas-pane-${paneId}`);
  const header = page.getByTestId(`pane-header-${paneId}`);

  await expect(header).toContainText("Escalated");
  await expect(header).not.toContainText("escalated");

  const title = pane.getByRole("heading", { level: 2 });
  const summary = pane.getByTestId(`task-summary-${paneId}`);
  const note = pane.getByRole("note", { name: /Status: Escalated/i });
  const meta = pane.getByLabel("Task metadata");
  const tablist = pane.getByRole("tablist", { name: "Task sections" });

  await expect(note).toBeVisible();
  await expect(note).not.toContainText(/portal/i);
  await expect(meta).toBeVisible();

  const [titleBox, summaryBox, tablistBox, metaBox] = await Promise.all([
    title.boundingBox(),
    summary.boundingBox(),
    tablist.boundingBox(),
    meta.boundingBox(),
  ]);
  expect(titleBox!.y + titleBox!.height).toBeLessThanOrEqual(summaryBox!.y + 1);
  expect(summaryBox!.y + summaryBox!.height).toBeLessThanOrEqual(tablistBox!.y + 1);
  expect(metaBox!.height).toBeLessThan(90);

  // Summary persists across every tab without duplicating metadata.
  for (const tabName of [/^Artifacts/, /^Events/, /^Runs/, /^Spec$/]) {
    await pane.getByRole("tab", { name: tabName }).click();
    await expect(summary).toBeVisible();
    await expect(pane.getByLabel("Task metadata")).toHaveCount(1);
  }

  // Narrow pane wraps cleanly with zero horizontal overflow.
  await page.setViewportSize({ width: 760, height: 820 });
  await expect(summary).toBeVisible();
  const overflow = await pane.evaluate((el) => {
    const body = el.querySelector('[data-testid^="task-preset-"]') as HTMLElement | null;
    return body ? body.scrollWidth - body.clientWidth : 0;
  });
  expect(overflow).toBeLessThanOrEqual(0);
});

test("canvas task pane Runs tab shows readable run summaries and Control Plane-style detailed trace with pagination and details", async ({ page }) => {
  await openCanvasLab(page);
  await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.hud.getState().setForm("side"));

  // Open synthetic Task 4101 from chat into the canvas.
  await page.getByTestId("hud").getByRole("link", { name: "Task 4101" }).click({ modifiers: ["Meta"] });
  const taskPane = page.locator('[data-testid^="task-preset-"]').first();
  await expect(taskPane).toBeVisible();

  // Switch to Runs tab: shows actual runs (2), not flat lifecycle event JSON.
  await taskPane.getByRole("tab", { name: /^Runs \(2\)$/ }).click();
  await expect(taskPane.getByTestId("task-runs-list")).toBeVisible();
  await expect(taskPane.getByTestId("task-run-row-502")).toContainText("Completed");
  await expect(taskPane.getByTestId("task-run-row-501")).toContainText("Ended · drain");

  // Open run #502 detailed trace in-place.
  await taskPane.getByTestId("task-run-row-502").click();
  const trace = taskPane.getByTestId("task-run-trace-502");
  await expect(trace).toBeVisible();
  await expect(trace).toContainText("Running the synthetic verification suite");
  await expect(trace).toContainText("Bash");
  // Signature must never appear in the conversation view.
  await expect(trace).not.toContainText("SYNTHETIC_REDACTED_SIGNATURE");

  // Expand tool call to inspect output.
  await trace.getByText("Bash").click();
  await expect(trace).toContainText("All 42 synthetic checks passed.");

  // Load older history via shared DataHub action.
  await trace.getByRole("button", { name: "Load older history" }).click();
  await expect(trace).toContainText("Verify the synthetic release checklist and confirm all gates pass.");
  await expect(trace).toContainText("Beginning of log");

  // Toggle Details panel -> shows runtime/model/usage/prompts.
  await trace.getByRole("button", { name: "Details" }).click();
  const details = trace.getByLabel("Run details");
  await expect(details).toBeVisible();
  await expect(details).toContainText("claude-sonnet-4-6");
  await expect(details).toContainText("$0.05");

  // Toggle Inspect raw events and back.
  await trace.getByRole("button", { name: "Inspect raw events" }).click();
  await expect(trace).toContainText("Raw event · offset 260");
  await trace.getByRole("button", { name: "Show conversation" }).click();

  // Navigate back to runs list and open pruned run #501.
  await trace.getByRole("button", { name: "Back to runs" }).click();
  await expect(taskPane.getByTestId("task-runs-list")).toBeVisible();
  await taskPane.getByTestId("task-run-row-501").click();
  await expect(taskPane.getByTestId("task-run-trace-501")).toContainText("Log pruned:");
});

// Task 4200: a native page view draws over the DOM, so the pane's CSS rim
// cannot clip it. Its slot (the bounds Main gives the view) must sit inset in
// the rim with the concentric radius Main applies, in every layout and theme.
test("axe.browser native view slot sits inset in the rounded pane rim in split, zoomed and both themes", async ({ page }) => {
  await openCanvasLab(page);
  await page.getByTestId("hud").getByRole("link", { name: "External Docs" }).click({ modifiers: ["Meta"] });
  await page.getByTestId("hud").getByRole("link", { name: "Live POC" }).click({ modifiers: ["Meta"] });
  await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(2);

  const measure = () =>
    page.evaluate(() => {
      const calls = (window as unknown as { lab: { api: { calls: { method: string; args: unknown[] }[] } } }).lab.api.calls;
      const px = (v: string) => Number.parseFloat(v);
      return Array.from(document.querySelectorAll<HTMLElement>('[data-widget-id="axe.browser"]')).map((pane) => {
        const paneId = pane.dataset.paneId!;
        const last = [...calls].reverse().find((c) => (c.method === "browserSetBounds" || c.method === "browserMount") && c.args[0] === paneId);
        const bounds = (last?.method === "browserSetBounds" ? last.args[1] : (last?.args[1] as { bounds?: unknown } | undefined)?.bounds) as
          | { x: number; y: number; width: number; height: number }
          | undefined;
        const p = pane.getBoundingClientRect();
        const header = pane.querySelector("header")!.getBoundingClientRect();
        const viewport = pane.querySelector<HTMLElement>('[data-testid^="browser-viewport-"]')!;
        const vs = getComputedStyle(viewport);
        const root = getComputedStyle(document.documentElement);
        const shown = last?.method === "browserSetBounds" ? last.args[2] === true : true;
        return {
          shown: shown && p.width > 0,
          bounds: bounds ?? null,
          pane: { left: p.left, right: p.right, bottom: p.bottom, headerBottom: header.bottom },
          paneRadius: px(getComputedStyle(pane).borderTopLeftRadius),
          viewportRadii: [vs.borderTopLeftRadius, vs.borderTopRightRadius, vs.borderBottomLeftRadius, vs.borderBottomRightRadius].map(px),
          inset: px(root.getPropertyValue("--canvas-native-inset")),
          radius: px(root.getPropertyValue("--canvas-native-radius")),
        };
      });
    });

  const check = async () => {
    // Wait out split/zoom motion: the slot follows the pane every frame.
    await expect
      .poll(async () =>
        (await measure()).filter((m) => m.shown).every(
          (m) => m.bounds && m.bounds.width > 0 && Math.abs(m.bounds.x + m.bounds.width - (m.pane.right - m.inset)) <= 1,
        ),
      )
      .toBe(true);
    const shown = (await measure()).filter((m) => m.shown);
    expect(shown.length).toBeGreaterThan(0);
    for (const m of shown) {
      const b = m.bounds!;
      expect(m.inset).toBeGreaterThan(0);
      // Concentric with the rim, and the value Main applies (CANVAS_NATIVE_VIEW_RADIUS = 4).
      expect(m.radius + m.inset).toBe(m.paneRadius);
      expect(m.radius).toBe(4);
      expect(m.viewportRadii).toEqual([m.radius, m.radius, m.radius, m.radius]);
      // The view's left, right and bottom edges stay inside the rim by the inset (±1 DIP rounding).
      expect(Math.abs(b.x - (m.pane.left + m.inset))).toBeLessThanOrEqual(1);
      expect(Math.abs(b.x + b.width - (m.pane.right - m.inset))).toBeLessThanOrEqual(1);
      expect(Math.abs(b.y + b.height - (m.pane.bottom - m.inset))).toBeLessThanOrEqual(1);
      expect(b.y).toBeGreaterThanOrEqual(m.pane.headerBottom - 1);
    }
  };

  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((t) => (window as unknown as { lab: LabHandle }).lab.api.setAppSettings({ theme: t }), theme);
    await check();
    await page.keyboard.press(`${mod}+Shift+Z`);
    await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-layout-mode", "zoomed");
    await page.waitForTimeout(400);
    await check();
    await page.keyboard.press(`${mod}+Shift+Z`);
    await expect(page.getByTestId("canvas-workspace")).not.toHaveAttribute("data-layout-mode", "zoomed");
    await page.waitForTimeout(400);
  }
});

// Task 4211: the bounds Main gives a native page view are the pane body (the
// viewport slot) minus the rim inset, edge for edge, in a bottom split (whose
// lower pane sits at a half-pixel offset), mid-drag of a split gutter and
// after a window resize. A view that stops short leaves a strip under the
// page; one that overshoots covers the rim inset.
test("axe.browser native view bounds equal the pane body minus the inset in a bottom split, mid-drag and after a resize", async ({ page }) => {
  await openCanvasLab(page);
  const hud = page.getByTestId("hud");
  await hud.getByRole("link", { name: "Release Checklist" }).click({ modifiers: ["Meta"] });
  await hud.getByRole("link", { name: "External Docs" }).click({ modifiers: ["Meta"] });
  await hud.getByRole("link", { name: "Live POC" }).click({ modifiers: ["Meta"] });
  await expect(page.locator('[data-widget-id="axe.browser"]')).toHaveCount(2);

  const measure = () =>
    page.evaluate(() => {
      const calls = (window as unknown as { lab: { api: { calls: { method: string; args: unknown[] }[] } } }).lab.api.calls;
      const inset = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--canvas-native-inset"));
      return Array.from(document.querySelectorAll<HTMLElement>('[data-widget-id="axe.browser"]')).map((pane) => {
        const paneId = pane.dataset.paneId!;
        const last = [...calls].reverse().find((c) => (c.method === "browserSetBounds" || c.method === "browserMount") && c.args[0] === paneId);
        const b = (last?.method === "browserSetBounds" ? last.args[1] : (last?.args[1] as { bounds?: unknown } | undefined)?.bounds) as
          | { x: number; y: number; width: number; height: number }
          | undefined;
        const p = pane.getBoundingClientRect();
        const v = pane.querySelector<HTMLElement>('[data-testid^="browser-viewport-"]')!.getBoundingClientRect();
        return {
          inset,
          bounds: b ? { left: b.x, top: b.y, right: b.x + b.width, bottom: b.y + b.height } : null,
          body: { left: v.left, top: v.top, right: v.right, bottom: v.bottom },
          rim: { left: p.left + inset, right: p.right - inset, bottom: p.bottom - inset },
        };
      });
    });

  // Every edge of the view is the body's edge snapped to a whole DIP (within
  // half a DIP), and the body itself reaches the rim inset on three sides.
  const fits = (all: Awaited<ReturnType<typeof measure>>) =>
    all.length === 2 &&
    all.every(
      (m) =>
        m.inset > 0 &&
        m.bounds !== null &&
        (["left", "top", "right", "bottom"] as const).every((k) => Math.abs(m.bounds![k] - m.body[k]) <= 0.5) &&
        (["left", "right", "bottom"] as const).every((k) => Math.abs(m.body[k] - m.rim[k]) <= 0.01),
    );
  const check = async (label: string) => {
    await expect.poll(async () => fits(await measure()), { message: label }).toBe(true);
  };

  // Doc | (External Docs over Live POC): the two web panes are a bottom split.
  await check("bottom split");
  const [upper, lower] = await measure();
  expect(lower.body.top).toBeGreaterThan(upper.body.bottom);

  // Mid-drag of each gutter, pointer still held, to a half-pixel position.
  for (const direction of ["horizontal", "vertical"] as const) {
    const g = (await page.locator(`[data-direction="${direction}"]`).first().boundingBox())!;
    const cx = g.x + g.width / 2;
    const cy = g.y + g.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(direction === "horizontal" ? cx - 97.5 : cx, direction === "vertical" ? cy + 61.5 : cy, { steps: 6 });
    await check(`mid-drag ${direction}`);
    await page.mouse.up();
    await check(`after drag ${direction}`);
  }

  // Window resize, shorter and narrower, then taller.
  await page.setViewportSize({ width: 1301, height: 817 });
  await check("after shrink");
  await page.setViewportSize({ width: 1600, height: 1003 });
  await check("after grow");
});

// Task 4260 (owner msg #2079): no canvas preset draws a colored left edge on a
// row, card or callout (status reads from pills, dots or text tone), run rows
// and task metadata are borderless rounded surfaces, and table cells wrap
// between words, in both themes.
test("presets draw no colored left edges, use borderless surfaces and wrap table cells between words", async ({ page }) => {
  await openCanvasLab(page);
  await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.hud.getState().setForm("side"));
  await page.getByTestId("hud").getByRole("link", { name: "Release Checklist" }).click({ modifiers: ["Meta"] });
  await page.getByTestId("hud").getByRole("link", { name: "Task 4101" }).click({ modifiers: ["Meta"] });
  await page.getByTestId("hud").getByRole("link", { name: "Task 4102" }).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "3");
  const task4101 = page.locator('[data-testid^="canvas-pane-"]').filter({ has: page.getByRole("heading", { name: "Verify canary rollout pipeline" }) });
  await task4101.getByRole("tab", { name: /Runs/ }).click();
  await expect(page.getByTestId("task-run-row-502")).toBeVisible();
  await expect(page.getByText("Hold the rollout if p99")).toBeVisible();
  await expect(page.getByText("Awaiting owner action. Resolve it in chat.")).toBeVisible();

  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((t) => (window as unknown as { lab: LabHandle }).lab.api.setAppSettings({ theme: t }), theme);
    if (theme === "light") await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    const found = await page.evaluate(() => {
      const chromatic = (c: string) => {
        const m = c.match(/[\d.]+/g);
        if (!m || m.length < 3 || (m.length > 3 && Number(m[3]) === 0)) return false;
        const [r, g, b] = m.slice(0, 3).map(Number);
        return Math.max(r, g, b) - Math.min(r, g, b) > 24;
      };
      const edges: string[] = [];
      const panes = Array.from(document.querySelectorAll('[data-testid^="canvas-pane-"]'));
      for (const pane of panes) {
        for (const el of Array.from(pane.querySelectorAll("*")) as HTMLElement[]) {
          const cs = getComputedStyle(el);
          const leftOnly = parseFloat(cs.borderLeftWidth) > 0 && parseFloat(cs.borderTopWidth) === 0;
          if (leftOnly && chromatic(cs.borderLeftColor)) edges.push(`border ${el.className}`);
          for (const m of cs.boxShadow.matchAll(/(rgba?\([^)]*\))\s+([\d.]+)px\s+0px\s+0px(?:\s+0px)?\s+inset/g)) {
            if (parseFloat(m[2]) > 0 && chromatic(m[1])) edges.push(`shadow ${el.className}`);
          }
        }
      }
      const rows = Array.from(document.querySelectorAll('[data-testid^="task-run-row-"]')) as HTMLElement[];
      const cell = Array.from(document.querySelectorAll("td")).find((td) => td.textContent === "bot:cos")!;
      const range = document.createRange();
      range.selectNodeContents(cell);
      const meta = document.querySelector('[aria-label="Task metadata"]') as HTMLElement;
      return {
        edges,
        rowBorders: rows.map((r) => getComputedStyle(r).borderTopWidth),
        rowRadius: rows.map((r) => parseFloat(getComputedStyle(r).borderTopLeftRadius)),
        metaBorder: getComputedStyle(meta).borderTopWidth,
        cellLines: range.getClientRects().length,
      };
    });
    expect(found.edges).toEqual([]);
    expect(found.rowBorders.length).toBeGreaterThan(0);
    expect(found.rowBorders.every((w) => w === "0px")).toBe(true);
    expect(found.rowRadius.every((r) => r > 0)).toBe(true);
    expect(found.metaBorder).toBe("0px");
    expect(found.cellLines).toBe(1);
  }
});

test("the Tasks and Cost & Usage overviews draw no colored left edges and keep rounded borderless rows", async ({ page }) => {
  await openCanvasLab(page);
  await page.evaluate(() => {
    const { workspace } = (window as unknown as { lab: LabHandle }).lab;
    workspace.getState().openAutoSplitPane({ widgetId: "axe.tasks", bindings: {} });
    workspace.getState().openAutoSplitPane({ widgetId: "axe.cost", bindings: {} });
  });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");
  await expect(page.getByTestId("tasks-row-4102")).toBeVisible();
  await expect(page.getByText("$412.50").first()).toBeVisible();

  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((t) => (window as unknown as { lab: LabHandle }).lab.api.setAppSettings({ theme: t }), theme);
    if (theme === "light") await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    const found = await page.evaluate(() => {
      const chromatic = (c: string) => {
        const m = c.match(/[\d.]+/g);
        if (!m || m.length < 3 || (m.length > 3 && Number(m[3]) === 0)) return false;
        const [r, g, b] = m.slice(0, 3).map(Number);
        return Math.max(r, g, b) - Math.min(r, g, b) > 24;
      };
      const edges: string[] = [];
      for (const pane of Array.from(document.querySelectorAll('[data-testid^="canvas-pane-"]'))) {
        for (const el of Array.from(pane.querySelectorAll("*")) as HTMLElement[]) {
          const cs = getComputedStyle(el);
          const leftOnly = parseFloat(cs.borderLeftWidth) > 0 && parseFloat(cs.borderTopWidth) === 0;
          if (leftOnly && chromatic(cs.borderLeftColor)) edges.push(`border ${el.className}`);
          for (const m of cs.boxShadow.matchAll(/(rgba?\([^)]*\))\s+([\d.]+)px\s+0px\s+0px(?:\s+0px)?\s+inset/g)) {
            if (parseFloat(m[2]) > 0 && chromatic(m[1])) edges.push(`shadow ${el.className}`);
          }
        }
      }
      const rows = Array.from(document.querySelectorAll('[data-testid^="tasks-row-"]')) as HTMLElement[];
      return {
        edges,
        rowBorders: rows.map((r) => getComputedStyle(r).borderTopWidth),
        rowRadius: rows.map((r) => parseFloat(getComputedStyle(r).borderTopLeftRadius)),
      };
    });
    expect(found.edges).toEqual([]);
    expect(found.rowBorders.length).toBeGreaterThan(0);
    expect(found.rowBorders.every((w) => w === "0px")).toBe(true);
    expect(found.rowRadius.every((r) => r > 0)).toBe(true);
  }
});

test("the Runs and Attention overviews draw no colored left edges and keep rounded borderless rows", async ({ page }) => {
  await openCanvasLab(page);
  await page.evaluate(() => {
    const { workspace } = (window as unknown as { lab: LabHandle }).lab;
    workspace.getState().openAutoSplitPane({ widgetId: "axe.runs", bindings: {} });
    workspace.getState().openAutoSplitPane({ widgetId: "axe.attention", bindings: {} });
  });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");
  await expect(page.getByTestId("runs-row-task-7701")).toBeVisible();
  await expect(page.getByTestId("runs-row-bot-9601")).toContainText("Drafting the weekly summary");
  await expect(page.getByTestId("attention-task-4102")).toContainText("collapsed by default");
  await expect(page.getByTestId("attention-card-m501")).toBeVisible();

  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((t) => (window as unknown as { lab: LabHandle }).lab.api.setAppSettings({ theme: t }), theme);
    if (theme === "light") await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    const found = await page.evaluate(() => {
      const chromatic = (c: string) => {
        const m = c.match(/[\d.]+/g);
        if (!m || m.length < 3 || (m.length > 3 && Number(m[3]) === 0)) return false;
        const [r, g, b] = m.slice(0, 3).map(Number);
        return Math.max(r, g, b) - Math.min(r, g, b) > 24;
      };
      const edges: string[] = [];
      for (const pane of Array.from(document.querySelectorAll('[data-testid^="canvas-pane-"]'))) {
        for (const el of Array.from(pane.querySelectorAll("*")) as HTMLElement[]) {
          const cs = getComputedStyle(el);
          const leftOnly = parseFloat(cs.borderLeftWidth) > 0 && parseFloat(cs.borderTopWidth) === 0;
          if (leftOnly && chromatic(cs.borderLeftColor)) edges.push(`border ${el.className}`);
          for (const m of cs.boxShadow.matchAll(/(rgba?\([^)]*\))\s+([\d.]+)px\s+0px\s+0px(?:\s+0px)?\s+inset/g)) {
            if (parseFloat(m[2]) > 0 && chromatic(m[1])) edges.push(`shadow ${el.className}`);
          }
        }
      }
      const rows = Array.from(document.querySelectorAll('[data-testid^="runs-row-"], [data-testid^="attention-task-"], [data-testid^="attention-card-"]')) as HTMLElement[];
      return {
        edges,
        rows: rows.length,
        rowBorders: rows.map((r) => getComputedStyle(r).borderTopWidth),
        rowRadius: rows.map((r) => parseFloat(getComputedStyle(r).borderTopLeftRadius)),
      };
    });
    expect(found.edges).toEqual([]);
    expect(found.rows).toBeGreaterThan(6);
    expect(found.rowBorders.every((w) => w === "0px")).toBe(true);
    expect(found.rowRadius.every((r) => r > 0)).toBe(true);
  }
});

test("the Services, Fleet and Goals overviews draw no colored left edges and keep rounded borderless rows", async ({ page }) => {
  await openCanvasLab(page);
  await page.evaluate(() => {
    const { workspace } = (window as unknown as { lab: LabHandle }).lab;
    workspace.getState().openAutoSplitPane({ widgetId: "axe.services", bindings: {} });
    workspace.getState().openAutoSplitPane({ widgetId: "axe.fleet", bindings: {} });
    workspace.getState().openAutoSplitPane({ widgetId: "axe.goals", bindings: {} });
  });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "3");
  await expect(page.getByTestId("services-row-ingest-worker")).toContainText("Crash looping");
  await page.getByTestId("services-row-docs-preview").click();
  await expect(page.getByTestId("services-log-docs-preview")).toContainText("GET /guides/desktop 200");
  await expect(page.getByTestId("fleet-node-mac")).toContainText("Online");
  await expect(page.getByTestId("goals-row-faster-ci")).toContainText("Idle");

  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((t) => (window as unknown as { lab: LabHandle }).lab.api.setAppSettings({ theme: t }), theme);
    if (theme === "light") await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    const found = await page.evaluate(() => {
      const chromatic = (c: string) => {
        const m = c.match(/[\d.]+/g);
        if (!m || m.length < 3 || (m.length > 3 && Number(m[3]) === 0)) return false;
        const [r, g, b] = m.slice(0, 3).map(Number);
        return Math.max(r, g, b) - Math.min(r, g, b) > 24;
      };
      const edges: string[] = [];
      for (const pane of Array.from(document.querySelectorAll('[data-testid^="canvas-pane-"]'))) {
        for (const el of Array.from(pane.querySelectorAll("*")) as HTMLElement[]) {
          const cs = getComputedStyle(el);
          const leftOnly = parseFloat(cs.borderLeftWidth) > 0 && parseFloat(cs.borderTopWidth) === 0;
          if (leftOnly && chromatic(cs.borderLeftColor)) edges.push(`border ${el.className}`);
          for (const m of cs.boxShadow.matchAll(/(rgba?\([^)]*\))\s+([\d.]+)px\s+0px\s+0px(?:\s+0px)?\s+inset/g)) {
            if (parseFloat(m[2]) > 0 && chromatic(m[1])) edges.push(`shadow ${el.className}`);
          }
        }
      }
      const rows = Array.from(
        document.querySelectorAll('[data-testid^="services-row-"], [data-testid^="goals-row-"], [data-testid^="fleet-node-"], [data-testid^="fleet-runtime-"]'),
      ) as HTMLElement[];
      return {
        edges,
        rows: rows.length,
        rowBorders: rows.map((r) => getComputedStyle(r).borderTopWidth),
        rowRadius: rows.map((r) => parseFloat(getComputedStyle(r).borderTopLeftRadius)),
      };
    });
    expect(found.edges).toEqual([]);
    expect(found.rows).toBeGreaterThan(8);
    expect(found.rowBorders.every((w) => w === "0px")).toBe(true);
    expect(found.rowRadius.every((r) => r > 0)).toBe(true);
  }
});

test("Pulse fits its pane at every width, moves while shown and draws nothing in a background tab", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { pulseFrames: number };
    w.pulseFrames = 0;
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      if (this.canvas.closest('[data-testid="pulse-graph"]')) w.pulseFrames++;
      return clear.apply(this, args);
    };
  });
  const frames = () => page.evaluate(() => (window as unknown as { pulseFrames: number }).pulseFrames);
  await openCanvasLab(page);
  await page.evaluate(() => {
    const { workspace } = (window as unknown as { lab: LabHandle }).lab;
    workspace.getState().openAutoSplitPane({ widgetId: "axe.pulse", bindings: {} });
  });
  const pulse = page.getByTestId(/^pulse-preset-/);
  await expect(pulse).toContainText("runs live on");
  await expect(page.getByTestId("pulse-node-mac")).toContainText("23%");

  for (const width of [820, 1100, 1440, 1800]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(() =>
        pulse.evaluate((root) => {
          const edge = root.getBoundingClientRect().right + 1;
          return [...root.querySelectorAll("*")].filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().right > edge).length;
        }),
      )
      .toBe(0);
  }

  const before = await frames();
  await expect.poll(async () => (await frames()) - before).toBeGreaterThan(5);
  await page.evaluate(() => (window as unknown as { lab: { workspace: { getState(): { createTab(): void } } } }).lab.workspace.getState().createTab());
  await expect(pulse).toBeHidden();
  const hidden = await frames();
  await page.waitForTimeout(500);
  expect(await frames()).toBe(hidden);
});

test("Pulse gives each node's runtimes a column under the node cards, which keep their height", async ({ page }) => {
  await page.goto("/?state=canvas&ops=1");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId("workspace")).toBeVisible();
  await page.evaluate(() => {
    const { workspace } = (window as unknown as { lab: LabHandle }).lab;
    workspace.getState().openAutoSplitPane({ widgetId: "axe.pulse", bindings: {} });
  });
  const card = page.getByTestId("pulse-runtimes");
  await expect(card).toContainText("3 of 5 ready · 2 running");
  await expect(page.getByTestId("pulse-runtimes-mac").getByText("claude-1")).toBeVisible();
  await expect(page.getByTestId("pulse-runtimes-vm").getByText("claude-1")).toBeVisible();
  await expect(page.getByTestId("pulse-runtimes-pi-lab")).toContainText("Offline");
  // All five in one read: read apart, they can come from either side of a relayout.
  const boxes = () =>
    page.evaluate(
      (ids) =>
        ids.map((id) => {
          const { y, width, height } = document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect();
          return { y, width, height };
        }),
      ["pulse-node-mac", "pulse-node-vm", "pulse-runtimes", "pulse-runtimes-mac", "pulse-runtimes-vm"],
    );
  // At 1060 the pane is just too narrow for two node cards beside each other.
  for (const width of [820, 1060, 1440, 1800]) {
    const before = (await boxes())[2]!.width;
    await page.setViewportSize({ width, height: 900 });
    await expect(async () => {
      const [mac, vm, all, onMac, onVm] = await boxes();
      // The panes follow the window a moment later; until then this is the last width's layout.
      expect(all!.width).not.toBe(before);
      expect(all!.y).toBeGreaterThanOrEqual(vm!.y + vm!.height);
      expect(all!.width).toBeGreaterThanOrEqual(mac!.width);
      // Beside each other exactly where the node cards are.
      expect(onMac!.y === onVm!.y).toBe(mac!.y === vm!.y);
    }).toPass({ timeout: 5_000 });
  }
});
