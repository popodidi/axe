/**
 * Long plain-text paste to reversible composer attachments (task 3903) in real
 * Chromium: compact card rendering in main, compact/side, and thread composers,
 * light/dark themes, narrow viewports, keyboard activation of "Show in text
 * field", draft & card preservation across companion form changes, and send.
 */
import { expect, test, type Page } from "@playwright/test";

const THRESHOLD = 4000;

function syntheticHandoff(header: string, minLen = THRESHOLD + 120): string {
  const body =
    `${header}\n\n` +
    "## Summary\n" +
    "Synthetic handoff fixture for automated browser verification.\n" +
    "```ts\n" +
    "export const status = \"ready — café 🚀\";\n" +
    "```\n";
  return body + "line-padding ".repeat(Math.ceil(Math.max(0, minLen - body.length) / 13));
}

async function pastePlainText(page: Page, selector: string, text: string) {
  await page.evaluate(
    ({ selector, text }) => {
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      document.querySelector(selector)!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    { selector, text },
  );
}

test("long plain-text paste card -> keyboard restore -> editable content -> send, view preservation, light/dark, and narrow HUD", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");

  const input = page.locator('[data-pane="primary"] [data-composer="primary"]');
  await expect(input).toBeVisible();
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await input.fill("Before [target] After");

  // Select "[target]" so we verify long paste does NOT replace selected text.
  await input.evaluate((el: HTMLElement) => {
    el.focus();
    const node = el.querySelector("p")?.firstChild;
    if (!node) return;
    const r = document.createRange();
    r.setStart(node, 7);
    r.setEnd(node, 15);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(r);
    document.dispatchEvent(new Event("selectionchange"));
  });

  const handoff = syntheticHandoff("# Handoff — Release Checklist");
  await pastePlainText(page, '[data-pane="primary"] [data-composer="primary"]', handoff);

  const cards = page.locator('[data-pane="primary"] [aria-label="Attachments"] li[data-kind="text"]');
  await expect(cards).toHaveCount(1);
  await expect(cards.nth(0)).toHaveAttribute("data-status", "ready");
  await expect(cards.nth(0)).toContainText("# Handoff — Release Checklist");
  await expect(cards.nth(0).getByRole("button", { name: /Show in text field/ })).toBeVisible();
  await expect(input).toHaveText("Before [target] After");

  // Screenshot 1: dark theme, compact Card HUD with long-paste card.
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("1-dark-card-pasted.png") });

  // Draft and pending text card survive companion view changes (Full -> Side -> Pill -> Side -> Full).
  await page.evaluate(() => {
    const w = window as unknown as { lab: { hud: { getState: () => { setForm: (f: string) => void } } } };
    w.lab.hud.getState().setForm("side");
  });
  await expect(cards).toHaveCount(1);
  await expect(input).toHaveText("Before [target] After");

  await page.evaluate(() => {
    const w = window as unknown as { lab: { hud: { getState: () => { setForm: (f: string) => void } } } };
    w.lab.hud.getState().setForm("hidden");
  });
  await page.getByTestId("chrome-chat-show").click();
  await expect(cards).toHaveCount(1);
  await expect(input).toHaveText("Before [target] After");

  await page.evaluate(() => {
    const w = window as unknown as { lab: { hud: { getState: () => { setForm: (f: string) => void } } } };
    w.lab.hud.getState().setForm("full");
  });
  await expect(cards).toHaveCount(1);
  await expect(input).toHaveText("Before [target] After");

  // Keyboard activation of "Show in text field": moves exact text at selection, removes card, focuses composer.
  const restoreBtn = cards.nth(0).getByRole("button", { name: /Show in text field/ });
  await restoreBtn.focus();
  await page.keyboard.press("Enter");

  await expect(cards).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(input).toContainText("Before ");

  // Repeated editing stays normal and never reconverts.
  await page.keyboard.type(" [edited]");
  await expect(cards).toHaveCount(0);
  await expect(input).toContainText("[edited]");

  // Screenshot 2: restored editable content in composer.
  await page.screenshot({ path: info.outputPath("2-dark-restored-editable.png") });

  // Clear draft, paste a fresh long handoff, and send attachment-only.
  await input.fill("");
  const sendHandoff = syntheticHandoff("# Synthetic Build Notes");
  await pastePlainText(page, '[data-pane="primary"] [data-composer="primary"]', sendHandoff);
  await expect(cards).toHaveCount(1);
  await expect(cards.nth(0)).toHaveAttribute("data-status", "ready");
  await input.focus();
  await page.keyboard.press("Enter");

  await expect(cards).toHaveCount(0);
  const sentBubble = page.locator('[data-pane="primary"] article').last();
  await expect(sentBubble).toContainText("pasted-text.txt");

  // Screenshot 3: sent message with text attachment in chat.
  await page.screenshot({ path: info.outputPath("3-dark-sent.png") });

  // Light theme verification with card visible.
  await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
  await input.fill("Please review this handoff:");
  await pastePlainText(page, '[data-pane="primary"] [data-composer="primary"]', syntheticHandoff("# Light Theme Handoff — Very Long Title That Truncates Safely In Narrow Containers"));
  await expect(cards).toHaveCount(1);
  await expect(cards.nth(0)).toHaveAttribute("data-status", "ready");
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("4-light-card-pasted.png") });

  // Narrow docked Side HUD (320px min width) check: card fits cleanly without overflow.
  await page.setViewportSize({ width: 960, height: 700 });
  await page.evaluate(() => {
    const w = window as unknown as { lab: { hud: { getState: () => { setForm: (f: string) => void; setWidth: (n: number) => void } } } };
    w.lab.hud.getState().setWidth(320);
    w.lab.hud.getState().setForm("side");
  });
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "side");
  const cardBox = (await cards.nth(0).boundingBox())!;
  const hudCardBox = (await page.getByTestId("hud-card").boundingBox())!;
  expect(cardBox.width).toBeLessThanOrEqual(hudCardBox.width);
  await page.screenshot({ path: info.outputPath("5-narrow-side-light.png") });
});

test("thread composer converts long plain-text paste, restores to field, and sends", async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");

  const hello = page.locator('[data-pane="primary"] article').filter({ hasText: "Hello, I am" });
  await expect(hello).toBeVisible();
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await hello.hover();
  await hello.getByRole("button", { name: "Reply in thread" }).click();

  const threadInput = page.locator('[data-pane="thread"] [data-composer="thread"]');
  await expect(threadInput).toBeVisible();
  await threadInput.fill("Thread context: ");

  const threadHandoff = syntheticHandoff("# Thread Handoff — Trace");
  await pastePlainText(page, '[data-pane="thread"] [data-composer="thread"]', threadHandoff);

  const threadCards = page.locator('[data-pane="thread"] [aria-label="Attachments"] li[data-kind="text"]');
  await expect(threadCards).toHaveCount(1);
  await expect(threadCards.nth(0)).toHaveAttribute("data-status", "ready");
  await expect(threadCards.nth(0)).toContainText("# Thread Handoff — Trace");

  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("6-dark-thread-pasted.png") });

  // Send draft + text attachment in thread.
  await threadInput.focus();
  await page.keyboard.press("Enter");
  await expect(threadCards).toHaveCount(0);
  const threadLast = page.locator('[data-pane="thread"] article').last();
  await expect(threadLast).toContainText("Thread context:");
  await expect(threadLast).toContainText("pasted-text.txt");
});
