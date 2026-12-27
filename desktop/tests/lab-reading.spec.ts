/**
 * Real-Chromium browser acceptance suite for focused reading mode in `axe.doc`
 * canvas panes:
 * - Default regular view, quiet header toggle with accessible name/pressed state
 * - Smooth right-rail slide-out, left Contents collapse, and center expansion
 * - Per-pane isolation across multiple open document panes
 * - Full restore of prior tocOpen and active inspector railTab without remount,
 *   DataHub refetch, scroll reset, or lost text selection
 * - Narrow viewport (< 780px) coherence and reachable exit control
 * - Reduced-motion 0ms snap
 */
import { expect, test, type Page } from "@playwright/test";

type LabHandle = {
  api: {
    resourceReads: Map<string, number>;
  };
  hud: {
    getState: () => { form: string; setForm: (f: string) => void };
  };
  workspace: {
    getState: () => {
      focusedPaneId: string | null;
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

test("wide tables and code stay inside the document column beside the comments rail", async ({ page }) => {
  await openCanvasLab(page);
  await page.getByRole("link", { name: "Release Checklist" }).click({ modifiers: ["Meta"] });
  const article = page.locator("article[data-pane-flex]");
  await expect(article.locator("table")).toBeVisible();
  await page.getByRole("tab", { name: /Comments/ }).click();
  await expect(page.getByText("Canary latency threshold looks good.")).toBeVisible();

  // Wide content should scroll locally, without pushing prose under the sticky rail.
  expect(await article.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
});

test("doc focused reading mode toggles smoothly, isolates panes, preserves scroll/state/selection, handles narrow & reduced motion", async ({ page }) => {
  await openCanvasLab(page);
  await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.hud.getState().setForm("side"));

  // Open Release Checklist (long synthetic doc with table, code, and SVG image) in pane 1.
  await page.getByTestId("hud").getByRole("link", { name: "Release Checklist" }).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");
  await page.waitForTimeout(350);

  const pane1Id = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  const pane1 = page.getByTestId(`canvas-pane-${pane1Id}`);
  const toggle1 = pane1.getByRole("button", { name: "Enter reading mode" });
  const tocRail1 = pane1.locator("[data-toc-rail]");
  const meta1 = pane1.locator('aside[aria-label="Doc metadata"]');
  const body1 = pane1.locator("article[data-pane-flex]");
  const scrollBox1 = pane1.locator("[data-pane-body]");

  // Default regular view: toggle unpressed, TOC pinned, metadata visible & interactive.
  await expect(toggle1).toBeVisible();
  await expect(toggle1).toHaveAttribute("aria-pressed", "false");
  await expect(tocRail1).toHaveAttribute("data-pinned", "");
  await expect(meta1).not.toHaveAttribute("inert", "");
  await expect(meta1).not.toHaveAttribute("aria-hidden", "true");

  // Switch inspector tab to Comments and mark DOM sentinel to verify no remount and tab restore.
  await meta1.getByRole("tab", { name: /Comments/ }).click();
  await expect(meta1).toHaveAttribute("data-rail-tab", "comments");
  await expect(meta1.getByText("Canary latency threshold looks good.")).toBeVisible();

  await pane1.evaluate((el) => {
    const art = el.querySelector("article[data-pane-flex]") as (HTMLElement & { __readingSentinel?: string }) | null;
    if (art) art.__readingSentinel = "intact";
  });

  // Scroll down inside the long doc and create a text selection inside the body.
  const scrollSetup = await scrollBox1.evaluate((el) => {
    el.scrollTop = 180;
    const h = el.querySelector("article[data-pane-flex] h2");
    if (h?.firstChild) {
      const range = document.createRange();
      range.selectNodeContents(h.firstChild);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    return { scrollTop: el.scrollTop, selected: window.getSelection()?.toString() ?? "" };
  });
  expect(scrollSetup.scrollTop).toBeGreaterThan(100);
  expect(scrollSetup.selected.length).toBeGreaterThan(3);

  const readsBefore = await page.evaluate(
    () => (window as unknown as { lab: LabHandle }).lab.api.resourceReads.get("doc.detail:guides/release-checklist.md:") ?? 0,
  );
  const bodyWidthBefore = (await body1.boundingBox())!.width;

  // Keyboard focus + activation enters reading mode and animates body expansion smoothly.
  await toggle1.focus();
  await expect(toggle1).toBeFocused();
  const motionWidths = await page.evaluate(async (id) => {
    const pane = document.querySelector(`[data-testid="canvas-pane-${id}"]`)!;
    const btn = pane.querySelector<HTMLButtonElement>("[data-reading-mode-toggle]")!;
    const art = pane.querySelector("article[data-pane-flex]")!;
    const widths: number[] = [art.getBoundingClientRect().width];
    btn.click();
    const t0 = performance.now();
    await new Promise<void>((resolve) => {
      const tick = () => {
        widths.push(art.getBoundingClientRect().width);
        if (performance.now() - t0 < 400) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
    return widths;
  }, pane1Id);

  const finalBodyWidth = motionWidths[motionWidths.length - 1]!;
  expect(finalBodyWidth).toBeGreaterThan(bodyWidthBefore + 200);
  // Confirm intermediate animation frames existed between start and final width.
  const hasMidFrame = motionWidths.some((w) => w > bodyWidthBefore + 20 && w < finalBodyWidth - 20);
  expect(hasMidFrame).toBe(true);

  const exitToggle1 = pane1.getByRole("button", { name: "Exit reading mode" });
  await expect(exitToggle1).toHaveAttribute("aria-pressed", "true");
  await expect(tocRail1).not.toHaveAttribute("data-pinned", "");
  await expect(meta1).toHaveAttribute("inert", "");
  await expect(meta1).toHaveAttribute("aria-hidden", "true");

  // Scroll position did not reset to 0, DOM did not remount, and DataHub did not refetch.
  const afterEnter = await pane1.evaluate((el) => {
    const sb = el.querySelector("[data-pane-body]") as HTMLElement;
    const art = el.querySelector("article[data-pane-flex]") as HTMLElement & { __readingSentinel?: string };
    return {
      scrollTop: sb.scrollTop,
      sentinel: art.__readingSentinel,
      selected: window.getSelection()?.toString() ?? "",
    };
  });
  expect(afterEnter.scrollTop).toBeGreaterThan(50);
  expect(afterEnter.sentinel).toBe("intact");
  expect(afterEnter.selected).toBe(scrollSetup.selected);

  // Open a second doc pane (Architecture) -> pane isolation: pane 2 starts in regular view while pane 1 stays in reading mode.
  await page.getByTestId("hud").getByRole("link", { name: "Architecture" }).click({ modifiers: ["Meta"] });
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "2");
  await page.waitForTimeout(350);
  const pane2Id = await page.evaluate(() => (window as unknown as { lab: LabHandle }).lab.workspace.getState().focusedPaneId!);
  expect(pane2Id).not.toBe(pane1Id);
  const pane2 = page.getByTestId(`canvas-pane-${pane2Id}`);
  await expect(pane2.getByRole("button", { name: "Enter reading mode" })).toHaveAttribute("aria-pressed", "false");
  await expect(pane1.getByRole("button", { name: "Exit reading mode" })).toHaveAttribute("aria-pressed", "true");

  // Close pane 2 so pane 1 is wide again, then exit reading mode via keyboard Space and verify full restore.
  await pane2.getByRole("button", { name: /^Close / }).click();
  await expect(page.getByTestId("canvas-workspace")).toHaveAttribute("data-pane-count", "1");
  await page.waitForTimeout(350);

  await exitToggle1.focus();
  await page.keyboard.press("Space");
  await page.waitForTimeout(350);
  await expect(pane1.getByRole("button", { name: "Enter reading mode" })).toHaveAttribute("aria-pressed", "false");
  await expect(tocRail1).toHaveAttribute("data-pinned", "");
  await expect(meta1).not.toHaveAttribute("inert", "");
  await expect(meta1).toHaveAttribute("data-rail-tab", "comments");
  await expect(meta1.getByText("Canary latency threshold looks good.")).toBeVisible();
  const restoredBodyWidth = (await body1.boundingBox())!.width;
  expect(restoredBodyWidth).toBeCloseTo(bodyWidthBefore, 0);

  // Verify prior collapsed TOC state is also preserved on enter -> exit.
  await tocRail1.getByRole("button", { name: "Collapse contents" }).click();
  await expect(tocRail1).not.toHaveAttribute("data-pinned", "");
  await pane1.getByRole("button", { name: "Enter reading mode" }).click();
  await expect(pane1.getByRole("button", { name: "Exit reading mode" })).toHaveAttribute("aria-pressed", "true");
  await pane1.getByRole("button", { name: "Exit reading mode" }).click();
  await expect(tocRail1).not.toHaveAttribute("data-pinned", "");

  const readsAfter = await page.evaluate(
    () => (window as unknown as { lab: LabHandle }).lab.api.resourceReads.get("doc.detail:guides/release-checklist.md:") ?? 0,
  );
  expect(readsAfter).toBe(readsBefore);

  // Narrow viewport (< 780px pane): reading mode stays coherent, exit button stays visible, meta collapses & restores.
  await page.setViewportSize({ width: 640, height: 760 });
  await page.waitForTimeout(150);
  await expect(pane1.locator("[data-toc-fold]")).toBeVisible();
  const narrowEnter = pane1.getByRole("button", { name: "Enter reading mode" });
  await expect(narrowEnter).toBeVisible();
  await narrowEnter.click();
  await page.waitForTimeout(350);
  await expect(pane1.getByRole("button", { name: "Exit reading mode" })).toBeVisible();
  await expect(meta1).toHaveAttribute("inert", "");
  const narrowMetaHeight = (await meta1.boundingBox())?.height ?? 0;
  expect(narrowMetaHeight).toBeLessThan(2);
  await pane1.getByRole("button", { name: "Exit reading mode" }).click();
  await page.waitForTimeout(350);
  await expect(meta1).not.toHaveAttribute("inert", "");
  const narrowMetaRestored = (await meta1.boundingBox())?.height ?? 0;
  expect(narrowMetaRestored).toBeGreaterThan(60);

  // Reduced motion: snaps immediately (0ms transition duration) with full final geometry.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForTimeout(100);
  const reducedBefore = (await body1.boundingBox())!.width;
  await pane1.getByRole("button", { name: "Enter reading mode" }).click();
  const reducedAfterImmediate = (await body1.boundingBox())!.width;
  expect(reducedAfterImmediate).toBeGreaterThan(reducedBefore + 200);
  const transitionDur = await pane1.locator('[data-container="pane"]').evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(transitionDur).toBe("0s");
});
