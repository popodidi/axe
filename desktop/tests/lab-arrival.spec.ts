/**
 * New messages arrive with motion, in real Chromium on the lab's
 * seed: a new message fades and rises into place while the lane glides to
 * it once; a message taller than the lane stops with its top at the lane's
 * top (after the padding) so reading starts there; a burst is one glide; a
 * reader scrolled up is never moved (a pill counts and goes there); reduced
 * motion lands at the same place at once; opening a chat is instant.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

type SayOpts = { attachments?: { sha256: string; name: string; mime?: string; size?: number }[] };
type Lab = { api: { say(chat: number, sender: string, text: string, opts?: SayOpts): { id: number }; openThread(chat: number, msg: number): Promise<{ id: number }> } };

const say = (page: Page, chat: number, sender: string, text: string, opts?: SayOpts) =>
  page.evaluate(([c, s, t, o]) => (window as unknown as { lab: Lab }).lab.api.say(c as number, s as string, t as string, o as SayOpts | undefined).id, [chat, sender, text, opts] as const);

const lane = (page: Page) => page.locator('[data-pane="primary"] [role="log"]');
const tall = (lines: number) => Array.from({ length: lines }, (_, i) => `Line ${i + 1} of the incident report: what failed, what we saw and what we changed.`).join("\n\n");
/** A message taller than the lane even after long prose collapses (prose + file cards). */
const sayTall = (page: Page, chat: number, sender: string) =>
  say(page, chat, sender, tall(40), {
    attachments: Array.from({ length: 4 }, (_, i) => ({
      sha256: String(i + 1).repeat(64),
      name: `incident-artifact-${i + 1}.log`,
      mime: "text/plain",
      size: 4096 * (i + 1),
    })),
  });

/** Start recording the lane's scrollTop every frame (starting immediately) for `ms`. */
async function startRecord(lane: Locator, ms = 1200): Promise<() => Promise<number[]>> {
  const key = `__rec_${Math.random().toString(36).slice(2)}`;
  await lane.evaluate(
    (el, { key, ms }) => {
      const out: number[] = [Math.round(el.scrollTop)];
      const done = new Promise<number[]>((resolve) => {
        const t0 = performance.now();
        const tick = () => {
          out.push(Math.round(el.scrollTop));
          if (performance.now() - t0 < ms) requestAnimationFrame(tick);
          else resolve(out);
        };
        requestAnimationFrame(tick);
      });
      (window as unknown as Record<string, Promise<number[]>>)[key] = done;
    },
    { key, ms },
  );
  return () =>
    lane.page().evaluate(async (k) => {
      const w = window as unknown as Record<string, Promise<number[]>>;
      const res = await w[k];
      delete w[k];
      return res;
    }, key);
}

/** The distinct offsets a lane went through, in order. */
const stops = (f: number[]) => f.filter((top, i) => i === 0 || top !== f[i - 1]);

/** Where message `id` sits: its top below the lane's top edge, the lane's padding, and the gap to the end. */
const where = (lane: Locator, id: number) =>
  lane.evaluate((el, id) => {
    const m = el.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
    return {
      top: m.offsetTop - el.scrollTop,
      pad: parseFloat(getComputedStyle(el).paddingTop),
      gap: el.scrollHeight - el.clientHeight - el.scrollTop,
      tall: m.offsetHeight > el.clientHeight,
    };
  }, id);

async function open(page: Page, state = "history") {
  await page.goto(`/?state=${state}`);
  await expect(lane(page).locator("article").first()).toBeVisible();
  await expect.poll(() => lane(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
}

test("opening a chat lands at its end at once, with no message animating", async ({ page }) => {
  await page.goto("/?state=history");
  await expect(lane(page)).toBeVisible();
  const stop = await startRecord(lane(page), 800);
  await expect(lane(page)).toContainText("Status note 239:");
  // Whatever offsets the first load passes through, none is a glide: at most
  // the empty lane and its end.
  expect(stops(await stop()).length).toBeLessThanOrEqual(2);
  expect(await page.locator("article[data-entering]").count()).toBe(0);
  expect(await lane(page).evaluate((el) => el.getAnimations({ subtree: true }).filter((a) => a instanceof CSSAnimation && a.animationName.includes("send-in")).length)).toBe(0);
});

test("a short message rises into place and the lane glides to the end", async ({ page }) => {
  await open(page);
  const stop = await startRecord(lane(page));
  const id = await say(page, 1, "bot:cos", "The canary is green; rolling out to the next region.");
  const m = lane(page).locator(`[data-message-id="${id}"]`);
  await expect(m).toHaveAttribute("data-entering", "received");
  const style = await m.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { name: cs.animationName, duration: cs.animationDuration };
  });
  expect(style.name).toContain("send-in");
  expect(style.duration).toBe("0.22s");
  // A glide: several offsets on the way, ending at the end.
  expect(stops(await stop()).length).toBeGreaterThan(3);
  const w = await where(lane(page), id);
  expect(w.gap).toBeLessThan(2);
  await expect(page.getByRole("button", { name: /scroll to the latest/ })).toHaveCount(0);
});

test("a message taller than the lane stops with its top at the lane's top", async ({ page }) => {
  await open(page);
  const stop = await startRecord(lane(page));
  const id = await sayTall(page, 1, "bot:cos");
  const s = stops(await stop());
  expect(s.length).toBeGreaterThan(3);
  const w = await where(lane(page), id);
  expect(w.tall).toBe(true);
  expect(Math.abs(w.top - w.pad)).toBeLessThan(2);
  expect(w.gap).toBeGreaterThan(100);
  // The rest of it is below: the quiet return pill offers the end, no count.
  await expect(page.getByRole("button", { name: "Scroll to the latest message" })).toBeVisible();
  // Read there, the next message does not move the lane.
  const before = await lane(page).evaluate((el) => el.scrollTop);
  await say(page, 1, "bot:cos", "One more thing.");
  await expect(page.getByRole("button", { name: /^1 new message/ })).toBeVisible();
  expect(await lane(page).evaluate((el) => el.scrollTop)).toBe(before);
});

test("a burst is one glide, to the first message's top when together they overflow", async ({ page }) => {
  await open(page);
  const stop = await startRecord(lane(page), 1500);
  const ids: number[] = [];
  for (let i = 0; i < 4; i++) {
    ids.push(await say(page, 1, "bot:cos", tall(6)));
    await page.waitForTimeout(40);
  }
  const s = stops(await stop());
  // Never back up: one forward glide.
  expect(s.every((top, i) => i === 0 || top > s[i - 1])).toBe(true);
  const w = await where(lane(page), ids[0]);
  expect(Math.abs(w.top - w.pad)).toBeLessThan(2);
});

test("scrolled up to read, the lane stays put and a pill goes to the new message", async ({ page }) => {
  await open(page);
  await lane(page).evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  await page.waitForTimeout(100);
  const before = await lane(page).evaluate((el) => el.scrollTop);
  const stop = await startRecord(lane(page), 600);
  const id = await sayTall(page, 1, "bot:cos");
  const pill = page.getByRole("button", { name: /^1 new message, scroll to the latest/ });
  await expect(pill).toBeVisible();
  expect(stops(await stop())).toEqual([before]);
  // The pill glides to it by the same rule: a tall one's top at the top.
  await pill.click();
  await expect.poll(async () => Math.abs((await where(lane(page), id)).top - (await where(lane(page), id)).pad)).toBeLessThan(2);
  await expect(page.getByRole("button", { name: /new message/ })).toHaveCount(0);
});

test("one's own send always glides into view, even scrolled up", async ({ page }) => {
  await open(page);
  await lane(page).evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  await page.waitForTimeout(100);
  const id = await say(page, 1, "owner", "Ship it after the canary.");
  await expect(lane(page).locator(`[data-message-id="${id}"]`)).toHaveAttribute("data-entering", "sent");
  await expect.poll(async () => (await where(lane(page), id)).gap).toBeLessThan(2);
});

test("reduced motion: no rise, no glide, the same top-anchoring at once", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page);
  const stop = await startRecord(lane(page), 600);
  const id = await sayTall(page, 1, "bot:cos");
  const s = stops(await stop());
  // One jump straight to the message's top.
  expect(s.length).toBe(2);
  const w = await where(lane(page), id);
  expect(Math.abs(w.top - w.pad)).toBeLessThan(2);
  expect(await lane(page).locator(`[data-message-id="${id}"]`).evaluate((el) => el.getAnimations().length)).toBe(0);
  const short = await say(page, 1, "owner", "Thanks.");
  await expect.poll(async () => (await where(lane(page), short)).gap).toBeLessThan(2);
});

test("threads follow the same rules", async ({ page }) => {
  await open(page);
  // Open a draft thread on the last visible message and send the first reply so
  // the thread is created (lazy thread creation).
  const lastArticle = lane(page).locator("article").last();
  await lastArticle.hover();
  await lastArticle.getByRole("button", { name: "Reply in thread" }).click();
  const pane = page.locator('[data-pane="thread"] [role="log"]');
  await expect(pane).toBeVisible();
  const box = page.locator('[data-pane="thread"] textarea[data-composer="thread"]');
  await box.fill("Starting thread");
  await box.press("Enter");
  await expect(pane).toContainText("Starting thread");
  const thread = await page.evaluate(() => {
    const { api } = (window as unknown as { lab: Lab & { api: { chats: { id: number; kind: string }[] } } }).lab;
    const threads = api.chats.filter((c) => c.kind === "thread");
    return threads[threads.length - 1]!.id;
  });
  await page.waitForTimeout(400);
  const stop = await startRecord(pane);
  const id = await sayTall(page, thread, "bot:cos");
  expect(stops(await stop()).length).toBeGreaterThan(3);
  const w = await where(pane, id);
  expect(Math.abs(w.top - w.pad)).toBeLessThan(2);
});
