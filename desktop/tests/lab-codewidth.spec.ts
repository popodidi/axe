/**
 * The width of a message with a code block, in real Chromium:
 * - Only long code: the bubble grows to its maximum, and the code scrolls
 *   inside its block, never the chat.
 * - One short word: the bubble stays small.
 * - The code starts below Copy, which covers none of it.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

type Lab = { api: { say(chat: number, sender: string, text: string): { id: number } } };

const LONG = ["```json", `{ "entries": [${Array.from({ length: 30 }, (_, i) => `"synthetic-value-${i}"`).join(", ")}] }`, "```"].join("\n");
const SHORT = "```\nok\n```";
/** `--bubble-max` and `--bubble-gap` (desktop-tokens.css). */
const BUBBLE_MAX = 680;
const BUBBLE_GAP = 48;

async function say(page: Page, sender: string, text: string): Promise<Locator> {
  const id = await page.evaluate(
    ([s, t]) => (window as unknown as { lab: Lab }).lab.api.say(1, s, t).id,
    [sender, text] as const,
  );
  const msg = page.locator(`[data-pane="primary"] [data-message-id="${id}"]`);
  await expect(msg.locator("pre")).toBeVisible();
  return msg;
}

const measure = (msg: Locator) =>
  msg.evaluate((el) => {
    const pre = el.querySelector("pre")!;
    const range = document.createRange();
    range.selectNodeContents(pre.querySelector("code")!);
    const code = range.getBoundingClientRect();
    const copy = el.querySelector('[data-control="code-copy"]')!.getBoundingClientRect();
    const lane = el.closest<HTMLElement>('[role="log"]')!;
    return {
      width: el.getBoundingClientRect().width,
      column: el.parentElement!.clientWidth,
      codeScrolls: pre.scrollWidth > pre.clientWidth,
      laneScrolls: lane.scrollWidth > lane.clientWidth,
      copyAbove: copy.bottom <= code.top,
    };
  });

async function open(page: Page, width: number) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width, height: 800 });
  await page.goto("/");
  await page.getByTestId("chrome-chat-layout").click();
  await expect(page.getByTestId("hud")).toHaveAttribute("data-form", "full");
}

for (const [name, width] of [["wide", 1280], ["narrow", 560]] as const) {
  for (const sender of ["owner", "bot:cos"]) {
    test(`${name} chat, ${sender}: long code fills the bubble, one word stays small`, async ({ page }) => {
      await open(page, width);
      const long = await measure(await say(page, sender, LONG));
      expect(long.width).toBe(Math.min(BUBBLE_MAX, long.column - BUBBLE_GAP));
      expect(long.codeScrolls).toBe(true);
      expect(long.laneScrolls).toBe(false);
      expect(long.copyAbove).toBe(true);

      const short = await measure(await say(page, sender, SHORT));
      expect(short.width).toBeLessThan(BUBBLE_MAX / 3);
      expect(short.codeScrolls).toBe(false);
      expect(short.copyAbove).toBe(true);
    });
  }
}
