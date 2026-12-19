/**
 * Quote replies (tasks 3821, 3844) in real Chromium (`?state=replies`):
 * Reply sits beside Reply in thread in the action bar; the composer's chip
 * sits above the field, one line of the original cut with an ellipsis; a
 * reply's preview is a smaller, subdued bubble sitting above its main
 * message bubble (aligned to the sender's side, content-sized with a compact
 * cap so it never stretches a short reply); click or keyboard activation
 * scrolls to the original and marks it; Esc cancels the chip before it
 * closes anything else. Screenshots in Dark and Light go to the test output
 * folder for the gallery.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

/** The message whose own text (not a quote of it) has `text`. */
const message = (page: Page, text: string) =>
  page.locator('[data-pane="primary"] article').filter({ has: page.locator("[class*=body]", { hasText: text }) });
const rect = async (l: Locator) => (await l.boundingBox())!;
const lineHeight = (l: Locator) => l.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
const fontSize = (l: Locator) => l.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
const shoot = async (page: Page, path: string) => page.getByTestId("chat-surface").screenshot({ path });

for (const scheme of ["dark", "light"] as const)
  test(`reply previews are subdued bubbles above messages, Reply quotes in the composer, click and keyboard jump (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto("/?state=replies");
    await page.getByTestId("chrome-chat-layout").click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    await page.waitForTimeout(350);
    const answer = message(page, "Same race: the probe");
    const quote = answer.getByTestId("reply-quote");
    const bubble = answer.getByTestId("message-bubble");
    await expect(quote).toContainText("You");
    await expect(quote).toContainText("The metrics test failed twice");

    // One line, cut with an ellipsis, smaller typography, sitting above and
    // left-aligned with the bot's main bubble without stretching full width.
    const q = await rect(quote);
    const b = await rect(bubble);
    const text = quote.locator("[class*=text]");
    expect(q.height).toBeLessThan((await lineHeight(text)) * 2);
    expect(await text.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await fontSize(quote)).toBeLessThan(await fontSize(bubble.locator("[class*=body]")));
    expect(q.y + q.height).toBeLessThanOrEqual(b.y);
    expect(b.y - (q.y + q.height)).toBeLessThanOrEqual(6);
    expect(Math.abs(q.x - b.x)).toBeLessThanOrEqual(1);
    expect(q.width).toBeLessThan(b.width);

    // Own reply: right-aligned above the main bubble, and a short own reply
    // bubble stays compact rather than stretching to the quote's width.
    const ownReply = message(page, "Great, thanks.");
    const ownQuote = ownReply.getByTestId("reply-quote");
    const ownBubble = ownReply.getByTestId("message-bubble");
    const oq = await rect(ownQuote);
    const ob = await rect(ownBubble);
    expect(oq.y + oq.height).toBeLessThanOrEqual(ob.y);
    expect(ob.y - (oq.y + oq.height)).toBeLessThanOrEqual(6);
    expect(Math.abs(oq.x + oq.width - (ob.x + ob.width))).toBeLessThanOrEqual(1);
    expect(ob.width).toBeLessThan(oq.width);

    // A deleted original and an attachment original.
    await expect(message(page, "Which runner").getByTestId("reply-quote")).toContainText("Message deleted");
    await expect(message(page, "The notes read well").getByTestId("reply-quote")).toContainText("release-notes-0.13.md");
    await page.mouse.move(5, 5);
    await shoot(page, info.outputPath(`quotes-${scheme}.png`));
    await answer.screenshot({ path: info.outputPath(`closeup-bot-${scheme}.png`) });
    await ownReply.screenshot({ path: info.outputPath(`closeup-own-${scheme}.png`) });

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

    // Click and keyboard activation both scroll to the original and mark it.
    await page.locator('[data-pane="primary"] [role="log"]').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await sent.getByTestId("reply-quote").click();
    await expect(target).toHaveAttribute("data-flash", "true");
    await expect(target).toBeInViewport();
    await page.mouse.move(5, 5);
    await shoot(page, info.outputPath(`jump-${scheme}.png`));

    // Keyboard jump via Enter on focused reply bubble.
    await expect(target).not.toHaveAttribute("data-flash", "true", { timeout: 3000 });
    await page.locator('[data-pane="primary"] [role="log"]').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await sent.getByTestId("reply-quote").focus();
    await page.keyboard.press("Enter");
    await expect(target).toHaveAttribute("data-flash", "true");
    await expect(target).toBeInViewport();
  });

for (const scheme of ["dark", "light"] as const)
  test(`reply bubbles stay compact without overflow in narrow windows and threads (${scheme})`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 420, height: 800 });
    await page.goto("/?state=replies");
    await page.getByTestId("chrome-chat-layout").click();
    await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
    await page.waitForTimeout(350);
    const log = page.locator('[data-pane="primary"] [role="log"]');
    const answer = message(page, "Same race: the probe");
    const quote = answer.getByTestId("reply-quote");
    const bubble = answer.getByTestId("message-bubble");
    const q = await rect(quote);
    const b = await rect(bubble);
    expect(q.y + q.height).toBeLessThanOrEqual(b.y);
    expect(await log.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await page.mouse.move(5, 5);
    await shoot(page, info.outputPath(`narrow-${scheme}.png`));

    // Open a thread and send a quoted reply inside it: same above-bubble placement.
    await page.setViewportSize({ width: 1440, height: 900 });
    await answer.hover();
    await answer.getByRole("button", { name: "Reply in thread" }).click();
    const pane = page.getByRole("region", { name: "Thread" });
    const threadInput = pane.locator("[data-composer-input]");
    await threadInput.fill("First thread message");
    await threadInput.press("Enter");
    const firstInThread = pane.locator("article").filter({ hasText: "First thread message" });
    await expect(firstInThread).toBeVisible();
    await firstInThread.hover();
    await firstInThread.getByRole("button", { name: "Reply", exact: true }).click();
    await expect(pane.getByTestId("reply-chip")).toBeVisible();
    await threadInput.fill("Quoted inside thread");
    await threadInput.press("Enter");
    const secondInThread = pane.locator("article").filter({ hasText: "Quoted inside thread" });
    await expect(secondInThread).toBeVisible();
    await expect.poll(() => secondInThread.evaluate((el) => el.getAnimations().length)).toBe(0);
    const tq = await rect(secondInThread.getByTestId("reply-quote"));
    const tb = await rect(secondInThread.getByTestId("message-bubble"));
    expect(tq.y + tq.height).toBeLessThanOrEqual(tb.y);
    expect(Math.abs(tq.x + tq.width - (tb.x + tb.width))).toBeLessThanOrEqual(1);
    await page.mouse.move(5, 5);
    await pane.screenshot({ path: info.outputPath(`thread-${scheme}.png`) });
  });
