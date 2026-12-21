/**
 * Thread focus (task 4197): in Full chat, the thread bar's focus button
 * gives the open thread the whole chat area as one rounded, padded card;
 * the main chat stays mounted under it, so its draft and reading position
 * survive. Pressing it again, Esc or closing the thread returns to the
 * side-by-side split. Side chat has no focus button (the thread already
 * replaces the chat there).
 */
import { expect, test, type Locator } from "@playwright/test";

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
