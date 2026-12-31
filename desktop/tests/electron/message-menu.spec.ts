/**
 * Right-click on a message, a code block, and a chat or thread in the list of
 * the built app: each menu's items, that a pick does what the button does,
 * what wins when something more specific is under the pointer, and Shift+F10.
 *
 * Synthetic local fixtures only. Headless Linux: `xvfb-run -a`. The menu is
 * stood in for (system-menu.ts).
 */
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LocalAxe } from "./axe-server";
import { dismissOffer } from "./dismiss-offer";
import { galleryArgs } from "./gallery";
import { FIELD, MAC, SystemMenu, WORDS, middle } from "./system-menu";

const OTHERS = ["Reply", "Reply in thread", "-", "Copy text"];
const OWN = [...OTHERS, "-", "Edit", "Delete…"];
const BOT = ["Open", "Settings", "-", "Pause…", "-", "Rename…", "Archive…"];
const THREAD = ["Open", "-", "Rename", "Archive"];

const axe = new LocalAxe();
let app: ElectronApplication;
let page: Page;
let sys: SystemMenu;

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  const chat = await axe.api<{ id: number }>("POST", "/api/chats/pair", { with: "cos" });
  const bot = (...args: string[]) => axe.cliAs({ AXE_ACTOR: "bot:cos" }, "chat", "send", ...args);
  bot(String(chat.id), "The rollout is ready. Run this when you are at your desk:\n\n```sh\naxe node drain mac-mini\naxe upgrade\n```\n\nThe steps are in [the guide](https://example.com/guide).");
  axe.cli("chat", "send", String(chat.id), "Thanks, I will start it after lunch.");
  const { messages } = await axe.api<{ messages: { id: number; text: string }[] }>("GET", `/api/chats/${chat.id}/messages`);
  const root = messages.find((m) => m.text.startsWith("The rollout"))!;
  const thread = await axe.api<{ id: number }>("POST", `/api/chats/${chat.id}/messages/${root.id}/thread`, {});
  axe.cli("chat", "set", String(thread.id), "--title", "Rollout steps");
  bot(String(thread.id), "The first node is drained.");
  app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : []), ...galleryArgs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: mkdtempSync(join(tmpdir(), "axe-message-menu-userdata-")),
      AXE_DESKTOP_TEST_HOOKS: "1",
    },
  });
  page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  await dismissOffer(app);
  sys = new SystemMenu(app, page);
  await sys.standIn();
});

test.afterAll(async () => {
  await app?.close();
  axe.stop();
});

const message = (words: string) => page.locator('[data-pane="primary"] article', { hasText: words });
const right = (at: Locator) => () => at.click({ button: "right" });

test("a message has its buttons' actions, and Delete asks first", async () => {
  const theirs = message("The rollout is ready").getByText("The rollout is ready");
  const mine = message("after lunch").getByText("after lunch");
  await sys.menu(right(theirs), OTHERS, "Copy text");
  await expect.poll(sys.text).toContain("axe node drain mac-mini");
  await sys.menu(right(theirs), OTHERS, "Reply");
  await expect(page.getByText("Replying to")).toBeVisible();
  await expect(page.locator('[data-pane="primary"] [data-composer-input]')).toBeFocused();
  await page.keyboard.press("Escape");
  await sys.menu(right(mine), OWN, "Edit");
  const field = page.getByRole("textbox", { name: "Edit message" });
  await expect(field).toBeFocused();
  await sys.menu(right(field), FIELD);
  await field.press("Escape");
  await sys.menu(right(mine), OWN, "Delete…");
  const ask = page.getByRole("alertdialog");
  await expect(ask).toContainText("Delete this message?");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(mine).toBeVisible();
  await sys.screenshot("menu-message-other", right(theirs), await middle(theirs));
  await sys.screenshot("menu-message-own", right(mine), await middle(mine));
});

test("a code block, a link and selected text come before the message", async () => {
  const theirs = message("The rollout is ready");
  const code = theirs.locator("pre");
  await sys.menu(right(code), ["Copy code", "-", ...OTHERS], "Copy code");
  await expect.poll(sys.text).toBe("axe node drain mac-mini\naxe upgrade");
  await sys.screenshot("menu-code", right(code), await middle(code));
  await sys.menu(right(theirs.getByRole("link", { name: "the guide" })), ["Open", "Open in canvas", "Open in browser", "-", "Copy link"]);
  const words = theirs.getByText("The rollout is ready");
  await words.dblclick({ position: { x: 45, y: 8 } });
  await sys.menu(() => words.click({ button: "right", position: { x: 45, y: 8 } }), WORDS, "Copy");
  await expect.poll(async () => (await sys.text()).trim()).toBe("rollout");
  await sys.menu(() => words.click({ button: "right", position: { x: 200, y: 8 } }), OTHERS);
});

test("the chat switcher and the list have their rows' menus, by pointer and by keyboard", async () => {
  await page.getByRole("button", { name: "Switch chat (current: cos)" }).click();
  const switcher = page.getByTestId("local-chat-switcher");
  const row = switcher.getByTitle("cos", { exact: true });
  await sys.screenshot("menu-chat-switcher", right(row), await middle(row));
  await sys.menu(right(row), BOT, "Rename…");
  await expect(page.getByTestId("rename-bot")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByTestId("chrome-chat-layout").click();
  const rail = page.getByTestId("chat-rail");
  const chat = rail.getByTitle("cos", { exact: true });
  await sys.menu(right(chat), BOT);
  const thread = rail.getByTitle("Rollout steps", { exact: true });
  await sys.menu(right(thread), THREAD, "Open");
  await expect(page.locator('[data-pane="thread"]')).toContainText("The first node is drained.");
  const inThread = page.locator('[data-pane="thread"]').getByText("The first node is drained.");
  await sys.menu(right(inThread), ["Reply", "-", "Copy text"]);
  await sys.screenshot("menu-chat-row", right(chat), await middle(chat));
  await sys.screenshot("menu-thread-row", right(thread), await middle(thread));

  if (MAC) await sys.menu(right(thread), THREAD, "Rename"); // It has no menu key.
  else {
    await thread.focus();
    const [x, y] = await middle(thread);
    await sys.menu(() => page.keyboard.press("Shift+F10"), THREAD, "Rename");
    const asked = (await sys.asked())!;
    expect(Math.abs(asked[0] - x) + Math.abs(asked[1] - y)).toBeLessThan(6);
  }
  const field = rail.getByRole("textbox", { name: "Rename thread Rollout steps" });
  await expect(field).toBeFocused();
  await field.fill("Rollout, step by step");
  await field.press("Enter");
  const renamed = rail.getByTitle("Rollout, step by step", { exact: true });
  await sys.menu(right(renamed), THREAD, "Archive");
  await expect(renamed).toHaveCount(0);
});
