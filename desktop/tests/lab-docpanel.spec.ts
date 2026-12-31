/**
 * A doc's Comments panel opens inside its own pane or preview window: never
 * over the chat, another pane or the header, at any pane width.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

const DOC = "guides/release-checklist.md";
const OTHER = "guides/architecture.md";

type Lab = {
  api: { setAppSettings: (p: { theme: "dark" | "light" }) => Promise<unknown> };
  hud: { getState: () => { setForm: (f: string) => void; setPreview: (item: unknown) => void } };
  workspace: {
    getState: () => {
      splitPaneManual: (input: Record<string, unknown>) => { value?: { pane: { paneId: string } } };
      configurePane: (paneId: string, patch: Record<string, unknown>) => void;
      toggleZoom: (paneId: string) => void;
      closePane: (paneId: string) => void;
    };
  };
};
const inLab = <A, R>(page: Page, fn: (lab: Lab, arg: A) => R, arg: A) =>
  page.evaluate(`(${fn.toString()})(window.lab, ${JSON.stringify(arg)})`) as Promise<R>;

async function start(page: Page, width = 1440) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/?state=canvas");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByTestId("workspace")).toBeVisible();
  await inLab(page, (lab) => lab.hud.getState().setForm("side"), null);
}

/** Opens a doc in a pane; `readingMode` hides its side rail. */
async function open(page: Page, path = DOC, readingMode = false, position = "replace") {
  const id = await inLab(
    page,
    (lab, a) => {
      const s = lab.workspace.getState();
      const paneId = s.splitPaneManual({ widgetId: "axe.doc", bindings: { path: a.path }, position: a.position, focus: true }).value!.pane.paneId;
      if (a.readingMode) s.configurePane(paneId, { mode: "patch", config: { readingMode: true } });
      return paneId;
    },
    { path, readingMode, position },
  );
  const pane = page.getByTestId(`canvas-pane-${id}`);
  await expect(pane.locator("article h1")).toBeVisible();
  return { id, pane };
}
const reading = (page: Page, id: string, on: boolean) =>
  inLab(page, (lab, a) => lab.workspace.getState().configurePane(a.id, { mode: "patch", config: { readingMode: a.on } }), { id, on });

const button = (box: Locator) => box.locator("article").getByRole("button", { name: /^Comments/ });
/** By role on the page, wherever the panel is drawn. */
const panels = (page: Page) => page.getByRole("complementary", { name: "Comments", exact: true });
const draft = (box: Locator) => box.getByRole("textbox", { name: "Comment on this doc" });

/** Open and at rest. */
async function settled(panel: Locator) {
  await expect(panel).toBeVisible();
  await expect(panel).not.toHaveAttribute("data-phase", /./);
  // On a slow machine a transition can outlive the phase that began it.
  await panel.evaluate((el) => Promise.all(el.closest("[data-beside], section, body")!.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => {}))));
}

/** The panel lies in `box`, under its header, down to its foot; its comment box is in view. */
async function inside(panel: Locator, box: Locator) {
  await settled(panel);
  const [p, b, h] = [(await panel.boundingBox())!, (await box.boundingBox())!, (await box.locator("header").first().boundingBox())!];
  expect(p.x).toBeGreaterThanOrEqual(b.x - 0.5);
  expect(p.y).toBeGreaterThanOrEqual(h.y + h.height - 0.5);
  expect(p.x + p.width).toBeCloseTo(b.x + b.width, 0);
  expect(p.y + p.height).toBeCloseTo(b.y + b.height, 0);
  const t = (await draft(panel).boundingBox())!;
  expect(t.y + t.height).toBeLessThanOrEqual(b.y + b.height);
  return { panel: p, box: b };
}

/** Whether the point in the middle of `el` shows `el`, not something over it. */
const uncovered = (el: Locator) =>
  el.evaluate((n) => {
    const r = n.getBoundingClientRect();
    return n.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  });

test("reading mode: the panel sits beside the text, inside the pane, and stays while the doc scrolls", async ({ page }) => {
  await start(page, 1600);
  const { pane } = await open(page, DOC, true);
  await button(pane).click();
  const at = await inside(panels(page), pane);
  expect(await uncovered(page.getByTestId("hud-card"))).toBe(true);
  // Beside: the text ends where the panel starts, and keeps a readable width.
  const text = (await pane.locator("article[data-pane-flex]").boundingBox())!;
  expect(text.x + text.width).toBeLessThanOrEqual(at.panel.x);
  expect(text.width).toBeGreaterThan(350);
  const body = pane.locator("[data-pane-body]");
  await body.evaluate((el) => el.scrollTo(0, 300));
  expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
  expect((await panels(page).boundingBox())!).toEqual(at.panel);
});

test("a narrow pane: the panel covers the doc from its right edge, and all of a very narrow one", async ({ page }) => {
  await start(page, 1100);
  const { pane } = await open(page);
  await button(pane).click();
  const at = await inside(panels(page), pane);
  expect(at.box.width).toBeLessThan(780);
  expect(at.panel.width).toBeLessThan(at.box.width);
  expect(await uncovered(page.getByTestId("hud-card"))).toBe(true);
  await page.setViewportSize({ width: 860, height: 900 });
  await expect.poll(async () => (await pane.boundingBox())!.width).toBeLessThan(480);
  const narrow = await inside(panels(page), pane);
  expect(narrow.panel.width).toBeCloseTo(narrow.box.width, 0);
});

for (const width of [1440, 700]) {
  test(`the preview window at ${width}px: the panel is inside it, and Esc closes the panel first`, async ({ page }) => {
    await start(page, width);
    await inLab(page, (lab, path) => lab.hud.getState().setPreview({ kind: "doc", path, target: `doc:${path}` }), DOC);
    const modal = page.getByTestId("preview-modal");
    await button(modal).click();
    await inside(panels(page), modal);
    await page.keyboard.press("Escape");
    await expect(panels(page)).toHaveCount(0);
    await expect(modal).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
  });
}

test("two doc panes: each has its own panel, and Esc closes the one in use", async ({ page }) => {
  await start(page, 1700);
  const a = await open(page, DOC, true);
  const b = await open(page, OTHER, true, "right");
  await button(a.pane).click();
  await button(b.pane).click();
  const [inA, inB] = [a, b].map((x) => x.pane.getByRole("complementary", { name: "Comments", exact: true })) as [Locator, Locator];
  await inside(inA, a.pane);
  await inside(inB, b.pane);
  // Typing in the chat, Esc is the chat's.
  await page.getByTestId("hud").getByRole("textbox").first().click();
  await page.keyboard.press("Escape");
  await expect(panels(page)).toHaveCount(2);
  // The text of A in use, with no field focused.
  await a.pane.locator("article h1").click({ position: { x: 20, y: 10 } });
  await page.keyboard.press("Escape");
  await expect(inA).toHaveCount(0);
  await expect(inB).toBeVisible();
  await inB.getByRole("heading", { name: "Comments" }).click();
  await page.keyboard.press("Escape");
  await expect(panels(page)).toHaveCount(0);
});

test("a draft survives the width limit, reading mode, a split, a zoom and closing the pane", async ({ page }) => {
  await start(page, 1600);
  const { id, pane } = await open(page, DOC, true);
  await button(pane).click();
  await settled(panels(page));
  await draft(pane).fill("Half a thought");
  // Across the limit and back: the same panel, over the text, then beside it.
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect.poll(async () => (await pane.boundingBox())!.width).toBeLessThan(780);
  await inside(panels(page), pane);
  await expect(draft(pane)).toHaveValue("Half a thought");
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect.poll(async () => (await pane.boundingBox())!.width).toBeGreaterThan(900);
  await inside(panels(page), pane);
  // Split, then zoom the other pane: nothing of this one is left in view.
  const other = await open(page, OTHER, false, "right");
  await inside(panels(page), pane);
  await inLab(page, (lab, p) => lab.workspace.getState().toggleZoom(p), other.id);
  await expect(panels(page)).toBeHidden();
  await inLab(page, (lab, p) => lab.workspace.getState().toggleZoom(p), other.id);
  await inLab(page, (lab, p) => lab.workspace.getState().closePane(p), other.id);
  await expect(other.pane).toHaveCount(0);
  await expect(draft(pane)).toHaveValue("Half a thought");
  // Out of reading mode the rail takes over: no panel, the text at full width.
  await reading(page, id, false);
  await expect(panels(page)).toHaveCount(0);
  await expect(pane.getByRole("tab", { name: /^Comments/ })).toHaveAttribute("aria-selected", "true");
  await expect(draft(pane)).toHaveValue("Half a thought");
  await expect(pane.locator("[data-pane-body]")).toHaveCSS("margin-right", "0px");
  // Closed with the panel open, then opened again.
  await reading(page, id, true);
  await button(pane).click();
  await settled(panels(page));
  await inLab(page, (lab, p) => lab.workspace.getState().closePane(p), id);
  await expect(panels(page)).toHaveCount(0);
  const again = await open(page, DOC, true);
  await button(again.pane).click();
  await expect(draft(again.pane)).toHaveValue("Half a thought");
});

test("a narrow pane made wide hands its open panel to the rail", async ({ page }) => {
  await start(page, 1100);
  const { pane } = await open(page);
  await button(pane).click();
  await settled(panels(page));
  await draft(pane).fill("Half a thought");
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(panels(page)).toHaveCount(0);
  await expect(draft(pane)).toBeVisible();
  await expect(draft(pane)).toHaveValue("Half a thought");
});

for (const motion of ["no-preference", "reduce"] as const) {
  test(`the panel ${motion === "reduce" ? "opens at once with reduced motion" : "slides"}, with nothing to scroll sideways`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: motion });
    await start(page, 1600);
    const { pane } = await open(page, DOC, true);
    const seen = await pane.evaluate(async (el) => {
      const phases = new Set<string>();
      let sideways = 0;
      [...el.querySelectorAll<HTMLButtonElement>("article button")].find((b) => b.textContent!.startsWith("Comments"))!.click();
      const t0 = performance.now();
      while (performance.now() - t0 < 600) {
        await new Promise(requestAnimationFrame);
        phases.add(el.querySelector<HTMLElement>("[data-slide-pane]")?.dataset.phase ?? "");
        for (const box of [el, ...el.querySelectorAll<HTMLElement>("[data-pane-body], [data-beside]"), document.documentElement])
          sideways = Math.max(sideways, box.scrollLeft, box.matches("[data-pane-body], :root") ? box.scrollWidth - box.clientWidth : 0);
      }
      return { phases: [...phases], sideways };
    });
    expect(seen.sideways).toBe(0);
    expect(seen.phases.includes("opening")).toBe(motion !== "reduce");
    await inside(panels(page), pane);
  });
}
