/**
 * Real-Chromium browser lab regressions for composer newline insertion
 * (`Mod+Enter`, `Shift+Enter`) and deletion (`Backspace`, `Delete`):
 * - Trailing blank line, line break between text, consecutive breaks, caret
 *   movement at line boundaries, multiline selection deletion, pasted
 *   multiline text, undo/redo, inline reference pills before/after breaks and
 *   adjacent atomic deletion, thread composer, and zero accidental sends.
 *
 * When `AXE_SCREENSHOT_DIR` is set (local verification only, never in CI),
 * saves runtime screenshots there for the private before/after gallery.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const SHOT_DIR = process.env.AXE_SCREENSHOT_DIR;
const MOD = process.platform === "darwin" ? "Meta" : "Control";

async function shot(page: Page, name: string) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, name) });
}

async function paragraphTexts(composer: Locator): Promise<string[]> {
  return composer.evaluate((el) => [...el.querySelectorAll("p")].map((p) => p.textContent ?? ""));
}

async function sentCount(page: Page): Promise<number> {
  return page.locator('[data-pane="primary"] [role="log"] article').count();
}

test.describe("Composer newline insertion and Backspace/Delete (real Chromium)", () => {
  test("Mod+Enter and Shift+Enter then Backspace across trailing blank lines, text boundaries, consecutive breaks, caret movement, selection, and undo/redo", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 920, height: 640 });
    await page.goto("/");

    const primary = page.locator('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    const initialMessages = await sentCount(page);

    await primary.click();
    await page.keyboard.type("first line");
    expect(await paragraphTexts(primary)).toEqual(["first line"]);

    // 1. Mod+Enter (Cmd+Enter on macOS, Ctrl+Enter on Linux/Windows) inserts a trailing blank line without sending.
    await page.keyboard.press(`${MOD}+Enter`);
    expect(await paragraphTexts(primary)).toEqual(["first line", ""]);
    expect(await sentCount(page)).toBe(initialMessages);
    await shot(page, "after-01-trailing-blank-line.png");

    // 2. Backspace removes the trailing blank line cleanly.
    await page.keyboard.press("Backspace");
    expect(await paragraphTexts(primary)).toEqual(["first line"]);
    expect(await sentCount(page)).toBe(initialMessages);
    await shot(page, "after-02-after-backspace-joined.png");

    // 3. Consecutive breaks via Shift+Enter + Mod+Enter remove one break per Backspace.
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.press(`${MOD}+Enter`);
    expect(await paragraphTexts(primary)).toEqual(["first line", "", ""]);
    await page.keyboard.press("Backspace");
    expect(await paragraphTexts(primary)).toEqual(["first line", ""]);
    await page.keyboard.press("Backspace");
    expect(await paragraphTexts(primary)).toEqual(["first line"]);

    // 4. Line break between text + caret movement across line boundary + Backspace joins lines.
    await page.keyboard.press(`${MOD}+Enter`);
    await page.keyboard.type("second line");
    expect(await paragraphTexts(primary)).toEqual(["first line", "second line"]);
    await shot(page, "after-03-two-lines.png");

    for (let i = 0; i < "second line".length; i++) {
      await page.keyboard.press("ArrowLeft");
    }
    await page.keyboard.press("Backspace");
    expect(await paragraphTexts(primary)).toEqual(["first linesecond line"]);
    await shot(page, "after-04-lines-joined.png");

    // Verify caret landed right at the join boundary by inserting a space.
    await page.keyboard.type(" ");
    expect(await paragraphTexts(primary)).toEqual(["first line second line"]);

    // 5. Undo / Redo across join and typing (within history group delay, one undo restores pre-join).
    await page.keyboard.press(`${MOD}+z`);
    expect(await paragraphTexts(primary)).toEqual(["first line", "second line"]);
    await page.keyboard.press(`${MOD}+Shift+z`);
    expect(await paragraphTexts(primary)).toEqual(["first line second line"]);

    // 6. Forward Delete at the end of line 1 joins line 2 into line 1.
    await page.keyboard.press(`${MOD}+z`);
    expect(await paragraphTexts(primary)).toEqual(["first line", "second line"]);
    await page.keyboard.press("ArrowLeft"); // end of "first line"
    await page.keyboard.press("Delete");
    expect(await paragraphTexts(primary)).toEqual(["first linesecond line"]);

    // 7. Multiline selection deletion (Shift+Arrow across line break + Backspace) and pasted multiline text.
    await page.keyboard.press(`${MOD}+a`);
    await page.keyboard.press("Backspace");
    expect(await paragraphTexts(primary)).toEqual([""]);

    await page.evaluate(() => {
      const target = document.querySelector('[data-pane="primary"] [data-composer="primary"]')!;
      const dt = new DataTransfer();
      dt.setData("text/plain", "alpha\nbeta\ngamma");
      target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    });
    expect(await paragraphTexts(primary)).toEqual(["alpha", "beta", "gamma"]);

    // Select from end of "gamma" back into "beta" across the line break, then Backspace.
    for (let i = 0; i < "gamma".length + 1 + 2; i++) {
      await page.keyboard.press("Shift+ArrowLeft");
    }
    await page.keyboard.press("Backspace");
    expect(await paragraphTexts(primary)).toEqual(["alpha", "be"]);

    // No message was ever sent during any of these operations.
    expect(await sentCount(page)).toBe(initialMessages);
  });

  test("inline pills before and after line breaks stay intact on join and delete atomically on the next keystroke, in primary and thread composers", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 920, height: 640 });
    await page.goto("/");

    const primary = page.locator('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    const initialMessages = await sentCount(page);

    await primary.click();
    // Paste `[pill1]\n[pill2]` using the composer's canonical rich clipboard payload.
    const text = "task:412\nbot:cos";
    const mentions = [
      { offset: 0, length: 8, kind: "task", id: "412" },
      { offset: 9, length: 7, kind: "bot", id: "cos" },
    ];
    await page.evaluate(
      (payload) => {
        const target = document.querySelector('[data-pane="primary"] [data-composer="primary"]')!;
        const dt = new DataTransfer();
        dt.setData("text/plain", payload.text);
        dt.setData("application/x-axe-composer+json", JSON.stringify(payload));
        target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      },
      { text, mentions },
    );

    await expect(primary.locator("[data-mention-ref]")).toHaveCount(2);
    expect(await primary.locator("p").count()).toBe(2);

    // Wait past ProseMirror's 500ms history newGroupDelay so the paste setup is
    // its own undo group separate from the Backspace join below.
    await page.waitForTimeout(550);

    // Move caret to start of line 2 (before bot:cos): first ArrowLeft selects the
    // atomic pill, second ArrowLeft places the text caret at offset 0 of line 2.
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    // First Backspace joins the two lines while keeping BOTH pills intact.
    await page.keyboard.press("Backspace");
    expect(await primary.locator("p").count()).toBe(1);
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(2);

    // Next Backspace removes the pill immediately before the caret (task:412) atomically.
    await page.keyboard.press("Backspace");
    await expect(primary.locator('[data-mention-ref="task:412"]')).toHaveCount(0);
    await expect(primary.locator('[data-mention-ref="bot:cos"]')).toHaveCount(1);

    // Forward Delete removes the pill immediately after the caret (bot:cos) atomically.
    await page.keyboard.press("Delete");
    await expect(primary.locator("[data-mention-ref]")).toHaveCount(0);

    // Undo restores bot:cos, then task:412 (each atomic pill delete closes history),
    // and then the line break.
    await page.keyboard.press(`${MOD}+z`);
    await expect(primary.locator('[data-mention-ref="bot:cos"]')).toHaveCount(1);
    await page.keyboard.press(`${MOD}+z`);
    await expect(primary.locator('[data-mention-ref="task:412"]')).toHaveCount(1);
    await page.keyboard.press(`${MOD}+z`);
    expect(await primary.locator("p").count()).toBe(2);
    expect(await sentCount(page)).toBe(initialMessages);

    // Shared thread composer behaves identically.
    const msg = page.locator('[data-pane="primary"] [role="log"] article').first();
    await msg.hover();
    await msg.getByRole("button", { name: "Reply in thread" }).click();
    const thread = page.locator('[data-pane="thread"] [data-composer="thread"]');
    await expect(thread).toBeVisible();
    await thread.click();
    await page.keyboard.type("thread a");
    await page.keyboard.press(`${MOD}+Enter`);
    await page.keyboard.type("thread b");
    expect(await paragraphTexts(thread)).toEqual(["thread a", "thread b"]);
    for (let i = 0; i < "thread b".length; i++) await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Backspace");
    expect(await paragraphTexts(thread)).toEqual(["thread athread b"]);
  });

  test("floating capsule composer transitions 24px -> 18px on multiline with bottom-anchored circular controls", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");

    const primaryRow = page.locator('[data-testid="hud"] [data-pane="primary"] [data-composer-row]');
    const primary = page.locator('[data-testid="hud"] [data-pane="primary"] [data-composer="primary"]');
    await expect(primaryRow).toBeVisible();

    // Side chat (narrow) uses 10px inset and 24px single-line capsule.
    await expect(primaryRow).not.toHaveAttribute("data-multiline", "true");
    const sideSingle = await primaryRow.evaluate((el) => {
      const cs = getComputedStyle(el);
      const plus = el.querySelector<HTMLElement>('button[aria-label="Attach files"]')!;
      return {
        borderRadius: cs.borderRadius,
        alignItems: cs.alignItems,
        minHeight: cs.minHeight,
        plusRadius: getComputedStyle(plus).borderRadius,
      };
    });
    expect(sideSingle.borderRadius).toBe("24px");
    expect(sideSingle.alignItems).toBe("center");
    expect(sideSingle.minHeight).toBe("48px");
    expect(sideSingle.plusRadius).toBe("99px");
    expect(await primaryRow.evaluate((el) => getComputedStyle(el.parentElement!).paddingBottom)).toBe("10px");

    // Soft-wrapped long single paragraph triggers data-multiline="true" -> 18px + flex-end.
    await primary.click();
    await page.keyboard.type(
      "This single paragraph is long enough to wrap onto multiple lines inside the narrow side chat composer without pressing Enter.",
    );
    await expect(primaryRow).toHaveAttribute("data-multiline", "true");
    const sideMulti = await primaryRow.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { borderRadius: cs.borderRadius, alignItems: cs.alignItems };
    });
    expect(sideMulti.borderRadius).toBe("18px");
    expect(sideMulti.alignItems).toBe("flex-end");

    // Clearing back to single line restores 24px + center alignment.
    await page.keyboard.press(`${MOD}+a`);
    await page.keyboard.press("Backspace");
    await expect(primaryRow).not.toHaveAttribute("data-multiline", "true");
    expect(await primaryRow.evaluate((el) => getComputedStyle(el).borderRadius)).toBe("24px");

    // Expand to Full-area: wide primary uses 14px inset, thread pane stays 10px.
    await page.getByTestId("chrome-chat-layout").click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    expect(await primaryRow.evaluate((el) => getComputedStyle(el.parentElement!).paddingBottom)).toBe("14px");

    const msg = page.locator('[data-pane="primary"] [role="log"] article').first();
    await msg.hover();
    await msg.getByRole("button", { name: "Reply in thread" }).click();
    const threadRow = page.locator('[data-pane="thread"] [data-composer-row]');
    await expect(threadRow).toBeVisible();
    expect(await threadRow.evaluate((el) => getComputedStyle(el.parentElement!).paddingBottom)).toBe("10px");
    expect(await threadRow.evaluate((el) => getComputedStyle(el).borderRadius)).toBe("24px");
  });
});
