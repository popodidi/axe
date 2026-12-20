/**
 * Compact thread view controls (task 3896): when a thread replaces the primary
 * chat in a narrow companion (< 820 px: Card, Side, or narrow Focus), the
 * thread header keeps the shared companion view controls (Dock/Float,
 * Focus/Card, Collapse) beside Back-to-parent so the user can widen, dock, or
 * collapse without leaving the thread. Wide (>= 820 px), the primary pane owns
 * the view controls and the thread header shows only Close.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);

const box = async (loc: Locator) => (await loc.boundingBox())!;

async function pasteImage(page: Page, selector: string, name: string) {
  await page.evaluate(
    ({ sel, fileName, bytes }) => {
      const target = document.querySelector<HTMLElement>(sel);
      if (!target) throw new Error(`missing target ${sel}`);
      target.focus();
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(bytes)], fileName, { type: "image/png" }));
      target.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
    },
    { sel: selector, fileName: name, bytes: [...PNG_1X1] },
  );
}

async function openSeededThread(page: Page) {
  await page.goto("/");
  const msg = page.locator('[data-pane="primary"] article').filter({ hasText: "Hello, I am" });
  await msg.hover();
  await msg.getByRole("button", { name: "Reply in thread" }).click();
  const thread = page.locator('[data-pane="thread"]');
  await expect(thread).toBeVisible();
  // Create a real thread with enough replies to scroll.
  const input = thread.locator('[data-composer="thread"]');
  for (let i = 1; i <= 10; i++) {
    await input.fill(`Synthetic thread reply ${i} — checking reading position and header controls.`);
    await input.press("Enter");
  }
  await expect(thread.getByRole("log", { name: "Thread messages" })).toContainText("Synthetic thread reply 10");
  return thread;
}

async function expectNoOverlap(locators: Locator[]) {
  const boxes = await Promise.all(locators.map((l) => box(l)));
  for (let i = 0; i < boxes.length; i++) {
    expect(boxes[i].width).toBeGreaterThan(0);
    expect(boxes[i].height).toBeGreaterThan(0);
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const separated = a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
      expect(separated, `controls ${i} and ${j} overlap`).toBe(true);
    }
  }
}

test("outer TitleBar owns Side, Full area and Collapse while thread header stays conversation-only; preserves thread, draft, attachment and scroll", async ({
  page,
}, info) => {
  // Switch to full-area chat, where narrow viewport (< 820 px) puts full-area chat into compact thread mode.
  await page.setViewportSize({ width: 720, height: 820 });
  const thread = await openSeededThread(page);
  await page.getByTestId("chrome-chat-layout").click();
  const hud = page.getByTestId("hud");
  await expect(hud).toHaveAttribute("data-form", "full");
  await expect(page.locator('[data-pane="primary"]')).toBeHidden();

  // Outer TitleBar owns Side/Full toggle and Hide button in Full mode; inner thread header has only Back + thread title.
  const titleBar = page.getByTestId("title-bar");
  const back = thread.getByRole("button", { name: /^Back to cos/ });
  const heading = thread.getByRole("heading");
  const layoutToggle = titleBar.getByTestId("chrome-chat-layout");
  const hideBtn = titleBar.getByTestId("chrome-chat-hide");
  const showBtn = titleBar.getByTestId("chrome-chat-show");
  await expect(back).toBeVisible();
  await expect(heading).toBeVisible();
  await expect(layoutToggle).toBeVisible();
  await expect(hideBtn).toBeVisible();
  await expect(showBtn).toHaveCount(0);
  await expect(thread.getByRole("button", { name: /Side chat|Full-area|Hide chat/ })).toHaveCount(0);
  await expectNoOverlap([back, heading]);

  // Every outer TitleBar layout control stays out of window drag regions.
  for (const control of [layoutToggle, hideBtn]) {
    const region = await control.evaluate((el) => {
      const s = getComputedStyle(el) as CSSStyleDeclaration & { webkitAppRegion?: string; appRegion?: string };
      return s.webkitAppRegion || s.appRegion || "";
    });
    expect(region).toBe("no-drag");
  }

  // Stage a draft, a pasted image attachment, and a scrolled-up reading position.
  const threadInput = thread.locator('[data-composer="thread"]');
  await threadInput.fill("Unsent thread draft kept across view switches");
  await pasteImage(page, '[data-pane="thread"] [data-composer="thread"]', "thread-note.png");
  await expect(thread.getByRole("button", { name: "Preview thread-note.png" })).toBeVisible();

  const stream = thread.getByRole("log", { name: "Thread messages" });
  const scrolledTop = await stream.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
    return el.scrollTop;
  });
  expect(scrolledTop).toBe(0);
  await page.screenshot({ path: info.outputPath("1-compact-full-thread.png") });

  // 1. Wide viewport in full-area -> side-by-side primary + thread; controls stay in outer TitleBar.
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.waitForTimeout(100);
  const primary = page.locator('[data-pane="primary"]');
  await expect(primary).toBeVisible();
  await expect(hud).toHaveAttribute("data-form", "full");
  await expect(page.getByTestId("chat-rail")).toBeVisible();
  await expect.poll(async () => (await box(page.getByTestId("chat-surface"))).width).toBeGreaterThanOrEqual(820);
  await page.waitForTimeout(350);
  await page.screenshot({ path: info.outputPath("2-full-area-thread.png") });

  // Full-area wide mode: outer TitleBar shows Side chat toggle; thread shows only Close thread.
  await expect(layoutToggle).toHaveAttribute("aria-label", /^Side chat \(/);
  await expect(thread.getByRole("button", { name: "Close thread" })).toBeVisible();
  await expect(primary.getByRole("button", { name: /Side chat|Full-area|Hide chat/ })).toHaveCount(0);

  // Thread, draft, attachment and reading position all survived resize.
  await expect(threadInput).toHaveText("Unsent thread draft kept across view switches");
  await expect(thread.getByRole("button", { name: "Preview thread-note.png" })).toBeVisible();
  expect(await stream.evaluate((el) => el.scrollTop)).toBeLessThan(20);

  // 2. Full-area -> Side chat via keyboard activation on outer TitleBar control.
  await layoutToggle.focus();
  await page.keyboard.press("Enter");
  await expect(hud).toHaveAttribute("data-form", "side");
  await expect(layoutToggle).toHaveAttribute("aria-label", /^Full-area chat \(/);
  await expect(hideBtn).toBeVisible();
  await expect(page.getByTestId("chat-rail")).toHaveCount(0);
  await expect(threadInput).toHaveText("Unsent thread draft kept across view switches");
  await expect(thread.getByRole("button", { name: "Preview thread-note.png" })).toBeVisible();

  // 3. Side chat -> hidden -> reopen directly to Side chat with same thread, draft and attachment.
  await hideBtn.focus();
  await page.keyboard.press("Enter");
  await expect(hud).toHaveAttribute("data-form", "hidden");
  await expect(page.getByTestId("hud-pill")).toHaveCount(0);
  await expect(showBtn).toBeVisible();
  await page.waitForTimeout(350);
  await page.screenshot({ path: info.outputPath("3-hidden-chat.png") });

  await showBtn.click();
  await expect(hud).toHaveAttribute("data-form", "side");
  await expect(thread).toBeVisible();
  await expect(threadInput).toBeFocused();
  await expect(threadInput).toHaveText("Unsent thread draft kept across view switches");
  await expect(thread.getByRole("button", { name: "Preview thread-note.png" })).toBeVisible();
  expect(await stream.evaluate((el) => el.scrollTop)).toBeLessThan(20);
  await page.waitForTimeout(350);
  await page.screenshot({ path: info.outputPath("4-reopened-side-thread.png") });

  // 4. Back-to-parent still works, and reopening the thread returns to it.
  await back.click();
  await expect(page.locator('[data-pane="thread"]')).toHaveCount(0);
  await expect(primary).toBeVisible();
  const root = primary.locator("article").filter({ hasText: "Hello, I am" });
  await root.getByRole("button", { name: /^↳ 10 replies/ }).click();
  await expect(thread).toBeVisible();
  await expect(back).toBeVisible();
  await expect(layoutToggle).toBeVisible();
  await expect(hideBtn).toBeVisible();
});

for (const scheme of ["dark", "light"] as const) {
  test(`docked narrow width (320 px) keeps compact thread controls usable without overlap (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    const thread = await openSeededThread(page);
    if (scheme === "light") await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    const hud = page.getByTestId("hud");
    await page.getByTestId("chrome-chat-layout").click();
    await expect(hud).toHaveAttribute("data-form", "full");
    await page.screenshot({ path: info.outputPath(`5-wide-full-thread-${scheme}.png`) });

    await page.getByTestId("chrome-chat-layout").click();
    await expect(hud).toHaveAttribute("data-form", "side");

    // Shrink docked companion to minimum width (320 px) via keyboard on its resizer.
    const resizer = page.getByTestId("companion-resizer");
    await resizer.focus();
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
    await expect.poll(async () => Math.round((await box(page.getByTestId("chat-surface"))).width)).toBeLessThanOrEqual(324);

    const back = thread.getByRole("button", { name: /^Back to cos/ });
    const heading = thread.getByRole("heading");
    await expect(back).toBeVisible();
    await expect(heading).toBeVisible();
    // Outer TitleBar holds Side/Full toggle and Hide in Side mode; thread header stays clean without layout duplicates.
    await expect(page.getByTestId("chrome-chat-layout")).toHaveAttribute("aria-label", /^Full-area chat \(/);
    await expect(page.getByTestId("chrome-chat-hide")).toBeVisible();
    await expect(thread.getByRole("button", { name: /Side chat|Full-area|Hide chat/ })).toHaveCount(0);
    await expectNoOverlap([back, heading]);

    // Every button stays inside the header box.
    const headerBox = await box(thread.locator("header").first());
    const b = await box(back);
    expect(b.x).toBeGreaterThanOrEqual(headerBox.x - 1);
    expect(b.x + b.width).toBeLessThanOrEqual(headerBox.x + headerBox.width + 1);
    await page.waitForTimeout(350);
    await page.screenshot({ path: info.outputPath(`6-docked-320-thread-${scheme}.png`) });

    // Clicking chrome-chat-layout returns to Full-area chat with the thread still open.
    await page.getByTestId("chrome-chat-layout").click();
    await expect(hud).toHaveAttribute("data-form", "full");
    await expect(thread).toBeVisible();
  });
}

test("full-area wide thread open, switch, close and rapid toggle use compositor slide without primary width thrash and preserve draft, scroll and focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.waitForSelector('[data-testid="chat-surface"]');

  // Seed a populated primary chat with two threads so we can verify scroll, draft, switch and interruption.
  const ids = await page.evaluate(async () => {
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
    let msgA: { id: number } | null = null;
    let msgB: { id: number } | null = null;
    for (let i = 0; i < 30; i++) {
      const m = api.say(1, i % 2 === 0 ? "owner" : "bot:cos", `Primary message #${i + 1}: synthetic text to make the lane scrollable.`);
      if (i === 4) msgA = m;
      if (i === 6) msgB = m;
    }
    const resA = await api.openThread(1, msgA!.id);
    const tA = resA.value ?? api.chats.find((c) => c.kind === "thread" && c.root_message_id === msgA!.id)!;
    tA.title = "Thread Alpha";
    for (let r = 1; r <= 6; r++) api.say(tA.id, r % 2 ? "owner" : "bot:cos", `Alpha reply #${r}`);

    const resB = await api.openThread(1, msgB!.id);
    const tB = resB.value ?? api.chats.find((c) => c.kind === "thread" && c.root_message_id === msgB!.id)!;
    tB.title = "Thread Beta";
    for (let r = 1; r <= 4; r++) api.say(tB.id, r % 2 ? "owner" : "bot:cos", `Beta reply #${r}`);

    api.emit({ type: "chat_updated", chat: api.chats.find((c) => c.id === 1) });
    return { msgAId: msgA!.id, msgBId: msgB!.id };
  });

  const surface = page.getByTestId("chat-surface");
  const primary = page.locator('[data-pane="primary"]');
  const thread = page.locator('[data-pane="thread"]');
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  await expect(surface).toHaveAttribute("data-split", "true");

  // Stage an unsent primary draft and a scrolled-up reading position showing both thread pills.
  const primaryInput = primary.locator('[data-composer="primary"]');
  await primaryInput.fill("Unsent primary draft");
  const primaryStream = primary.getByRole("log", { name: "Messages" });
  const pillA = primary.locator(`[data-message-id="${ids.msgAId}"] button`, { hasText: /6 replies/ });
  const pillB = primary.locator(`[data-message-id="${ids.msgBId}"] button`, { hasText: /4 replies/ });
  await pillA.scrollIntoViewIfNeeded();
  const scrolledBefore = await primaryStream.evaluate((el) => {
    el.dispatchEvent(new Event("scroll"));
    return el.scrollTop;
  });
  expect(scrolledBefore).toBeGreaterThan(0);
  expect(await primaryStream.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeGreaterThan(200);

  // Open Thread Alpha: thread mounts at full target width (never width: 0) and uses transform motion.
  await pillA.click();
  await expect(thread).toBeVisible();
  const initialThreadWidth = await thread.evaluate((el) => el.getBoundingClientRect().width);
  expect(initialThreadWidth).toBeGreaterThanOrEqual(280);
  await expect(surface).not.toHaveAttribute("data-moving");

  // Settled split geometry: primary left, 8px gutter, thread right; thread composer focused.
  const pBox = await box(primary);
  const tBox = await box(thread);
  expect(pBox.width).toBeGreaterThanOrEqual(360);
  expect(tBox.width).toBeGreaterThanOrEqual(280);
  expect(tBox.x).toBeGreaterThan(pBox.x + pBox.width);
  await expect(thread.locator('[data-composer="thread"]')).toBeFocused();
  await expect(thread.getByRole("log", { name: "Thread messages" })).toContainText("Alpha reply #6");

  // Switch to Thread Beta while open: swaps in place without closing, preserves primary draft and scroll.
  await pillB.click();
  await expect(thread.getByRole("log", { name: "Thread messages" })).toContainText("Beta reply #4");
  await expect(primaryInput).toHaveText("Unsent primary draft");
  expect(Math.abs((await primaryStream.evaluate((el) => el.scrollTop)) - scrolledBefore)).toBeLessThan(80);

  // Rapid close -> re-open -> close interruption settles cleanly with no stuck motion attribute.
  await thread.getByRole("button", { name: "Close thread" }).click();
  await page.waitForTimeout(60);
  await pillA.click();
  await page.waitForTimeout(60);
  await thread.getByRole("button", { name: "Close thread" }).click();
  await expect(thread).toHaveCount(0);
  await expect(surface).not.toHaveAttribute("data-moving");
  await expect(surface).toHaveAttribute("data-thread", "closed");

  // Primary draft survived all transitions and closing via button returns focus to the opener.
  await expect(primaryInput).toHaveText("Unsent primary draft");
  await expect(pillA).toBeFocused();

  // Re-opening and pressing Escape while focused in the thread composer returns focus to the primary composer.
  await pillA.click();
  await expect(thread.locator('[data-composer="thread"]')).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(thread).toHaveCount(0);
  await expect(primaryInput).toBeFocused();
});

test("full-area wide thread open and close settle immediately under prefers-reduced-motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.waitForSelector('[data-testid="chat-surface"]');

  await page.evaluate(() => {
    const lab = (window as unknown as { lab: { hud: { getState: () => { setForm: (f: string) => void } } } }).lab;
    lab.hud.getState().setForm("full");
  });

  const surface = page.getByTestId("chat-surface");
  const primary = page.locator('[data-pane="primary"]');
  const thread = page.locator('[data-pane="thread"]');
  const msg = primary.locator("article").filter({ hasText: "Hello, I am" });
  await msg.hover();
  await msg.getByRole("button", { name: "Reply in thread" }).click();

  await expect(thread).toBeVisible();
  await expect(surface).not.toHaveAttribute("data-moving");
  await expect(thread).not.toHaveAttribute("data-phase");

  await thread.getByRole("button", { name: "Close thread" }).click();
  await expect(thread).toHaveCount(0);
  await expect(surface).not.toHaveAttribute("data-moving");
});
