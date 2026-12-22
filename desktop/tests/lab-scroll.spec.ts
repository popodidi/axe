/**
 * Picks from ⌘K never glide a chat lane through its history (task 3790), in
 * real Chromium on the lab's `?state=history` seed. A message list belongs
 * to one chat: a pick that switches chats (or threads) used to keep the last
 * list's offset and take the new chat's newer messages as fresh, so one of
 * the owner's own scrolled the lane smoothly all the way to the end.
 */
import { expect, test, type Page } from "@playwright/test";

type Lab = {
  api: {
    chats: { id: number; kind: string; title: string | null; root_message_id: number | null }[];
    messages: Map<number, { id: number; text: string }[]>;
    say(chat: number, sender: string, text: string): { id: number };
    openThread(chat: number, msg: number): Promise<unknown>;
  };
};

/** Every frame from now: each lane's scrollTop and how far it is from its end. */
const record = (page: Page) =>
  page.evaluate(() => {
    const frames: Record<string, [number, number][]> = {};
    (window as unknown as { frames3790: typeof frames }).frames3790 = frames;
    const t0 = performance.now();
    const tick = () => {
      for (const el of document.querySelectorAll<HTMLElement>('[role="log"]')) {
        const k = el.getAttribute("aria-label")!;
        (frames[k] ??= []).push([Math.round(el.scrollTop), Math.round(el.scrollHeight - el.clientHeight - el.scrollTop)]);
      }
      if (performance.now() - t0 < 2000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

const frames = async (page: Page, lane: string) => {
  await page.waitForTimeout(2100);
  return page.evaluate((k) => (window as unknown as { frames3790: Record<string, [number, number][]> }).frames3790[k] ?? [], lane);
};

/** The distinct offsets a lane went through, in order. */
const stops = (f: [number, number][]) => f.map(([top]) => top).filter((top, i, all) => i === 0 || top !== all[i - 1]);
/** Frames from the first one that left offset `from`: a lane that jumps to
 * its end is there in each of them; a glide passes through offsets short of
 * it. (Its offset may still rise while older history renders in above.) */
const fromMove = (f: [number, number][], from: number) => {
  const i = f.findIndex(([top]) => top !== from);
  return i < 0 ? [] : f.slice(i);
};

const main = (page: Page) => page.locator('[data-pane="primary"] [role="log"]');

test("⌘K: a thread in another chat opens that chat at its end at once, not by gliding through it", async ({ page }) => {
  await page.goto("/?state=history");
  await page.getByTestId("chrome-chat-layout").click();
  await expect(main(page)).toBeVisible();
  // ops: a long chat with a thread; the owner writes there too.
  await page.evaluate(async () => {
    const { api } = (window as unknown as { lab: Lab }).lab;
    for (let i = 0; i < 80; i++) api.say(2, i % 3 ? "bot:ops" : "owner", `Rollout step ${i}: the canary, its checks and the next region.`);
    const root = api.messages.get(2)!.find((m) => m.text.startsWith("Rollout step 70:"))!;
    await api.openThread(2, root.id);
    const t = api.chats.find((c) => c.kind === "thread" && c.root_message_id === root.id)!;
    t.title = "Rollout plan";
    // A thread with a message: an empty one is not listed (task 3826).
    api.say(t.id, "bot:ops", "Canary first, then the next region.");
  });
  // ops seen once (its messages cached), then back to cos, read halfway up.
  const rail = page.getByTestId("chat-rail");
  await rail.locator('button[title="ops"]').click();
  await expect(main(page)).toContainText("Rollout step 79:");
  await rail.locator('button[title="cos"]').click();
  await expect(main(page)).toContainText("Status note 239:");
  await main(page).evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  // Meanwhile the owner writes in ops (from another device): newer than all of cos.
  await page.evaluate(() => (window as unknown as { lab: Lab }).lab.api.say(2, "owner", "Ship it after the canary."));
  await page.waitForTimeout(200);
  const before = await main(page).evaluate((el) => el.scrollTop);

  await record(page);
  await rail.locator('button[title="ops"]').click();
  await expect(main(page)).toContainText("Ship it after the canary.");
  const f = await frames(page, "Messages");
  // One move, straight to ops' end: every frame after it is at the end (a
  // glide passes through many offsets short of it).
  const moved = fromMove(f, before);
  expect(moved.length).toBeGreaterThan(0);
  expect(moved.filter(([, gap]) => gap >= 2)).toEqual([]);
});

test("⌘K: switching threads in the open chat leaves the main chat where it was and the thread pane does not glide", async ({ page }) => {
  await page.goto("/?state=history");
  await page.getByTestId("chrome-chat-layout").click();
  await expect(main(page)).toBeVisible();
  // A second thread of cos, newer than the first, where the owner wrote.
  await page.evaluate(async () => {
    const { api } = (window as unknown as { lab: Lab }).lab;
    const root = api.messages.get(1)!.find((m) => m.text.startsWith("Status note 200:"))!;
    await api.openThread(1, root.id);
    const t = api.chats.find((c) => c.kind === "thread" && c.root_message_id === root.id)!;
    t.title = "Nightly build owners";
    for (let i = 0; i < 30; i++) api.say(t.id, i % 2 ? "bot:cos" : "owner", `Owner question ${i}: who looks at the nightly build when it fails?`);
  });
  await page.getByTestId("chat-title-trigger").click();
  await page.getByRole("option", { name: /Hello, I am cos/ }).first().click();
  const pane = page.locator('[data-pane="thread"]');
  await expect(pane).toBeVisible();
  await expect(pane).not.toHaveAttribute("data-phase");
  await main(page).evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  await page.waitForTimeout(200);
  const before = await main(page).evaluate((el) => el.scrollTop);

  await record(page);
  await page.getByTestId("chat-title-trigger").click();
  await page.getByRole("option", { name: /Nightly build owners/ }).first().click();
  await expect(pane.locator("article").last()).toContainText("Owner question 29:");
  // The main chat did not move at all.
  expect(stops(await frames(page, "Messages"))).toEqual([before]);
  // The thread pane shows the new thread at its end in one step.
  const t = await frames(page, "Thread messages");
  const shown = fromMove(t, t[0][0]);
  expect(shown.length).toBeGreaterThan(0);
  expect(shown.filter(([, gap]) => gap >= 2)).toEqual([]);

  // Picking the open thread again changes nothing.
  await record(page);
  await page.getByTestId("chat-title-trigger").click();
  await page.getByRole("option", { name: /Nightly build owners/ }).first().click();
  expect(stops(await frames(page, "Messages"))).toEqual([before]);
});

test("a scroll up just before one's own message does not stop the lane from following it to the end", async ({ page }) => {
  await page.goto("/?state=history");
  await expect(main(page).locator("article").first()).toBeVisible();
  const fromEnd = () => main(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect.poll(fromEnd).toBeLessThan(2);
  // In one task, so the scroll's event is only delivered once the message's glide is under way.
  await main(page).evaluate((el) => {
    el.scrollTop -= 40;
    (window as unknown as { lab: Lab }).lab.api.say(1, "owner", "Approved, go ahead.");
  });
  await expect(main(page)).toContainText("Approved, go ahead.");
  await expect.poll(fromEnd).toBeLessThan(2);
  await expect(page.getByRole("button", { name: "Scroll to the latest message" })).toHaveCount(0);
});
