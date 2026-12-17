/**
 * Composer image attachment pill preview (task 3848) in real Chromium:
 * clicking an image pill's thumbnail or filename opens the Quiet lightbox
 * with the local preview, Escape/Close restores focus without losing the
 * draft or attachments, × removes only, multiple images open the chosen
 * image, small/large/portrait images fit the viewport, thread composer
 * behaves the same, non-image files stay unchanged, and broken/corrupt
 * images show a usable fallback without losing the attachment.
 */
import { expect, test, type Page } from "@playwright/test";

type Spec = { name: string; type: string; width?: number; height?: number; color?: string; accent?: string; raw?: string };

async function pasteFiles(page: Page, selector: string, specs: Spec[]) {
  await page.evaluate(
    async ({ selector, specs }) => {
      const dt = new DataTransfer();
      for (const s of specs) {
        if (s.raw !== undefined) {
          dt.items.add(new File([s.raw], s.name, { type: s.type }));
          continue;
        }
        const c = document.createElement("canvas");
        c.width = s.width ?? 640;
        c.height = s.height ?? 420;
        const g = c.getContext("2d")!;
        g.fillStyle = s.color ?? "#3a7bd5";
        g.fillRect(0, 0, c.width, c.height);
        g.fillStyle = s.accent ?? "#f5c542";
        g.fillRect(Math.round(c.width * 0.12), Math.round(c.height * 0.14), Math.round(c.width * 0.76), Math.round(c.height * 0.72));
        g.fillStyle = "#181818";
        g.font = `bold ${Math.max(14, Math.round(Math.min(c.width, c.height) / 10))}px sans-serif`;
        g.fillText(s.name, Math.round(c.width * 0.18), Math.round(c.height * 0.52));
        const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), s.type));
        dt.items.add(new File([blob], s.name, { type: s.type }));
      }
      document.querySelector(selector)!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    },
    { selector, specs },
  );
}

test("composer image pills preview in lightbox across multiple sizes, keyboard, remove, and broken images", async ({ page }, info) => {
  await page.goto("/");
  const input = page.locator('[data-pane="primary"] textarea[data-composer="primary"]');
  await input.fill("Checking attached screenshots before sending");

  await pasteFiles(page, '[data-pane="primary"] textarea[data-composer="primary"]', [
    { name: "landscape-wide.png", type: "image/png", width: 1800, height: 1100, color: "#2b5c8f", accent: "#e8eef5" },
    { name: "portrait-tall.png", type: "image/png", width: 520, height: 1800, color: "#4b6b50", accent: "#e5efe7" },
    { name: "small-icon.png", type: "image/png", width: 72, height: 72, color: "#7a5338", accent: "#f4e6d8" },
    { name: "broken.png", type: "image/png", raw: "not-a-valid-png" },
    { name: "notes.txt", type: "text/plain", raw: "plain text attachment" },
  ]);

  const chips = page.locator('[data-pane="primary"] [aria-label="Attachments"] li');
  await expect(chips).toHaveCount(5);
  await expect(chips.nth(0)).toHaveAttribute("data-status", "ready");
  await expect(chips.nth(4)).toHaveAttribute("data-kind", "file");

  // Non-image file has no preview button and clicking its text does not open a dialog.
  await expect(chips.nth(4).getByRole("button", { name: /^Preview/ })).toHaveCount(0);
  await chips.nth(4).getByText("notes.txt").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Screenshot of the composer pills in dark theme before opening preview.
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("1-dark-pills.png") });

  // Click large landscape thumbnail -> opens lightbox and fits inside the viewport.
  const vp = page.viewportSize()!;
  await chips.nth(0).getByTestId("attachment-thumb").click();
  const dialog = page.getByRole("dialog", { name: "landscape-wide.png" });
  await expect(dialog).toBeVisible();
  const img = dialog.getByRole("img", { name: "landscape-wide.png" });
  await expect(img).toHaveJSProperty("complete", true);
  const landBox = (await img.boundingBox())!;
  expect(landBox.width).toBeGreaterThan(200);
  expect(landBox.width).toBeLessThanOrEqual(vp.width);
  expect(landBox.height).toBeLessThanOrEqual(vp.height);
  expect(landBox.y).toBeGreaterThanOrEqual(0);
  const barBox = (await dialog.getByRole("button", { name: "Close" }).boundingBox())!;
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(vp.height);
  await page.screenshot({ path: info.outputPath("2-dark-preview-landscape.png") });

  // Escape closes lightbox and returns focus to the pill button; draft survives.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Preview landscape-wide.png" })).toBeFocused();
  await expect(input).toHaveValue("Checking attached screenshots before sending");

  // Portrait tall image fits vertically inside the viewport.
  await chips.nth(1).getByText("portrait-tall.png").click();
  const portraitDialog = page.getByRole("dialog", { name: "portrait-tall.png" });
  await expect(portraitDialog).toBeVisible();
  const portImg = portraitDialog.getByRole("img", { name: "portrait-tall.png" });
  await expect(portImg).toHaveJSProperty("complete", true);
  const portBox = (await portImg.boundingBox())!;
  expect(portBox.height).toBeGreaterThan(portBox.width);
  expect(portBox.height).toBeLessThanOrEqual(vp.height);
  expect(portBox.y).toBeGreaterThanOrEqual(0);
  await portraitDialog.getByRole("button", { name: "Close" }).click();
  await expect(portraitDialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Preview portrait-tall.png" })).toBeFocused();

  // Small image renders at its natural size without distorting or overflowing.
  await page.getByRole("button", { name: "Preview small-icon.png" }).focus();
  await page.keyboard.press("Enter");
  const smallDialog = page.getByRole("dialog", { name: "small-icon.png" });
  await expect(smallDialog).toBeVisible();
  const smallBox = (await smallDialog.getByRole("img", { name: "small-icon.png" }).boundingBox())!;
  expect(Math.round(smallBox.width)).toBe(72);
  expect(Math.round(smallBox.height)).toBe(72);
  await page.keyboard.press("Escape");
  await expect(smallDialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Preview small-icon.png" })).toBeFocused();

  // Broken/corrupt image shows fallback without losing the attachment.
  await page.getByRole("button", { name: "Preview broken.png" }).click();
  const brokenDialog = page.getByRole("dialog", { name: "broken.png" });
  await expect(brokenDialog.getByText("Preview unavailable")).toBeVisible();
  await page.screenshot({ path: info.outputPath("3-dark-preview-unavailable.png") });
  await page.keyboard.press("Escape");
  await expect(brokenDialog).toHaveCount(0);
  await expect(chips).toHaveCount(5);

  // Clicking × removes only the chosen attachment and never opens the lightbox.
  await page.getByRole("button", { name: "Remove broken.png" }).click();
  await expect(chips).toHaveCount(4);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(input).toHaveValue("Checking attached screenshots before sending");

  // Light theme and narrow viewport verification.
  await page.evaluate(() => (document.documentElement.dataset.theme = "light"));
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("4-light-pills.png") });
  await chips.nth(0).getByText("landscape-wide.png").click();
  await expect(page.getByRole("dialog", { name: "landscape-wide.png" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("5-light-preview.png") });
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 460, height: 700 });
  await chips.nth(1).getByTestId("attachment-thumb").click();
  const narrowDialog = page.getByRole("dialog", { name: "portrait-tall.png" });
  await expect(narrowDialog).toBeVisible();
  const narrowImg = (await narrowDialog.getByRole("img", { name: "portrait-tall.png" }).boundingBox())!;
  expect(narrowImg.width).toBeLessThanOrEqual(460);
  expect(narrowImg.height).toBeLessThanOrEqual(700);
  await page.screenshot({ path: info.outputPath("6-narrow-preview.png") });
  await page.keyboard.press("Escape");
});

test("thread composer image pill previews in lightbox and Escape keeps the thread open", async ({ page }) => {
  await page.goto("/");
  const hello = page.locator('[data-pane="primary"] article').filter({ hasText: "Hello, I am" });
  await hello.hover();
  await hello.getByRole("button", { name: "Reply in thread" }).click();
  const threadInput = page.locator('[data-pane="thread"] textarea[data-composer="thread"]');
  await expect(threadInput).toBeVisible();
  await threadInput.fill("Thread draft text");

  await pasteFiles(page, '[data-pane="thread"] textarea[data-composer="thread"]', [
    { name: "thread-shot.png", type: "image/png", width: 800, height: 600, color: "#4d5d8c", accent: "#e9ecf5" },
  ]);
  const previewBtn = page.locator('[data-pane="thread"]').getByRole("button", { name: "Preview thread-shot.png" });
  await expect(previewBtn).toBeVisible();
  await previewBtn.click();
  const dialog = page.getByRole("dialog", { name: "thread-shot.png" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-pane="thread"]')).toBeVisible();
  await expect(threadInput).toHaveValue("Thread draft text");
  await expect(previewBtn).toBeFocused();
});
