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
  const input = thread.locator('textarea[data-composer="thread"]');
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

test("compact thread header exposes Dock, Full area and Collapse; preserves thread, draft, attachment and scroll across full-area, collapse/reopen and back", async ({
  page,
}, info) => {
  // Narrow viewport (< 820 px) puts the wide floating view into compact thread mode.
  await page.setViewportSize({ width: 720, height: 820 });
  const thread = await openSeededThread(page);
  const hud = page.getByTestId("hud");
  await expect(hud).toHaveAttribute("data-form", "focus");
  await expect(page.locator('[data-pane="primary"]')).toBeHidden();

  // Header controls are visible in compact thread view, with Close hidden.
  const back = thread.getByRole("button", { name: /^Back to cos/ });
  const heading = thread.getByRole("heading", { name: "Thread" });
  const dock = thread.getByRole("button", { name: "Dock right (⌘B)" });
  const expand = thread.getByRole("button", { name: "Full area (⌘⇧F)" });
  const collapse = thread.getByRole("button", { name: "Collapse" });
  await expect(back).toBeVisible();
  await expect(heading).toBeVisible();
  await expect(dock).toBeVisible();
  await expect(expand).toBeVisible();
  await expect(collapse).toBeVisible();
  await expect(thread.getByRole("button", { name: "Close thread" })).toBeHidden();
  await expectNoOverlap([back, heading, dock, expand, collapse]);

  // Every control in the thread header stays out of window drag regions.
  for (const control of [back, dock, expand, collapse]) {
    const region = await control.evaluate((el) => {
      const s = getComputedStyle(el) as CSSStyleDeclaration & { webkitAppRegion?: string; appRegion?: string };
      return s.webkitAppRegion || s.appRegion || "";
    });
    expect(region).toBe("no-drag");
  }

  // Stage a draft, a pasted image attachment, and a scrolled-up reading position.
  const threadInput = thread.locator('textarea[data-composer="thread"]');
  await threadInput.fill("Unsent thread draft kept across view switches");
  await pasteImage(page, '[data-pane="thread"] textarea[data-composer="thread"]', "thread-note.png");
  await expect(thread.getByRole("button", { name: "Preview thread-note.png" })).toBeVisible();

  const stream = thread.getByRole("log", { name: "Thread messages" });
  const scrolledTop = await stream.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
    return el.scrollTop;
  });
  expect(scrolledTop).toBe(0);
  await page.screenshot({ path: info.outputPath("1-compact-focus-thread.png") });

  // 1. Expand to full-area at wide viewport -> side-by-side primary + thread; controls stay accessible.
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.waitForTimeout(100);
  const primary = page.locator('[data-pane="primary"]');
  await expect(primary).toBeVisible();
  const primaryExpand = primary.getByRole("button", { name: "Full area (⌘⇧F)" });
  await primaryExpand.focus();
  await page.keyboard.press("Enter");
  await expect(hud).toHaveAttribute("data-form", "full");
  await expect(page.getByTestId("chat-rail")).toBeVisible();
  await expect.poll(async () => (await box(page.getByTestId("chat-surface"))).width).toBeGreaterThanOrEqual(820);
  await page.waitForTimeout(350);
  await page.screenshot({ path: info.outputPath("2-full-area-thread.png") });

  // Full-area wide mode: primary owns the companion controls (Restore wide view); thread shows only Close.
  const primaryRestoreBtn = primary.getByRole("button", { name: "Restore wide view (⌘⇧F)" });
  await expect(primaryRestoreBtn).toBeVisible();
  await expect(primaryRestoreBtn).toBeFocused();
  await expect(thread.getByRole("button", { name: "Close thread" })).toBeVisible();
  await expect(thread.getByRole("button", { name: "Restore wide view (⌘⇧F)" })).toBeHidden();
  await expect(thread.getByRole("button", { name: "Collapse" })).toBeHidden();

  // Thread, draft, attachment and reading position all survived expanding to full-area.
  await expect(threadInput).toHaveValue("Unsent thread draft kept across view switches");
  await expect(thread.getByRole("button", { name: "Preview thread-note.png" })).toBeVisible();
  expect(await stream.evaluate((el) => el.scrollTop)).toBeLessThan(20);

  // 2. Full-area -> wide Focus via keyboard activation on Restore wide view.
  await page.keyboard.press("Enter");
  await expect(hud).toHaveAttribute("data-form", "focus");
  await expect(page.getByTestId("chat-rail")).toHaveCount(0);
  await expect(threadInput).toHaveValue("Unsent thread draft kept across view switches");
  await expect(thread.getByRole("button", { name: "Preview thread-note.png" })).toBeVisible();

  // 3. Narrow again -> compact thread -> collapsed (Pill) -> reopen directly to wide Focus with same thread.
  await page.setViewportSize({ width: 720, height: 820 });
  await expect(primary).toBeHidden();
  await collapse.focus();
  await page.keyboard.press("Enter");
  await expect(hud).toHaveAttribute("data-form", "pill");
  const pill = page.getByTestId("hud-pill");
  await expect(pill).toBeFocused();
  await page.waitForTimeout(350);
  await page.screenshot({ path: info.outputPath("3-collapsed-pill.png") });

  await pill.click();
  await expect(hud).toHaveAttribute("data-form", "focus");
  await expect(thread).toBeVisible();
  await expect(threadInput).toBeFocused();
  await expect(threadInput).toHaveValue("Unsent thread draft kept across view switches");
  await expect(thread.getByRole("button", { name: "Preview thread-note.png" })).toBeVisible();
  expect(await stream.evaluate((el) => el.scrollTop)).toBeLessThan(20);
  await page.waitForTimeout(350);
  await page.screenshot({ path: info.outputPath("4-reopened-focus-thread.png") });

  // 4. Back-to-parent still works, and reopening the thread returns to it.
  await back.click();
  await expect(page.locator('[data-pane="thread"]')).toHaveCount(0);
  await expect(primary).toBeVisible();
  const root = primary.locator("article").filter({ hasText: "Hello, I am" });
  await root.getByRole("button", { name: /^↳ 10 replies/ }).click();
  await expect(thread).toBeVisible();
  await expect(back).toBeVisible();
  await expect(expand).toBeVisible();
  await expect(collapse).toBeVisible();
});

for (const scheme of ["dark", "light"] as const) {
  test(`docked narrow width (320 px) keeps compact thread controls usable without overlap (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    const thread = await openSeededThread(page);
    if (scheme === "light") await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    const hud = page.getByTestId("hud");
    await page.screenshot({ path: info.outputPath(`5-wide-focus-thread-${scheme}.png`) });

    await page.locator('[data-pane="primary"]').getByRole("button", { name: "Dock right (⌘B)" }).click();
    await expect(hud).toHaveAttribute("data-form", "side");

    // Shrink docked companion to minimum width (320 px) via keyboard on its resizer.
    const resizer = page.getByTestId("companion-resizer");
    await resizer.focus();
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
    await expect.poll(async () => Math.round((await box(page.getByTestId("chat-surface"))).width)).toBeLessThanOrEqual(324);

    const back = thread.getByRole("button", { name: /^Back to cos/ });
    const heading = thread.getByRole("heading", { name: "Thread" });
    const floatBtn = thread.getByRole("button", { name: "Float (⌘B)" });
    const collapse = thread.getByRole("button", { name: "Collapse" });
    await expect(back).toBeVisible();
    await expect(heading).toBeVisible();
    await expect(floatBtn).toBeVisible();
    await expect(collapse).toBeVisible();
    // Full-area button is intentionally absent while docked.
    await expect(thread.getByRole("button", { name: /Full area|Restore wide/ })).toHaveCount(0);
    await expectNoOverlap([back, heading, floatBtn, collapse]);

    // Every button stays inside the header box.
    const headerBox = await box(thread.locator("header").first());
    for (const control of [back, floatBtn, collapse]) {
      const b = await box(control);
      expect(b.x).toBeGreaterThanOrEqual(headerBox.x - 1);
      expect(b.x + b.width).toBeLessThanOrEqual(headerBox.x + headerBox.width + 1);
    }
    await page.waitForTimeout(350);
    await page.screenshot({ path: info.outputPath(`6-docked-320-thread-${scheme}.png`) });

    // Float returns to wide Focus with the thread still open.
    await floatBtn.click();
    await expect(hud).toHaveAttribute("data-form", "focus");
    await expect(thread).toBeVisible();
  });
}
