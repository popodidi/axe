/**
 * Find (⌘F) in a chat and a thread of the built app, on a real local axe:
 * the count covers messages that are not loaded, a far match is loaded and
 * shown, and a thread is apart from its main chat.
 *
 * Synthetic local fixtures only. On headless Linux run under `xvfb-run -a`.
 * AXE_RC_GALLERY_DIR keeps pictures in both themes.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { gallery, galleryArgs } from "./gallery";

const axe = new LocalAxe();
const MOD = process.platform === "darwin" ? "Meta" : "Control";
let app: ElectronApplication;
let page: Page;
let rootId = 0;
let firstId = 0;

/** The chat's last messages; the older ones are filler with a match now and then. */
const LAST: [who: "you" | "cos", text: string][] = [
  ["you", "Did the backup run last night?"],
  ["cos", "Yes, at 02:10. The **backup** is 1.4 GB and the test restore passed."],
  ["you", "How long do we keep them?"],
  ["cos", "30 days. After that the oldest backup is removed each night."],
  ["you", "Make it 60."],
  ["cos", "Done, from tonight on. It adds about 40 GB over the next month, and half the disk stays free."],
  ["you", "And the release?"],
  ["cos", "Both checks are green. I start the canary after the next backup finishes, around 02:30, and send you the numbers in the morning."],
  ["you", "Sounds good."],
];
const THREAD: [who: "you" | "cos", text: string][] = [
  ["you", "What stops the canary by itself?"],
  ["cos", "Two windows in a row above 250 ms, or an error rate over 0.5%. The canary then goes back to the last tag."],
  ["you", "And who gets told?"],
  ["cos", "You, here in this thread. I add the graph and the last good tag."],
];

test.beforeAll(async () => {
  test.setTimeout(180_000);
  await axe.start();
  axe.cli("bot", "add", "cos");
  const chat = (await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" })).id;
  const say = async (to: number, who: string, text: string) =>
    (await axe.api<{ id: number }>("POST", `/api/chats/${to}/messages`, { text, client: "test", ...(who === "cos" ? { actor: "bot:cos" } : {}) })).id;
  firstId = await say(chat, "cos", "The first Backup of all. Its [address](https://example.com/backup) is a link.");
  // Nine more matches, most of them not loaded. As the owner: a bot may post 60 messages a minute.
  for (let i = 1; i < 260; i++) await say(chat, "you", i % 26 === 0 ? `Night ${i}: the backup is done.` : `Night ${i}: nothing to report.`);
  for (const [who, text] of LAST) {
    const id = await say(chat, who, text);
    if (text.startsWith("Both checks")) rootId = id;
  }
  const thread = (await axe.api<{ id: number }>("POST", `/api/chats/${chat}/messages/${rootId}/thread`, {})).id;
  await axe.api("PATCH", `/api/chats/${thread}`, { title: "Canary tonight" });
  for (const [who, text] of THREAD) await say(thread, who, text);
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...galleryArgs, ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-desktop-find-chat-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
      DO_NOT_TRACK: "1",
    },
  });
  page = await app.firstWindow();
  await expect(page.getByTestId("hud-card")).toBeVisible({ timeout: 30_000 });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setBounds({ x: 0, y: 0, width: 1440, height: 900 }));
  await dismissOffer(app);
});

test.afterAll(async () => {
  await app?.close();
  axe.stop();
});

const pane = (name: "primary" | "thread") => page.locator(`[data-pane="${name}"]`);
const field = (at: Locator) => at.getByRole("search").getByRole("textbox");
const count = (at: Locator) => at.locator("[data-find-count]");
/** The message with the current match, when that match is in sight below the header. */
const current = (at: Locator) =>
  at.evaluate((el) => {
    const [r] = [...(CSS.highlights.get("find-current") ?? [])] as StaticRange[];
    if (!r || !el.contains(r.startContainer)) return null;
    const range = document.createRange();
    range.setStart(r.startContainer, r.startOffset);
    range.setEnd(r.endContainer, r.endOffset);
    const [mark, all] = [range.getBoundingClientRect(), el.getBoundingClientRect()];
    const seen = mark.top > all.top + 40 && mark.bottom < all.bottom - 60;
    return seen ? { id: Number(r.startContainer.parentElement!.closest("article")!.getAttribute("data-message-id")), words: range.toString() } : null;
  });

test("a chat: the count covers messages that are not loaded, and the oldest match is reached", async () => {
  const main = pane("primary");
  await expect(main.getByText("Sounds good.")).toBeVisible();
  await main.locator('[data-composer="primary"]').click();
  await page.keyboard.press(`${MOD}+f`);
  await expect(field(main)).toBeFocused();
  await expect(field(main)).toHaveAttribute("placeholder", "Find in cos");
  await gallery(app, page, "chat-just-opened");
  await page.keyboard.type("backup");
  // 4 of the last messages, 9 of the nights and the first; not the link's address.
  await expect(count(main)).toHaveText("1 of 14");
  await expect.poll(() => current(main)).toEqual({ id: rootId, words: "backup" });
  await gallery(app, page, "chat-side");
  for (let n = 2; n <= 14; n++) {
    await page.keyboard.press("Enter");
    await expect(count(main)).toHaveText(`${n} of 14`);
    await expect.poll(() => current(main)).not.toBeNull();
  }
  await expect.poll(() => current(main)).toEqual({ id: firstId, words: "Backup" });
  await gallery(app, page, "chat-oldest");
  await field(main).fill("backpu");
  await expect(count(main)).toHaveText("No matches");
  await gallery(app, page, "chat-nothing");
  await field(main).fill("the oldest backup is removed each night");
  await expect(count(main)).toHaveText("1 of 1");
  await gallery(app, page, "chat-long-words");
  await page.keyboard.press("Escape");
  await expect(main.getByRole("search")).toHaveCount(0);
});

test("a thread is searched apart from its main chat", async () => {
  await page.getByTestId("chrome-chat-layout").click();
  const main = pane("primary");
  await main.locator(`[data-message-id="${rootId}"]`).getByRole("button", { name: /4 replies/ }).click();
  const thread = pane("thread");
  await expect(thread.getByText("And who gets told?")).toBeVisible();
  await thread.locator('[data-composer="thread"]').click();
  await page.keyboard.press(`${MOD}+f`);
  await expect(field(thread)).toBeFocused();
  await page.keyboard.type("canary");
  await expect(count(thread)).toHaveText("1 of 3");
  await gallery(app, page, "thread");
  await main.locator('[data-composer="primary"]').click();
  await page.keyboard.press(`${MOD}+f`);
  await field(main).fill("canary");
  await expect(count(main)).toHaveText("1 of 1");
  await expect(count(thread)).toHaveText("1 of 3");
  await gallery(app, page, "thread-and-main");
});
