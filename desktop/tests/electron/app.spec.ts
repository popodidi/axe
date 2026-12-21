/**
 * Axe Desktop end to end: the built app (out/) launched by Playwright
 * against a real local axe. The version handshake connects, a sent message
 * comes back once over the single chat socket, a bot's reply arrives live,
 * a thread opens off it and takes a reply, and after quitting (the server
 * keeps running) a message sent meanwhile is there on reopen, with the
 * unsent draft, and nothing is shown twice. The renderer has no Node and
 * sees only `window.axe`.
 *
 * Needs a display: on a headless Linux run it under `xvfb-run -a`.
 */
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PRELOAD_API_KEYS } from "../../src/test/preload-api-keys";
import { LocalAxe } from "./axe-server";

type Msg = { id: number; text: string; sender: string; chat_id: number };
type Chat = { id: number; kind: string; parent_chat_id?: number | null; root_message_id?: number | null };

const axe = new LocalAxe();
const userData = mkdtempSync(join(tmpdir(), "axe-desktop-userdata-"));
let chat: Chat;

async function launch(): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await electron.launch({
    args: [resolve(import.meta.dirname, "../.."), ...(process.platform === "linux" ? ["--no-sandbox"] : [])],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(axe.dir, "desktop-home"),
      DISPLAY: process.env.DISPLAY ?? "",
      XAUTHORITY: process.env.XAUTHORITY ?? "",
      AXE_SERVER: axe.url,
      AXE_TOKEN_FILE: join(axe.dir, "no-token"),
      AXE_DESKTOP_USER_DATA: userData,
    },
  });
  const page = await app.firstWindow();
  await expect(page.getByRole("button", { name: "Switch chat (current: cos)" })).toBeVisible({ timeout: 30_000 });
  return { app, page };
}

const texts = (page: Page) => page.locator('[data-pane="primary"] article').allInnerTexts();

test.beforeAll(async () => {
  await axe.start();
  axe.cli("bot", "add", "cos");
  chat = await axe.api<Chat>("POST", "/api/chats/pair", { with: "cos" });
});

test.afterAll(() => axe.stop());

test("handshake, send, live reply, thread, quit and reopen", async () => {
  let { app, page } = await launch();

  // The sandboxed renderer: no Node, only the preload's API.
  const surface = await page.evaluate(() => ({
    require: typeof (window as unknown as { require?: unknown }).require,
    process: typeof (window as unknown as { process?: unknown }).process,
    axe: Object.keys((window as unknown as { axe: object }).axe).sort(),
  }));
  // The exact preload surface, the same list the preload unit test checks.
  expect(surface).toEqual({ require: "undefined", process: "undefined", axe: [...PRELOAD_API_KEYS].sort() });
  const prefs = await app.evaluate(({ BrowserWindow }) => {
    // Present at runtime, missing from Electron's typings.
    const wc = BrowserWindow.getAllWindows()[0].webContents as unknown as { getLastWebPreferences(): Record<string, unknown> };
    const p = wc.getLastWebPreferences();
    return { sandbox: p.sandbox, contextIsolation: p.contextIsolation, nodeIntegration: p.nodeIntegration };
  });
  expect(prefs).toEqual({ sandbox: true, contextIsolation: true, nodeIntegration: false });

  // Send: posted once, shown once (the socket's copy and the reply merge).
  const composer = page.getByLabel("Message", { exact: true });
  await composer.fill("hello from desktop");
  await composer.press("Enter");
  await expect(page.locator("article").filter({ hasText: "hello from desktop" })).toHaveCount(1);
  await expect(composer).toHaveText("");
  let msgs = (await axe.api<{ messages: Msg[] }>("GET", `/api/chats/${chat.id}/messages`)).messages;
  expect(msgs.filter((m) => m.text === "hello from desktop")).toHaveLength(1);
  expect(msgs.find((m) => m.text === "hello from desktop")?.sender).toBe("owner");

  // A bot's reply arrives live over the chat socket.
  await axe.api("POST", `/api/chats/${chat.id}/messages`, { text: "Reply from **cos**", client: "test", actor: "bot:cos" });
  const reply = page.locator("article").filter({ hasText: "Reply from cos" });
  await expect(reply).toHaveCount(1);
  await expect(reply.locator("strong")).toHaveText("cos");

  // A code block's Copy puts its exact text on the system clipboard (task
  // 3828: the renderer's navigator.clipboard is refused, Main copies).
  const block = 'echo "$HOME"\nfor f in $(ls); do echo "$f costs $5"; done';
  await app.evaluate(({ clipboard }) => clipboard.writeText("before"));
  await axe.api("POST", `/api/chats/${chat.id}/messages`, { text: "Run this:\n\n```sh\n" + block + "\n```", client: "test", actor: "bot:cos" });
  const code = page.locator("article").filter({ hasText: "Run this:" }).locator("div:has(> pre)");
  await code.getByRole("button", { name: "Copy" }).click();
  await expect(code.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(block);

  // A thread off it: one layer, with its own reply.
  await reply.hover();
  await reply.getByRole("button", { name: "Reply in thread" }).click();
  const thread = page.locator('[data-pane="thread"]');
  await expect(thread).toBeVisible();
  await expect(thread.getByRole("button", { name: "Reply in thread" })).toHaveCount(0);
  const threadComposer = page.getByRole("textbox", { name: "Reply in thread" });
  await threadComposer.fill("in the thread");
  await threadComposer.press("Enter");
  await expect(thread.locator("article").filter({ hasText: "in the thread" })).toHaveCount(1);
  const chats = (await axe.api<{ chats: Chat[] }>("GET", "/api/chats")).chats;
  const t = chats.find((c) => c.kind === "thread" && c.parent_chat_id === chat.id);
  expect(t).toBeTruthy();
  const tm = (await axe.api<{ messages: Msg[] }>("GET", `/api/chats/${t!.id}/messages`)).messages;
  expect(tm.map((m) => m.text)).toEqual(["in the thread"]);
  await page.keyboard.press("Escape");
  await expect(thread).toHaveCount(0);
  await expect(reply.getByRole("button", { name: /1 reply/ })).toBeVisible();

  // An unsent draft, then quit; the server keeps running.
  await composer.fill("unsent draft");
  await page.waitForTimeout(500);
  await app.close();
  expect((await fetch(`${axe.url}/healthz`)).ok).toBe(true);
  await axe.api("POST", `/api/chats/${chat.id}/messages`, { text: "missed while closed", client: "test", actor: "bot:cos" });

  ({ app, page } = await launch());
  await expect(page.locator("article").filter({ hasText: "missed while closed" })).toHaveCount(1);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveText("unsent draft");
  const shown = await texts(page);
  for (const text of ["hello from desktop", "Reply from cos", "missed while closed"])
    expect(shown.filter((s) => s.includes(text)), text).toHaveLength(1);
  // Live again after the reopen.
  await axe.api("POST", `/api/chats/${chat.id}/messages`, { text: "after reopen", client: "test", actor: "bot:cos" });
  await expect(page.locator("article").filter({ hasText: "after reopen" })).toHaveCount(1);
  msgs = (await axe.api<{ messages: Msg[] }>("GET", `/api/chats/${chat.id}/messages`)).messages;
  expect(new Set(msgs.map((m) => m.id)).size).toBe(msgs.length);
  await app.close();
});
