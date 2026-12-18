/**
 * Long sent message collapsing in real Chromium (task 3905):
 * - Short messages stay unchanged.
 * - Long prose + fenced code blocks + links (bot and own, main chat and threads)
 *   render behind a viewport-responsive height cap with fade and Show more / Show less.
 * - Clipped interactive descendants (links, code Copy buttons) are inert/unfocusable
 *   while collapsed and restored on expand; visible links above the fold stay focusable.
 * - Copy message copies full original text even while collapsed.
 * - Decision buttons, ref cards and file attachments remain visible and reachable.
 * - Expansion and collapse keep reading position stable (no jump to bottom) and
 *   preserve scrolled-up history and new-arrival behavior.
 * - Incidental updates preserve expansion; chat switches reset it.
 * - Narrow viewports, light theme and dark theme stay bounded and legible.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";

type SayOpts = {
  refs?: string[];
  buttons?: [string, string][];
  attachments?: { sha256: string; name: string; mime?: string; size?: number }[];
};

type Lab = {
  api: {
    chats: { id: number; kind: string; title: string | null }[];
    messages: Map<number, { id: number; text: string; flags?: Record<string, unknown> }[]>;
    clipboard: string[];
    say(chat: number, sender: string, text: string, opts?: SayOpts): { id: number };
    emit(event: Record<string, unknown>): void;
  };
};

const mod = process.platform === "darwin" ? "Meta" : "Control";
const mainLane = (page: Page) => page.locator('[data-pane="primary"] [role="log"]');
const threadLane = (page: Page) => page.locator('[data-pane="thread"] [role="log"]');

const say = (page: Page, chat: number, sender: string, text: string, opts?: SayOpts) =>
  page.evaluate(
    ([c, s, t, o]) => (window as unknown as { lab: Lab }).lab.api.say(c as number, s as string, t as string, o as SayOpts | undefined).id,
    [chat, sender, text, opts] as const,
  );

function longHandoff(tag: string) {
  const intro = `Synthetic handoff **${tag}** — top link [Release checklist](https://example.com/${tag}/top).`;
  const middle = Array.from(
    { length: 14 },
    (_, i) => `Paragraph ${i + 1} (${tag}): verifying rollout readiness, error budgets, canary latency and rollback verification steps.`,
  ).join("\n\n");
  const code = [
    "```ts",
    `export function verifyRollout_${tag}(step: number) {`,
    "  const budget = step * 2;",
    '  return { ok: budget > 0, mode: "canary" };',
    "}",
    "```",
  ].join("\n");
  const tail = `Tail section (${tag}) with bottom link [Rollback guide](https://example.com/${tag}/bottom) and final verification line.`;
  return [intro, middle, code, tail].join("\n\n");
}

async function openHistory(page: Page) {
  await page.goto("/?state=history");
  await expect(mainLane(page).locator("article").first()).toBeVisible();
  await expect.poll(() => mainLane(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
}

test("short messages stay unchanged; long bot and own messages collapse, guard clipped focus, copy full text, and expand/re-collapse", async ({ page }) => {
  await openHistory(page);
  const shortId = await say(page, 1, "bot:cos", "Canary checks are green.");
  const botText = longHandoff("bot");
  const botId = await say(page, 1, "bot:cos", botText, {
    refs: ["task:42"],
    buttons: [
      ["Approve rollout", "approve"],
      ["Hold", "hold"],
    ],
    attachments: [{ sha256: "b".repeat(64), name: "synthetic-report.md", mime: "text/markdown", size: 3200 }],
  });
  const ownText = longHandoff("own");
  const ownId = await say(page, 1, "owner", ownText);

  const shortMsg = mainLane(page).locator(`[data-message-id="${shortId}"]`);
  await expect(shortMsg.getByTestId("message-expand-toggle")).toHaveCount(0);
  await expect(shortMsg.getByTestId("message-text-fade")).toHaveCount(0);

  for (const [id, fullText, tag] of [
    [botId, botText, "bot"],
    [ownId, ownText, "own"],
  ] as const) {
    const msg = mainLane(page).locator(`[data-message-id="${id}"]`);
    const clip = msg.getByTestId("message-text-clip");
    const content = msg.getByTestId("message-text-content");
    const toggle = msg.getByTestId("message-expand-toggle");

    await expect(clip).toHaveAttribute("data-collapsed", "true");
    await expect(msg.getByTestId("message-text-fade")).toBeVisible();
    await expect(toggle).toHaveText("Show more");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    // Collapsed height is bounded to the viewport-responsive cap (36vh = 324px at 900px height).
    const collapsedBox = await content.boundingBox();
    expect(collapsedBox).not.toBeNull();
    expect(collapsedBox!.height).toBeLessThanOrEqual(326);
    expect(collapsedBox!.height).toBeGreaterThanOrEqual(200);

    // Clipped interactive elements below the fold are inert + tabindex=-1; visible top link stays focusable.
    const focusState = await content.evaluate((el, t) => {
      const topLink = el.querySelector<HTMLAnchorElement>(`a[href="https://example.com/${t}/top"]`)!;
      const bottomLink = el.querySelector<HTMLAnchorElement>(`a[href="https://example.com/${t}/bottom"]`)!;
      const codeCopy = el.querySelector<HTMLButtonElement>("button")!;
      return {
        topInert: topLink.hasAttribute("inert"),
        topTabIndex: topLink.tabIndex,
        bottomInert: bottomLink.hasAttribute("inert"),
        bottomTabIndex: bottomLink.tabIndex,
        codeCopyInert: codeCopy.hasAttribute("inert"),
        codeCopyTabIndex: codeCopy.tabIndex,
      };
    }, tag);
    expect(focusState.topInert).toBe(false);
    expect(focusState.topTabIndex).toBe(0);
    expect(focusState.bottomInert).toBe(true);
    expect(focusState.bottomTabIndex).toBe(-1);
    expect(focusState.codeCopyInert).toBe(true);
    expect(focusState.codeCopyTabIndex).toBe(-1);

    // Copy message operates on the full original text while collapsed.
    await msg.hover();
    await msg.getByRole("toolbar", { name: "Message actions" }).getByRole("button", { name: "Copy" }).click();
    const copied = await page.evaluate(() => (window as unknown as { lab: Lab }).lab.api.clipboard[0]);
    expect(copied).toBe(fullText);

    // Keyboard activation (Enter) expands and restores all clipped focus targets.
    await toggle.focus();
    await page.keyboard.press("Enter");
    await expect(toggle).toHaveText("Show less");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(clip).not.toHaveAttribute("data-collapsed");
    await expect(msg.getByTestId("message-text-fade")).toHaveCount(0);

    const expandedBox = await content.boundingBox();
    expect(expandedBox!.height).toBeGreaterThan(collapsedBox!.height + 200);

    const expandedFocus = await content.evaluate((el, t) => {
      const bottomLink = el.querySelector<HTMLAnchorElement>(`a[href="https://example.com/${t}/bottom"]`)!;
      const codeCopy = el.querySelector<HTMLButtonElement>("button")!;
      return {
        bottomInert: bottomLink.hasAttribute("inert"),
        bottomTabIndex: bottomLink.tabIndex,
        codeCopyInert: codeCopy.hasAttribute("inert"),
        codeCopyTabIndex: codeCopy.tabIndex,
      };
    }, tag);
    expect(expandedFocus).toEqual({
      bottomInert: false,
      bottomTabIndex: 0,
      codeCopyInert: false,
      codeCopyTabIndex: 0,
    });

    // Keyboard activation (Space) re-collapses and restores inert guard.
    await toggle.focus();
    await page.keyboard.press("Space");
    await expect(toggle).toHaveText("Show more");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(clip).toHaveAttribute("data-collapsed", "true");
    const recollapsedInert = await content.evaluate((el, t) => el.querySelector(`a[href="https://example.com/${t}/bottom"]`)!.hasAttribute("inert"), tag);
    expect(recollapsedInert).toBe(true);
  }

  // Decision buttons, ref cards and file attachments on the collapsed bot message remain visible and clickable.
  const botMsg = mainLane(page).locator(`[data-message-id="${botId}"]`);
  await expect(botMsg.getByRole("link", { name: "Download" })).toBeVisible();
  await expect(botMsg.getByRole("button", { name: "Approve rollout" })).toBeVisible();
  await botMsg.getByRole("button", { name: "Approve rollout" }).click();
  await expect(botMsg.getByRole("button", { name: "Approve rollout" })).toHaveAttribute("aria-pressed", "true");
});

test("expanding keeps reading position stable (never jumps to bottom), preserves arrival rules, and collapsing restores top when scrolled down", async ({ page }) => {
  await openHistory(page);
  const id = await say(page, 1, "bot:cos", longHandoff("scroll"));
  const msg = mainLane(page).locator(`[data-message-id="${id}"]`);
  const toggle = msg.getByTestId("message-expand-toggle");
  await expect(toggle).toBeVisible();

  // Wait for arrival glide to settle at the end.
  await expect.poll(() => mainLane(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  const beforeExpand = await mainLane(page).evaluate((el) => el.scrollTop);

  // Expanding while at the bottom must NOT jump to the bottom; scrollTop stays put and ↓ pill appears.
  await toggle.click();
  await expect(toggle).toHaveText("Show less");
  await page.waitForTimeout(150);
  const afterExpand = await mainLane(page).evaluate((el) => el.scrollTop);
  expect(Math.abs(afterExpand - beforeExpand)).toBeLessThan(2);
  await expect(page.getByRole("button", { name: "Scroll to the latest message" })).toBeVisible();

  // A new bot message arriving while reading the expanded message must NOT move the lane.
  await say(page, 1, "bot:cos", "New message while reading expanded handoff.");
  await expect(page.getByRole("button", { name: /^1 new message/ })).toBeVisible();
  expect(await mainLane(page).evaluate((el) => el.scrollTop)).toBe(afterExpand);

  // Scroll down past the expanded message's top to reach Show less, then collapse:
  // the lane brings the collapsed message's top cleanly back into view.
  await toggle.scrollIntoViewIfNeeded();
  const scrolledDown = await mainLane(page).evaluate((el) => el.scrollTop);
  expect(scrolledDown).toBeGreaterThan(afterExpand + 100);
  await toggle.click();
  await expect(toggle).toHaveText("Show more");
  const topOffset = await mainLane(page).evaluate((el, mid) => {
    const m = el.querySelector<HTMLElement>(`[data-message-id="${mid}"]`)!;
    return { top: m.offsetTop - el.scrollTop, pad: parseFloat(getComputedStyle(el).paddingTop) };
  }, id);
  expect(topOffset.top).toBeGreaterThanOrEqual(0);
  expect(topOffset.top).toBeLessThanOrEqual(topOffset.pad + 200);
});

test("threads collapse both root and replies independently; incidental updates keep expansion and chat switch resets it", async ({ page }) => {
  await openHistory(page);
  const rootId = await say(page, 1, "bot:cos", longHandoff("threadroot"));
  const rootInMain = mainLane(page).locator(`[data-message-id="${rootId}"]`);
  await expect(rootInMain.getByTestId("message-expand-toggle")).toBeVisible();

  // Open draft thread and post a long reply.
  await rootInMain.hover();
  await rootInMain.getByRole("button", { name: "Reply in thread" }).click();
  await expect(threadLane(page)).toBeVisible();

  const rootInThread = threadLane(page).locator(`[data-message-id="${rootId}"]`);
  await expect(rootInThread.getByTestId("message-expand-toggle")).toHaveText("Show more");

  // Send a first reply to materialize the thread, then add a long bot reply.
  const box = page.locator('[data-pane="thread"] textarea[data-composer="thread"]');
  await box.fill("Opening thread discussion");
  await box.press("Enter");
  await expect(threadLane(page)).toContainText("Opening thread discussion");

  const threadId = await page.evaluate(() => {
    const chats = (window as unknown as { lab: Lab }).lab.api.chats;
    const threads = chats.filter((c) => c.kind === "thread");
    return threads[threads.length - 1]!.id;
  });
  const replyId = await say(page, threadId, "bot:cos", longHandoff("threadreply"));
  const replyInThread = threadLane(page).locator(`[data-message-id="${replyId}"]`);
  await expect(replyInThread.getByTestId("message-expand-toggle")).toHaveText("Show more");

  // Expand the thread reply; main chat stays collapsed.
  await replyInThread.getByTestId("message-expand-toggle").click();
  await expect(replyInThread.getByTestId("message-expand-toggle")).toHaveText("Show less");
  await expect(rootInMain.getByTestId("message-expand-toggle")).toHaveText("Show more");

  // Incidental update on the expanded thread reply preserves expansion.
  await page.evaluate(
    ([tid, rid]) => {
      const api = (window as unknown as { lab: Lab }).lab.api;
      const m = api.messages.get(tid as number)!.find((x) => x.id === rid)!;
      m.text = `${m.text}\n\nLive update appended.`;
      m.flags = { ...(m.flags ?? {}), reactions: { owner: "👀" } };
      api.emit({ type: "message_updated", chat_id: tid, message: structuredClone(m) });
    },
    [threadId, replyId] as const,
  );
  await expect(replyInThread).toContainText("Live update appended.");
  await expect(replyInThread.getByTestId("message-expand-toggle")).toHaveText("Show less");

  // Expand main chat root, switch to ops via ⌘K, switch back to cos -> expansion resets.
  await page.getByRole("button", { name: /Back to cos|Close thread/ }).click();
  await rootInMain.getByTestId("message-expand-toggle").click();
  await expect(rootInMain.getByTestId("message-expand-toggle")).toHaveText("Show less");

  await page.keyboard.press(`${mod}+K`);
  await page.getByRole("option").filter({ hasText: /^ops/ }).first().click();
  await expect(page.getByRole("button", { name: /Switch chat \(current: ops\)/ })).toBeVisible();

  await page.keyboard.press(`${mod}+K`);
  await page.getByRole("option").filter({ hasText: /^cos/ }).first().click();
  await expect(mainLane(page).locator(`[data-message-id="${rootId}"]`).getByTestId("message-expand-toggle")).toHaveText("Show more");
});

test("responsive cap works across narrow viewport, dark theme and light theme with no horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 640 });
  await page.goto("/?state=long");
  const lane = mainLane(page);
  await expect(lane.locator("article").first()).toBeVisible();

  const checkTheme = async (theme: "dark" | "light") => {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    const collapsed: Locator = lane.locator('[data-testid="message-text-clip"][data-collapsed="true"] [data-testid="message-text-content"]').first();
    await expect(collapsed).toBeVisible();
    const box = await collapsed.boundingBox();
    expect(box).not.toBeNull();
    // At 640px height: 36vh = 230.4px (clamped between 200 and 360).
    expect(box!.height).toBeLessThanOrEqual(234);
    expect(box!.height).toBeGreaterThanOrEqual(200);
    // No horizontal overflow in the message lane.
    const overflow = await lane.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  };

  await checkTheme("dark");
  await checkTheme("light");
});
