/**
 * Late-growing content in real Chromium: an image message whose image loads
 * after the message renders grows the lane. At the end, the lane follows it
 * and stays at the very end; scrolled up to read history, it stays put.
 * Images are served by a delayed route (`/lab-img/<sha>.svg`) in place of
 * the blob scheme. Screenshots go to the test output folder.
 */
import { expect, test, type Page, type Route } from "@playwright/test";

type Attachment = { sha256: string; name: string; mime: string; size: number };
type Lab = {
  lab: { api: { say: (chat: number, sender: string, text: string, opts?: { attachments?: Attachment[] }) => void; blobUrl: (sha: string) => string } };
};

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#5b8def"/><circle cx="400" cy="300" r="160" fill="#f2c14e"/></svg>`;
const lane = (page: Page) => page.locator('[data-pane="primary"] [role="log"]');
const gapToEnd = (page: Page) => lane(page).evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

/** Serves lab images only when `release()` is called, so each load is late. */
async function delayedImages(page: Page) {
  const held: Route[] = [];
  await page.route("**/lab-img/**", (route) => void held.push(route));
  await page.evaluate(() => ((window as unknown as Lab).lab.api.blobUrl = (sha) => `/lab-img/${sha}.svg`));
  return {
    held: () => held.length,
    release: async () => {
      for (const r of held.splice(0)) await r.fulfill({ contentType: "image/svg+xml", body: SVG });
    },
  };
}

/** An image attachment named `<tag>.png` (a blob sha is 64 hex digits). */
const image = (tag: string): Attachment => ({ sha256: tag.padEnd(64, "0"), name: `${tag}.png`, mime: "image/png", size: 1234 });
const say = (page: Page, sender: string, text: string, attachments: Attachment[] = []) =>
  page.evaluate(({ sender, text, attachments }) => (window as unknown as Lab).lab.api.say(1, sender, text, { attachments }), { sender, text, attachments });

async function fill(page: Page) {
  for (let i = 0; i < 30; i++) await say(page, i % 2 ? "bot:cos" : "owner", `History line ${i}: the nightly build and its checks.`);
  await expect.poll(() => gapToEnd(page)).toBeLessThan(2);
}

test("an image that loads late keeps the lane at the very end (sent and received)", async ({ page }, info) => {
  await page.goto("/");
  const img = await delayedImages(page);
  await fill(page);

  // One's own image message: the list glides to it and the image arrives.
  await say(page, "owner", "Here is the screenshot", [image("a1")]);
  await expect.poll(img.held).toBe(1);
  // Released at once: the image lands while the list still glides.
  await img.release();
  await expect(page.locator('img[alt="a1.png"]')).toHaveJSProperty("complete", true);
  await expect.poll(async () => (await page.locator('img[alt="a1.png"]').boundingBox())?.height ?? 0).toBeGreaterThan(100);
  await expect.poll(() => gapToEnd(page)).toBeLessThan(2);
  await expect(page.getByRole("button", { name: /scroll to the latest/i })).toHaveCount(0);
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("1-sent-image-at-end.png") });

  // A bot's image while the lane is at the end: the same.
  await say(page, "bot:cos", "And the chart", [image("b2")]);
  await expect.poll(img.held).toBe(1);
  await page.waitForTimeout(400);
  await img.release();
  await expect.poll(async () => (await page.locator('img[alt="b2.png"]').boundingBox())?.height ?? 0).toBeGreaterThan(100);
  await expect.poll(() => gapToEnd(page)).toBeLessThan(2);
  await expect(page.getByRole("button", { name: /scroll to the latest/i })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("2-received-image-at-end.png") });
});

test("scrolled up to read history, a late image does not move the lane", async ({ page }, info) => {
  await page.goto("/");
  const img = await delayedImages(page);
  await fill(page);

  await lane(page).hover();
  await page.mouse.wheel(0, -600);
  await expect(page.getByRole("button", { name: "Scroll to the latest message" })).toBeVisible();
  const top = await lane(page).evaluate((el) => el.scrollTop);

  await say(page, "bot:cos", "A chart while you read", [image("c3")]);
  await expect.poll(img.held).toBe(1);
  await img.release();
  await expect.poll(async () => (await page.locator('img[alt="c3.png"]').boundingBox())?.height ?? 0).toBeGreaterThan(100);
  await page.waitForTimeout(300);
  expect(await lane(page).evaluate((el) => el.scrollTop)).toBe(top);
  await expect(page.getByRole("button", { name: /1 new message, scroll to the latest/ })).toBeVisible();
  await page.mouse.move(5, 5);
  await page.screenshot({ path: info.outputPath("3-scrolled-up-stays.png") });
});
