/**
 * Find (⌘F) in a chat (renderer/find/chat-find.ts) in real Chromium: a match
 * far back in the history comes into sight, messages that arrive leave the
 * page where it is, a long message opens, and the header with its field.
 * What is counted: src/renderer/find/chat-find.test.tsx.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

type Lab = { api: { say(chat: number, sender: string, text: string): { id: number } }; hud: { getState(): { setForm(f: string): void } } };
const say = (page: Page, text: string) => page.evaluate((t) => (window as unknown as { lab: Lab }).lab.api.say(1, "bot:cos", t).id, text);

const main = (page: Page) => page.locator('[data-pane="primary"]');
const lane = (page: Page) => main(page).getByRole("log");
const count = (at: Locator) => at.locator("[data-find-count]");
const top = (page: Page) => lane(page).evaluate((el) => Math.round(el.scrollTop));

/** The current match: its message, and whether it is on screen, clear of the lane's edges. */
const current = (page: Page) =>
  lane(page).evaluate((el) => {
    const [r] = [...(CSS.highlights.get("find-current") ?? [])];
    if (!r) return null;
    const live = document.createRange();
    live.setStart(r.startContainer, r.startOffset);
    live.setEnd(r.endContainer, r.endOffset);
    const at = live.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    const message = r.startContainer.parentElement!.closest<HTMLElement>("article")!;
    return { text: String(live), message: message.innerText, inSight: at.height > 0 && at.top > b.top && at.bottom < b.bottom };
  });

async function start(page: Page, state: string, width = 1440) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/?state=${state}`);
  await expect(lane(page).locator("article").last()).toBeVisible();
  await main(page).getByRole("textbox", { name: "Message" }).click();
}

test("a match far back in the history is loaded and shown, and Esc stays there", async ({ page }) => {
  await start(page, "history");
  await expect(lane(page).getByText("Status note 9:")).toHaveCount(0);
  await page.keyboard.press("Control+f");
  await expect(main(page).getByRole("textbox", { name: "Find in cos" })).toBeFocused();
  await page.keyboard.type("note 9: THE nightly");
  await expect(count(main(page))).toHaveText("1 of 1");
  await expect.poll(() => current(page)).toMatchObject({ text: "note 9: the nightly", inSight: true });
  await expect(main(page).getByRole("textbox", { name: "Find in cos" })).toBeFocused();
  const at = await top(page);
  await page.keyboard.press("Escape");
  await expect(main(page).getByRole("search")).toHaveCount(0);
  await expect(main(page).getByTestId("chat-title-trigger")).toBeVisible();
  await expect(main(page).getByRole("textbox", { name: "Message" })).toBeFocused();
  expect(await top(page)).toBe(at);
  expect(await page.evaluate(() => [...CSS.highlights.values()].map((h) => h.size).reduce((a, b) => a + b, 0))).toBe(0);
});

test("messages that arrive leave the page at the match, also at the end of the chat", async ({ page }) => {
  await start(page, "history");
  await page.keyboard.press("Control+f");
  await page.keyboard.type("nightly");
  await expect(count(main(page))).toHaveText("1 of 240");
  expect((await current(page))!.message).toContain("Status note 239:");
  const at = await top(page);
  for (let i = 0; i < 6; i++) await say(page, `One more about the nightly run, number ${i}.`);
  await expect(count(main(page))).toHaveText("7 of 246");
  await expect(page.getByRole("button", { name: /new messages, scroll to the latest/ })).toBeVisible();
  expect(await top(page)).toBe(at);
  expect(await current(page)).toMatchObject({ inSight: true });
  // Up is older, and the match stays in sight on the way.
  await main(page).getByRole("button", { name: "Older match" }).click();
  expect((await current(page))!.message).toContain("Status note 238:");
  for (let i = 0; i < 12; i++) await page.keyboard.press("Control+g");
  await expect(count(main(page))).toHaveText("20 of 246");
  await expect.poll(() => current(page)).toMatchObject({ inSight: true });
});

test("a long message opens at a match below its fold", async ({ page }) => {
  await start(page, "long");
  const clip = lane(page).locator("[data-collapsed]").first();
  await expect(clip).toBeVisible();
  const words = await clip.evaluate((el) => [...el.querySelectorAll("p")].at(-1)!.innerText.slice(0, 40));
  await page.keyboard.press("Control+f");
  await page.keyboard.type(words);
  await expect.poll(() => current(page)).toMatchObject({ inSight: true });
  expect((await current(page))!.message).toContain("Show less");
});

test("the field takes a narrow header and leaves a wide one its buttons", async ({ page }) => {
  await start(page, "history");
  await page.keyboard.press("Control+f");
  const bar = main(page).getByRole("search");
  const box = async (l: Locator) => (await l.boundingBox())!;
  const header = main(page).locator("header").first();
  expect((await box(bar)).width).toBeGreaterThan((await box(header)).width - 24);
  const height = (await box(header)).height;
  await page.keyboard.press("Escape");
  expect((await box(header)).height).toBe(height);
  await page.evaluate(() => (window as unknown as { lab: Lab }).lab.hud.getState().setForm("full"));
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
  await main(page).getByRole("textbox", { name: "Message" }).click();
  await page.keyboard.press("Control+f");
  await expect.poll(async () => (await box(bar)).width).toBeLessThanOrEqual(470);
});
