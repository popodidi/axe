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
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";

type Attachment = { sha256: string; name: string; mime?: string; size?: number };
type SayOpts = {
  refs?: string[];
  buttons?: [string, string][];
  attachments?: Attachment[];
};

type Lab = {
  api: {
    chats: { id: number; kind: string; title: string | null }[];
    messages: Map<number, { id: number; text: string; flags?: Record<string, unknown> }[]>;
    clipboard: string[];
    blobUrl(sha: string): string;
    say(chat: number, sender: string, text: string, opts?: SayOpts): { id: number };
    emit(event: Record<string, unknown>): void;
  };
};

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
    // The fade stays mounted and fades out with the height animation.
    await expect(msg.getByTestId("message-text-fade")).not.toHaveAttribute("data-shown");
    await expect(msg.getByTestId("message-text-fade")).toHaveCSS("opacity", "0");

    await expect.poll(async () => (await content.boundingBox())!.height).toBeGreaterThan(collapsedBox!.height + 200);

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

  // Decision buttons and ref cards on the collapsed bot message remain outside the clip and clickable;
  // attachments are part of the collapsible content and become reachable once expanded.
  const botMsg = mainLane(page).locator(`[data-message-id="${botId}"]`);
  const downloadInertCollapsed = await botMsg.getByRole("link", { name: "Download" }).evaluate((el) => el.hasAttribute("inert"));
  expect(downloadInertCollapsed).toBe(true);
  await expect(botMsg.getByRole("button", { name: "Approve rollout" })).toBeVisible();
  await botMsg.getByRole("button", { name: "Approve rollout" }).click();
  await expect(botMsg.getByRole("button", { name: "Approve rollout" })).toHaveAttribute("aria-pressed", "true");
  await botMsg.getByTestId("message-expand-toggle").click();
  const downloadInertExpanded = await botMsg.getByRole("link", { name: "Download" }).evaluate((el) => el.hasAttribute("inert"));
  expect(downloadInertExpanded).toBe(false);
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
  await page.waitForTimeout(400);
  const topOffset = await mainLane(page).evaluate((el, mid) => {
    const m = el.querySelector<HTMLElement>(`[data-message-id="${mid}"]`)!;
    return { top: m.offsetTop - el.scrollTop, pad: parseFloat(getComputedStyle(el).paddingTop) };
  }, id);
  expect(topOffset.top).toBeGreaterThanOrEqual(0);
  expect(topOffset.top).toBeLessThanOrEqual(topOffset.pad + 240);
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
  const box = page.locator('[data-pane="thread"] [data-composer="thread"]');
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

  // Expand main chat root, switch to ops via local chat switcher, switch back to cos -> expansion resets.
  await page.getByRole("button", { name: /Back to cos|Close thread/ }).click();
  await rootInMain.getByTestId("message-expand-toggle").click();
  await expect(rootInMain.getByTestId("message-expand-toggle")).toHaveText("Show less");

  await page.getByTestId("chrome-chat-layout").click();
  const rail = page.getByTestId("chat-rail");
  await rail.locator('button[title="ops"]').click();
  await expect(page.getByRole("button", { name: /Switch chat \(current: ops\)/ })).toBeVisible();

  await rail.locator('button[data-chat-id][title="cos"]').click();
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

const SYNTHETIC_GALLERY = [
  { sha256: "1".repeat(64), name: "portrait-1.png", mime: "image/png", size: 8192, w: 480, h: 860, bg: "#26334d" },
  { sha256: "2".repeat(64), name: "landscape-2.png", mime: "image/png", size: 8192, w: 960, h: 540, bg: "#2e3d35" },
  { sha256: "3".repeat(64), name: "portrait-3.png", mime: "image/png", size: 8192, w: 500, h: 900, bg: "#3d2b40" },
  { sha256: "4".repeat(64), name: "landscape-4.png", mime: "image/png", size: 8192, w: 920, h: 520, bg: "#423426" },
  { sha256: "5".repeat(64), name: "portrait-5.png", mime: "image/png", size: 8192, w: 460, h: 820, bg: "#243b42" },
  { sha256: "6".repeat(64), name: "landscape-6.png", mime: "image/png", size: 8192, w: 900, h: 560, bg: "#3b2c2c" },
] as const;

const svgFor = (w: number, h: number, bg: string, name: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="${bg}"/><text x="${w / 2}" y="${h / 2}" fill="#ffffff" font-size="28" text-anchor="middle">${name}</text></svg>`;

async function delayedGallery(page: Page) {
  const held: { route: Route; spec: (typeof SYNTHETIC_GALLERY)[number] }[] = [];
  await page.route("**/lab-gallery/**", (route) => {
    const url = route.request().url();
    const spec = SYNTHETIC_GALLERY.find((g) => url.includes(g.sha256)) ?? SYNTHETIC_GALLERY[0];
    held.push({ route, spec });
  });
  await page.evaluate(() => ((window as unknown as { lab: Lab }).lab.api.blobUrl = (sha: string) => `/lab-gallery/${sha}.svg`));
  return {
    heldCount: () => held.length,
    releaseAll: async () => {
      for (const { route, spec } of held.splice(0)) {
        await route.fulfill({ contentType: "image/svg+xml", body: svgFor(spec.w, spec.h, spec.bg, spec.name) });
      }
    },
  };
}

test("image-heavy mixed and image-only messages collapse after late load, guard clipped focus, open lightbox after expand, and stay bounded on narrow resize", async ({
  page,
}) => {
  await openHistory(page);
  const gallery = await delayedGallery(page);
  const atts: Attachment[] = SYNTHETIC_GALLERY.map(({ sha256, name, mime, size }) => ({ sha256, name, mime, size }));

  // Short single-image message stays unchanged.
  const singleId = await say(page, 1, "owner", "Single landscape preview.", { attachments: [atts[1]!] });
  // Mixed prose + 6 portrait/landscape images (own message).
  const mixedId = await say(
    page,
    1,
    "owner",
    "Synthetic review request with six mixed portrait and landscape screenshots.\n\nPlease check spacing and hierarchy across all panels.",
    { attachments: atts },
  );
  // Image-only 6-image bot message with decision buttons.
  const imageOnlyId = await say(page, 1, "bot:cos", "", {
    attachments: atts,
    buttons: [
      ["Approve", "approve"],
      ["Changes", "changes"],
    ],
  });

  await expect.poll(gallery.heldCount).toBe(6);
  // Before late images finish loading, the short prose alone is not collapsed.
  const mixedMsg = mainLane(page).locator(`[data-message-id="${mixedId}"]`);
  const imageOnlyMsg = mainLane(page).locator(`[data-message-id="${imageOnlyId}"]`);
  const singleMsg = mainLane(page).locator(`[data-message-id="${singleId}"]`);
  await expect(mixedMsg.getByTestId("message-expand-toggle")).toHaveCount(0);

  // Release all late-loading images.
  await gallery.releaseAll();

  // Single-image short message stays uncollapsed.
  await expect(singleMsg.locator("img")).toHaveJSProperty("complete", true);
  await expect(singleMsg.getByTestId("message-expand-toggle")).toHaveCount(0);

  // Both mixed and image-only 6-image messages collapse to the viewport-responsive cap (36vh = 324px at 900px height).
  for (const msg of [mixedMsg, imageOnlyMsg]) {
    const clip = msg.getByTestId("message-text-clip");
    const content = msg.getByTestId("message-text-content");
    const toggle = msg.getByTestId("message-expand-toggle");
    await expect(clip).toHaveAttribute("data-collapsed", "true");
    await expect(msg.getByTestId("message-text-fade")).toBeVisible();
    await expect(toggle).toHaveText("Show more");
    const box = await content.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeLessThanOrEqual(326);
    expect(box!.height).toBeGreaterThanOrEqual(200);

    // Clipped thumbnail below the fold is inert + tabindex=-1.
    const lastThumb = msg.getByRole("button", { name: "Open image landscape-6.png" });
    const clippedState = await lastThumb.evaluate((el) => ({ inert: el.hasAttribute("inert"), tabIndex: el.tabIndex }));
    expect(clippedState).toEqual({ inert: true, tabIndex: -1 });
  }

  // Bot decision buttons on the collapsed image-only message stay visible and clickable outside the clip.
  await expect(imageOnlyMsg.getByRole("button", { name: "Approve" })).toBeVisible();
  await imageOnlyMsg.getByRole("button", { name: "Approve" }).click();
  await expect(imageOnlyMsg.getByRole("button", { name: "Approve" })).toHaveAttribute("aria-pressed", "true");

  // Expanding image-only message keeps scrollTop stable, restores clipped thumbnails, preserves full aspect ratios, and opens lightbox.
  await expect.poll(() => mainLane(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  const beforeExpandTop = await mainLane(page).evaluate((el) => el.scrollTop);
  await imageOnlyMsg.getByTestId("message-expand-toggle").click();
  await expect(imageOnlyMsg.getByTestId("message-expand-toggle")).toHaveText("Show less");
  await page.waitForTimeout(150);
  const afterExpandTop = await mainLane(page).evaluate((el) => el.scrollTop);
  expect(Math.abs(afterExpandTop - beforeExpandTop)).toBeLessThan(2);

  const lastThumbExpanded = imageOnlyMsg.getByRole("button", { name: "Open image landscape-6.png" });
  const expandedState = await lastThumbExpanded.evaluate((el) => ({ inert: el.hasAttribute("inert"), tabIndex: el.tabIndex }));
  expect(expandedState).toEqual({ inert: false, tabIndex: 0 });
  const naturalDims = await imageOnlyMsg.locator('img[alt="portrait-1.png"]').evaluate((img: HTMLImageElement) => ({
    w: img.naturalWidth,
    h: img.naturalHeight,
  }));
  expect(naturalDims).toEqual({ w: 480, h: 860 });

  // Open shared Preview Modal from previously clipped thumbnail.
  await lastThumbExpanded.click();
  await expect(page.getByTestId("preview-modal")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("preview-modal")).toHaveCount(0);

  // Expanding persists across incidental reaction updates and narrow viewport resize.
  await page.evaluate((mid) => {
    const api = (window as unknown as { lab: Lab }).lab.api;
    const m = api.messages.get(1)!.find((x) => x.id === mid)!;
    m.flags = { ...(m.flags ?? {}), reactions: { owner: "👀" } };
    api.emit({ type: "message_updated", chat_id: 1, message: structuredClone(m) });
  }, imageOnlyId);
  await expect(imageOnlyMsg.getByTestId("message-expand-toggle")).toHaveText("Show less");

  // Narrow viewport resize updates the collapsed cap on the still-collapsed mixed message without collapsing the expanded one.
  await page.setViewportSize({ width: 420, height: 640 });
  await expect.poll(async () => (await mixedMsg.getByTestId("message-text-content").boundingBox())?.height ?? 999).toBeLessThanOrEqual(234);
  await expect(imageOnlyMsg.getByTestId("message-expand-toggle")).toHaveText("Show less");
  const overflow = await mainLane(page).evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);

  // Re-collapse the expanded message cleanly.
  await imageOnlyMsg.getByTestId("message-expand-toggle").click();
  await expect(imageOnlyMsg.getByTestId("message-expand-toggle")).toHaveText("Show more");
  await expect(imageOnlyMsg.getByTestId("message-text-clip")).toHaveAttribute("data-collapsed", "true");
});

test("image-heavy messages collapse independently in threads", async ({ page }) => {
  await openHistory(page);
  const gallery = await delayedGallery(page);
  const atts: Attachment[] = SYNTHETIC_GALLERY.map(({ sha256, name, mime, size }) => ({ sha256, name, mime, size }));

  const rootId = await say(page, 1, "owner", "Thread root with six mockups.", { attachments: atts });
  await expect.poll(gallery.heldCount).toBeGreaterThanOrEqual(6);
  await gallery.releaseAll();

  const rootInMain = mainLane(page).locator(`[data-message-id="${rootId}"]`);
  await expect(rootInMain.getByTestId("message-expand-toggle")).toHaveText("Show more");

  await rootInMain.hover();
  await rootInMain.getByRole("button", { name: "Reply in thread" }).click();
  await expect(threadLane(page)).toBeVisible();
  await gallery.releaseAll();

  const rootInThread = threadLane(page).locator(`[data-message-id="${rootId}"]`);
  await expect(rootInThread.getByTestId("message-expand-toggle")).toHaveText("Show more");

  // Expand in thread; main chat stays collapsed.
  await rootInThread.getByTestId("message-expand-toggle").click();
  await expect(rootInThread.getByTestId("message-expand-toggle")).toHaveText("Show less");
  await expect(rootInMain.getByTestId("message-expand-toggle")).toHaveText("Show more");
});

/** Samples `fn` on every frame for `ms` (rAF-paced, in the page). */
const sampleFrames = <T,>(page: Page, ms: number, fn: string) =>
  page.evaluate(
    ([dur, body]) =>
      new Promise<T[]>((resolve) => {
        const read = new Function(body as string) as () => T;
        const out: T[] = [];
        const start = performance.now();
        const tick = () => {
          out.push(read());
          if (performance.now() - start < (dur as number)) requestAnimationFrame(tick);
          else resolve(out);
        };
        requestAnimationFrame(tick);
      }),
    [ms, fn] as const,
  );

test("Show more / Show less animate height, fade and chevron together; the toggle keeps its width and stays put on a fold", async ({ page }) => {
  await openHistory(page);
  const id = await say(page, 1, "bot:cos", longHandoff("motion"));
  const msg = mainLane(page).locator(`[data-message-id="${id}"]`);
  const toggle = msg.getByTestId("message-expand-toggle");
  const content = msg.getByTestId("message-text-content");
  await expect(toggle).toBeVisible();
  await expect.poll(() => mainLane(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  const cap = (await content.boundingBox())!.height;
  const width = (await toggle.boundingBox())!.width;

  // Expand, frozen mid-way: the box is between the cap and its full height, the
  // fade is part-way out, the chevron part-way round; nothing inside reflows.
  const lineTop = () => content.evaluate((el) => el.querySelector("p")!.getBoundingClientRect().width);
  const proseWidth = await lineTop();
  await toggle.click();
  const mid = await content.evaluate((el) => {
    const anims = el.getAnimations();
    for (const a of document.getAnimations()) {
      a.pause();
      a.currentTime = 100;
    }
    const chevron = el.closest("article")!.querySelector('[data-testid="message-expand-toggle"] span')!;
    return {
      count: anims.length,
      height: el.getBoundingClientRect().height,
      full: el.scrollHeight,
      fade: Number(getComputedStyle(el.parentElement!.querySelector('[data-testid="message-text-fade"]')!).opacity),
      chevron: getComputedStyle(chevron).transform,
    };
  });
  expect(mid.count).toBe(1);
  expect(mid.height).toBeGreaterThan(cap + 20);
  expect(mid.height).toBeLessThan(mid.full - 20);
  expect(mid.fade).toBeGreaterThan(0.02);
  expect(mid.fade).toBeLessThan(0.98);
  expect(mid.chevron).not.toBe("none");
  expect(await lineTop()).toBe(proseWidth);
  await page.evaluate(() => document.getAnimations().forEach((a) => a.finish()));
  await expect(toggle).toHaveText("Show less");
  // The label swap keeps the button's width (sized to the wider label).
  expect((await toggle.boundingBox())!.width).toBe(width);

  // Scroll so the message's top is above the lane, then fold: the toggle stays
  // in view on every frame and ends where it was pressed (± a pixel) or lower.
  await toggle.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const laneBox = (await mainLane(page).boundingBox())!;
  const before = (await toggle.boundingBox())!.y;
  expect(await mainLane(page).evaluate((el, mid) => el.querySelector<HTMLElement>(`[data-message-id="${mid}"]`)!.offsetTop < el.scrollTop, id)).toBe(true);
  await toggle.click();
  const ys = await sampleFrames<number>(
    page,
    400,
    `return document.querySelector('[data-pane="primary"] [data-message-id="${id}"] [data-testid="message-expand-toggle"]').getBoundingClientRect().y`,
  );
  for (const y of ys) {
    expect(y).toBeGreaterThanOrEqual(laneBox.y);
    expect(y).toBeLessThanOrEqual(laneBox.y + laneBox.height - 20);
  }
  expect(Math.max(...ys) - Math.min(...ys)).toBeLessThan(2);
  expect(Math.abs(ys[ys.length - 1]! - before)).toBeLessThan(2);
  await expect(msg.getByTestId("message-text-clip")).toHaveAttribute("data-collapsed", "true");
  expect((await content.boundingBox())!.height).toBeCloseTo(cap, 0);
  // Clipped content is inert at the end of the fold.
  expect(await content.evaluate((el) => el.querySelector('a[href="https://example.com/motion/bottom"]')!.hasAttribute("inert"))).toBe(true);
  expect((await toggle.boundingBox())!.width).toBe(width);
});

test("reduced motion expands and collapses at once with no animation", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openHistory(page);
  const id = await say(page, 1, "bot:cos", longHandoff("reduced"));
  const msg = mainLane(page).locator(`[data-message-id="${id}"]`);
  const toggle = msg.getByTestId("message-expand-toggle");
  const content = msg.getByTestId("message-text-content");
  await expect(toggle).toBeVisible();
  const cap = (await content.boundingBox())!.height;
  await toggle.click();
  const after = await content.evaluate((el) => ({ anims: el.getAnimations().length, height: el.getBoundingClientRect().height, full: el.scrollHeight }));
  expect(after.anims).toBe(0);
  expect(after.height).toBeCloseTo(after.full, 0);
  await expect(msg.getByTestId("message-text-fade")).toHaveCSS("opacity", "0");
  await toggle.click();
  expect(await content.evaluate((el) => el.getAnimations().length)).toBe(0);
  expect((await content.boundingBox())!.height).toBeCloseTo(cap, 0);
  expect(await content.evaluate((el) => el.querySelector('a[href="https://example.com/reduced/bottom"]')!.hasAttribute("inert"))).toBe(true);
});

test("pressing again mid-animation reverses from where the box is, and the lane lets go after", async ({ page }) => {
  await openHistory(page);
  const id = await say(page, 1, "bot:cos", longHandoff("interrupt"));
  const msg = mainLane(page).locator(`[data-message-id="${id}"]`);
  const toggle = msg.getByTestId("message-expand-toggle");
  const content = msg.getByTestId("message-text-content");
  await expect(toggle).toBeVisible();
  const cap = (await content.boundingBox())!.height;
  await toggle.click();
  // Freeze the expand part-way, then press Show less: the fold starts from the mid height.
  const midHeight = await content.evaluate((el) => {
    for (const a of el.getAnimations()) {
      a.pause();
      a.currentTime = 80;
    }
    return el.getBoundingClientRect().height;
  });
  expect(midHeight).toBeGreaterThan(cap + 20);
  await toggle.click();
  const start = await content.evaluate((el) => {
    const anims = el.getAnimations();
    return { count: anims.length, from: parseFloat(String((anims[0]!.effect as KeyframeEffect).getKeyframes()[0]!.maxHeight)) };
  });
  expect(start.count).toBe(1);
  expect(Math.abs(start.from - midHeight)).toBeLessThan(2);
  await expect(toggle).toHaveText("Show more");
  await expect.poll(async () => (await content.boundingBox())!.height).toBeCloseTo(cap, 0);
  await expect.poll(() => mainLane(page).evaluate((el) => el.style.overflowAnchor)).toBe("");
  expect(await content.evaluate((el) => el.getAnimations().length)).toBe(0);
});
