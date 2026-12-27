/**
 * Real Chromium browser tests for the general slash-command picker, `/thread`
 * atomic send-and-thread flow, auto-open thread, single-level guard in threads,
 * and the `/ for commands · @ to reference` composer placeholder.
 *
 * When `AXE_SCREENSHOT_DIR` is set, captures light & dark renders of the
 * placeholder, open slash-command dropdown, auto-opened thread, and in-thread
 * unavailable state for visual inspection / private gallery documentation.
 */
import { expect, test } from "@playwright/test";
import path from "node:path";

const shotDir = process.env.AXE_SCREENSHOT_DIR;
const shot = async (page: import("@playwright/test").Page, name: string) => {
  if (!shotDir) return;
  await page.screenshot({ path: path.join(shotDir, name), animations: "disabled" });
};

test.describe("slash-command picker and /thread", () => {
  test("placeholder, slash dropdown, bare /thread, /thread <msg> auto-open, and in-thread single-level guard", async ({
    page,
  }) => {
    await page.goto("/");
    const primary = page.locator('[data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    await expect(primary).toHaveAttribute("data-placeholder", "/ for commands · @ to reference");
    await expect(primary).toHaveAttribute("data-composer-context", "cos");

    await shot(page, "01-placeholder-light.png");

    // Open slash-command dropdown by typing `/`.
    await primary.click();
    await page.keyboard.type("/");
    const picker = page.locator('[data-slash-picker="true"]');
    await expect(picker).toBeVisible();
    await expect(picker.locator('[role="option"]')).toHaveCount(3);
    await expect(picker.locator('[data-slash-option="onboard"]')).toBeVisible();
    await expect(picker.locator('[data-slash-option="cancel"]')).toBeVisible();
    await expect(picker.locator('[data-slash-option="thread"]')).toBeVisible();

    await shot(page, "02-slash-picker-light.png");

    // Select `/thread` with Enter -> inserts `/thread` pill, keeps focus, sends nothing.
    await page.keyboard.press("Enter");
    await expect(picker).toHaveCount(0);
    await expect(primary).toBeFocused();
    const pill = primary.locator('[data-slash-command="thread"]');
    await expect(pill).toBeVisible();
    await expect(pill).toHaveText("/thread");

    await shot(page, "02b-thread-pill-empty-light.png");

    // Bare `/thread` pill + Enter -> prompts for message, keeps pill & focus, sends nothing empty.
    await page.keyboard.press("Enter");
    await expect(page.getByText("Type a message after /thread")).toBeVisible();
    await expect(pill).toBeVisible();

    // Type message with inline `@` mention pill so both pills harmonize before sending.
    await page.keyboard.type("Investigate deploy pipeline @task:ploy");
    const mentionOpt = page.locator('[data-mention-picker="true"] [data-mention-option="task:412"]');
    await expect(mentionOpt).toBeVisible();
    await mentionOpt.click();
    await expect(primary.locator('[data-mention-ref="task:412"]')).toBeVisible();

    await shot(page, "02c-thread-pill-with-mention-light.png");

    // Switch to Full-area chat to verify draft pill persistence and full-area alignment.
    await page.keyboard.press("ControlOrMeta+Shift+Backslash");
    await expect(primary.locator('[data-slash-command="thread"]')).toBeVisible();
    await expect(primary.locator('[data-mention-ref="task:412"]')).toBeVisible();
    await shot(page, "02d-thread-pill-full-light.png");

    // Return to Side chat and send -> atomic startThread, clears primary composer, auto-opens thread pane!
    await page.keyboard.press("ControlOrMeta+Shift+Backslash");
    await primary.click();
    await page.keyboard.press("Enter");

    const threadPane = page.locator('[data-pane="thread"]');
    await expect(threadPane).toBeVisible();
    await expect(threadPane).toContainText("Investigate deploy pipeline");
    const threadInput = threadPane.locator('[data-composer="thread"]');
    await expect(threadInput).toHaveAttribute("data-placeholder", "/ for commands · @ to reference");

    await shot(page, "03-thread-auto-opened-light.png");

    // Inside the existing thread, typing `/` shows `/thread` as unavailable with clear reason.
    await threadInput.click();
    await page.keyboard.type("/");
    await expect(picker).toBeVisible();
    const opt = picker.locator('[data-slash-option="thread"]');
    await expect(opt).toHaveAttribute("aria-disabled", "true");
    await expect(opt).toContainText("single-level");

    await shot(page, "04-in-thread-unavailable-light.png");
  });

  test("dark mode renders for placeholder, slash dropdown, and /thread pill", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");
    const primary = page.locator('[data-pane="primary"] [data-composer="primary"]');
    await expect(primary).toBeVisible();
    await shot(page, "05-placeholder-dark.png");

    await primary.click();
    await page.keyboard.type("/");
    const picker = page.locator('[data-slash-picker="true"]');
    await expect(picker).toBeVisible();
    await shot(page, "06-slash-picker-dark.png");
    // The highlighted row is lighter than the list, and the list clears the message box.
    const look = await picker.evaluate((list) => {
      const grey = (el: Element) => Number(/\d+/.exec(getComputedStyle(el).backgroundColor)![0]);
      const box = document.querySelector('[data-pane="primary"] [data-composer-row]')!;
      return {
        step: grey(list.querySelector('[aria-selected="true"]')!) - grey(list),
        gap: box.getBoundingClientRect().top - list.getBoundingClientRect().bottom,
      };
    });
    expect(look.step).toBeGreaterThanOrEqual(12);
    expect(look.gap).toBeGreaterThanOrEqual(4);
    expect(look.gap).toBeLessThanOrEqual(8);

    await page.keyboard.press("Enter");
    await expect(primary.locator('[data-slash-command="thread"]')).toBeVisible();
    await shot(page, "07-thread-pill-empty-dark.png");

    await page.keyboard.type("Investigate deploy pipeline @task:ploy");
    const mentionOpt = page.locator('[data-mention-picker="true"] [data-mention-option="task:412"]');
    await expect(mentionOpt).toBeVisible();
    await mentionOpt.click();
    await expect(primary.locator('[data-mention-ref="task:412"]')).toBeVisible();
    await shot(page, "08-thread-pill-with-mention-dark.png");

    await page.keyboard.press("ControlOrMeta+Shift+Backslash");
    await expect(primary.locator('[data-slash-command="thread"]')).toBeVisible();
    await shot(page, "09-thread-pill-full-dark.png");
  });
});
