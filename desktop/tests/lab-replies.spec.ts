/**
 * Quote replies of task 3821 in real Chromium (`?state=replies`): Reply sits
 * beside Reply in thread in the action bar; the composer's chip sits above
 * the field, one line of the original cut with an ellipsis; a sent reply's
 * quote is one line inside its bubble; a click on a quote scrolls to the
 * original and marks it; Esc cancels the chip before it closes anything
 * else. Screenshots (action, chip, quotes) in Dark and Light go to the test
 * output folder for the gallery.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

/** The message whose own text (not a quote of it) has `text`. */
const message = (page: Page, text: string) =>
  page.locator('[data-pane="primary"] article').filter({ has: page.locator("[class*=body]", { hasText: text }) });
const rect = async (l: Locator) => (await l.boundingBox())!;
const lineHeight = (l: Locator) => l.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
const shoot = async (page: Page, path: string) => page.getByTestId("chat-surface").screenshot({ path });

for (const scheme of ["dark", "light"] as const)
  test(`quotes are one line in their bubble, Reply quotes in the composer, a click shows the original (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/?state=replies");
    const answer = message(page, "Same race: the probe");
    const quote = answer.getByTestId("reply-quote");
    await expect(quote).toContainText("You");
    await expect(quote).toContainText("The metrics test failed twice");

    // One line, cut with an ellipsis, inside the bubble.
    const q = await rect(quote);
    const text = quote.locator("[class*=text]");
    expect(q.height).toBeLessThan((await lineHeight(text)) * 1.6);
    expect(await text.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    const bubble = await rect(answer);
    expect(q.x).toBeGreaterThanOrEqual(bubble.x);
    expect(q.x + q.width).toBeLessThanOrEqual(bubble.x + bubble.width);
    // A deleted original: the placeholder.
    await expect(message(page, "Which runner").getByTestId("reply-quote")).toContainText("Message deleted");
    await expect(message(page, "The notes read well").getByTestId("reply-quote")).toContainText("release-notes-0.13.md");
    await page.mouse.move(5, 5);
    await shoot(page, info.outputPath(`quotes-${scheme}.png`));

    // The action bar: Reply right before Reply in thread.
    const target = message(page, "Three things today");
    await target.hover();
    const bar = target.getByRole("toolbar", { name: "Message actions" });
    const reply = bar.getByRole("button", { name: "Reply", exact: true });
    const thread = bar.getByRole("button", { name: "Reply in thread" });
    await expect(reply).toBeVisible();
    expect((await rect(reply)).x).toBeLessThan((await rect(thread)).x);
    await reply.hover();
    await expect(page.getByRole("tooltip")).toHaveText("Reply");
    await shoot(page, info.outputPath(`action-${scheme}.png`));

    // The chip: above the field, focused field, one line of the original.
    await reply.click();
    const chip = page.getByTestId("reply-chip");
    await expect(chip).toContainText("Replying to yourself");
    const field = page.getByLabel("Message", { exact: true });
    await expect(field).toBeFocused();
    expect((await rect(chip)).y + (await rect(chip)).height).toBeLessThanOrEqual((await rect(field)).y);
    await page.keyboard.type("And the release notes: ship them with the edge build.");
    await page.mouse.move(5, 5);
    await shoot(page, info.outputPath(`chip-${scheme}.png`));

    // Esc cancels the chip first; the HUD stays as it was.
    const mode = await page.getByTestId("hud").getAttribute("data-form");
    await page.keyboard.press("Escape");
    await expect(chip).toHaveCount(0);
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", mode!);

    // Reply again and send: the new message quotes the original.
    await target.hover();
    await reply.click();
    await page.keyboard.press("Enter");
    const sent = message(page, "ship them with the edge build");
    await expect(sent.getByTestId("reply-quote")).toContainText("Three things today");
    await expect(chip).toHaveCount(0);

    // A quote's click scrolls to the original and marks it.
    await page.locator('[data-pane="primary"] [role="log"]').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await sent.getByTestId("reply-quote").click();
    await expect(target).toHaveAttribute("data-flash", "true");
    await expect(target).toBeInViewport();
    await page.mouse.move(5, 5);
    await shoot(page, info.outputPath(`jump-${scheme}.png`));
  });
