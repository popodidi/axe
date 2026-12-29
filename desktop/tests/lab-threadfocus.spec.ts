/**
 * Thread focus (task 4197): in Full chat, the thread bar's focus button
 * gives the open thread the whole chat area as one rounded, padded card;
 * the main chat stays mounted under it, so its draft and reading position
 * survive. Pressing it again, Esc or closing the thread returns to the
 * side-by-side split. Side chat has no focus button (the thread already
 * replaces the chat there).
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

const box = async (loc: Locator) => (await loc.boundingBox())!;

test("focus button toggles the thread over the whole Full chat area and back, keeping drafts and scroll", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.waitForSelector('[data-testid="chat-surface"]');
  const msgId = await page.evaluate(async () => {
    const lab = (window as unknown as { lab: { api: Record<string, unknown>; hud: { getState: () => { setForm: (f: string) => void } } } }).lab;
    const api = lab.api as {
      messages: Map<number, unknown[]>;
      chats: Array<{ id: number; kind?: string; root_message_id?: number; title?: string }>;
      say: (chatId: number, sender: string, text: string) => { id: number };
      openThread: (chatId: number, rootId: number) => Promise<{ value?: { id: number; title?: string } }>;
      emit: (ev: unknown) => void;
    };
    lab.hud.getState().setForm("full");
    api.messages.set(1, []);
    let root: { id: number } | null = null;
    for (let i = 0; i < 30; i++) {
      const m = api.say(1, i % 2 === 0 ? "owner" : "bot:cos", `Primary message #${i + 1}: synthetic text to make the lane scrollable.`);
      if (i === 4) root = m;
    }
    const res = await api.openThread(1, root!.id);
    const t = res.value ?? api.chats.find((c) => c.kind === "thread" && c.root_message_id === root!.id)!;
    t.title = "Focus topic";
    for (let r = 1; r <= 6; r++) api.say(t.id, r % 2 ? "owner" : "bot:cos", `Focus reply #${r}`);
    api.emit({ type: "chat_updated", chat: api.chats.find((c) => c.id === 1) });
    return root!.id;
  });

  const hud = page.getByTestId("hud");
  const surface = page.getByTestId("chat-surface");
  const primary = page.locator('[data-pane="primary"]');
  const thread = page.locator('[data-pane="thread"]');
  await expect(hud).toHaveAttribute("data-form", "full");

  const primaryInput = primary.locator('[data-composer="primary"]');
  await primaryInput.fill("Unsent primary draft");
  const primaryStream = primary.getByRole("log", { name: "Messages" });
  const pill = primary.locator(`[data-message-id="${msgId}"] button`, { hasText: /6 replies/ });
  await pill.scrollIntoViewIfNeeded();
  const scrolledBefore = await primaryStream.evaluate((el) => el.scrollTop);
  expect(scrolledBefore).toBeGreaterThan(0);
  await pill.click();
  await expect(thread).toBeVisible();
  await expect(surface).not.toHaveAttribute("data-moving");
  await thread.locator('[data-composer="thread"]').fill("Unsent thread draft");
  const split = await box(thread);

  // In the right-side icon group, before Close: maximize glyph, "Focus thread".
  const focus = thread.getByTestId("thread-focus-btn");
  await expect(focus).toBeVisible();
  await expect(focus).toHaveAttribute("title", "Focus thread");
  const close = thread.getByRole("button", { name: "Close thread" });
  const [fBox, cBox] = [await box(focus), await box(close)];
  expect(Math.abs(fBox.y + fBox.height / 2 - (cBox.y + cBox.height / 2))).toBeLessThan(1);
  expect(fBox.x + fBox.width).toBeLessThanOrEqual(cBox.x + 1);

  await focus.click();
  await expect(surface).toHaveAttribute("data-thread-focus", "true");
  await expect(focus).toHaveAttribute("aria-label", "Show main chat");
  await expect(primary).toBeHidden();
  // The thread is the whole surface: one rounded card, padded off the window edge.
  const s = await box(surface);
  const t = await box(thread);
  expect(Math.abs(t.x - s.x)).toBeLessThan(2);
  expect(Math.abs(t.width - s.width)).toBeLessThan(2);
  expect(t.width).toBeGreaterThan(split.width + 200);
  expect(Math.abs(t.height - s.height)).toBeLessThan(2);
  expect(t.y).toBeGreaterThan(0);
  expect(t.x + t.width).toBeLessThan(1440);
  expect(await thread.evaluate((el) => parseFloat(getComputedStyle(el).borderTopRightRadius))).toBeGreaterThan(0);
  await expect(thread.locator('[data-composer="thread"]')).toHaveText("Unsent thread draft");
  // Hidden but laid out: not reachable by pointer or Tab.
  expect(await page.evaluate(() => document.elementFromPoint(300, 450)?.closest('[data-pane]')?.getAttribute("data-pane"))).toBe("thread");

  // Pressing it again: side by side, the main chat as it was.
  await focus.click();
  await expect(surface).not.toHaveAttribute("data-thread-focus");
  await expect(primary).toBeVisible();
  await expect.poll(async () => Math.round((await box(thread)).width)).toBe(Math.round(split.width));
  await expect(primaryInput).toHaveText("Unsent primary draft");
  expect(Math.abs((await primaryStream.evaluate((el) => el.scrollTop)) - scrolledBefore)).toBeLessThan(2);
  await expect(thread.locator('[data-composer="thread"]')).toHaveText("Unsent thread draft");

  // Esc leaves focus first; the thread stays open.
  await focus.click();
  await expect(surface).toHaveAttribute("data-thread-focus", "true");
  await page.keyboard.press("Escape");
  await expect(surface).not.toHaveAttribute("data-thread-focus");
  await expect(thread).toBeVisible();
  await expect(primary).toBeVisible();

  // Side: no focus button (the thread already replaces the chat).
  await page.getByTestId("chrome-chat-layout").click();
  await expect(hud).toHaveAttribute("data-form", "side");
  await expect(thread.getByTestId("thread-focus-btn")).toBeHidden();
  await page.getByTestId("chrome-chat-layout").click();
  await expect(hud).toHaveAttribute("data-form", "full");

  // Closing a focused thread returns to the plain chat.
  await focus.click();
  await expect(surface).toHaveAttribute("data-thread-focus", "true");
  await close.click();
  await expect(thread).toHaveCount(0);
  await expect(surface).not.toHaveAttribute("data-thread-focus");
  await expect(primary).toBeVisible();
  await expect(primaryInput).toHaveText("Unsent primary draft");
});

/** Seeds a scrollable chat with a 6-reply thread in Full and opens it. */
async function openFocusThread(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.waitForSelector('[data-testid="chat-surface"]');
  const msgId = await page.evaluate(async () => {
    const lab = (window as unknown as { lab: { api: Record<string, unknown>; hud: { getState: () => { setForm: (f: string) => void } } } }).lab;
    const api = lab.api as {
      messages: Map<number, unknown[]>;
      chats: Array<{ id: number; kind?: string; root_message_id?: number; title?: string }>;
      say: (chatId: number, sender: string, text: string) => { id: number };
      openThread: (chatId: number, rootId: number) => Promise<{ value?: { id: number; title?: string } }>;
      emit: (ev: unknown) => void;
    };
    lab.hud.getState().setForm("full");
    api.messages.set(1, []);
    let root: { id: number } | null = null;
    for (let i = 0; i < 30; i++) {
      const m = api.say(1, i % 2 === 0 ? "owner" : "bot:cos", `Primary message #${i + 1}: synthetic text to make the lane scrollable.`);
      if (i === 4) root = m;
    }
    const res = await api.openThread(1, root!.id);
    const t = res.value ?? api.chats.find((c) => c.kind === "thread" && c.root_message_id === root!.id)!;
    t.title = "Focus topic";
    for (let r = 1; r <= 6; r++) api.say(t.id, r % 2 ? "owner" : "bot:cos", `Focus reply #${r}`);
    api.emit({ type: "chat_updated", chat: api.chats.find((c) => c.id === 1) });
    return root!.id;
  });
  const primary = page.locator('[data-pane="primary"]');
  const pill = primary.locator(`[data-message-id="${msgId}"] button`, { hasText: /6 replies/ });
  await pill.scrollIntoViewIfNeeded();
  await pill.click();
  await expect(page.locator('[data-pane="thread"]')).toBeVisible();
  await expect(page.getByTestId("chat-surface")).not.toHaveAttribute("data-moving");
}

type Frame = { t: number; edge: number | null; phase: string | null; primaryW: number; primaryShown: boolean; scroll: number; threadW: number };

/** Samples every animation frame until `stop()`: the cap's edge (px from the surface's left), the phase and the main chat. */
async function startFrames(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __frames: unknown[]; __stop: boolean };
    w.__frames = [];
    w.__stop = false;
    const surface = document.querySelector<HTMLElement>('[data-testid="chat-surface"]')!;
    const primary = surface.querySelector<HTMLElement>('[data-pane="primary"]')!;
    const stream = primary.querySelector<HTMLElement>('[role="log"]')!;
    const t0 = performance.now();
    const tick = () => {
      const cap = surface.querySelector<HTMLElement>('[data-testid="thread-focus-cap"]');
      const thread = surface.querySelector<HTMLElement>('[data-pane="thread"]');
      w.__frames.push({
        t: performance.now() - t0,
        edge: cap ? new DOMMatrixReadOnly(getComputedStyle(cap).transform).m41 : null,
        phase: surface.getAttribute("data-focus-motion"),
        primaryW: primary.getBoundingClientRect().width,
        primaryShown: getComputedStyle(primary).visibility === "visible",
        scroll: stream.scrollTop,
        threadW: thread?.getBoundingClientRect().width ?? 0,
      });
      if (!w.__stop) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}
const stopFrames = (page: Page) =>
  page.evaluate(() => {
    const w = window as unknown as { __frames: Frame[]; __stop: boolean };
    w.__stop = true;
    return w.__frames;
  });

test("focus toggle glides the thread card's left edge both ways on the compositor, holding the main chat, drafts, scroll and focus", async ({ page }) => {
  await openFocusThread(page);
  const surface = page.getByTestId("chat-surface");
  const primary = page.locator('[data-pane="primary"]');
  const thread = page.locator('[data-pane="thread"]');
  const primaryInput = primary.locator('[data-composer="primary"]');
  await primaryInput.fill("Unsent primary draft");
  await thread.locator('[data-composer="thread"]').fill("Unsent thread draft");
  const s = await box(surface);
  const split = await box(thread);
  const splitEdge = split.x - s.x;
  const focus = thread.getByTestId("thread-focus-btn");

  // Maximize: the edge moves from the split to the surface's left, every frame, never back.
  await startFrames(page);
  await focus.click();
  await expect(surface).toHaveAttribute("data-thread-focus", "true");
  await expect(surface).not.toHaveAttribute("data-focus-motion");
  let frames = await stopFrames(page);
  let moving = frames.filter((f) => f.phase === "in" && f.edge !== null);
  expect(moving.length).toBeGreaterThanOrEqual(5);
  expect(moving[0]!.edge!).toBeGreaterThan(splitEdge - 40);
  expect(moving.some((f) => f.edge! > 20 && f.edge! < splitEdge - 20)).toBe(true);
  for (let i = 1; i < moving.length; i++) expect(moving[i]!.edge!).toBeLessThanOrEqual(moving[i - 1]!.edge! + 0.5);
  // The main chat never reflows or scrolls; it shows under the growing card, hidden once covered.
  const primaryW = frames[0]!.primaryW;
  const scroll = frames[0]!.scroll;
  expect(frames.every((f) => Math.abs(f.primaryW - primaryW) < 1 && Math.abs(f.scroll - scroll) < 1)).toBe(true);
  expect(moving.every((f) => f.primaryShown)).toBe(true);
  await expect(primary).toBeHidden();
  await expect(page.getByTestId("thread-focus-cap")).toHaveCount(0);
  // Settled as before (task 4197): the whole surface, one rounded card.
  const t = await box(thread);
  expect(Math.abs(t.x - s.x)).toBeLessThan(2);
  expect(Math.abs(t.width - s.width)).toBeLessThan(2);
  expect(await thread.evaluate((el) => getComputedStyle(el).clipPath)).toBe("none");
  await expect(focus).toBeFocused();

  // Restore: the edge moves back to the split; the thread lands at its split width.
  await startFrames(page);
  await focus.click();
  await expect(surface).not.toHaveAttribute("data-thread-focus");
  await expect(surface).not.toHaveAttribute("data-focus-motion");
  frames = await stopFrames(page);
  moving = frames.filter((f) => f.phase === "out" && f.edge !== null);
  expect(moving.length).toBeGreaterThanOrEqual(5);
  expect(moving[0]!.edge!).toBeLessThan(40);
  for (let i = 1; i < moving.length; i++) expect(moving[i]!.edge!).toBeGreaterThanOrEqual(moving[i - 1]!.edge! - 0.5);
  expect(moving.at(-1)!.edge!).toBeGreaterThan(splitEdge - 40);
  expect(frames.every((f) => Math.abs(f.primaryW - primaryW) < 1 && Math.abs(f.scroll - scroll) < 1)).toBe(true);
  // Shown from the first moving frame on (before the press it is covered, hidden).
  expect(frames.slice(frames.findIndex((f) => f.phase === "out")).every((f) => f.primaryShown)).toBe(true);
  const back = await box(thread);
  expect(Math.abs(back.x - split.x)).toBeLessThan(1);
  expect(Math.abs(back.width - split.width)).toBeLessThan(1);
  await expect(primary).toBeVisible();
  await expect(primaryInput).toHaveText("Unsent primary draft");
  await expect(thread.locator('[data-composer="thread"]')).toHaveText("Unsent thread draft");
  await expect(focus).toBeFocused();

  // Rapid toggle: the newest press reverses from where the edge is, no jump to either end.
  await startFrames(page);
  await focus.click();
  await page.waitForTimeout(90);
  await focus.click();
  await expect(surface).not.toHaveAttribute("data-focus-motion");
  frames = await stopFrames(page);
  const edges = frames.filter((f) => f.edge !== null);
  const turn = edges.findIndex((f) => f.phase === "out");
  expect(turn).toBeGreaterThan(0);
  expect(Math.abs(edges[turn]!.edge! - edges[turn - 1]!.edge!)).toBeLessThan(splitEdge / 3);
  await expect(surface).not.toHaveAttribute("data-thread-focus");
  expect(Math.abs((await box(thread)).width - split.width)).toBeLessThan(1);
  await expect(primary).toBeVisible();

  // Closing mid-motion: the thread closes, nothing is left mid-way.
  await focus.click();
  await page.waitForTimeout(60);
  await thread.getByRole("button", { name: "Close thread" }).click();
  await expect(thread).toHaveCount(0);
  await expect(surface).not.toHaveAttribute("data-focus-motion");
  await expect(surface).not.toHaveAttribute("data-thread-focus");
  await expect(page.getByTestId("thread-focus-cap")).toHaveCount(0);
  await expect(primary).toBeVisible();
  await expect(primaryInput).toHaveText("Unsent primary draft");
  expect(Math.abs((await box(primary)).width - s.width)).toBeLessThan(2);
});

test("a focused thread stays focused going to another bot's thread and back, with no frame of the split and no motion", async ({ page }) => {
  await openFocusThread(page);
  const surface = page.getByTestId("chat-surface");
  const primary = page.locator('[data-pane="primary"]');
  const thread = page.locator('[data-pane="thread"]');
  const rail = page.getByTestId("chat-rail");
  const other = await page.evaluate(async () => {
    const { api } = (window as unknown as { lab: { api: { chats: { id: number; title?: string; thread_summary?: unknown }[]; say(c: number, s: string, t: string): { id: number }; openThread(c: number, m: number): Promise<{ value: { id: number } }>; emit(e: unknown): void } } }).lab;
    const { id } = (await api.openThread(2, api.say(2, "bot:ops", "The runner is back.").id)).value;
    const t = api.chats.find((c) => c.id === id)!;
    t.title = "Runner topic";
    api.say(id, "bot:ops", "Runner reply");
    for (const c of api.chats) if (c.id < 3) c.thread_summary = { total: 1, unread: 0, working: 0 };
    api.emit({ type: "resync" });
    return id;
  });
  await page.getByTestId("chat-expand-2").click();
  const theirs = rail.locator(`button[data-thread-id="${other}"]`);
  const ours = rail.getByTestId("chat-threads-1").locator("button[data-thread-id]");
  await expect(theirs).toBeVisible();

  // Beside its chat, a thread of another bot opens beside that chat.
  await theirs.click();
  await expect(thread).toContainText("Runner reply");
  await expect(primary).toBeVisible();
  await expect(surface).not.toHaveAttribute("data-thread-focus");

  await thread.getByTestId("thread-focus-btn").click();
  await expect(primary).toBeHidden();
  await expect(surface).not.toHaveAttribute("data-focus-motion");
  const full = await box(surface);
  for (const [chat, row, text] of [[1, ours, "Focus reply #6"], [2, theirs, "Runner reply"]] as const) {
    const expand = page.getByTestId(`chat-expand-${chat}`);
    if ((await expand.getAttribute("aria-expanded")) === "false") await expand.click();
    await expect(expand).toHaveAttribute("aria-expanded", "true");
    await page.evaluate(() => {
      const w = window as unknown as { __seen: string[]; __stop: boolean };
      w.__seen = [];
      w.__stop = false;
      const tick = () => {
        const el = document.querySelector<HTMLElement>('[data-testid="chat-surface"]');
        const chat = el?.querySelector('[data-pane="primary"]');
        const pane = el?.querySelector('[data-pane="thread"]');
        w.__seen.push(JSON.stringify([el?.hasAttribute("data-thread-focus"), el?.dataset.focusMotion ?? null, el?.dataset.moving ?? null, chat && getComputedStyle(chat).visibility, Math.round(pane?.getBoundingClientRect().width ?? 0)]));
        if (!w.__stop) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await row.click();
    await expect(thread).toContainText(text);
    await page.waitForTimeout(400);
    const seen = await page.evaluate(() => {
      const w = window as unknown as { __seen: string[]; __stop: boolean };
      w.__stop = true;
      return w.__seen;
    });
    expect(seen.length).toBeGreaterThan(5);
    expect([...new Set(seen)]).toEqual([JSON.stringify([true, null, null, "hidden", Math.round(full.width)])]);
  }

  // A chat alone is shown, not a focused thread.
  await rail.locator('button[data-chat-id="1"]').first().click();
  await expect(thread).toHaveCount(0);
  await expect(primary).toBeVisible();
  await expect(surface).not.toHaveAttribute("data-thread-focus");
});

test("focus toggle applies at once under prefers-reduced-motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openFocusThread(page);
  const surface = page.getByTestId("chat-surface");
  const thread = page.locator('[data-pane="thread"]');
  const split = await box(thread);
  for (const on of [true, false]) {
    await startFrames(page);
    await thread.getByTestId("thread-focus-btn").click();
    if (on) await expect(surface).toHaveAttribute("data-thread-focus", "true");
    else await expect(surface).not.toHaveAttribute("data-thread-focus");
    await page.waitForTimeout(100);
    const frames = await stopFrames(page);
    expect(frames.every((f) => f.phase === null && f.edge === null)).toBe(true);
  }
  expect(Math.abs((await box(thread)).width - split.width)).toBeLessThan(1);
});
