import { expect, test, type Locator } from "@playwright/test";

async function box(loc: Locator) {
  const b = await loc.boundingBox();
  if (!b) throw new Error("expected visible bounding box");
  return b;
}

test.describe("Thread management & shortened chat/thread headers", () => {
  test("shortened headers stay 42px across long titles, full/side/narrow viewports, and preserve title-bar drag zone", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?state=history");

    // Switch to full-area mode and open the seeded thread from sidebar.
    await page.getByTestId("chrome-chat-layout").click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    const rail = page.getByTestId("chat-rail");
    await expect(rail).toBeVisible();
    await rail.locator("[data-thread-id]").first().click();

    const primaryHeader = page.locator('[data-pane="primary"] > header');
    const threadPane = page.locator('[data-pane="thread"]');
    const threadHeader = threadPane.locator("header").first();
    await expect(threadHeader).toBeVisible();

    // Both headers are shortened to 42px (down from 52px) and aligned at the same top y.
    const pBox = await box(primaryHeader);
    const tBox = await box(threadHeader);
    expect(Math.round(pBox.height)).toBe(42);
    expect(Math.round(tBox.height)).toBe(42);
    expect(Math.abs(pBox.y - tBox.y)).toBeLessThanOrEqual(1);

    // Header interactive controls have adequate hit targets (>= 24px).
    const editBtn = threadHeader.getByTestId("thread-title-edit");
    const archBtn = threadHeader.getByTestId("thread-archive-btn");
    const closeBtn = threadHeader.getByRole("button", { name: "Close thread" });
    expect((await box(editBtn)).height).toBeGreaterThanOrEqual(24);
    expect((await box(archBtn)).height).toBeGreaterThanOrEqual(24);
    expect((await box(archBtn)).width).toBeGreaterThanOrEqual(24);
    expect((await box(closeBtn)).height).toBeGreaterThanOrEqual(24);

    // Inline rename to a very long title must NOT wrap into a taller header bar.
    await editBtn.click();
    const input = threadHeader.getByTestId("thread-title-input");
    await expect(input).toBeVisible();
    const longTitle =
      "Very long synthetic thread title covering migration checkpoints, verification evidence, and rollout milestones without wrapping";
    await input.fill(longTitle);
    await input.press("Enter");
    await expect(threadHeader.getByTestId("thread-title-edit")).toContainText("Very long synthetic thread title");
    expect(Math.round((await box(threadHeader)).height)).toBe(42);
    expect(Math.round((await box(primaryHeader)).height)).toBe(42);

    // Native macOS title-bar drag hit zone remains draggable in the top strip.
    const titleBarRegion = await page.getByTestId("title-bar").evaluate((el) => getComputedStyle(el).getPropertyValue("-webkit-app-region"));
    expect(titleBarRegion).toBe("drag");

    // Narrow viewport: thread header stays 42px and shows Back + Archive cleanly.
    await page.setViewportSize({ width: 680, height: 760 });
    await expect(threadHeader.getByRole("button", { name: /^Back to cos/ })).toBeVisible();
    expect(Math.round((await box(threadHeader)).height)).toBe(42);

    // Archive from thread header transitions to inactive archived state with safe return path.
    await threadHeader.getByTestId("thread-archive-btn").click();
    await expect(threadHeader.getByTestId("thread-archived-badge")).toBeVisible();
    await expect(threadPane.getByTestId("archived-thread-footer")).toBeVisible();
    await expect(threadPane.locator("[data-composer-input]")).toHaveCount(0);
    await threadPane.getByTestId("archived-thread-back").click();
    await expect(threadPane).toBeHidden();
  });
});
