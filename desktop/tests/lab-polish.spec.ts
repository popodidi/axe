/**
 * Chat polish of task 3716 in real Chromium: bubble width at narrow and
 * wide panes, a long ref chip on one line inside its bubble, the action bar
 * reached from the bubble without a gap, the thread pane's slide (every
 * frame, wide and narrow), Show in chat from a thread root past the latest
 * page, and ⌘K's search row and panel heights. Screenshots go to the test output folder.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";
const rect = async (l: Locator) => (await l.boundingBox())!;
const LONG = "Status: the gallery for the chat polish is up, with every screenshot of the narrow chat, the thread pane and the long pill, and the notes for each item. ".repeat(2);
const DOC = "doc:team/research/20261216-desktop-chat-polish-and-settings-type-scale-gallery.md";
const FOUND = "doc:team/research/20261216-desktop-chat-polish-notes.md";

type Lab = { lab: { api: { say: (chat: number, sender: string, text: string, opts?: { refs?: string[] }) => void } } };
const say = (page: Page, sender: string, text: string, refs: string[] = []) =>
  page.evaluate(({ sender, text, refs }) => (window as unknown as Lab).lab.api.say(1, sender, text, { refs }), { sender, text, refs });
const message = (page: Page, text: string) => page.locator('[data-pane="primary"] article').filter({ hasText: text });
const expand = async (page: Page) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId("chrome-chat-layout").click();
  await page.getByLabel("Message", { exact: true }).focus();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  await expect.poll(async () => (await rect(page.getByTestId("chat-surface"))).width).toBeGreaterThanOrEqual(820);
  await page.waitForTimeout(300);
};

test("bubbles: a small gap on the empty side when narrow, a reading width when wide; the same in the thread", async ({ page }, info) => {
  await page.setViewportSize({ width: 720, height: 820 });
  await page.goto("/");
  await say(page, "bot:cos", LONG);
  await say(page, "owner", `Mine: ${LONG.replace(/Status: the gallery/g, "the list")}`);
  const column = page.locator('[data-pane="primary"] [role="log"] > div');
  const narrow = await rect(column);
  expect(narrow.width).toBeLessThan(680);
  for (const [text, own] of [["Status: the gallery", false], ["Mine:", true]] as const) {
    const b = await rect(message(page, text));
    // At most --bubble-gap (48px) of the lane stays empty beside it.
    const gap = own ? b.x - narrow.x : narrow.x + narrow.width - (b.x + b.width);
    expect(gap).toBeGreaterThanOrEqual(47);
    expect(gap).toBeLessThanOrEqual(49);
  }
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("1-narrow-chat.png") });

  await expand(page);
  const wide = await rect(column);
  expect(wide.width).toBeGreaterThan(780);
  for (const text of ["Status: the gallery", "Mine:"]) expect(Math.round((await rect(message(page, text))).width)).toBe(680);

  // The thread pane follows the same rule at its own width.
  await message(page, "Status: the gallery").hover();
  await message(page, "Status: the gallery").getByRole("button", { name: "Reply in thread" }).click();
  const pane = page.locator('[data-pane="thread"]');
  await expect(pane).toBeVisible();
  await page.getByRole("textbox", { name: "Reply in thread" }).fill("x");
  await page.waitForTimeout(400);
  const lane = await rect(pane.locator('[role="log"] > div'));
  const root = await rect(pane.locator("article").first());
  expect(lane.x + lane.width - (root.x + root.width)).toBeLessThanOrEqual(49);
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("2-thread-pane.png") });
});

test("a long ref chip stays on one line inside its bubble, cut with an ellipsis, the file name in view", async ({ page }, info) => {
  await page.setViewportSize({ width: 720, height: 820 });
  await page.goto("/");
  // A found doc whose title is long, beside the raw (unresolved) path.
  await page.evaluate(
    ({ ref }) =>
      (window as unknown as { lab: { api: { refs: Map<string, unknown> } } }).lab.api.refs.set(ref, {
        ref,
        kind: "doc",
        id: ref.slice(4),
        found: true,
        title: "Desktop chat polish, Settings toast and type scale: the screenshot gallery for every item of the task",
      }),
    { ref: FOUND },
  );
  await say(page, "bot:cos", `Gallery: ${DOC} has every screenshot.`, [DOC]);
  await say(page, "bot:cos", "The docs, docked below:", [DOC, FOUND, "task:42"]);
  const one = async (msg: Locator, chip: Locator) => {
    await expect(chip).toBeVisible();
    const b = await rect(msg);
    const c = await rect(chip);
    expect(c.x).toBeGreaterThanOrEqual(b.x);
    expect(c.x + c.width).toBeLessThanOrEqual(b.x + b.width + 0.5);
    expect(c.height).toBeLessThan(32);
    expect(await chip.evaluate((el) => getComputedStyle(el).whiteSpace)).toBe("nowrap");
  };
  for (const text of ["Gallery:", "The docs, docked"]) {
    const msg = message(page, text);
    const chip = msg.getByRole("button", { name: new RegExp(`^${DOC}`) });
    await one(msg, chip);
    await expect(chip).toHaveAttribute("title", DOC);
    // The path's head gives way first; the file name is cut only once the
    // head is gone (a dock chip is at most --media-max-width).
    const cut = await chip.evaluate((el) => {
      const [head, tail] = [...el.querySelectorAll("span > span")] as HTMLElement[];
      return {
        head: head.scrollWidth > head.clientWidth,
        ellipsis: getComputedStyle(head).textOverflow,
        tailFirst: tail.scrollWidth <= tail.clientWidth || head.clientWidth === 0,
      };
    });
    expect(cut).toEqual({ head: true, ellipsis: "ellipsis", tailFirst: true });
  }
  // The found doc: its long title ends in an ellipsis; a click still opens it.
  const msg = message(page, "The docs, docked");
  const found = msg.getByRole("button", { name: new RegExp(`^${FOUND}`) });
  await one(msg, found);
  expect(await found.locator("span").filter({ hasText: "Desktop chat polish" }).evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("3-long-pill.png") });
  await found.click();
  await expect(page.getByTestId("preview-modal")).toBeVisible();
  await expect(page.getByTestId("preview-modal")).toHaveAttribute("data-kind", "doc");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("preview-modal")).toHaveCount(0);
  await found.click({ modifiers: ["Meta"] });
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.values(
          (window as unknown as { lab: { workspace: { getState: () => { panes: Record<string, { componentId: string; bindings: Record<string, unknown> }> } } } })
            .lab.workspace.getState().panes,
        ).map((p) => `${p.componentId}:${String(p.bindings.path ?? "")}`),
      ),
    )
    .toContain(`axe.doc:${FOUND.slice(4)}`);
  expect(await page.locator('[data-pane="primary"] [role="log"]').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test("the action bar stays while the pointer moves from the bubble onto it, and its buttons click", async ({ page }) => {
  await page.goto("/");
  await say(page, "bot:cos", "First of two");
  await say(page, "bot:cos", "Second of two, the one to react to");
  const msg = message(page, "Second of two");
  const bar = msg.getByRole("toolbar", { name: "Message actions" });
  const b = await rect(msg);
  await page.mouse.move(b.x + 20, b.y + b.height - 6);
  await expect.poll(() => bar.evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
  const react = await rect(bar.getByRole("button", { name: "React" }));
  // The bar overlaps the bubble's top edge: no gap on the way up to it.
  const t = await rect(bar);
  expect(t.y + t.height).toBeGreaterThan(b.y);
  const to = { x: react.x + react.width / 2, y: react.y + react.height / 2 };
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(b.x + 20 + ((to.x - b.x - 20) * i) / steps, b.y + b.height - 6 + ((to.y - (b.y + b.height - 6)) * i) / steps);
    expect(await bar.evaluate((el) => getComputedStyle(el).opacity), `step ${i}`).not.toBe("0");
  }
  await page.mouse.down();
  await page.mouse.up();
  await bar.getByRole("button", { name: "React 👀" }).click();
  await expect(msg.getByRole("button", { name: /👀/ })).toBeVisible();
  // The keyboard reaches it too.
  await message(page, "First of two").getByRole("button", { name: "Copy" }).focus();
  await expect.poll(() => message(page, "First of two").getByRole("toolbar").evaluate((el) => getComputedStyle(el).opacity)).toBe("1");
});

// Every frame's pane and primary widths while `act` runs and the motion
// settles (task 3775: a leaked narrow `width: auto` made the wide pane open
// at its content width, squeezing the chat, then snap to its own width).
type Frame = { phase: string | null; pane: number; primary: number; paneX: number };
async function frames(page: Page, act: () => Promise<void>): Promise<Frame[]> {
  await page.evaluate(() => {
    const w = window as unknown as { motionFrames: Frame[]; motionStop: boolean };
    w.motionFrames = [];
    w.motionStop = false;
    const tick = () => {
      const pane = document.querySelector<HTMLElement>('[data-pane="thread"]');
      const primary = document.querySelector<HTMLElement>('[data-pane="primary"]')!.getBoundingClientRect();
      const r = pane?.getBoundingClientRect();
      w.motionFrames.push({ phase: pane?.dataset.phase ?? null, pane: r?.width ?? 0, primary: primary.width, paneX: r?.x ?? 0 });
      if (!w.motionStop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await act();
  await page.waitForTimeout(600);
  return page.evaluate(() => {
    const w = window as unknown as { motionFrames: Frame[]; motionStop: boolean };
    w.motionStop = true;
    return w.motionFrames;
  });
}
const monotonic = (xs: number[], dir: 1 | -1) => xs.every((x, i) => i === 0 || (x - xs[i - 1]!) * dir >= -0.5);
const openThread = async (page: Page) => {
  await message(page, "Status: the gallery").hover();
  await message(page, "Status: the gallery").getByRole("button", { name: "Reply in thread" }).click();
};

test("wide: the thread pane slides in and out via transform at its chosen width without per-frame primary reflow", async ({ page }) => {
  await page.goto("/");
  // A long root: its content width is far wider than the pane.
  await say(page, "bot:cos", LONG);
  await expand(page);
  const full = (await rect(page.locator('[data-pane="primary"]'))).width;

  const open = await frames(page, () => openThread(page));
  const pane = page.locator('[data-pane="thread"]');
  await expect(pane).not.toHaveAttribute("data-phase");
  const restPane = await rect(pane);
  expect(Math.round(restPane.width)).toBe(400);
  const rest = (await rect(page.locator('[data-pane="primary"]'))).width;
  const moving = open.filter((f) => f.phase);
  expect(moving.length).toBeGreaterThan(0);
  // Compositor slide-in: pane keeps its chosen width (never content width) while gliding in from the right.
  expect(moving.filter((f) => f.paneX > restPane.x + 2 && f.paneX < restPane.x + restPane.width - 2).length).toBeGreaterThan(0);
  expect(monotonic(moving.map((f) => f.paneX), -1)).toBe(true);
  for (const f of moving) {
    expect(f.pane).toBeCloseTo(400, 0);
    expect(f.primary).toBeCloseTo(rest, 0);
  }
  for (const f of open) {
    expect(f.pane).toBeLessThanOrEqual(400.5);
    expect(f.primary).toBeGreaterThanOrEqual(rest - 0.5);
  }

  const close = await frames(page, () => page.getByRole("button", { name: "Close thread" }).click());
  await expect(pane).toHaveCount(0);
  const closing = close.filter((f) => f.phase === "closing");
  expect(closing.filter((f) => f.paneX > restPane.x + 2 && f.paneX < restPane.x + restPane.width - 2).length).toBeGreaterThan(0);
  expect(monotonic(closing.map((f) => f.paneX), 1)).toBe(true);
  for (const f of closing) {
    expect(f.pane).toBeCloseTo(400, 0);
    expect(f.primary).toBeCloseTo(full, 0);
  }
  for (const f of close) expect(f.primary).toBeLessThanOrEqual(full + 0.5);
  expect((await rect(page.locator('[data-pane="primary"]'))).width).toBeCloseTo(full, 0);
});

test("narrow: the thread pane slides over the chat from the right and back; the chat keeps its width", async ({ page }) => {
  await page.setViewportSize({ width: 840, height: 820 });
  await page.goto("/");
  await say(page, "bot:cos", LONG);
  const surface = await rect(page.getByTestId("chat-surface"));
  const full = (await rect(page.locator('[data-pane="primary"]'))).width;

  const open = await frames(page, () => openThread(page));
  const pane = page.locator('[data-pane="thread"]');
  await expect(pane).not.toHaveAttribute("data-phase");
  const moving = open.filter((f) => f.phase);
  expect(moving.filter((f) => f.paneX > surface.x + 2 && f.paneX < surface.x + surface.width - 2).length).toBeGreaterThan(0);
  expect(monotonic(moving.map((f) => f.paneX), -1)).toBe(true);
  for (const f of open) expect(f.primary).toBeCloseTo(full, 0);
  for (const f of moving) expect(f.pane).toBeCloseTo(surface.width, 0);

  const close = await frames(page, () => page.getByRole("button", { name: /^Back to/ }).click());
  await expect(pane).toHaveCount(0);
  const closing = close.filter((f) => f.phase === "closing");
  expect(closing.filter((f) => f.paneX > surface.x + 2 && f.paneX < surface.x + surface.width - 2).length).toBeGreaterThan(0);
  expect(monotonic(closing.map((f) => f.paneX), 1)).toBe(true);
  for (const f of close) expect(f.primary).toBeCloseTo(full, 0);
});

test.describe("reduced motion", () => {
  test.use({ reducedMotion: "reduce" });
  test("the thread pane opens and closes at once", async ({ page }) => {
    await page.goto("/");
    await expand(page);
    const hello = page.locator('[data-pane="primary"] article').filter({ hasText: "Hello, I am" });
    await hello.hover();
    await hello.getByRole("button", { name: "Reply in thread" }).click();
    const pane = page.locator('[data-pane="thread"]');
    await expect(pane).toBeVisible();
    await expect(pane).not.toHaveAttribute("data-phase");
    expect(Math.round((await pane.boundingBox())!.width)).toBe(400);
    await page.getByRole("button", { name: "Close thread" }).click();
    await expect(pane).toHaveCount(0);
  });
});

test("Show in chat: the main chat loads older history to the thread's root, scrolls to it and marks it", async ({ page }, info) => {
  await page.setViewportSize({ width: 720, height: 820 });
  await page.goto("/?state=history");
  await page.getByTestId("chat-title-trigger").click();
  await page.getByRole("option", { name: /Hello, I am cos/ }).first().click();
  const pane = page.locator('[data-pane="thread"]');
  const root = pane.locator("article").first();
  await expect(root).toContainText("Hello, I am");
  // Narrow: the thread covers the chat; Show in chat goes back to it.
  await root.hover();
  await root.getByRole("button", { name: "Show in chat" }).click();
  await expect(pane).toHaveCount(0);
  const target = page.locator('[data-pane="primary"] article').filter({ hasText: "Hello, I am" });
  await expect(target).toHaveAttribute("data-flash", "true");
  const log = await rect(page.locator('[data-pane="primary"] [role="log"]'));
  await expect
    .poll(async () => {
      const t = await rect(target);
      return t.y >= log.y && t.y + t.height <= log.y + log.height;
    })
    .toBe(true);
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("4-show-in-chat.png") });
  await expect(target).not.toHaveAttribute("data-flash", "true", { timeout: 3000 });
});

test("⌘K: the search row keeps its height empty, typed and with no match; the panel fits what it lists", async ({ page }, info) => {
  await page.goto("/?state=many");
  await page.getByLabel("Message", { exact: true }).focus();
  await page.keyboard.press(`${mod}+K`);
  const input = page.getByRole("combobox");
  const panel = page.getByTestId("cmdk-panel");
  await expect(page.getByRole("option")).toHaveCount(50);
  await page.waitForTimeout(400);
  const empty = { input: (await rect(input)).height, panel: (await rect(panel)).height };
  await page.screenshot({ path: info.outputPath("5-cmdk-list.png") });
  await input.fill("rollback checklist #24");
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.waitForTimeout(400);
  const typed = { input: (await rect(input)).height, panel: (await rect(panel)).height };
  await input.fill("zzzz-nothing");
  await expect(page.getByText("No matches")).toBeVisible();
  await page.waitForTimeout(400);
  const none = { input: (await rect(input)).height, panel: (await rect(panel)).height };
  await page.screenshot({ path: info.outputPath("6-cmdk-no-match.png") });
  expect(typed.input).toBe(empty.input);
  expect(none.input).toBe(empty.input);
  // Fits its content: one row or the one-line empty state, not the full list's box.
  expect(typed.panel).toBeLessThan(empty.panel / 2);
  expect(none.panel).toBeLessThan(empty.panel / 2);
  const content = await panel.evaluate((el) => (el.firstElementChild as HTMLElement).offsetHeight);
  expect(Math.abs(none.panel - content - 2)).toBeLessThanOrEqual(1);
  // Read-only bot-to-bot chats rank below every writable one, across pages.
  await input.fill("");
  await expect(page.getByRole("option")).toHaveCount(50);
  const hints = await page.locator('[role="option"] [data-hint]').allTextContents();
  expect(hints.includes("Read-only")).toBe(false);
});

test("composer geometry: Option A floating capsule (24px -> 18px multiline) with balanced wide/narrow insets across Full (with thread) and Side", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByLabel("Message", { exact: true }).waitFor();
  const settled = () => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => null))));
  const measure = (pane: "primary" | "thread") =>
    page.evaluate((p) => {
      const form = document.querySelector<HTMLElement>('[data-testid="hud"]')?.dataset.form;
      const panel =
        form === "full"
          ? document.querySelector<HTMLElement>(`[data-pane="${p}"]`)!
          : document.querySelector<HTMLElement>('[data-testid="companion"]')!;
      const row = document.querySelector<HTMLElement>(`[data-pane="${p}"] [data-composer-host="${p}"]`)!.parentElement!;
      const composer = row.parentElement!;
      const pr = panel.getBoundingClientRect();
      const rr = row.getBoundingClientRect();
      const rcs = getComputedStyle(row);
      const ccs = getComputedStyle(composer);
      return {
        rowRadius: parseFloat(rcs.borderBottomLeftRadius),
        alignItems: rcs.alignItems,
        multiline: row.getAttribute("data-multiline"),
        padLeft: parseFloat(ccs.paddingLeft),
        padRight: parseFloat(ccs.paddingRight),
        padBottom: parseFloat(ccs.paddingBottom),
        leftGap: Math.round(rr.left - pr.left),
        rightGap: Math.round(pr.right - rr.right),
        bottomGap: Math.round(pr.bottom - rr.bottom),
        outline: rcs.outlineStyle,
      };
    }, pane);

  // Side (default): narrow 10px balanced inset, independent 24px single-line capsule.
  await settled();
  const initial = await measure("primary");
  expect(initial.padLeft).toBe(10);
  expect(initial.padRight).toBe(10);
  expect(initial.padBottom).toBe(10);
  expect(initial.leftGap).toBe(initial.bottomGap);
  expect(initial.rightGap).toBe(initial.bottomGap);
  expect(initial.rowRadius).toBe(24);
  expect(initial.alignItems).toBe("center");
  expect(initial.multiline).toBeNull();
  expect(initial.outline).toBe("none");

  // Multiline eases to 18px and anchors controls to flex-end.
  await page.getByLabel("Message", { exact: true }).fill("Line 1\nLine 2\nLine 3");
  await settled();
  const multi = await measure("primary");
  expect(multi.leftGap).toBe(multi.bottomGap);
  expect(multi.multiline).toBe("true");
  expect(multi.rowRadius).toBe(18);
  expect(multi.alignItems).toBe("flex-end");

  // Full-area with thread side-by-side: primary uses 14px wide inset (multiline still 18px),
  // thread uses 10px narrow inset (single-line 24px capsule).
  await expand(page);
  const first = page.locator('[data-pane="primary"] article').first();
  await first.hover();
  await first.getByRole("button", { name: "Reply in thread" }).click();
  await expect(page.locator('[data-pane="thread"]')).toBeVisible();
  await settled();
  const fullPrimary = await measure("primary");
  const fullThread = await measure("thread");
  expect(fullPrimary.padBottom).toBe(14);
  expect(fullPrimary.leftGap).toBe(fullPrimary.bottomGap);
  expect(fullPrimary.rowRadius).toBe(18);
  expect(fullThread.padBottom).toBe(10);
  expect(fullThread.rightGap).toBe(fullThread.bottomGap);
  expect(fullThread.rowRadius).toBe(24);
  expect(fullThread.alignItems).toBe("center");

  // Back to Side (docked narrow): 10px balanced inset, multiline draft preserved at 18px.
  await page.getByRole("button", { name: "Close thread" }).click();
  await settled();
  await page.keyboard.press(`${mod}+Shift+KeyB`);
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
  await settled();
  const side = await measure("primary");
  expect(side.padLeft).toBe(10);
  expect(side.padRight).toBe(10);
  expect(side.padBottom).toBe(10);
  expect(side.leftGap).toBe(side.bottomGap);
  expect(side.rightGap).toBe(side.bottomGap);
  expect(side.rowRadius).toBe(18);
});
